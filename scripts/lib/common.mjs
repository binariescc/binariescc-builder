/**
 * Shared zero-dependency helpers for binariescc-builder scripts.
 */

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const MiB = 1024 * 1024;
export const DEFAULT_PACKAGER = 'binaries.cc <maintainers@binaries.cc>';

export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function formatMiB(bytes) {
  return (bytes / MiB).toFixed(2);
}

export function sanitizeSegment(raw, fallback) {
  const cleaned = String(raw || '')
    .trim()
    .replace(/[^A-Za-z0-9._+-]/g, '_')
    .replace(/^[._]+/, '');
  return cleaned || fallback;
}

export function normalizeArch(raw) {
  const value = String(raw || '').trim().toLowerCase();
  if (value === 'amd64' || value === 'x86_64') return 'x86_64';
  if (value === 'arm64' || value === 'aarch64') return 'aarch64';
  return value || 'x86_64';
}

export function writeErrorFile(errorFile, message, fallback = 'Build failed') {
  if (!errorFile) return;
  try {
    const clean = String(message || fallback)
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 240);
    fs.mkdirSync(path.dirname(errorFile), { recursive: true });
    fs.writeFileSync(errorFile, `${clean}\n`, 'utf8');
  } catch {
    // non-fatal diagnostic write
  }
}

export function clearErrorFile(errorFile) {
  if (!errorFile) return;
  try {
    if (fs.existsSync(errorFile)) {
      fs.unlinkSync(errorFile);
    }
  } catch {
    // non-fatal cleanup
  }
}

export function sha256File(filePath) {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256');
    const stream = fs.createReadStream(filePath);
    stream.on('error', reject);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

export function isRetryableHttpStatus(status) {
  return status === 408 || status === 429 || status >= 500;
}

export async function withRetry(
  fn,
  {
    maxAttempts = 4,
    delaysMs = [2_000, 6_000, 15_000],
    isRetryable = (err) => err?.retryable === true || err?.status === undefined,
    onRetry,
  } = {}
) {
  let lastErr = null;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      return await fn(attempt);
    } catch (err) {
      lastErr = err;
      if (attempt >= maxAttempts || !isRetryable(err)) {
        break;
      }
      const delayMs = delaysMs[Math.min(attempt - 1, delaysMs.length - 1)] ?? 5_000;
      if (onRetry) {
        onRetry(err, attempt, maxAttempts, delayMs);
      }
      await sleep(delayMs);
    }
  }
  throw lastErr;
}

export function readArtifactsManifest(manifestPath) {
  if (!fs.existsSync(manifestPath)) {
    throw new Error(`Artifacts manifest not found: ${manifestPath}`);
  }
  const parsed = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  if (!Array.isArray(parsed) || parsed.length === 0) {
    throw new Error(`No artifacts found in ${manifestPath}`);
  }
  return parsed;
}

export function readJsonArrayQuietly(filePath) {
  if (!filePath || !fs.existsSync(filePath)) return [];
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    return Array.isArray(parsed) ? parsed : [];
  } catch (err) {
    console.warn(`Warning: could not parse ${filePath}: ${err.message}`);
    return [];
  }
}

export function buildArtifactRecord(artifact, { filename, sizeBytes, sha256, mirrorUrl }) {
  return {
    format: artifact.format,
    arch: normalizeArch(artifact.arch),
    filename,
    pkgrel: artifact.pkgrel ?? 1,
    size_bytes: sizeBytes,
    installed_size: artifact.installed_size ?? 0,
    build_date: artifact.build_date ?? 0,
    packager: artifact.packager || DEFAULT_PACKAGER,
    depends: Array.isArray(artifact.depends) ? artifact.depends : [],
    files: Array.isArray(artifact.files) ? artifact.files : [],
    repo_meta:
      artifact.repo_meta && typeof artifact.repo_meta === 'object' && !Array.isArray(artifact.repo_meta)
        ? artifact.repo_meta
        : {},
    sha256,
    pgp_sig_b64: artifact.pgp_sig_b64 ?? null,
    vk_doc: null,
    mirror_url: mirrorUrl,
  };
}
