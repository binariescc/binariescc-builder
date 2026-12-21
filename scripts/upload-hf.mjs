#!/usr/bin/env node
/**
 * Hugging Face Hub dataset uploader for binaries.cc.
 *
 * Storage backend alongside SourceForge FRS and VK Docs:
 *   - Uploads to a HF dataset repo (<HF_DATASET>, default binariescc/binaries)
 *   - Layout: <slug>/<version>/<filename>  (direct download URL below)
 *   - Direct link: https://huggingface.co/datasets/<dataset>/resolve/main/<path>
 *   - Uses the Hub preupload -> git-lfs batch -> S3 PUT -> commit flow for
 *     files >= 10 MiB, and a base64 commit for smaller files.
 *
 * Env:
 *   HF_TOKEN        (required) fine-grained token with write access to the dataset
 *   HF_DATASET      dataset id, default "binariescc/binaries"
 *   HF_REVISION     branch/revision, default "main"
 *   SLUG, VERSION   package slug/version (fallback: parsed from artifacts)
 *   ARTIFACTS_JSON  path to artifacts.json produced by repack.sh
 *   HF_UPLOADED_JSON path to write hf-uploaded.json (same shape as the SF uploader)
 *   ERROR_FILE      optional path for a single-line error message
 *
 * Security: NEVER prints HF_TOKEN.
 */

import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';

const HF_TOKEN = (process.env.HF_TOKEN || '').trim();
const HF_DATASET = (process.env.HF_DATASET || 'binariescc/binaries').trim();
const HF_REVISION = (process.env.HF_REVISION || 'main').trim();
const SLUG = (process.env.SLUG || '').trim();
const VERSION = (process.env.VERSION || '').trim();
const ARTIFACTS_JSON = process.env.ARTIFACTS_JSON || 'out/artifacts.json';
const UPLOADED_JSON = process.env.HF_UPLOADED_JSON || 'out/hf-uploaded.json';
const ERROR_FILE = process.env.ERROR_FILE?.trim() || '';

const HUB = 'https://huggingface.co';
const BASE64_COMMIT_LIMIT = 9 * 1024 * 1024; // below HF LFS threshold
const MAX_RETRIES = 4;
const RETRY_DELAYS_MS = [2_000, 6_000, 15_000];
const REQUEST_TIMEOUT_MS = 120_000;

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
    const clean = String(message || 'Hugging Face upload failed')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 240);
    fs.mkdirSync(path.dirname(ERROR_FILE), { recursive: true });
    fs.writeFileSync(ERROR_FILE, `${clean}\n`, 'utf8');
  } catch {
    // non-fatal
  }
}

function authHeaders(extra = {}) {
  return { Authorization: `Bearer ${HF_TOKEN}`, ...extra };
}

async function apiJson(url, { method = 'GET', body, headers = {} } = {}) {
  let lastErr = null;
  for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
    try {
      const res = await fetch(url, {
        method,
        headers: authHeaders({
          ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
          Accept: 'application/json',
          ...headers,
        }),
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      const text = await res.text();
      if (!res.ok) {
        const err = new Error(
          `HF API ${method} ${url} -> ${res.status}: ${text.slice(0, 200)}`
        );
        err.status = res.status;
        err.retryable = res.status === 429 || res.status >= 500;
        throw err;
      }
      return text ? JSON.parse(text) : {};
    } catch (err) {
      lastErr = err;
      const retryable =
        err.retryable === true ||
        err.status === undefined || // network/timeout
        err.status === 429 ||
        err.status >= 500;
      if (!retryable || attempt === MAX_RETRIES) break;
      await sleep(RETRY_DELAYS_MS[Math.min(attempt, RETRY_DELAYS_MS.length - 1)]);
    }
  }
  throw lastErr;
}

function sha256File(filePath) {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256');
    const stream = fs.createReadStream(filePath);
    stream.on('error', reject);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

async function preupload(files) {
  const res = await apiJson(`${HUB}/api/datasets/${HF_DATASET}/preupload/${HF_REVISION}`, {
    method: 'POST',
    body: { files },
  });
  return new Map((res.files || []).map((f) => [f.path, f]));
}

async function lfsBatch(objects) {
  const res = await apiJson(
    `${HUB}/datasets/${HF_DATASET}.git/info/lfs/objects/batch`,
    {
      method: 'POST',
      body: { operation: 'upload', transfers: ['basic'], objects, hash_algo: 'sha256' },
      headers: { Accept: 'application/vnd.git-lfs+json', 'Content-Type': 'application/vnd.git-lfs+json' },
    }
  );
  return res.objects || [];
}

async function putS3(href, headers, filePath, size) {
  let lastErr = null;
  for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
    try {
      const stream = fs.createReadStream(filePath);
      const res = await fetch(href, {
        method: 'PUT',
        headers: {
          ...headers,
          'Content-Length': String(size),
        },
        body: stream,
        duplex: 'half',
        signal: AbortSignal.timeout(30 * 60 * 1000),
      });
      if (!res.ok) {
        const err = new Error(`HF S3 PUT failed: ${res.status} ${(await res.text()).slice(0, 150)}`);
        err.status = res.status;
        err.retryable = res.status === 429 || res.status >= 500;
        throw err;
      }
      return;
    } catch (err) {
      lastErr = err;
      const retryable =
        err.retryable === true ||
        err.status === undefined ||
        err.status === 429 ||
        err.status >= 500;
      if (!retryable || attempt === MAX_RETRIES) break;
      await sleep(RETRY_DELAYS_MS[Math.min(attempt, RETRY_DELAYS_MS.length - 1)]);
    }
  }
  throw lastErr;
}

async function commitNdjson(lines, summary) {
  // Hub commit endpoint speaks NDJSON: header line + one line per operation.
  const payload = [
    JSON.stringify({ key: 'header', value: { summary, description: '' } }),
    ...lines.map((line) => JSON.stringify(line)),
  ].join('\n') + '\n';

  let lastErr = null;
  for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
    try {
      const res = await fetch(`${HUB}/api/datasets/${HF_DATASET}/commit/${HF_REVISION}`, {
        method: 'POST',
        headers: authHeaders({ 'Content-Type': 'application/x-ndjson' }),
        body: payload,
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      const text = await res.text();
      if (!res.ok) {
        const err = new Error(`HF commit -> ${res.status}: ${text.slice(0, 200)}`);
        err.status = res.status;
        err.retryable = res.status === 429 || res.status >= 500;
        throw err;
      }
      return text ? JSON.parse(text) : {};
    } catch (err) {
      lastErr = err;
      const retryable =
        err.retryable === true ||
        err.status === undefined ||
        err.status === 429 ||
        err.status >= 500;
      if (!retryable || attempt === MAX_RETRIES) break;
      await sleep(RETRY_DELAYS_MS[Math.min(attempt, RETRY_DELAYS_MS.length - 1)]);
    }
  }
  throw lastErr;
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

async function uploadOne(localPath, remotePath, stat, sha256) {
  const pre = await preupload([
    {
      path: remotePath,
      size: stat.size,
      sha256,
      sample: readSample(localPath),
    },
  ]);
  const mode = pre.get(remotePath)?.uploadMode || (stat.size >= BASE64_COMMIT_LIMIT ? 'lfs' : 'regular');

  if (mode === 'lfs') {
    const [obj] = await lfsBatch([{ oid: sha256, size: stat.size }]);
    if (!obj) throw new Error(`HF LFS batch returned no object for ${remotePath}`);
    if (obj.error) {
      throw new Error(
        `HF LFS batch error ${obj.error.code ?? ''}: ${obj.error.message || 'rejected'}`
      );
    }
    if (obj.actions?.upload?.href) {
      await putS3(obj.actions.upload.href, obj.actions.upload.header || {}, localPath, stat.size);
    }
    await commitNdjson(
      [{
        key: 'lfsFile',
        value: { path: remotePath, algo: 'sha256', oid: sha256, size: stat.size },
      }],
      `upload ${remotePath}`
    );
  } else {
    const content = fs.readFileSync(localPath).toString('base64');
    await commitNdjson(
      [{
        key: 'file',
        value: { content, path: remotePath, encoding: 'base64' },
      }],
      `upload ${remotePath}`
    );
  }
}

async function verifyDirectUrl(url) {
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      const res = await fetch(url, {
        method: 'HEAD',
        redirect: 'follow',
        signal: AbortSignal.timeout(30_000),
      });
      if (res.ok) return true;
    } catch {
      // retry
    }
    await sleep(4_000);
  }
  return false;
}

async function main() {
  if (!HF_TOKEN) {
    throw new Error('HF_TOKEN is not configured');
  }

  const artifacts = JSON.parse(fs.readFileSync(ARTIFACTS_JSON, 'utf8'));
  if (!Array.isArray(artifacts) || artifacts.length === 0) {
    throw new Error(`No artifacts found in ${ARTIFACTS_JSON}`);
  }

  const slugDir = sanitizeSegment(SLUG, 'unknown');
  const versionDir = sanitizeSegment(VERSION, '0.0.0');

  console.log(`HF uploader initialized (dataset=${HF_DATASET}, revision=${HF_REVISION})`);

  const uploaded = [];
  for (const artifact of artifacts) {
    const filename = path.basename(artifact.filename || '');
    if (!filename) throw new Error('Artifact filename is empty');
    const localPath = artifact.path || path.join(path.dirname(ARTIFACTS_JSON), filename);
    if (!fs.existsSync(localPath)) throw new Error(`Artifact file missing: ${localPath}`);

    const stat = fs.statSync(localPath);
    if (stat.size <= 0) throw new Error(`Artifact file is empty: ${localPath}`);

    const sha256 = artifact.sha256 || (await sha256File(localPath));
    const remotePath = `${slugDir}/${versionDir}/${filename}`;

    console.log(`Uploading [${artifact.format}] ${filename} (${(stat.size / (1024 * 1024)).toFixed(2)} MiB) -> ${remotePath}`);
    await uploadOne(localPath, remotePath, stat, sha256);

    const encodedPath = [slugDir, versionDir, filename].map(encodeURIComponent).join('/');
    const mirrorUrl = `${HUB}/datasets/${HF_DATASET}/resolve/${HF_REVISION}/${encodedPath}`;
    const verified = await verifyDirectUrl(mirrorUrl);
    if (!verified) {
      console.warn(`Direct URL not yet resolved (propagation lag): ${mirrorUrl}`);
    }

    uploaded.push({
      format: artifact.format,
      arch: artifact.arch || 'x86_64',
      filename,
      pkgrel: artifact.pkgrel ?? 1,
      size_bytes: stat.size,
      installed_size: artifact.installed_size ?? 0,
      build_date: artifact.build_date ?? 0,
      packager: artifact.packager || 'binaries.cc <maintainers@binaries.cc>',
      depends: Array.isArray(artifact.depends) ? artifact.depends : [],
      files: Array.isArray(artifact.files) ? artifact.files : [],
      sha256,
      pgp_sig_b64: artifact.pgp_sig_b64 ?? null,
      vk_doc: null,
      mirror_url: mirrorUrl,
    });
    console.log(`  uploaded -> ${mirrorUrl}`);
  }

  fs.mkdirSync(path.dirname(UPLOADED_JSON), { recursive: true });
  fs.writeFileSync(UPLOADED_JSON, `${JSON.stringify(uploaded, null, 2)}\n`, 'utf8');
  console.log(`Wrote ${uploaded.length} Hugging Face mirror URLs to ${UPLOADED_JSON}`);

  if (ERROR_FILE && fs.existsSync(ERROR_FILE)) {
    fs.unlinkSync(ERROR_FILE);
  }
}

main().catch((err) => {
  writeErrorFile(err.message);
  console.error('Hugging Face upload failed:', err.message);
  process.exit(1);
});
