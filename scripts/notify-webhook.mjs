#!/usr/bin/env node
/**
 * Sends an HMAC-SHA256 signed webhook callback to binaries.cc `/api/internal/webhook`.
 * Never prints WEBHOOK_SECRET.
 */

import crypto from 'node:crypto';
import dns from 'node:dns';
import { pathToFileURL } from 'node:url';
import {
  isRetryableHttpStatus,
  normalizeArch,
  readJsonArrayQuietly,
  withRetry,
} from './lib/common.mjs';

dns.setDefaultResultOrder('ipv4first');

/**
 * Merges ordered storage backend outputs (highest-priority backend first).
 * - Deduplicates artifacts by (format, arch), preferring the first backend with a mirror_url.
 * - Builds the deduplicated `mirrors` list for the package detail modal.
 */
export function mergeStorageOutputs(storageLayers) {
  const artifactsByKey = new Map();
  const mirrors = [];
  const seenMirrorUrls = new Set();

  for (const layer of storageLayers) {
    const list = Array.isArray(layer?.artifacts) ? layer.artifacts : [];
    if (list.length === 0) continue;

    for (const art of list) {
      if (!art || typeof art !== 'object' || !art.format || !art.mirror_url) continue;
      const arch = normalizeArch(art.arch);
      const key = `${art.format}:${arch}`;
      if (!artifactsByKey.has(key)) {
        artifactsByKey.set(key, { ...art, arch });
      }
    }

    const primaryMirrorArt =
      list.find((a) => a?.format === 'tarball' && a?.mirror_url) ||
      list.find((a) => a?.mirror_url);

    if (primaryMirrorArt?.mirror_url && !seenMirrorUrls.has(primaryMirrorArt.mirror_url)) {
      seenMirrorUrls.add(primaryMirrorArt.mirror_url);
      mirrors.push({
        label: layer.label,
        region: layer.region,
        url: primaryMirrorArt.mirror_url,
      });
    }
  }

  return {
    mergedArtifacts: Array.from(artifactsByKey.values()),
    mirrors,
  };
}

export function signBody(secret, rawBody) {
  const digest = crypto.createHmac('sha256', secret).update(rawBody, 'utf8').digest('hex');
  return `sha256=${digest}`;
}

function buildPayload() {
  const jobId = process.env.JOB_ID?.trim() || '';
  const buildStatus = process.env.BUILD_STATUS?.trim() || 'failed';
  const ghRunUrl = process.env.GH_RUN_URL?.trim() || null;
  const errorMessage = process.env.ERROR_MESSAGE?.trim() || null;

  const base = {
    job_id: jobId,
    slug: process.env.SLUG?.trim() || 'unknown',
    version: process.env.VERSION?.trim() || '0.0.0',
    status: buildStatus,
    gh_run_url: ghRunUrl,
    error_message: buildStatus === 'failed' ? errorMessage || 'Build or upload failed' : null,
  };

  if (buildStatus !== 'success') {
    return base;
  }

  const hfArtifacts = readJsonArrayQuietly(process.env.HF_UPLOADED_JSON?.trim() || '');
  const sfArtifacts = readJsonArrayQuietly(process.env.SF_UPLOADED_JSON?.trim() || '');

  const { mergedArtifacts, mirrors } = mergeStorageOutputs([
    { label: 'Hugging Face Hub', region: 'Global CDN', artifacts: hfArtifacts },
    { label: 'SourceForge FRS', region: 'Global Mirrors', artifacts: sfArtifacts },
  ]);

  if (mergedArtifacts.length === 0) {
    return {
      ...base,
      status: 'failed',
      error_message: 'No uploaded artifact manifests produced by storage backends',
    };
  }

  const archList = Array.from(
    new Set(
      (process.env.ARCH || 'x86_64')
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean)
        .map(normalizeArch)
    )
  );

  return {
    ...base,
    package: {
      slug: process.env.SLUG?.trim(),
      name: process.env.NAME?.trim(),
      version: process.env.VERSION?.trim(),
      category: process.env.CATEGORY?.trim() || 'apps',
      short_label: process.env.SHORT_LABEL?.trim() || 'Linux',
      tagline: process.env.TAGLINE?.trim() || '',
      description: process.env.DESCRIPTION?.trim() || '',
      license: process.env.LICENSE?.trim() || 'MIT',
      arch: archList.length > 0 ? archList : ['x86_64'],
      libc: process.env.LIBC?.trim() || 'glibc',
      icon_url: process.env.ICON_URL?.trim() || undefined,
      ...(mirrors.length > 0 ? { mirrors } : {}),
    },
    artifacts: mergedArtifacts,
  };
}

async function main() {
  const webhookUrl = process.env.WEBHOOK_URL?.trim() || '';
  const webhookSecret = process.env.WEBHOOK_SECRET?.trim() || '';

  const payload = buildPayload();
  const rawBody = JSON.stringify(payload);
  const signature = signBody(webhookSecret, rawBody);

  await withRetry(
    async () => {
      const res = await fetch(webhookUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json; charset=utf-8',
          'X-Signature-256': signature,
        },
        body: rawBody,
        signal: AbortSignal.timeout(15_000),
      });

      const text = await res.text();
      if (!res.ok) {
        const err = new Error(`Webhook HTTP ${res.status}: ${text.slice(0, 200)}`);
        err.status = res.status;
        err.retryable = isRetryableHttpStatus(res.status);
        throw err;
      }

      console.log(`Webhook delivered (status=${payload.status}, HTTP ${res.status}): ${text}`);
    },
    {
      maxAttempts: 3,
      delaysMs: [2_000, 5_000],
      onRetry: (err, attempt, max) => {
        console.warn(`Webhook attempt ${attempt}/${max} failed: ${err.message}`);
      },
    }
  );
}

const isDirectRun =
  process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isDirectRun) {
  const webhookUrl = process.env.WEBHOOK_URL?.trim() || '';
  const webhookSecret = process.env.WEBHOOK_SECRET?.trim() || '';
  const webhookOptional = process.env.WEBHOOK_OPTIONAL === '1';
  const jobId = process.env.JOB_ID?.trim() || '';

  if (!webhookUrl || !webhookSecret) {
    if (webhookOptional) {
      console.log('Webhook secrets not configured — skipping optional notification');
      process.exit(0);
    }
    console.error('ERROR: WEBHOOK_URL and WEBHOOK_SECRET are required');
    process.exit(1);
  }
  if (!jobId) {
    console.error('ERROR: JOB_ID is required');
    process.exit(1);
  }

  main().catch((err) => {
    console.error('Fatal webhook error:', err.message);
    process.exit(1);
  });
}
