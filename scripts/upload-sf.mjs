#!/usr/bin/env node
/**
 * Optional SourceForge FRS (File Release System) mirror uploader over SSH/rsync + SFTP.
 *
 * Disabled by default in repack.yml; enable via repository variable ENABLE_SF_UPLOAD=1
 * along with SF_USERNAME, SF_PROJECT, and SF_SSH_KEY secrets.
 *
 * Security: NEVER prints SF_SSH_KEY; deletes temporary private key file in finally.
 */

import dns from 'node:dns';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import {
  buildArtifactRecord,
  clearErrorFile,
  formatMiB,
  readArtifactsManifest,
  sanitizeSegment,
  sleep,
  withRetry,
  writeErrorFile,
} from './lib/common.mjs';

dns.setDefaultResultOrder('ipv4first');

const SF_HOST = 'frs.sourceforge.net';
const PINNED_SF_HOST_KEY =
  'frs.sourceforge.net ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOQD35Ujalhh+JJkPvMckDlhu4dS7WH6NsOJ15iGCJLC';

function buildSshOpts(keyPath, knownHostsPath) {
  return [
    '-4',
    '-i', keyPath,
    '-o', 'BatchMode=yes',
    '-o', `UserKnownHostsFile=${knownHostsPath}`,
    '-o', 'StrictHostKeyChecking=yes',
    '-o', 'ConnectTimeout=20',
    '-o', 'ServerAliveInterval=15',
    '-o', 'ServerAliveCountMax=4',
  ];
}

function prepareKnownHosts(knownHostsPath) {
  const scanned = spawnSync('ssh-keyscan', ['-4', '-T', '10', '-t', 'ed25519,rsa', SF_HOST], {
    encoding: 'utf8',
    timeout: 15_000,
  });

  const lines = [];
  if (scanned.status === 0 && scanned.stdout?.trim()) {
    lines.push(scanned.stdout.trim());
  }
  if (!lines.join('\n').includes(PINNED_SF_HOST_KEY)) {
    lines.push(PINNED_SF_HOST_KEY);
  }
  fs.writeFileSync(knownHostsPath, `${lines.join('\n')}\n`, { mode: 0o644 });
}

async function ensureRemoteDirs(username, sshOpts, remoteBase, slugDir, versionDir) {
  const batch = [
    `cd ${remoteBase}`,
    `-mkdir ${slugDir}`,
    `cd ${slugDir}`,
    `-mkdir ${versionDir}`,
    'bye',
  ].join('\n') + '\n';

  await withRetry(
    async () => {
      const res = spawnSync('sftp', [...sshOpts, '-b', '-', `${username}@${SF_HOST}`], {
        input: batch,
        encoding: 'utf8',
        timeout: 45_000,
      });
      if (res.status !== 0) {
        const detail = (res.stderr || res.stdout || `sftp exit ${res.status}`).trim().slice(0, 240);
        const err = new Error(`SFTP mkdir failed: ${detail}`);
        err.retryable = true;
        throw err;
      }
    },
    {
      maxAttempts: 3,
      delaysMs: [3_000, 7_000],
      onRetry: (err, attempt, max) => {
        console.warn(`  SFTP mkdir attempt ${attempt}/${max} failed: ${err.message}`);
      },
    }
  );
}

async function rsyncUploadFile(username, sshOpts, localPath, remoteDest, filename, totalBytes) {
  const sshCmd = ['ssh', ...sshOpts].join(' ');
  const t0 = Date.now();

  await withRetry(
    async () => {
      const res = spawnSync(
        'rsync',
        ['-a', '--partial', '--timeout=120', '-e', sshCmd, localPath, `${username}@${SF_HOST}:${remoteDest}`],
        { encoding: 'utf8', timeout: 25 * 60 * 1000 }
      );
      if (res.status !== 0) {
        const detail = (res.stderr || res.stdout || `rsync exit ${res.status}`).trim().slice(0, 240);
        const err = new Error(`rsync upload failed for ${filename}: ${detail}`);
        err.retryable = true;
        throw err;
      }
    },
    {
      maxAttempts: 3,
      delaysMs: [3_000, 7_000],
      onRetry: (err, attempt, max) => {
        console.warn(`  rsync attempt ${attempt}/${max} failed for ${filename}: ${err.message}`);
      },
    }
  );

  const elapsedSec = Math.max((Date.now() - t0) / 1000, 0.001);
  const speedMiBs = (totalBytes / (1024 * 1024) / elapsedSec).toFixed(2);
  console.log(
    `Uploaded ${filename} -> SourceForge FRS (${formatMiB(totalBytes)} MiB, ${elapsedSec.toFixed(1)}s, ${speedMiBs} MiB/s)`
  );
}

async function verifyMirrorUrl(mirrorUrl) {
  for (let attempt = 1; attempt <= 4; attempt++) {
    try {
      const res = await fetch(mirrorUrl, {
        method: 'HEAD',
        headers: { 'User-Agent': 'pacman/7.0.0 (Linux x86_64)' },
        redirect: 'follow',
        signal: AbortSignal.timeout(15_000),
      });
      if (res.ok) return true;
    } catch {
      // retry
    }
    if (attempt < 4) await sleep(4_000);
  }
  console.warn(`  Note: SourceForge mirror not yet live after 16s: ${mirrorUrl}`);
  return false;
}

async function main() {
  const username = process.env.SF_USERNAME?.trim() || '';
  const project = process.env.SF_PROJECT?.trim() || 'binariescc';
  const sshKey = process.env.SF_SSH_KEY || '';
  const slugDir = sanitizeSegment(process.env.SLUG, 'packages');
  const versionDir = sanitizeSegment(process.env.VERSION, 'latest');
  const artifactsJson = process.env.ARTIFACTS_JSON || 'out/artifacts.json';
  const uploadedJson = process.env.SF_UPLOADED_JSON || 'out/sf-uploaded.json';
  const errorFile = process.env.ERROR_FILE?.trim() || '';

  if (!username || !sshKey.trim()) {
    console.log('SF_USERNAME or SF_SSH_KEY not configured — skipping SourceForge FRS');
    process.exit(2);
  }

  const artifacts = readArtifactsManifest(artifactsJson);
  const remoteBase = `/home/frs/project/${project}`;
  const remoteFolder = `${remoteBase}/${slugDir}/${versionDir}`;

  const tmpSshDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sf-ssh-'));
  const keyPath = path.join(tmpSshDir, 'id_ed25519');
  const knownHostsPath = path.join(tmpSshDir, 'known_hosts');

  try {
    const normalizedKey = sshKey.endsWith('\n') ? sshKey : `${sshKey}\n`;
    fs.writeFileSync(keyPath, normalizedKey, { mode: 0o600 });
    fs.chmodSync(keyPath, 0o600);
    prepareKnownHosts(knownHostsPath);

    const sshOpts = buildSshOpts(keyPath, knownHostsPath);
    console.log(`SourceForge FRS uploader initialized (project=${project}, target=${slugDir}/${versionDir})`);

    await ensureRemoteDirs(username, sshOpts, remoteBase, slugDir, versionDir);

    const uploaded = [];
    for (const artifact of artifacts) {
      if (!fs.existsSync(artifact.path)) {
        throw new Error(`Artifact file missing: ${artifact.path}`);
      }
      const stat = fs.statSync(artifact.path);
      if (stat.size <= 0) {
        throw new Error(`Artifact file is empty: ${artifact.path}`);
      }

      const safeFilename = path.basename(artifact.filename);
      await rsyncUploadFile(username, sshOpts, artifact.path, `${remoteFolder}/${safeFilename}`, safeFilename, stat.size);

      const mirrorUrl =
        `https://downloads.sourceforge.net/project/${encodeURIComponent(project)}` +
        `/${encodeURIComponent(slugDir)}/${encodeURIComponent(versionDir)}` +
        `/${encodeURIComponent(safeFilename)}`;

      await verifyMirrorUrl(mirrorUrl);

      uploaded.push(
        buildArtifactRecord(artifact, {
          filename: safeFilename,
          sizeBytes: stat.size,
          sha256: artifact.sha256,
          mirrorUrl,
        })
      );
    }

    fs.mkdirSync(path.dirname(uploadedJson), { recursive: true });
    fs.writeFileSync(uploadedJson, `${JSON.stringify(uploaded, null, 2)}\n`, 'utf8');
    console.log(`Wrote ${uploaded.length} SourceForge FRS URLs to ${uploadedJson}`);
    clearErrorFile(errorFile);
  } finally {
    fs.rmSync(tmpSshDir, { recursive: true, force: true });
  }
}

const isDirectRun =
  process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isDirectRun) {
  const errorFile = process.env.ERROR_FILE?.trim() || '';
  main().catch((err) => {
    writeErrorFile(errorFile, err.message, 'SourceForge FRS upload failed');
    console.error('SourceForge upload failed:', err.message);
    process.exit(1);
  });
}
