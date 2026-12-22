#!/usr/bin/env node
/**
 * Hugging Face Hub dataset uploader for binaries.cc (primary storage backend).
 *
 * Features:
 *   - Uploads all package artifacts (.tar.zst, .pkg.tar.zst, .deb, .rpm) in ONE atomic commit:
 *       1. Single batch preupload request
 *       2. Single git-lfs batch request + O(1) RAM streaming S3 PUTs (+ optional LFS verify)
 *       3. Single atomic NDJSON commit to <HF_DATASET>@<HF_REVISION>
 *   - Layout: <slug>/<version>/<filename>
 *   - Direct CDN link: https://huggingface.co/datasets/<dataset>/resolve/<revision>/<path>
 *
 * Security: NEVER prints HF_TOKEN or presigned S3 upload URLs.
 */

import dns from 'node:dns';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  buildArtifactRecord,
  clearErrorFile,
  formatMiB,
  isRetryableHttpStatus,
  readArtifactsManifest,
  sanitizeSegment,
  sha256File,
  sleep,
  withRetry,
  writeErrorFile,
} from './lib/common.mjs';

dns.setDefaultResultOrder('ipv4first');

const HUB = 'https://huggingface.co';
const BASE64_COMMIT_LIMIT = 9 * 1024 * 1024; // stay safely below HF 10 MiB regular-file threshold
const REQUEST_TIMEOUT_MS = 120_000;
const UPLOAD_TIMEOUT_MS = 30 * 60 * 1000;

export function buildHfResolveUrl(dataset, revision, slugDir, versionDir, filename) {
  const encodedPath = [slugDir, versionDir, filename].map(encodeURIComponent).join('/');
  return `${HUB}/datasets/${dataset}/resolve/${encodeURIComponent(revision)}/${encodedPath}`;
}

export function classifyUploadMode(preuploadMode, sizeBytes) {
  if (preuploadMode === 'lfs') return 'lfs';
  if (preuploadMode === 'regular' && sizeBytes < BASE64_COMMIT_LIMIT) return 'regular';
  return sizeBytes >= BASE64_COMMIT_LIMIT ? 'lfs' : 'regular';
}

export function buildCommitOperation(item) {
  if (item.mode === 'lfs') {
    return {
      key: 'lfsFile',
      value: {
        path: item.remotePath,
        algo: 'sha256',
        oid: item.sha256,
        size: item.size,
      },
    };
  }
  const content = fs.readFileSync(item.localPath).toString('base64');
  return {
    key: 'file',
    value: {
      content,
      path: item.remotePath,
      encoding: 'base64',
    },
  };
}

function readSample(filePath, maxBytes = 512) {
  const fd = fs.openSync(filePath, 'r');
  try {
    const buf = Buffer.alloc(maxBytes);
    const bytes = fs.readSync(fd, buf, 0, maxBytes, 0);
    return buf.subarray(0, bytes).toString('base64');
  } finally {
    fs.closeSync(fd);
  }
}

async function apiJson(token, url, { method = 'GET', body, headers = {} } = {}) {
  return withRetry(
    async () => {
      const res = await fetch(url, {
        method,
        headers: {
          Authorization: `Bearer ${token}`,
          ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
          Accept: 'application/json',
          ...headers,
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      const text = await res.text();
      if (!res.ok) {
        const err = new Error(`HF API ${method} ${new URL(url).pathname} -> HTTP ${res.status}: ${text.slice(0, 200)}`);
        err.status = res.status;
        err.retryable = isRetryableHttpStatus(res.status);
        throw err;
      }
      return text ? JSON.parse(text) : {};
    },
    {
      onRetry: (err, attempt, max) => {
        console.warn(`  HF API attempt ${attempt}/${max} failed: ${err.message}`);
      },
    }
  );
}

async function putS3(href, headers, localPath, size, label) {
  const t0 = Date.now();
  await withRetry(
    async () => {
      const stream = fs.createReadStream(localPath);
      try {
        const res = await fetch(href, {
          method: 'PUT',
          headers: {
            ...headers,
            'Content-Length': String(size),
          },
          body: stream,
          duplex: 'half',
          signal: AbortSignal.timeout(UPLOAD_TIMEOUT_MS),
        });
        if (!res.ok) {
          const text = await res.text().catch(() => '');
          const err = new Error(`HF S3 PUT failed for ${label}: HTTP ${res.status} ${text.slice(0, 150)}`);
          err.status = res.status;
          err.retryable = isRetryableHttpStatus(res.status);
          throw err;
        }
      } finally {
        stream.destroy();
      }
    },
    {
      onRetry: (err, attempt, max) => {
        console.warn(`  S3 PUT attempt ${attempt}/${max} failed for ${label}: ${err.message}`);
      },
    }
  );

  const elapsedSec = Math.max((Date.now() - t0) / 1000, 0.001);
  const speedMiBs = (size / (1024 * 1024) / elapsedSec).toFixed(2);
  console.log(`  Uploaded LFS object ${label} (${formatMiB(size)} MiB in ${elapsedSec.toFixed(1)}s, ${speedMiBs} MiB/s)`);
}

async function verifyLfsObject(token, verifyAction, oid, size) {
  if (!verifyAction?.href) return;
  await withRetry(
    async () => {
      const res = await fetch(verifyAction.href, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/vnd.git-lfs+json',
          Accept: 'application/vnd.git-lfs+json',
          ...(verifyAction.header || {}),
        },
        body: JSON.stringify({ oid, size }),
        signal: AbortSignal.timeout(30_000),
      });
      if (!res.ok) {
        const text = await res.text().catch(() => '');
        const err = new Error(`HF LFS verify failed: HTTP ${res.status} ${text.slice(0, 150)}`);
        err.status = res.status;
        err.retryable = isRetryableHttpStatus(res.status);
        throw err;
      }
    },
    {
      maxAttempts: 3,
      delaysMs: [1_500, 4_000],
    }
  );
}

async function commitNdjson(token, dataset, revision, operations, summary) {
  const payload =
    [
      JSON.stringify({ key: 'header', value: { summary, description: '' } }),
      ...operations.map((op) => JSON.stringify(op)),
    ].join('\n') + '\n';

  return withRetry(
    async () => {
      const res = await fetch(`${HUB}/api/datasets/${dataset}/commit/${encodeURIComponent(revision)}`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/x-ndjson',
        },
        body: payload,
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      const text = await res.text();
      if (!res.ok) {
        const err = new Error(`HF commit -> HTTP ${res.status}: ${text.slice(0, 200)}`);
        err.status = res.status;
        err.retryable = isRetryableHttpStatus(res.status);
        throw err;
      }
      return text ? JSON.parse(text) : {};
    },
    {
      onRetry: (err, attempt, max) => {
        console.warn(`  HF commit attempt ${attempt}/${max} failed: ${err.message}`);
      },
    }
  );
}

async function verifyDirectUrl(url) {
  for (let attempt = 1; attempt <= 4; attempt++) {
    try {
      const res = await fetch(url, {
        method: 'HEAD',
        redirect: 'follow',
        signal: AbortSignal.timeout(20_000),
      });
      if (res.ok) return true;
    } catch {
      // retry
    }
    if (attempt < 4) await sleep(3_000);
  }
  return false;
}

async function main() {
  const token = (process.env.HF_TOKEN || '').trim();
  const dataset = (process.env.HF_DATASET || 'binariescc/binaries').trim();
  const revision = (process.env.HF_REVISION || 'main').trim();
  const slugDir = sanitizeSegment(process.env.SLUG, 'unknown');
  const versionDir = sanitizeSegment(process.env.VERSION, '0.0.0');
  const artifactsJson = process.env.ARTIFACTS_JSON || 'out/artifacts.json';
  const uploadedJson = process.env.HF_UPLOADED_JSON || 'out/hf-uploaded.json';
  const errorFile = process.env.ERROR_FILE?.trim() || '';

  if (!token) {
    throw new Error('HF_TOKEN is not configured');
  }

  const artifacts = readArtifactsManifest(artifactsJson);
  console.log(`HF uploader initialized (dataset=${dataset}, revision=${revision}, files=${artifacts.length})`);

  // 1. Resolve local paths, sizes, and sha256 digests
  const staged = [];
  for (const artifact of artifacts) {
    const filename = path.basename(artifact.filename || '');
    if (!filename) throw new Error('Artifact filename is empty');
    const localPath = artifact.path || path.join(path.dirname(artifactsJson), filename);
    if (!fs.existsSync(localPath)) throw new Error(`Artifact file missing: ${localPath}`);

    const stat = fs.statSync(localPath);
    if (stat.size <= 0) throw new Error(`Artifact file is empty: ${localPath}`);

    const sha256 = artifact.sha256 || (await sha256File(localPath));
    const remotePath = `${slugDir}/${versionDir}/${filename}`;

    staged.push({
      artifact,
      filename,
      localPath,
      remotePath,
      size: stat.size,
      sha256,
      mode: 'lfs',
    });
  }

  // 2. Single preupload negotiation for all files in the release
  const preRes = await apiJson(
    token,
    `${HUB}/api/datasets/${dataset}/preupload/${encodeURIComponent(revision)}`,
    {
      method: 'POST',
      body: {
        files: staged.map((item) => ({
          path: item.remotePath,
          size: item.size,
          sha256: item.sha256,
          sample: readSample(item.localPath),
        })),
      },
    }
  );
  const preByPath = new Map((preRes.files || []).map((f) => [f.path, f]));
  for (const item of staged) {
    item.mode = classifyUploadMode(preByPath.get(item.remotePath)?.uploadMode, item.size);
  }

  // 3. Single git-lfs batch + streaming S3 uploads for all LFS artifacts
  const lfsItems = staged.filter((item) => item.mode === 'lfs');
  if (lfsItems.length > 0) {
    const uniqueObjects = new Map();
    for (const item of lfsItems) {
      if (!uniqueObjects.has(item.sha256)) {
        uniqueObjects.set(item.sha256, item);
      }
    }

    const batchRes = await apiJson(
      token,
      `${HUB}/datasets/${dataset}.git/info/lfs/objects/batch`,
      {
        method: 'POST',
        body: {
          operation: 'upload',
          transfers: ['basic'],
          objects: Array.from(uniqueObjects.values()).map((it) => ({
            oid: it.sha256,
            size: it.size,
          })),
          hash_algo: 'sha256',
        },
        headers: {
          Accept: 'application/vnd.git-lfs+json',
          'Content-Type': 'application/vnd.git-lfs+json',
        },
      }
    );

    const objectsByOid = new Map((batchRes.objects || []).map((o) => [o.oid, o]));
    for (const [oid, item] of uniqueObjects) {
      const obj = objectsByOid.get(oid);
      if (!obj) {
        throw new Error(`HF LFS batch omitted object for ${item.filename}`);
      }
      if (obj.error) {
        throw new Error(
          `HF LFS batch error ${obj.error.code ?? ''}: ${obj.error.message || 'rejected'}`
        );
      }
      if (obj.actions?.upload?.href) {
        console.log(`Uploading [${item.artifact.format}] ${item.filename} (${formatMiB(item.size)} MiB) -> ${item.remotePath}`);
        await putS3(obj.actions.upload.href, obj.actions.upload.header || {}, item.localPath, item.size, item.filename);
        await verifyLfsObject(token, obj.actions.verify, oid, item.size);
      } else {
        console.log(`  LFS object already present on Hub: ${item.filename} (${formatMiB(item.size)} MiB)`);
      }
    }
  }

  // 4. Single atomic NDJSON commit for the entire release
  const operations = staged.map((item) => buildCommitOperation(item));
  const summary = `release ${slugDir} ${versionDir} (${staged.length} artifacts)`;
  const commitRes = await commitNdjson(token, dataset, revision, operations, summary);
  console.log(`Committed ${staged.length} artifacts atomically to ${dataset} (${commitRes.commitOid?.slice(0, 10) || 'ok'})`);

  // 5. Verify direct CDN resolve URLs in parallel and emit manifest
  const uploaded = await Promise.all(
    staged.map(async (item) => {
      const mirrorUrl = buildHfResolveUrl(dataset, revision, slugDir, versionDir, item.filename);
      const verified = await verifyDirectUrl(mirrorUrl);
      if (!verified) {
        console.warn(`  Note: direct URL still propagating: ${mirrorUrl}`);
      } else {
        console.log(`  Verified -> ${mirrorUrl}`);
      }
      return buildArtifactRecord(item.artifact, {
        filename: item.filename,
        sizeBytes: item.size,
        sha256: item.sha256,
        mirrorUrl,
      });
    })
  );

  fs.mkdirSync(path.dirname(uploadedJson), { recursive: true });
  fs.writeFileSync(uploadedJson, `${JSON.stringify(uploaded, null, 2)}\n`, 'utf8');
  console.log(`Wrote ${uploaded.length} Hugging Face URLs to ${uploadedJson}`);
  clearErrorFile(errorFile);
}

const isDirectRun =
  process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isDirectRun) {
  const errorFile = process.env.ERROR_FILE?.trim() || '';
  main().catch((err) => {
    writeErrorFile(errorFile, err.message, 'Hugging Face upload failed');
    console.error('Hugging Face upload failed:', err.message);
    process.exit(1);
  });
}
