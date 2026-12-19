#!/usr/bin/env node
/**
 * Streaming multipart uploader for VK Docs API (O(1) RAM via fs.createReadStream).
 *
 * Uploads native Linux zstd artifacts:
 *   - tarball (.tar.zst)
 *   - arch    (.pkg.tar.zst)
 *
 * Hardening:
 *   - IPv4-first DNS + explicit family: 4 on upload sockets
 *   - Expect: 100-continue with 1s fallback (avoids streaming hundreds of MiB into 405 shards)
 *   - Tracks flaky/dead pu.vk.com/cXXXXXX shards and re-picks fresh docs.getUploadServer URLs
 *   - Streams with O(1) RAM, destroys file stream immediately on early HTTP errors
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

const MAX_UPLOAD_ATTEMPTS = 12;
const MAX_SHARD_PICKS = 6;
const RETRY_DELAYS_MS = [1_500, 2_000, 3_000, 4_000, 5_000, 6_000, 8_000, 10_000, 12_000, 12_000, 15_000];
const SOCKET_IDLE_TIMEOUT_MS = 5 * 60 * 1000;
const UPLOAD_TIMEOUT_MS = 25 * 60 * 1000; // 25 min for large archives
const ALLOWED_VK_FORMATS = new Set(['tarball', 'arch']);

if (!VK_TOKEN) {
  console.error('ERROR: VK_TOKEN secret is not set');
  process.exit(1);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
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

async function pickUploadServer(badShards) {
  const serverParams = VK_GROUP_ID ? { group_id: VK_GROUP_ID } : {};
  let fallback = null;

  for (let pick = 1; pick <= MAX_SHARD_PICKS; pick++) {
    const { upload_url: uploadUrl } = await vkApi('docs.getUploadServer', serverParams);
    if (!uploadUrl) {
      throw new Error('docs.getUploadServer did not return upload_url');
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

  // Every pick hit a previously failed shard; clear blacklist to allow recovery
  badShards.clear();
  return fallback;
}

function streamMultipartUpload(uploadUrl, filePath, filename) {
  return new Promise((resolve, reject) => {
    const startMs = Date.now();
    const stat = fs.statSync(filePath);
    const boundary = `----BinariesCCBuilder${crypto.randomBytes(12).toString('hex')}`;
    const safeName = filename.replace(/["\r\n]/g, '_');

    const head = Buffer.from(
      `--${boundary}\r\n` +
        `Content-Disposition: form-data; name="file"; filename="${safeName}"\r\n` +
        `Content-Type: application/octet-stream\r\n\r\n`,
      'utf8'
    );
    const tail = Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8');
    const contentLength = head.length + stat.size + tail.length;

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
          'User-Agent': 'binariescc-builder/1.1',
        },
        timeout: SOCKET_IDLE_TIMEOUT_MS,
      },
      (res) => {
        const status = res.statusCode ?? 0;
        // Stop streaming payload immediately if the shard rejected early (e.g. 405/413/500)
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
          const speedMiBs = stat.size / (1024 * 1024) / elapsedSec;
          const text = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try {
            json = JSON.parse(text);
          } catch {
            // Non-JSON proxy error (e.g. 405 / 504 HTML)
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
      stream = fs.createReadStream(filePath, { highWaterMark: 256 * 1024 });
      stream.on('error', (err) => req.destroy(err));
      stream.on('end', () => {
        if (!settled && !req.destroyed) {
          req.end(tail);
        }
      });
      stream.pipe(req, { end: false });
    };

    req.on('continue', startBody);
    // Match curl behavior: if shard does not send 100 Continue within 1s, begin streaming anyway
    continueTimer = setTimeout(startBody, 1_000);
  });
}

async function uploadArtifact(artifact, badShards) {
  if (!ALLOWED_VK_FORMATS.has(artifact.format)) {
    throw new Error(`Unsupported VK Docs format "${artifact.format}" (expected tarball or arch)`);
  }
  if (!fs.existsSync(artifact.path)) {
    throw new Error(`Artifact file missing: ${artifact.path}`);
  }

  let lastError = null;
  let wrongArchCount = 0;

  for (let attempt = 1; attempt <= MAX_UPLOAD_ATTEMPTS; attempt++) {
    let shardId = 'unknown-shard';
    try {
      const picked = await pickUploadServer(badShards);
      shardId = picked.shardId;

      const up = await streamMultipartUpload(picked.uploadUrl, artifact.path, artifact.filename);
      if (up.status === 200 && up.json?.file) {
        const saved = await vkApi('docs.save', {
          file: up.json.file,
          title: artifact.filename,
        });
        const doc = saved?.doc || saved?.[0] || saved;
        if (!doc?.owner_id || !doc?.id) {
          throw new Error('docs.save response missing owner_id / id');
        }

        const vkDoc = `doc${doc.owner_id}_${doc.id}`;
        console.log(
          `Uploaded [${artifact.format}] ${artifact.filename} -> ${vkDoc} via ${shardId} ` +
            `(${artifact.size_bytes} bytes, ${up.elapsedSec}s, ${up.speedMiBs} MiB/s, sha256=${artifact.sha256})`
        );

        return {
          format: artifact.format,
          arch: artifact.arch || 'x86_64',
          filename: artifact.filename,
          pkgrel: artifact.pkgrel ?? 1,
          size_bytes: artifact.size_bytes,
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
      badShards.add(shardId);
      lastError = new Error(`Shard upload rejected (${reason})`);
      console.warn(
        `Attempt ${attempt}/${MAX_UPLOAD_ATTEMPTS} failed for ${artifact.filename} ` +
          `(${shardId}, ${up.elapsedSec}s): ${reason}`
      );

      if (reason === 'wrong_arch_file') {
        wrongArchCount += 1;
        if (wrongArchCount >= 3) {
          throw new Error(
            `VK Docs rejected ${artifact.filename} with wrong_arch_file on ${wrongArchCount} distinct shards`
          );
        }
      }
    } catch (err) {
      if (shardId !== 'unknown-shard') {
        badShards.add(shardId);
      }
      lastError = err;
      console.warn(
        `Attempt ${attempt}/${MAX_UPLOAD_ATTEMPTS} error for ${artifact.filename} (${shardId}): ${err.message}`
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

  throw lastError || new Error(`Failed to upload ${artifact.filename} to VK Docs`);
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
