#!/usr/bin/env node
/**
 * SourceForge FRS (File Release System) uploader over SSH/rsync + SFTP.
 *
 * Primary storage backend for binaries.cc (priority over VK Docs):
 *   - Supports all native Linux formats (.tar.zst, .pkg.tar.zst, .deb, .rpm, .apk) up to 5 GB
 *   - Zero CAPTCHAs, zero extension filters, global CDN mirrors
 *   - Uploads via SFTP directory prep + resumable rsync (`--partial`) to:
 *       frs.sourceforge.net:/home/frs/project/<SF_PROJECT>/<slug>/<version>/<filename>
 *   - Publishes direct download mirror URL:
 *       https://downloads.sourceforge.net/project/<SF_PROJECT>/<slug>/<version>/<filename>
 *
 * Security: NEVER prints SF_SSH_KEY; deletes temporary private key file in finally.
 */

import dns from 'node:dns';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

dns.setDefaultResultOrder('ipv4first');

const SF_USERNAME = process.env.SF_USERNAME?.trim() || '';
const SF_PROJECT = process.env.SF_PROJECT?.trim() || 'binariescc';
const SF_SSH_KEY = process.env.SF_SSH_KEY || '';
const SF_HOST = 'frs.sourceforge.net';
const SLUG = process.env.SLUG?.trim() || '';
const VERSION = process.env.VERSION?.trim() || '';
const ARTIFACTS_JSON = process.env.ARTIFACTS_JSON || 'out/artifacts.json';
const UPLOADED_JSON = process.env.UPLOADED_JSON || 'out/uploaded.json';
const ERROR_FILE = process.env.ERROR_FILE?.trim() || '';

const PINNED_SF_HOST_KEY =
  'frs.sourceforge.net ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOQD35Ujalhh+JJkPvMckDlhu4dS7WH6NsOJ15iGCJLC';

const MAX_RETRIES = 3;
const RETRY_DELAYS_MS = [3_000, 7_000];
const MiB = 1024 * 1024;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function sanitizeSegment(raw, fallback) {
  const cleaned = String(raw || '')
    .trim()
    .replace(/[^A-Za-z0-9._+-]/g, '_')
    .replace(/^\.+/, '');
  return cleaned || fallback;
}

function writeErrorFile(message) {
  if (!ERROR_FILE) return;
  try {
    const clean = String(message || 'SourceForge FRS upload failed')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 240);
    fs.mkdirSync(path.dirname(ERROR_FILE), { recursive: true });
    fs.writeFileSync(ERROR_FILE, `${clean}\n`, 'utf8');
  } catch {
    // non-fatal
  }
}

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

async function ensureRemoteDirs(sshOpts, remoteBase, slugDir, versionDir) {
  const batch = [
    `cd ${remoteBase}`,
    `-mkdir ${slugDir}`,
    `cd ${slugDir}`,
    `-mkdir ${versionDir}`,
    'bye',
  ].join('\n') + '\n';

  let lastErr = null;
  for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
    const res = spawnSync(
      'sftp',
      [...sshOpts, '-b', '-', `${SF_USERNAME}@${SF_HOST}`],
      {
        input: batch,
        encoding: 'utf8',
        timeout: 45_000,
      }
    );
    if (res.status === 0) {
      return;
    }
    const detail = (res.stderr || res.stdout || `sftp exit ${res.status}`).trim().slice(0, 240);
    lastErr = new Error(`SFTP mkdir failed: ${detail}`);
    console.warn(`  SFTP mkdir attempt ${attempt}/${MAX_RETRIES} failed: ${detail}`);
    if (attempt < MAX_RETRIES) {
      await sleep(RETRY_DELAYS_MS[attempt - 1] ?? 5_000);
    }
  }
  throw lastErr;
}

async function rsyncUploadFile(sshOpts, localPath, remoteDest, filename, totalBytes) {
  const sshCmd = ['ssh', ...sshOpts].join(' ');
  let lastErr = null;

  for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
    const t0 = Date.now();
    const res = spawnSync(
      'rsync',
      [
        '-a',
        '--partial',
        '--timeout=120',
        '-e', sshCmd,
        localPath,
        `${SF_USERNAME}@${SF_HOST}:${remoteDest}`,
      ],
      {
        encoding: 'utf8',
        timeout: 25 * 60 * 1000,
      }
    );

    const elapsedSec = Math.max((Date.now() - t0) / 1000, 0.001);
    if (res.status === 0) {
      const speedMiBs = (totalBytes / MiB / elapsedSec).toFixed(2);
      console.log(
        `Uploaded ${filename} -> SourceForge FRS (${(totalBytes / MiB).toFixed(2)} MiB, ` +
          `${elapsedSec.toFixed(2)}s, ${speedMiBs} MiB/s)`
      );
      return;
    }

    const detail = (res.stderr || res.stdout || `rsync exit ${res.status}`).trim().slice(0, 240);
    lastErr = new Error(`rsync upload failed for ${filename}: ${detail}`);
    console.warn(`  rsync attempt ${attempt}/${MAX_RETRIES} failed for ${filename}: ${detail}`);
    if (attempt < MAX_RETRIES) {
      await sleep(RETRY_DELAYS_MS[attempt - 1] ?? 7_000);
    }
  }

  throw lastErr;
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
      if (res.ok) {
        console.log(`  Verified direct mirror HTTP ${res.status}: ${mirrorUrl}`);
        return true;
      }
      console.log(`  Mirror check attempt ${attempt}/4 returned HTTP ${res.status} (FRS propagating...)`);
    } catch (err) {
      console.log(`  Mirror check attempt ${attempt}/4 error: ${err.message}`);
    }
    if (attempt < 4) await sleep(4_000);
  }
  console.warn(`  Note: SourceForge mirror not yet live after 16s (normal propagation lag): ${mirrorUrl}`);
  return false;
}

async function main() {
  if (!SF_USERNAME || !SF_SSH_KEY.trim()) {
    const msg = 'SF_USERNAME or SF_SSH_KEY not configured — skipping SourceForge FRS';
    console.log(msg);
    process.exit(2);
  }

  const artifacts = JSON.parse(fs.readFileSync(ARTIFACTS_JSON, 'utf8'));
  if (!Array.isArray(artifacts) || artifacts.length === 0) {
    throw new Error(`No artifacts found in ${ARTIFACTS_JSON}`);
  }

  const slugDir = sanitizeSegment(SLUG, 'packages');
  const versionDir = sanitizeSegment(VERSION, 'latest');
  const remoteBase = `/home/frs/project/${SF_PROJECT}`;
  const remoteFolder = `${remoteBase}/${slugDir}/${versionDir}`;

  const tmpSshDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sf-ssh-'));
  const keyPath = path.join(tmpSshDir, 'id_ed25519');
  const knownHostsPath = path.join(tmpSshDir, 'known_hosts');

  try {
    // Ensure trailing newline so OpenSSH parses the key cleanly
    const normalizedKey = SF_SSH_KEY.endsWith('\n') ? SF_SSH_KEY : `${SF_SSH_KEY}\n`;
    fs.writeFileSync(keyPath, normalizedKey, { mode: 0o600 });
    fs.chmodSync(keyPath, 0o600);
    prepareKnownHosts(knownHostsPath);

    const sshOpts = buildSshOpts(keyPath, knownHostsPath);
    console.log(
      `SourceForge FRS uploader initialized (project=${SF_PROJECT}, target=${slugDir}/${versionDir})`
    );

    await ensureRemoteDirs(sshOpts, remoteBase, slugDir, versionDir);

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
      const remoteDest = `${remoteFolder}/${safeFilename}`;
      await rsyncUploadFile(sshOpts, artifact.path, remoteDest, safeFilename, stat.size);

      const mirrorUrl =
        `https://downloads.sourceforge.net/project/${encodeURIComponent(SF_PROJECT)}` +
        `/${encodeURIComponent(slugDir)}/${encodeURIComponent(versionDir)}` +
        `/${encodeURIComponent(safeFilename)}`;

      await verifyMirrorUrl(mirrorUrl);

      uploaded.push({
        format: artifact.format,
        arch: artifact.arch || 'x86_64',
        filename: safeFilename,
        pkgrel: artifact.pkgrel ?? 1,
        size_bytes: stat.size,
        installed_size: artifact.installed_size ?? 0,
        build_date: artifact.build_date ?? 0,
        packager: artifact.packager || 'binaries.cc <maintainers@binaries.cc>',
        depends: Array.isArray(artifact.depends) ? artifact.depends : [],
        files: Array.isArray(artifact.files) ? artifact.files : [],
        sha256: artifact.sha256,
        pgp_sig_b64: artifact.pgp_sig_b64 ?? null,
        vk_doc: null,
        mirror_url: mirrorUrl,
      });
    }

    fs.mkdirSync(path.dirname(UPLOADED_JSON), { recursive: true });
    fs.writeFileSync(UPLOADED_JSON, `${JSON.stringify(uploaded, null, 2)}\n`, 'utf8');
    console.log(`Wrote ${uploaded.length} SourceForge FRS mirror URLs to ${UPLOADED_JSON}`);

    // Clear stale error file if previous attempt left anything
    if (ERROR_FILE && fs.existsSync(ERROR_FILE)) {
      fs.unlinkSync(ERROR_FILE);
    }
  } finally {
    fs.rmSync(tmpSshDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  writeErrorFile(err.message);
  console.error('SourceForge upload failed:', err.message);
  process.exit(1);
});
