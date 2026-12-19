#!/usr/bin/env node
/**
 * Streaming multipart uploader for VK Docs API (O(1) RAM via fs.createReadStream).
 *
 * Uses the modern vk.ru web backend (`web.api.vk.ru`, v=5.293, client_id=6287487,
 * vk_platform=web2 -> `pu.vk.ru/.../upload_doc.php`) with automatic fallback from
 * short-lived `VK_WEB_TOKEN` to long-lived `VK_TOKEN` on auth expiry (code 5).
 *
 * Hybrid upload strategy (Zero-VPS, 100% VK Docs):
 *   1. Files <= 140 MiB -> uploaded directly as a single VK Doc (`doc<owner>_<id>`),
 *      served via direct 302 redirect.
 *   2. Files >  140 MiB (up to 1.8 GiB) -> first tries up to 2 fast whole-file uploads
 *      via `web.api.vk.ru` (`pu.vk.ru/upload_doc.php`) so lucky healthy shards yield a
 *      single direct-302 VK Doc; if shards reject/timeout, seamlessly falls back to
 *      96 MiB streaming chunks (up to 160 MiB for >2.1 GiB files, staying <= 22 chunks
 *      within Cloudflare Free's 50-subrequest budget) saved as
 *      `chunks:<chunkBytes>:<doc1>,<doc2>,...` and concatenated on the fly by binaries.cc.
 *
 * Hardening:
 *   - Browser-matched multipart headers (Origin/Referer vk.ru, exact MIME by extension,
 *     no Expect: 100-continue, 1 MiB read buffer, IPv4-first + family: 4)
 *   - Adaptive per-attempt timeouts (avoids 126s hangs on dead 504/404 shards)
 *   - Bad-shard blacklist across attempts + gentle inter-chunk pacing against anti-flood
 *   - Cleans up ALL partial docs across artifacts on fatal failure
 *
 * Security: NEVER logs VK_TOKEN, VK_WEB_TOKEN, full upload_url, query params, or signed URLs.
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

const API_HOST = 'web.api.vk.ru';
const API_VERSION = process.env.VK_API_VERSION?.trim() || '5.293';
const CLIENT_ID = '6287487';
const VK_PLATFORM = 'web2';
const DEFAULT_FOLDER_ID = '0';
const BROWSER_UA =
  'Mozilla/5.0 (X11; Linux x86_64; rv:162.0) Gecko/20100101 Firefox/162.0';

const MiB = 1024 * 1024;
const SINGLE_DOC_MAX_BYTES = parsePositiveIntEnv('VK_SINGLE_MAX_BYTES', 140 * MiB);
const WHOLE_FILE_TRY_MAX_BYTES = parsePositiveIntEnv('VK_WHOLE_TRY_MAX_BYTES', 1800 * MiB);
const WHOLE_FILE_ATTEMPTS = parseNonNegativeIntEnv('VK_WHOLE_FILE_ATTEMPTS', 2);
const DEFAULT_CHUNK_BYTES = parsePositiveIntEnv('VK_CHUNK_BYTES', 96 * MiB);
const MAX_CHUNK_BYTES = 160 * MiB;
const MAX_CHUNKS_FOR_CF_FREE = 22; // 22 * 2 redirect subrequests + docs.getById <= 50

const MAX_UPLOAD_ATTEMPTS = 14;
const MAX_SHARD_PICKS = 6;
const INTER_CHUNK_DELAY_MS = 2_500;
const RETRY_DELAYS_MS = [1_500, 2_000, 3_000, 4_000, 5_000, 6_000, 8_000, 10_000, 12_000];
const ALLOWED_VK_FORMATS = new Set(['tarball', 'arch']);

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
  console.error('ERROR: Neither VK_WEB_TOKEN nor VK_TOKEN secret is set');
  process.exit(1);
}

function parsePositiveIntEnv(name, fallback) {
  const raw = process.env[name]?.trim();
  if (!raw) return fallback;
  const n = Number(raw);
  return Number.isInteger(n) && n >= 1024 ? n : fallback;
}

function parseNonNegativeIntEnv(name, fallback) {
  const raw = process.env[name]?.trim();
  if (raw === undefined || raw === '') return fallback;
  const n = Number(raw);
  return Number.isInteger(n) && n >= 0 ? n : fallback;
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

function computeAttemptTimeoutMs(sliceBytes) {
  // Assume worst-case healthy speed ~2.5 MiB/s + 45s server finalize margin, capped [75s .. 8m]
  const estMs = Math.ceil((sliceBytes / (2.5 * MiB)) * 1000) + 45_000;
  return Math.max(75_000, Math.min(estMs, 8 * 60 * 1000));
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
  });

  if (!res.ok) {
    throw new Error(`VK API ${method} returned HTTP ${res.status}`);
  }

  return res.json();
}

async function vkApi(method, params = {}) {
  let data = await rawVkApi(method, params, activeToken);

  // If short-lived VK_WEB_TOKEN expired (code 5), seamlessly fall back to long-lived VK_TOKEN
  if (data.error?.error_code === 5 && activeTokenLabel === 'VK_WEB_TOKEN' && VK_TOKEN && VK_TOKEN !== VK_WEB_TOKEN) {
    console.warn('VK_WEB_TOKEN rejected (code 5: expired/invalid) — falling back to permanent VK_TOKEN');
    activeToken = VK_TOKEN;
    activeTokenLabel = 'VK_TOKEN';
    data = await rawVkApi(method, params, activeToken);
  }

  if (data.error) {
    throw new Error(`VK API ${method} error ${data.error.error_code}: ${data.error.error_msg}`);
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

async function requestUploadServer(attempt, allowMessagesEndpoint) {
  if (VK_GROUP_ID) {
    return vkApi('docs.getUploadServer', { group_id: VK_GROUP_ID });
  }
  // For large whole-file tries (> 180 MiB), NEVER hit upload.php (kittenx returns 413 > ~200 MiB)
  if (!allowMessagesEndpoint) {
    return vkApi('docs.getUploadServer');
  }
  // For <= 160 MiB slices, prefer web2 docs.getUploadServer (pu.vk.ru/upload_doc.php) and alternate with upload.php
  if (attempt % 2 === 1) {
    return vkApi('docs.getUploadServer');
  }
  try {
    return await vkApi('docs.getMessagesUploadServer', { type: 'doc' });
  } catch {
    return vkApi('docs.getUploadServer');
  }
}

async function pickUploadServer(badShards, attempt, allowMessagesEndpoint) {
  let fallback = null;

  for (let pick = 1; pick <= MAX_SHARD_PICKS; pick++) {
    const { upload_url: uploadUrl } = await requestUploadServer(attempt, allowMessagesEndpoint);
    if (!uploadUrl) {
      throw new Error('VK upload server API did not return upload_url');
    }
    const shardId = getShardId(uploadUrl);
    fallback = { uploadUrl, shardId };

    if (!badShards.has(shardId)) {
      return fallback;
    }

    if (pick < MAX_SHARD_PICKS) {
      console.log(`  Skipping previously failed shard ${shardId} (pick ${pick}/${MAX_SHARD_PICKS})`);
      await sleep(300);
    }
  }

  badShards.clear();
  return fallback;
}

function streamMultipartSliceUpload(uploadUrl, filePath, filename, start, end, attemptTimeoutMs) {
  return new Promise((resolve, reject) => {
    const startMs = Date.now();
    const sliceLength = end - start + 1;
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
    const contentLength = head.length + sliceLength + tail.length;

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
        timeout: Math.min(attemptTimeoutMs, sliceLength > SINGLE_DOC_MAX_BYTES ? 90_000 : 60_000),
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
          const speedMiBs = sliceLength / MiB / elapsedSec;
          const text = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try {
            json = JSON.parse(text);
          } catch {
            // Non-JSON proxy error (e.g. 404 / 405 / 413 / 504 HTML)
          }
          finishResolve({
            status,
            json,
            rawSnippet: text.slice(0, 120),
            elapsedSec: Number(elapsedSec.toFixed(2)),
            speedMiBs: Number(speedMiBs.toFixed(2)),
          });
        });
      }
    );

    const hardTimer = setTimeout(() => {
      req.destroy(new Error(`Attempt exceeded ${Math.round(attemptTimeoutMs / 1000)}s timeout`));
    }, attemptTimeoutMs);

    req.on('error', (err) => finishReject(err));
    req.on('timeout', () => req.destroy(new Error('Upload socket idle timeout')));

    req.write(head);
    stream = fs.createReadStream(filePath, { start, end, highWaterMark: 1 << 20 });
    stream.on('error', (err) => req.destroy(err));
    stream.on('end', () => {
      if (!settled && !req.destroyed) {
        req.end(tail);
      }
    });
    stream.pipe(req, { end: false });
  });
}

async function uploadSliceWithRetries({
  filePath,
  uploadName,
  start,
  end,
  label,
  badShards,
  maxAttempts = MAX_UPLOAD_ATTEMPTS,
  allowMessagesEndpoint = true,
}) {
  const sliceLength = end - start + 1;
  const attemptTimeoutMs = computeAttemptTimeoutMs(sliceLength);
  let lastError = null;
  let wrongArchCount = 0;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    let shardId = 'unknown-shard';
    try {
      const picked = await pickUploadServer(badShards, attempt, allowMessagesEndpoint);
      shardId = picked.shardId;

      const up = await streamMultipartSliceUpload(
        picked.uploadUrl,
        filePath,
        uploadName,
        start,
        end,
        attemptTimeoutMs
      );
      if (up.status === 200 && up.json?.file) {
        const saveParams = {
          file: up.json.file,
          title: uploadName,
          return_tags: 1,
          folder_id: DEFAULT_FOLDER_ID,
        };
        if (VK_GROUP_ID) saveParams.group_id = VK_GROUP_ID;

        const saved = await vkApi('docs.save', saveParams);
        const doc = saved?.doc || saved?.[0] || saved;
        if (!doc?.owner_id || !doc?.id) {
          throw new Error('docs.save response missing owner_id / id');
        }
        if (typeof doc.size === 'number' && doc.size !== sliceLength) {
          await deleteVkDocQuietly(`doc${doc.owner_id}_${doc.id}`);
          throw new Error(`VK saved size mismatch (expected ${sliceLength}, got ${doc.size})`);
        }

        const vkDoc = `doc${doc.owner_id}_${doc.id}`;
        console.log(
          `  Uploaded ${label} (${uploadName}) -> ${vkDoc} via ${shardId} ` +
            `(${formatMiB(sliceLength)} MiB, ${up.elapsedSec}s, ${up.speedMiBs} MiB/s)`
        );
        return vkDoc;
      }

      const reason = up.json?.error || up.json?.error_descr || `HTTP ${up.status}`;
      badShards.add(shardId);
      lastError = new Error(`Shard upload rejected (${reason})`);
      console.warn(
        `  Attempt ${attempt}/${maxAttempts} failed for ${label} ` +
          `(${shardId}, ${up.elapsedSec}s): ${reason}`
      );

      if (reason === 'wrong_arch_file') {
        wrongArchCount += 1;
        if (wrongArchCount >= 3) {
          throw new Error(
            `VK Docs rejected ${uploadName} with wrong_arch_file on ${wrongArchCount} distinct shards`
          );
        }
      }
    } catch (err) {
      if (shardId !== 'unknown-shard') {
        badShards.add(shardId);
      }
      lastError = err;
      console.warn(
        `  Attempt ${attempt}/${maxAttempts} error for ${label} (${shardId}): ${err.message}`
      );
      if (err.message.includes('wrong_arch_file on')) {
        throw err;
      }
    }

    if (attempt < maxAttempts) {
      const delay = RETRY_DELAYS_MS[attempt - 1] ?? 12_000;
      await sleep(delay);
    }
  }

  throw lastError || new Error(`Failed to upload ${label} to VK Docs`);
}

function chooseChunkSize(totalBytes) {
  let chunkSize = DEFAULT_CHUNK_BYTES;
  if (Math.ceil(totalBytes / chunkSize) > MAX_CHUNKS_FOR_CF_FREE) {
    const needed = Math.ceil(totalBytes / MAX_CHUNKS_FOR_CF_FREE);
    chunkSize = Math.ceil(needed / MiB) * MiB;
    if (chunkSize > MAX_CHUNK_BYTES) {
      throw new Error(
        `File size ${formatMiB(totalBytes)} MiB exceeds chunked VK Docs capacity ` +
          `(max ~${formatMiB(MAX_CHUNK_BYTES * MAX_CHUNKS_FOR_CF_FREE)} MiB across ${MAX_CHUNKS_FOR_CF_FREE} chunks)`
      );
    }
  }
  return chunkSize;
}

async function uploadArtifact(artifact, badShards, allUploadedDocs) {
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

  let vkDocRef = null;

  if (totalBytes <= SINGLE_DOC_MAX_BYTES) {
    console.log(
      `Uploading [${artifact.format}] ${artifact.filename} (${formatMiB(totalBytes)} MiB, single VK Doc via ${activeTokenLabel})...`
    );
    vkDocRef = await uploadSliceWithRetries({
      filePath: artifact.path,
      uploadName: artifact.filename,
      start: 0,
      end: totalBytes - 1,
      label: `[${artifact.format}] ${artifact.filename}`,
      badShards,
      maxAttempts: MAX_UPLOAD_ATTEMPTS,
      allowMessagesEndpoint: true,
    });
    allUploadedDocs.push(vkDocRef);
    console.log(
      `Completed [${artifact.format}] ${artifact.filename} -> ${vkDocRef} ` +
        `(${totalBytes} bytes, sha256=${artifact.sha256})`
    );
  } else {
    // Try whole-file upload first via web.api.vk.ru -> pu.vk.ru/upload_doc.php for direct-302 delivery
    if (WHOLE_FILE_ATTEMPTS > 0 && totalBytes <= WHOLE_FILE_TRY_MAX_BYTES) {
      console.log(
        `Trying whole-file upload for [${artifact.format}] ${artifact.filename} ` +
          `(${formatMiB(totalBytes)} MiB, up to ${WHOLE_FILE_ATTEMPTS} attempts via ${API_HOST} / ${activeTokenLabel})...`
      );
      try {
        vkDocRef = await uploadSliceWithRetries({
          filePath: artifact.path,
          uploadName: artifact.filename,
          start: 0,
          end: totalBytes - 1,
          label: `[${artifact.format}] whole ${artifact.filename}`,
          badShards,
          maxAttempts: WHOLE_FILE_ATTEMPTS,
          allowMessagesEndpoint: false,
        });
        allUploadedDocs.push(vkDocRef);
        console.log(
          `Completed [${artifact.format}] ${artifact.filename} (whole file!) -> ${vkDocRef} ` +
            `(${totalBytes} bytes, sha256=${artifact.sha256})`
        );
      } catch (err) {
        console.warn(
          `Whole-file upload did not succeed for ${artifact.filename} (${err.message}); ` +
            `switching to chunked VK Docs mode...`
        );
      }
    }

    if (!vkDocRef) {
      const chunkSize = chooseChunkSize(totalBytes);
      const totalChunks = Math.ceil(totalBytes / chunkSize);
      console.log(
        `Uploading [${artifact.format}] ${artifact.filename} (${formatMiB(totalBytes)} MiB) ` +
          `in ${totalChunks} VK Docs chunks of ${formatMiB(chunkSize)} MiB...`
      );

      const uploadedChunkDocs = [];
      for (let i = 0; i < totalChunks; i++) {
        if (i > 0) await sleep(INTER_CHUNK_DELAY_MS);
        const start = i * chunkSize;
        const end = Math.min(totalBytes - 1, start + chunkSize - 1);
        const partTag = `p${String(i + 1).padStart(2, '0')}of${String(totalChunks).padStart(2, '0')}`;
        const chunkUploadName = `${artifact.filename}.${partTag}.zst`;
        const docId = await uploadSliceWithRetries({
          filePath: artifact.path,
          uploadName: chunkUploadName,
          start,
          end,
          label: `[${artifact.format}] chunk ${i + 1}/${totalChunks}`,
          badShards,
          maxAttempts: MAX_UPLOAD_ATTEMPTS,
          allowMessagesEndpoint: true,
        });
        uploadedChunkDocs.push(docId);
        allUploadedDocs.push(docId);
      }

      vkDocRef = `chunks:${chunkSize}:${uploadedChunkDocs.join(',')}`;
      console.log(
        `Completed [${artifact.format}] ${artifact.filename} -> ${totalChunks} chunks ` +
          `(chunk=${chunkSize} B, total=${totalBytes} B, sha256=${artifact.sha256})`
      );
    }
  }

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
    vk_doc: vkDocRef,
  };
}

async function main() {
  const artifacts = JSON.parse(fs.readFileSync(ARTIFACTS_JSON, 'utf8'));
  if (!Array.isArray(artifacts) || artifacts.length === 0) {
    throw new Error(`No artifacts found in ${ARTIFACTS_JSON}`);
  }

  console.log(`VK uploader initialized (backend=${API_HOST}, v=${API_VERSION}, token=${activeTokenLabel})`);

  const badShards = new Set();
  const allUploadedDocs = [];
  const uploaded = [];

  try {
    for (let idx = 0; idx < artifacts.length; idx++) {
      if (idx > 0) await sleep(INTER_CHUNK_DELAY_MS);
      uploaded.push(await uploadArtifact(artifacts[idx], badShards, allUploadedDocs));
    }
  } catch (err) {
    if (allUploadedDocs.length > 0) {
      console.warn(`Cleaning up ${allUploadedDocs.length} uploaded VK Docs after job failure...`);
      for (const docId of allUploadedDocs) {
        await deleteVkDocQuietly(docId);
      }
    }
    throw err;
  }

  fs.mkdirSync(path.dirname(UPLOADED_JSON), { recursive: true });
  fs.writeFileSync(UPLOADED_JSON, `${JSON.stringify(uploaded, null, 2)}\n`, 'utf8');
  console.log(`Wrote ${uploaded.length} VK Docs references to ${UPLOADED_JSON}`);
}

main().catch((err) => {
  console.error('Upload failed:', err.message);
  process.exit(1);
});
