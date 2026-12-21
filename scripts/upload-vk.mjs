#!/usr/bin/env node
/**
 * Pure vk.ru web-backend streaming multipart uploader for VK Docs (O(1) RAM).
 *
 * Protocol (web2 client):
 *   1. POST https://web.api.vk.ru/method/docs.getUploadServer?v=5.293&client_id=6287487&vk_platform=web2
 *   2. POST <upload_url> (pu.vk.ru/cXXXXXX/upload_doc.php) — single streaming multipart/form-data body
 *   3. POST https://web.api.vk.ru/method/docs.save (file, title, return_tags=1, folder_id=0)
 *
 * Reliability features derived from production GitHub Actions telemetry:
 *   - Uses VK_WEB_TOKEN when set, automatically falling back to permanent VK_TOKEN on code 5 expiry
 *   - Two-tier shard reputation:
 *       * deadShards (permanent for the job): no_file_no_tmp_dir, no_file, HTTP 404/405/500, ECONNREFUSED
 *       * cooldownShards (45s temporary cooldown): no_file_exists, not saved, HTTP 502/503/504, timeouts
 *     Prevents wasting retries on broken shards while keeping healthy big shards reusable after brief load.
 *   - Cooldown pause between large artifacts (>= 100 MiB) to avoid back-to-back no_file_exists
 *   - 75s socket idle timeout + adaptive hard attempt timeout (avoids 126-145s hangs on stuck shards)
 *   - Full cleanup of uploaded VK Docs from the current run if a later artifact fails
 *   - Writes concise sanitized failure reason to ERROR_FILE (if set) for webhook/D1 diagnostics
 *
 * Security: NEVER logs VK_TOKEN, VK_WEB_TOKEN, full upload_url, query params, or signed download URLs.
 */

import crypto from 'node:crypto';
import dns from 'node:dns';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import path from 'node:path';

dns.setDefaultResultOrder('ipv4first');

const VK_WEB_TOKEN = process.env.VK_WEB_TOKEN?.trim() || '';
const VK_TOKEN = process.env.VK_TOKEN?.trim() || '';
const VK_GROUP_ID = process.env.VK_GROUP_ID?.trim() || '';
const ARTIFACTS_JSON = process.env.ARTIFACTS_JSON || 'out/artifacts.json';
const UPLOADED_JSON = process.env.UPLOADED_JSON || 'out/uploaded.json';
const ERROR_FILE = process.env.ERROR_FILE?.trim() || '';

const API_HOST = 'web.api.vk.ru';
const API_VERSION = process.env.VK_API_VERSION?.trim() || '5.293';
const CLIENT_ID = '6287487';
const VK_PLATFORM = 'web2';
const DEFAULT_FOLDER_ID = '0';
const BROWSER_UA =
  'Mozilla/5.0 (X11; Linux x86_64; rv:162.0) Gecko/20100101 Firefox/162.0';

const MiB = 1024 * 1024;
const LARGE_ARTIFACT_BYTES = 100 * MiB;
const MAX_UPLOAD_ATTEMPTS = 14;
const MAX_SHARD_PICKS = 15;
const SHARD_PICK_DELAY_MS = 250;
const TRANSIENT_COOLDOWN_MS = 45_000;
const SOCKET_IDLE_TIMEOUT_MS = 75_000;
const LARGE_INTER_ARTIFACT_DELAY_MS = 15_000;
const SMALL_INTER_ARTIFACT_DELAY_MS = 1_500;
const RETRY_DELAYS_MS = [3_000, 4_000, 5_000, 6_000, 8_000, 10_000, 12_000, 15_000];
const ALLOWED_VK_FORMATS = new Set(['tarball', 'arch']);

const HARD_DEAD_REASONS = new Set([
  'no_file_no_tmp_dir',
  'no_file',
  'HTTP 404',
  'HTTP 405',
  'HTTP 500',
]);

// Fatal VK API error codes that retrying on another upload shard cannot resolve
const FATAL_VK_CODES = new Set([
  5,  // Authorization failed (after VK_WEB_TOKEN -> VK_TOKEN fallback)
  9,  // Flood control
  14, // Captcha needed
  15, // Access denied
]);

const MIME_BY_EXT = {
  zst: 'application/zstd',
  gz: 'application/gzip',
  xz: 'application/x-xz',
  tar: 'application/x-tar',
  zip: 'application/zip',
  deb: 'application/vnd.debian.binary-package',
  rpm: 'application/x-rpm',
  bin: 'application/octet-stream',
};

let activeToken = VK_WEB_TOKEN || VK_TOKEN;
let activeTokenLabel = VK_WEB_TOKEN ? 'VK_WEB_TOKEN' : 'VK_TOKEN';

if (!activeToken) {
  writeErrorFile('Neither VK_WEB_TOKEN nor VK_TOKEN secret is set');
  console.error('ERROR: Neither VK_WEB_TOKEN nor VK_TOKEN secret is set');
  process.exit(1);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function formatMiB(bytes) {
  return (bytes / MiB).toFixed(2);
}

function mimeFor(filename) {
  const ext = path.extname(filename).slice(1).toLowerCase();
  return MIME_BY_EXT[ext] || 'application/octet-stream';
}

function getShardId(uploadUrl) {
  try {
    const u = new URL(uploadUrl);
    return `${u.hostname}${u.pathname}`;
  } catch {
    return 'unknown-shard';
  }
}

function computeAttemptTimeoutMs(fileBytes) {
  // Worst-case healthy speed ~2.5 MiB/s + 60s server finalize margin, clamped [90s .. 10m]
  const estMs = Math.ceil((fileBytes / (2.5 * MiB)) * 1000) + 60_000;
  return Math.max(90_000, Math.min(estMs, 10 * 60 * 1000));
}

function writeErrorFile(message) {
  if (!ERROR_FILE) return;
  try {
    const clean = String(message || 'VK Docs upload failed')
      .replace(/https?:\/\/\S+/g, '<url>')
      .replace(/vk1\.a\.[A-Za-z0-9_.-]+/g, '<token>')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 240);
    fs.mkdirSync(path.dirname(ERROR_FILE), { recursive: true });
    fs.writeFileSync(ERROR_FILE, `${clean}\n`, 'utf8');
  } catch {
    // non-fatal diagnostic write
  }
}

async function rawVkApi(method, params, token) {
  const query = new URLSearchParams({
    v: API_VERSION,
    client_id: CLIENT_ID,
    vk_platform: VK_PLATFORM,
  }).toString();

  const body = new URLSearchParams();
  body.set('access_token', token);
  for (const [k, v] of Object.entries(params)) {
    if (v === undefined || v === null || v === '') continue;
    body.set(k, String(v));
  }

  const res = await fetch(`https://${API_HOST}/method/${method}?${query}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      'User-Agent': BROWSER_UA,
      Accept: 'application/json, text/plain, */*',
      Origin: 'https://vk.ru',
      Referer: 'https://vk.ru/',
    },
    body: body.toString(),
    signal: AbortSignal.timeout(30_000),
  });

  if (!res.ok) {
    throw new Error(`VK API ${method} returned HTTP ${res.status}`);
  }

  return res.json();
}

async function vkApi(method, params = {}) {
  let data = await rawVkApi(method, params, activeToken);

  if (
    data.error?.error_code === 5 &&
    activeTokenLabel === 'VK_WEB_TOKEN' &&
    VK_TOKEN &&
    VK_TOKEN !== VK_WEB_TOKEN
  ) {
    console.warn('VK_WEB_TOKEN rejected (code 5: expired/invalid) — falling back to permanent VK_TOKEN');
    activeToken = VK_TOKEN;
    activeTokenLabel = 'VK_TOKEN';
    data = await rawVkApi(method, params, activeToken);
  }

  if (data.error) {
    const err = new Error(`VK API ${method} error ${data.error.error_code}: ${data.error.error_msg}`);
    err.vkCode = data.error.error_code;
    throw err;
  }
  return data.response;
}

async function deleteVkDocQuietly(vkDoc) {
  const cleaned = String(vkDoc).replace(/^doc/i, '');
  const parts = cleaned.split('_');
  if (parts.length !== 2) return;
  try {
    await vkApi('docs.delete', { owner_id: parts[0], doc_id: parts[1] });
  } catch {
    // best-effort cleanup
  }
}

function recordShardFailure(shardId, reason, deadShards, cooldownShards) {
  if (!shardId || shardId === 'unknown-shard') return;

  const isHardDead =
    HARD_DEAD_REASONS.has(reason) ||
    reason.includes('ECONNREFUSED') ||
    reason.includes('ENOTFOUND');

  if (isHardDead) {
    deadShards.add(shardId);
    cooldownShards.delete(shardId);
    return;
  }

  cooldownShards.set(shardId, Date.now() + TRANSIENT_COOLDOWN_MS);
}

async function pickUploadServer(deadShards, cooldownShards) {
  const serverParams = VK_GROUP_ID ? { group_id: VK_GROUP_ID } : {};
  let bestCooldownCandidate = null;
  let lastPicked = null;
  let skippedDead = 0;
  let skippedCooldown = 0;

  for (let pick = 1; pick <= MAX_SHARD_PICKS; pick++) {
    const { upload_url: uploadUrl } = await vkApi('docs.getUploadServer', serverParams);
    if (!uploadUrl) {
      throw new Error('docs.getUploadServer did not return upload_url');
    }

    const shardId = getShardId(uploadUrl);
    const candidate = { uploadUrl, shardId };
    lastPicked = candidate;

    if (deadShards.has(shardId)) {
      skippedDead += 1;
      if (pick < MAX_SHARD_PICKS) await sleep(SHARD_PICK_DELAY_MS);
      continue;
    }

    const cooldownUntil = cooldownShards.get(shardId) ?? 0;
    const now = Date.now();
    if (cooldownUntil > now) {
      skippedCooldown += 1;
      if (!bestCooldownCandidate || cooldownUntil < bestCooldownCandidate.cooldownUntil) {
        bestCooldownCandidate = { ...candidate, cooldownUntil };
      }
      if (pick < MAX_SHARD_PICKS) await sleep(SHARD_PICK_DELAY_MS);
      continue;
    }

    cooldownShards.delete(shardId);
    if (skippedDead > 0 || skippedCooldown > 0) {
      console.log(
        `  Selected shard ${shardId} (skipped ${skippedDead} dead, ${skippedCooldown} cooling)`
      );
    }
    return candidate;
  }

  if (bestCooldownCandidate) {
    const waitMs = Math.min(Math.max(bestCooldownCandidate.cooldownUntil - Date.now(), 0), 10_000);
    console.log(
      `  Reusing least-recently-failed healthy shard ${bestCooldownCandidate.shardId} ` +
        `(skipped ${skippedDead} dead, ${skippedCooldown} cooling)`
    );
    if (waitMs > 0) await sleep(waitMs);
    cooldownShards.delete(bestCooldownCandidate.shardId);
    return {
      uploadUrl: bestCooldownCandidate.uploadUrl,
      shardId: bestCooldownCandidate.shardId,
    };
  }

  // Only reset deadShards if every single pick in the pool was marked dead
  console.warn(`  All ${MAX_SHARD_PICKS} shard picks hit deadShards — resetting dead list`);
  deadShards.clear();
  return lastPicked;
}

function streamMultipartUpload(uploadUrl, filePath, filename, fileBytes, attemptTimeoutMs) {
  return new Promise((resolve, reject) => {
    const startMs = Date.now();
    const boundary = `----vkformboundary${crypto.randomBytes(16).toString('hex')}`;
    const safeName = filename.replace(/["\r\n]/g, '_');
    const mime = mimeFor(safeName);

    const head = Buffer.from(
      `--${boundary}\r\n` +
        `Content-Disposition: form-data; name="file"; filename="${safeName}"\r\n` +
        `Content-Type: ${mime}\r\n\r\n`,
      'utf8'
    );
    const tail = Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8');
    const contentLength = head.length + fileBytes + tail.length;

    const url = new URL(uploadUrl);
    const transport = url.protocol === 'http:' ? http : https;

    let settled = false;
    let stream = null;

    const cleanup = () => {
      clearTimeout(hardTimer);
      if (stream) {
        stream.unpipe(req);
        if (!stream.destroyed) stream.destroy();
      }
    };

    const finishResolve = (result) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(result);
    };

    const finishReject = (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };

    const req = transport.request(
      {
        protocol: url.protocol,
        hostname: url.hostname,
        port: url.port || (url.protocol === 'http:' ? 80 : 443),
        path: `${url.pathname}${url.search}`,
        method: 'POST',
        family: 4,
        headers: {
          'Content-Type': `multipart/form-data; boundary=${boundary}`,
          'Content-Length': String(contentLength),
          'User-Agent': BROWSER_UA,
          Accept: '*/*',
          Origin: 'https://vk.ru',
          Referer: 'https://vk.ru/',
          Connection: 'keep-alive',
        },
        timeout: Math.min(attemptTimeoutMs, SOCKET_IDLE_TIMEOUT_MS),
      },
      (res) => {
        const status = res.statusCode ?? 0;
        if (status >= 400 && stream) {
          stream.unpipe(req);
          if (!stream.destroyed) stream.destroy();
        }

        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('error', (err) => finishReject(err));
        res.on('end', () => {
          const elapsedSec = Math.max((Date.now() - startMs) / 1000, 0.001);
          const speedMiBs = fileBytes / MiB / elapsedSec;
          const text = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try {
            json = JSON.parse(text);
          } catch {
            // Non-JSON proxy error (404 / 405 / 500 / 504 HTML)
          }
          finishResolve({
            status,
            json,
            elapsedSec: Number(elapsedSec.toFixed(2)),
            speedMiBs: Number(speedMiBs.toFixed(2)),
          });
        });
      }
    );

    const hardTimer = setTimeout(() => {
      req.destroy(new Error(`Attempt exceeded ${Math.round(attemptTimeoutMs / 1000)}s hard timeout`));
    }, attemptTimeoutMs);

    req.on('error', (err) => finishReject(err));
    req.on('timeout', () => req.destroy(new Error(`Upload socket idle timeout (${SOCKET_IDLE_TIMEOUT_MS / 1000}s)`)));

    req.write(head);
    stream = fs.createReadStream(filePath, { highWaterMark: 1 << 20 });
    stream.on('error', (err) => req.destroy(err));
    stream.on('end', () => {
      if (!settled && !req.destroyed) {
        req.end(tail);
      }
    });
    stream.pipe(req, { end: false });
  });
}

async function uploadArtifact(artifact, deadShards, cooldownShards, allUploadedDocs) {
  if (!ALLOWED_VK_FORMATS.has(artifact.format)) {
    throw new Error(`Unsupported VK Docs format "${artifact.format}" (expected tarball or arch)`);
  }
  if (!fs.existsSync(artifact.path)) {
    throw new Error(`Artifact file missing: ${artifact.path}`);
  }

  const stat = fs.statSync(artifact.path);
  const totalBytes = stat.size;
  if (totalBytes <= 0) {
    throw new Error(`Artifact file is empty: ${artifact.path}`);
  }

  const attemptTimeoutMs = computeAttemptTimeoutMs(totalBytes);
  const label = `[${artifact.format}] ${artifact.filename}`;
  console.log(
    `Uploading ${label} (${formatMiB(totalBytes)} MiB via ${API_HOST} / ${activeTokenLabel})...`
  );

  let lastError = null;
  let wrongArchCount = 0;

  for (let attempt = 1; attempt <= MAX_UPLOAD_ATTEMPTS; attempt++) {
    let shardId = 'unknown-shard';
    try {
      const picked = await pickUploadServer(deadShards, cooldownShards);
      shardId = picked.shardId;

      const up = await streamMultipartUpload(
        picked.uploadUrl,
        artifact.path,
        artifact.filename,
        totalBytes,
        attemptTimeoutMs
      );

      if (up.status === 200 && up.json?.file) {
        const saveParams = {
          file: up.json.file,
          title: artifact.filename,
          return_tags: 1,
          folder_id: DEFAULT_FOLDER_ID,
        };
        if (VK_GROUP_ID) saveParams.group_id = VK_GROUP_ID;

        const saved = await vkApi('docs.save', saveParams);
        const doc = saved?.doc || saved?.[0] || saved;
        if (!doc?.owner_id || !doc?.id) {
          throw new Error('docs.save response missing owner_id / id');
        }
        if (typeof doc.size === 'number' && doc.size !== totalBytes) {
          await deleteVkDocQuietly(`doc${doc.owner_id}_${doc.id}`);
          throw new Error(`VK saved size mismatch (expected ${totalBytes}, got ${doc.size})`);
        }

        const vkDoc = `doc${doc.owner_id}_${doc.id}`;
        allUploadedDocs.push(vkDoc);
        console.log(
          `Uploaded ${label} -> ${vkDoc} via ${shardId} ` +
            `(${formatMiB(totalBytes)} MiB, ${up.elapsedSec}s, ${up.speedMiBs} MiB/s, sha256=${artifact.sha256})`
        );

        return {
          format: artifact.format,
          arch: artifact.arch || 'x86_64',
          filename: artifact.filename,
          pkgrel: artifact.pkgrel ?? 1,
          size_bytes: totalBytes,
          installed_size: artifact.installed_size ?? 0,
          build_date: artifact.build_date ?? 0,
          packager: artifact.packager || 'binaries.cc <maintainers@binaries.cc>',
          depends: Array.isArray(artifact.depends) ? artifact.depends : [],
          files: Array.isArray(artifact.files) ? artifact.files : [],
          sha256: artifact.sha256,
          pgp_sig_b64: artifact.pgp_sig_b64 ?? null,
          vk_doc: vkDoc,
        };
      }

      const reason = up.json?.error || up.json?.error_descr || `HTTP ${up.status}`;
      recordShardFailure(shardId, reason, deadShards, cooldownShards);
      lastError = new Error(`VK shard rejected ${artifact.filename} (${reason})`);
      console.warn(
        `  Attempt ${attempt}/${MAX_UPLOAD_ATTEMPTS} failed for ${label} ` +
          `(${shardId}, ${up.elapsedSec}s): ${reason}`
      );

      if (reason === 'wrong_arch_file') {
        wrongArchCount += 1;
        if (wrongArchCount >= 3) {
          throw new Error(
            `VK Docs rejected ${artifact.filename} with wrong_arch_file on ${wrongArchCount} shards`
          );
        }
      }
    } catch (err) {
      if (FATAL_VK_CODES.has(err?.vkCode)) {
        throw err;
      }
      recordShardFailure(shardId, err.message || 'error', deadShards, cooldownShards);
      lastError = err;
      console.warn(
        `  Attempt ${attempt}/${MAX_UPLOAD_ATTEMPTS} error for ${label} (${shardId}): ${err.message}`
      );
      if (err.message.includes('wrong_arch_file on')) {
        throw err;
      }
    }

    if (attempt < MAX_UPLOAD_ATTEMPTS) {
      const delay = RETRY_DELAYS_MS[attempt - 1] ?? 15_000;
      await sleep(delay);
    }
  }

  throw lastError || new Error(`Failed to upload ${label} to VK Docs`);
}

async function main() {
  const artifacts = JSON.parse(fs.readFileSync(ARTIFACTS_JSON, 'utf8'));
  if (!Array.isArray(artifacts) || artifacts.length === 0) {
    throw new Error(`No artifacts found in ${ARTIFACTS_JSON}`);
  }

  console.log(`VK uploader initialized (backend=${API_HOST}, v=${API_VERSION}, token=${activeTokenLabel})`);

  const deadShards = new Set();
  const cooldownShards = new Map();
  const allUploadedDocs = [];
  const uploaded = [];

  try {
    for (let idx = 0; idx < artifacts.length; idx++) {
      if (!ALLOWED_VK_FORMATS.has(artifacts[idx].format)) {
        console.log(`Skipping [${artifacts[idx].format}] ${artifacts[idx].filename}: VK Docs fallback supports only tarball/arch`);
        continue;
      }
      if (uploaded.length > 0) {
        const prevBytes = uploaded[uploaded.length - 1]?.size_bytes ?? 0;
        const pauseMs =
          prevBytes >= LARGE_ARTIFACT_BYTES
            ? LARGE_INTER_ARTIFACT_DELAY_MS
            : SMALL_INTER_ARTIFACT_DELAY_MS;
        console.log(`Waiting ${(pauseMs / 1000).toFixed(1)}s before next artifact...`);
        await sleep(pauseMs);
      }
      uploaded.push(await uploadArtifact(artifacts[idx], deadShards, cooldownShards, allUploadedDocs));
    }
  } catch (err) {
    if (allUploadedDocs.length > 0) {
      console.warn(`Cleaning up ${allUploadedDocs.length} uploaded VK Docs after failure...`);
      for (const docId of allUploadedDocs) {
        await deleteVkDocQuietly(docId);
      }
    }
    throw err;
  }

  if (uploaded.length === 0) {
    throw new Error('No VK-Docs-supported artifacts to upload (only tarball/arch are supported)');
  }
  fs.mkdirSync(path.dirname(UPLOADED_JSON), { recursive: true });
  fs.writeFileSync(UPLOADED_JSON, `${JSON.stringify(uploaded, null, 2)}\n`, 'utf8');
  console.log(`Wrote ${uploaded.length} VK Docs references to ${UPLOADED_JSON}`);
}

main().catch((err) => {
  writeErrorFile(err.message);
  console.error('Upload failed:', err.message);
  process.exit(1);
});
