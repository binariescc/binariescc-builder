#!/usr/bin/env node
/**
 * Streaming source downloader and Google Drive staging cleanup (O(1) RAM).
 *
 * Usage:
 *   node scripts/source-stage.mjs download
 *   node scripts/source-stage.mjs cleanup
 *
 * Security: NEVER logs Google OAuth client secrets, refresh tokens, or access tokens.
 */

import dns from 'node:dns';
import fs from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { pathToFileURL } from 'node:url';
import {
  formatMiB,
  isRetryableHttpStatus,
  sanitizeSegment,
  withRetry,
  writeErrorFile,
} from './lib/common.mjs';

dns.setDefaultResultOrder('ipv4first');

const GDRIVE_ID_RE = /^[A-Za-z0-9_-]{8,128}$/;

export function pickSafeFilename(rawName, fallback) {
  const stripped = String(rawName || '')
    .split('?')[0]
    .replace(/[\r\n\0]/g, '')
    .replace(/[\\/]+/g, '_')
    .trim();
  const base = path.basename(stripped);
  if (!base || base === '.' || base === '..') {
    return fallback;
  }
  return base;
}

async function fetchGoogleAccessToken({ clientId, clientSecret, refreshToken }) {
  if (!clientId || !clientSecret || !refreshToken) {
    throw new Error('Google Drive OAuth secrets are not configured');
  }

  return withRetry(
    async () => {
      const body = new URLSearchParams({
        client_id: clientId,
        client_secret: clientSecret,
        refresh_token: refreshToken,
        grant_type: 'refresh_token',
      });
      const res = await fetch('https://oauth2.googleapis.com/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: body.toString(),
        signal: AbortSignal.timeout(30_000),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.access_token) {
        const err = new Error(
          `Failed to obtain Google Drive access token (HTTP ${res.status})`
        );
        err.status = res.status;
        err.retryable = isRetryableHttpStatus(res.status);
        throw err;
      }
      return data.access_token;
    },
    {
      maxAttempts: 3,
      delaysMs: [2_000, 5_000],
      onRetry: (err, attempt, max) => {
        console.warn(`  Google OAuth attempt ${attempt}/${max} failed: ${err.message}`);
      },
    }
  );
}

async function streamUrlToFile(url, destPath, headers = {}) {
  const partPath = `${destPath}.part`;
  fs.mkdirSync(path.dirname(destPath), { recursive: true });

  await withRetry(
    async () => {
      fs.rmSync(partPath, { force: true });
      const res = await fetch(url, {
        method: 'GET',
        headers,
        redirect: 'follow',
        signal: AbortSignal.timeout(15 * 60 * 1000),
      });
      if (!res.ok || !res.body) {
        const err = new Error(`Download failed with HTTP ${res.status}`);
        err.status = res.status;
        err.retryable = isRetryableHttpStatus(res.status);
        throw err;
      }
      await pipeline(Readable.fromWeb(res.body), fs.createWriteStream(partPath));
      const stat = fs.statSync(partPath);
      if (stat.size <= 0) {
        throw new Error('Downloaded source file is empty');
      }
      fs.renameSync(partPath, destPath);
    },
    {
      maxAttempts: 3,
      delaysMs: [3_000, 8_000],
      onRetry: (err, attempt, max) => {
        console.warn(`  Download attempt ${attempt}/${max} failed: ${err.message}`);
      },
    }
  );
}

async function runDownload() {
  const sourceType = (process.env.SOURCE_TYPE || '').trim();
  const sourceRef = (process.env.SOURCE_REF || '').trim();
  const slug = sanitizeSegment(process.env.SLUG, 'package');
  const srcDir = process.env.SRC_DIR || path.join(process.env.RUNNER_TEMP || '/tmp', 'binariescc-src');
  const githubOutput = process.env.GITHUB_OUTPUT?.trim() || '';

  fs.mkdirSync(srcDir, { recursive: true });
  let srcFile = '';
  const t0 = Date.now();

  if (sourceType === 'gdrive') {
    if (!GDRIVE_ID_RE.test(sourceRef)) {
      throw new Error('Invalid Google Drive file ID format');
    }

    const token = await fetchGoogleAccessToken({
      clientId: process.env.GOOGLE_CLIENT_ID?.trim() || '',
      clientSecret: process.env.GOOGLE_CLIENT_SECRET?.trim() || '',
      refreshToken: process.env.GOOGLE_REFRESH_TOKEN?.trim() || '',
    });

    const authHeaders = { Authorization: `Bearer ${token}` };
    const metaRes = await fetch(
      `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(sourceRef)}?fields=name,size`,
      { headers: authHeaders, signal: AbortSignal.timeout(30_000) }
    );
    if (!metaRes.ok) {
      throw new Error(`Google Drive metadata lookup failed (HTTP ${metaRes.status})`);
    }
    const meta = await metaRes.json();
    const origName = pickSafeFilename(meta.name, `${slug}.tar.zst`);
    srcFile = path.join(srcDir, origName);

    console.log(`Downloading staged Drive file '${origName}'...`);
    await streamUrlToFile(
      `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(sourceRef)}?alt=media`,
      srcFile,
      authHeaders
    );
  } else if (sourceType === 'url') {
    let parsed;
    try {
      parsed = new URL(sourceRef);
    } catch {
      throw new Error('Invalid source_ref URL');
    }
    if (parsed.protocol !== 'https:') {
      throw new Error('Direct source_ref must be an https:// URL');
    }

    const rawName = decodeURIComponent(path.basename(parsed.pathname || ''));
    const fileName = pickSafeFilename(rawName, `${slug}.tar.zst`);
    srcFile = path.join(srcDir, fileName);

    console.log(`Downloading source from URL into '${fileName}'...`);
    await streamUrlToFile(sourceRef, srcFile, {
      'User-Agent': 'binariescc-builder/2.0',
    });
  } else {
    throw new Error(`Unknown source_type '${sourceType}'`);
  }

  const stat = fs.statSync(srcFile);
  const elapsedSec = Math.max((Date.now() - t0) / 1000, 0.001);
  const speed = (stat.size / (1024 * 1024) / elapsedSec).toFixed(2);
  console.log(
    `Downloaded ${path.basename(srcFile)} (${formatMiB(stat.size)} MiB in ${elapsedSec.toFixed(1)}s, ${speed} MiB/s)`
  );

  if (githubOutput) {
    fs.appendFileSync(githubOutput, `source_file=${srcFile}\n`, 'utf8');
  }
}

async function runCleanup() {
  const sourceType = (process.env.SOURCE_TYPE || '').trim();
  const sourceRef = (process.env.SOURCE_REF || '').trim();
  if (sourceType !== 'gdrive' || !GDRIVE_ID_RE.test(sourceRef)) {
    return;
  }

  try {
    const token = await fetchGoogleAccessToken({
      clientId: process.env.GOOGLE_CLIENT_ID?.trim() || '',
      clientSecret: process.env.GOOGLE_CLIENT_SECRET?.trim() || '',
      refreshToken: process.env.GOOGLE_REFRESH_TOKEN?.trim() || '',
    });

    const res = await fetch(
      `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(sourceRef)}`,
      {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(30_000),
      }
    );
    console.log(`Google Drive cleanup finished (HTTP ${res.status})`);
  } catch (err) {
    console.warn(`WARNING: Google Drive cleanup failed (non-fatal): ${err.message}`);
  }
}

const isDirectRun =
  process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isDirectRun) {
  const command = process.argv[2];
  const errorFile = process.env.ERROR_FILE?.trim() || '';

  if (command === 'download') {
    runDownload().catch((err) => {
      writeErrorFile(errorFile, err.message, 'Source download failed');
      console.error('Source download failed:', err.message);
      process.exit(1);
    });
  } else if (command === 'cleanup') {
    runCleanup().catch((err) => {
      console.warn('Google Drive cleanup error:', err.message);
    });
  } else {
    console.error('Usage: node scripts/source-stage.mjs <download|cleanup>');
    process.exit(1);
  }
}
