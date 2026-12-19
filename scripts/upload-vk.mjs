#!/usr/bin/env node
/**
 * Streaming multipart uploader for VK Docs API (O(1) RAM via fs.createReadStream).
 *
 * Uploads native Linux zstd artifacts:
 *   - tarball (.tar.zst)
 *   - arch    (.pkg.tar.zst)
 *
 * Large-file chunking (Zero-VPS, 100% VK Docs):
 *   - Files <= 140 MiB -> uploaded as a single VK Doc (`doc<owner>_<id>`), served via 302 redirect.
 *   - Files >  140 MiB -> streamed directly in 128 MiB slices (up to 160 MiB for >2.75 GiB files,
 *     staying within Cloudflare Free's 50-subrequest budget up to ~3.4 GiB) with zero extra disk
 *     usage, saved as `chunks:<chunkBytes>:<doc1>,<doc2>,...` and seamlessly concatenated on the
 *     fly by binaries.cc Cloudflare Pages Functions with full HTTP Range support.
 *
 * Hardening:
 *   - IPv4-first DNS + explicit family: 4 on upload sockets
 *   - Uses modern `docs.getMessagesUploadServer` (upload.php?act=add_doc_new) for user tokens
 *     with automatic fallback to `docs.getUploadServer` (upload_doc.php)
 *   - Expect: 100-continue with 1s fallback (aborts immediately on 405/413/500 shards)
 *   - Tracks flaky/dead shards across retries and cleans up partial chunks on hard failure
 *
 * Security: NEVER logs VK_TOKEN, full upload_url, query params, or signed VK download URLs.
 */

import crypto from 'node:crypto';
import dns from 'node:dns';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import path from 'node:path';

dns.setDefaultResultOrder('ipv4first');

const VK_TOKEN = process.env.VK_TOKEN?.trim() || '';
const VK_GROUP_ID = process.env.VK_GROUP_ID?.trim() || '';
const VK_API_VERSION = process.env.VK_API_VERSION?.trim() || '5.199';
const ARTIFACTS_JSON = process.env.ARTIFACTS_JSON || 'out/artifacts.json';
const UPLOADED_JSON = process.env.UPLOADED_JSON || 'out/uploaded.json';

const MiB = 1024 * 1024;
const SINGLE_DOC_MAX_BYTES = parsePositiveIntEnv('VK_SINGLE_MAX_BYTES', 140 * MiB);
const DEFAULT_CHUNK_BYTES = parsePositiveIntEnv('VK_CHUNK_BYTES', 128 * MiB);
const MAX_CHUNK_BYTES = 160 * MiB;
const MAX_CHUNKS_FOR_CF_FREE = 22; // 22 * 2 redirect subrequests + docs.getById <= 50

const MAX_UPLOAD_ATTEMPTS = 12;
const MAX_SHARD_PICKS = 6;
const RETRY_DELAYS_MS = [1_500, 2_000, 3_000, 4_000, 5_000, 6_000, 8_000, 10_000, 12_000, 12_000, 15_000];
const SOCKET_IDLE_TIMEOUT_MS = 5 * 60 * 1000;
const UPLOAD_TIMEOUT_MS = 20 * 60 * 1000;
const ALLOWED_VK_FORMATS = new Set(['tarball', 'arch']);

if (!VK_TOKEN) {
  console.error('ERROR: VK_TOKEN secret is not set');
  process.exit(1);
}

function parsePositiveIntEnv(name, fallback) {
  const raw = process.env[name]?.trim();
  if (!raw) return fallback;
  const n = Number(raw);
  return Number.isInteger(n) && n >= 1024 ? n : fallback;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function formatMiB(bytes) {
  return (bytes / MiB).toFixed(2);
}

function getShardId(uploadUrl) {
  try {
    const u = new URL(uploadUrl);
    return `${u.hostname}${u.pathname}`;
  } catch {
    return 'unknown-shard';
  }
}

async function vkApi(method, params = {}) {
  const body = new URLSearchParams({
    ...params,
    access_token: VK_TOKEN,
    v: VK_API_VERSION,
  });

  const res = await fetch(`https://api.vk.com/method/${method}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: body.toString(),
  });

  if (!res.ok) {
    throw new Error(`VK API ${method} returned HTTP ${res.status}`);
  }

  const data = await res.json();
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

async function requestUploadServer(attempt) {
  if (VK_GROUP_ID) {
    return vkApi('docs.getUploadServer', { group_id: VK_GROUP_ID });
  }
  // Prefer modern upload.php (act=add_doc_new) first; alternate with legacy upload_doc.php on retries
  const useMessagesServer = attempt <= 3 || attempt % 2 === 1;
  if (useMessagesServer) {
    try {
      return await vkApi('docs.getMessagesUploadServer', { type: 'doc' });
    } catch {
      return vkApi('docs.getUploadServer');
    }
  }
  return vkApi('docs.getUploadServer');
}

async function pickUploadServer(badShards, attempt) {
  let fallback = null;

  for (let pick = 1; pick <= MAX_SHARD_PICKS; pick++) {
    const { upload_url: uploadUrl } = await requestUploadServer(attempt);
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

function streamMultipartSliceUpload(uploadUrl, filePath, filename, start, end) {
  return new Promise((resolve, reject) => {
    const startMs = Date.now();
    const sliceLength = end - start + 1;
    const boundary = `----BinariesCCBuilder${crypto.randomBytes(12).toString('hex')}`;
    const safeName = filename.replace(/["\r\n]/g, '_');

    const head = Buffer.from(
      `--${boundary}\r\n` +
        `Content-Disposition: form-data; name="file"; filename="${safeName}"\r\n` +
        `Content-Type: application/octet-stream\r\n\r\n`,
      'utf8'
    );
    const tail = Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8');
    const contentLength = head.length + sliceLength + tail.length;

    const url = new URL(uploadUrl);
    const transport = url.protocol === 'http:' ? http : https;

    let settled = false;
    let bodyStarted = false;
    let stream = null;
    let continueTimer = null;

    const cleanup = () => {
      if (continueTimer) {
        clearTimeout(continueTimer);
        continueTimer = null;
      }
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
          Expect: '100-continue',
          Accept: 'application/json',
          Connection: 'close',
          'User-Agent': 'binariescc-builder/1.2',
        },
        timeout: SOCKET_IDLE_TIMEOUT_MS,
      },
      (res) => {
        const status = res.statusCode ?? 0;
        if (status >= 400 && stream) {
          stream.unpipe(req);
          if (!stream.destroyed) stream.destroy();
        }
        if (continueTimer) {
          clearTimeout(continueTimer);
          continueTimer = null;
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
            // Non-JSON proxy error (e.g. 405 / 413 / 504 HTML)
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
      req.destroy(new Error(`Upload exceeded ${Math.round(UPLOAD_TIMEOUT_MS / 60000)}m hard timeout`));
    }, UPLOAD_TIMEOUT_MS);

    req.on('error', (err) => finishReject(err));
    req.on('timeout', () => req.destroy(new Error('Upload socket idle timeout')));

    const startBody = () => {
      if (bodyStarted || settled || req.destroyed) return;
      bodyStarted = true;
      if (continueTimer) {
        clearTimeout(continueTimer);
        continueTimer = null;
      }

      req.write(head);
      stream = fs.createReadStream(filePath, { start, end, highWaterMark: 256 * 1024 });
      stream.on('error', (err) => req.destroy(err));
      stream.on('end', () => {
        if (!settled && !req.destroyed) {
          req.end(tail);
        }
      });
      stream.pipe(req, { end: false });
    };

    req.on('continue', startBody);
    continueTimer = setTimeout(startBody, 1_000);
  });
}

async function uploadSliceWithRetries({ filePath, uploadName, start, end, label, badShards }) {
  const sliceLength = end - start + 1;
  let lastError = null;
  let wrongArchCount = 0;

  for (let attempt = 1; attempt <= MAX_UPLOAD_ATTEMPTS; attempt++) {
    let shardId = 'unknown-shard';
    try {
      const picked = await pickUploadServer(badShards, attempt);
      shardId = picked.shardId;

      const up = await streamMultipartSliceUpload(picked.uploadUrl, filePath, uploadName, start, end);
      if (up.status === 200 && up.json?.file) {
        const saved = await vkApi('docs.save', {
          file: up.json.file,
          title: uploadName,
        });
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
        `  Attempt ${attempt}/${MAX_UPLOAD_ATTEMPTS} failed for ${label} ` +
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

function chooseChunkSize(totalBytes) {
  let chunkSize = DEFAULT_CHUNK_BYTES;
  if (Math.ceil(totalBytes / chunkSize) > MAX_CHUNKS_FOR_CF_FREE) {
    // Scale chunk size up to 160 MiB (1 MiB granularity) so files up to ~3.4 GiB fit CF Free subrequest cap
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

async function uploadArtifact(artifact, badShards) {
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

  let vkDocRef;

  if (totalBytes <= SINGLE_DOC_MAX_BYTES) {
    console.log(
      `Uploading [${artifact.format}] ${artifact.filename} (${formatMiB(totalBytes)} MiB, single VK Doc)...`
    );
    vkDocRef = await uploadSliceWithRetries({
      filePath: artifact.path,
      uploadName: artifact.filename,
      start: 0,
      end: totalBytes - 1,
      label: `[${artifact.format}] ${artifact.filename}`,
      badShards,
    });
    console.log(
      `Completed [${artifact.format}] ${artifact.filename} -> ${vkDocRef} ` +
        `(${totalBytes} bytes, sha256=${artifact.sha256})`
    );
  } else {
    const chunkSize = chooseChunkSize(totalBytes);
    const totalChunks = Math.ceil(totalBytes / chunkSize);
    console.log(
      `Uploading [${artifact.format}] ${artifact.filename} (${formatMiB(totalBytes)} MiB) ` +
        `in ${totalChunks} VK Docs chunks of ${formatMiB(chunkSize)} MiB...`
    );

    const uploadedChunkDocs = [];
    try {
      for (let i = 0; i < totalChunks; i++) {
        const start = i * chunkSize;
        const end = Math.min(totalBytes - 1, start + chunkSize - 1);
        const partTag = `p${String(i + 1).padStart(2, '0')}of${String(totalChunks).padStart(2, '0')}`;
        // End with .zst so VK Docs accepts every raw binary slice cleanly without archive scanning
        const chunkUploadName = `${artifact.filename}.${partTag}.zst`;
        const docId = await uploadSliceWithRetries({
          filePath: artifact.path,
          uploadName: chunkUploadName,
          start,
          end,
          label: `[${artifact.format}] chunk ${i + 1}/${totalChunks}`,
          badShards,
        });
        uploadedChunkDocs.push(docId);
      }
    } catch (err) {
      if (uploadedChunkDocs.length > 0) {
        console.warn(`Cleaning up ${uploadedChunkDocs.length} partial VK Docs chunks after error...`);
        for (const docId of uploadedChunkDocs) {
          await deleteVkDocQuietly(docId);
        }
      }
      throw err;
    }

    vkDocRef = `chunks:${chunkSize}:${uploadedChunkDocs.join(',')}`;
    console.log(
      `Completed [${artifact.format}] ${artifact.filename} -> ${totalChunks} chunks ` +
        `(chunk=${chunkSize} B, total=${totalBytes} B, sha256=${artifact.sha256})`
    );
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

  const badShards = new Set();
  const uploaded = [];
  for (const artifact of artifacts) {
    uploaded.push(await uploadArtifact(artifact, badShards));
  }

  fs.mkdirSync(path.dirname(UPLOADED_JSON), { recursive: true });
  fs.writeFileSync(UPLOADED_JSON, `${JSON.stringify(uploaded, null, 2)}\n`, 'utf8');
  console.log(`Wrote ${uploaded.length} VK Docs references to ${UPLOADED_JSON}`);
}

main().catch((err) => {
  console.error('Upload failed:', err.message);
  process.exit(1);
});
