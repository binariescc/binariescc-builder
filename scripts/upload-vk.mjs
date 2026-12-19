#!/usr/bin/env node
/**
 * Streaming multipart uploader for VK Docs API (O(1) RAM via fs.createReadStream).
 *
 * Uploads native Linux artifacts verified in Stage 0:
 *   - tarball (.tar.gz)
 *   - arch    (.pkg.tar.zst)
 *
 * Handles transient VK upload shard failures (405 / 504 / no_file_no_tmp_dir)
 * with up to 4 attempts and fresh `docs.getUploadServer` per retry.
 *
 * Security: NEVER logs VK_TOKEN, upload_url, or signed VK download URLs.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import path from 'node:path';

const VK_TOKEN = process.env.VK_TOKEN?.trim() || '';
const VK_GROUP_ID = process.env.VK_GROUP_ID?.trim() || '';
const VK_API_VERSION = process.env.VK_API_VERSION?.trim() || '5.199';
const ARTIFACTS_JSON = process.env.ARTIFACTS_JSON || 'out/artifacts.json';
const UPLOADED_JSON = process.env.UPLOADED_JSON || 'out/uploaded.json';

const MAX_UPLOAD_ATTEMPTS = 10;
const RETRY_DELAYS_MS = [1_500, 2_000, 3_000, 4_000, 5_000, 6_000, 8_000, 10_000, 12_000];
const UPLOAD_TIMEOUT_MS = 20 * 60 * 1000; // 20 min for large multi-GB archives
const ALLOWED_VK_FORMATS = new Set(['tarball', 'arch']);

if (!VK_TOKEN) {
  console.error('ERROR: VK_TOKEN secret is not set');
  process.exit(1);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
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

function streamMultipartUpload(uploadUrl, filePath, filename) {
  return new Promise((resolve, reject) => {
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

    const req = transport.request(
      {
        protocol: url.protocol,
        hostname: url.hostname,
        port: url.port || (url.protocol === 'http:' ? 80 : 443),
        path: `${url.pathname}${url.search}`,
        method: 'POST',
        headers: {
          'Content-Type': `multipart/form-data; boundary=${boundary}`,
          'Content-Length': String(contentLength),
          Accept: 'application/json',
          Connection: 'close',
          'User-Agent': 'binariescc-builder/1.0',
        },
        timeout: UPLOAD_TIMEOUT_MS,
      },
      (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try {
            json = JSON.parse(text);
          } catch {
            // Non-JSON proxy error (e.g. 405 / 504 HTML)
          }
          resolve({ status: res.statusCode ?? 0, json, rawSnippet: text.slice(0, 120) });
        });
      }
    );

    req.on('error', reject);
    req.on('timeout', () => req.destroy(new Error('Upload socket timed out')));

    req.write(head);
    const stream = fs.createReadStream(filePath, { highWaterMark: 256 * 1024 });
    stream.on('error', (err) => req.destroy(err));
    stream.on('end', () => req.end(tail));
    stream.pipe(req, { end: false });
  });
}

async function uploadArtifact(artifact) {
  if (!ALLOWED_VK_FORMATS.has(artifact.format)) {
    throw new Error(`Unsupported VK Docs format "${artifact.format}" (expected tarball or arch)`);
  }
  if (!fs.existsSync(artifact.path)) {
    throw new Error(`Artifact file missing: ${artifact.path}`);
  }

  let lastError = null;
  for (let attempt = 1; attempt <= MAX_UPLOAD_ATTEMPTS; attempt++) {
    try {
      const serverParams = VK_GROUP_ID ? { group_id: VK_GROUP_ID } : {};
      const { upload_url: uploadUrl } = await vkApi('docs.getUploadServer', serverParams);
      if (!uploadUrl) {
        throw new Error('docs.getUploadServer did not return upload_url');
      }

      const shardHost = new URL(uploadUrl).hostname;
      const up = await streamMultipartUpload(uploadUrl, artifact.path, artifact.filename);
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
          `Uploaded [${artifact.format}] ${artifact.filename} -> ${vkDoc} via ${shardHost} ` +
            `(${artifact.size_bytes} bytes, sha256=${artifact.sha256})`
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
      lastError = new Error(`Shard upload rejected (${reason})`);
      console.warn(
        `Attempt ${attempt}/${MAX_UPLOAD_ATTEMPTS} failed for ${artifact.filename} (${shardHost}): ${reason}`
      );
    } catch (err) {
      lastError = err;
      console.warn(
        `Attempt ${attempt}/${MAX_UPLOAD_ATTEMPTS} error for ${artifact.filename}: ${err.message}`
      );
    }

    if (attempt < MAX_UPLOAD_ATTEMPTS) {
      const delay = RETRY_DELAYS_MS[attempt - 1] ?? 12_000;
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

  const uploaded = [];
  for (const artifact of artifacts) {
    uploaded.push(await uploadArtifact(artifact));
  }

  fs.mkdirSync(path.dirname(UPLOADED_JSON), { recursive: true });
  fs.writeFileSync(UPLOADED_JSON, `${JSON.stringify(uploaded, null, 2)}\n`, 'utf8');
  console.log(`Wrote ${uploaded.length} VK Docs references to ${UPLOADED_JSON}`);
}

main().catch((err) => {
  console.error('Upload failed:', err.message);
  process.exit(1);
});
