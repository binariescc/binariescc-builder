#!/usr/bin/env node
/**
 * Sends an HMAC-SHA256 signed webhook callback to binaries.cc `/api/internal/webhook`.
 * Never prints WEBHOOK_SECRET.
 */

import crypto from 'node:crypto';
import dns from 'node:dns';
import fs from 'node:fs';

dns.setDefaultResultOrder('ipv4first');

const WEBHOOK_URL = process.env.WEBHOOK_URL?.trim() || '';
const WEBHOOK_SECRET = process.env.WEBHOOK_SECRET?.trim() || '';
const JOB_ID = process.env.JOB_ID?.trim() || '';
const BUILD_STATUS = process.env.BUILD_STATUS?.trim() || 'failed';
const GH_RUN_URL = process.env.GH_RUN_URL?.trim() || null;
const ERROR_MESSAGE = process.env.ERROR_MESSAGE?.trim() || null;
const UPLOADED_JSON = process.env.UPLOADED_JSON || 'out/uploaded.json';

const WEBHOOK_OPTIONAL = process.env.WEBHOOK_OPTIONAL === '1';

if (!WEBHOOK_URL || !WEBHOOK_SECRET) {
  if (WEBHOOK_OPTIONAL) {
    console.log('Webhook secrets not configured — skipping optional notification');
    process.exit(0);
  }
  console.error('ERROR: WEBHOOK_URL and WEBHOOK_SECRET are required');
  process.exit(1);
}
if (!JOB_ID) {
  console.error('ERROR: JOB_ID is required');
  process.exit(1);
}

function buildPayload() {
  const base = {
    job_id: JOB_ID,
    slug: process.env.SLUG?.trim() || 'unknown',
    version: process.env.VERSION?.trim() || '0.0.0',
    status: BUILD_STATUS,
    gh_run_url: GH_RUN_URL,
    error_message: BUILD_STATUS === 'failed' ? ERROR_MESSAGE || 'Build or upload failed' : null,
  };

  if (BUILD_STATUS !== 'success') {
    return base;
  }

  if (!fs.existsSync(UPLOADED_JSON)) {
    return {
      ...base,
      status: 'failed',
      error_message: `Expected ${UPLOADED_JSON} missing after build`,
    };
  }

  const artifacts = JSON.parse(fs.readFileSync(UPLOADED_JSON, 'utf8'));
  const archRaw = (process.env.ARCH || 'x86_64')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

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
      arch: archRaw.length > 0 ? archRaw : ['x86_64'],
      libc: process.env.LIBC?.trim() || 'glibc',
      icon_url: process.env.ICON_URL?.trim() || undefined,
    },
    artifacts,
  };
}

function signBody(secret, rawBody) {
  const digest = crypto.createHmac('sha256', secret).update(rawBody, 'utf8').digest('hex');
  return `sha256=${digest}`;
}

async function main() {
  const payload = buildPayload();
  const rawBody = JSON.stringify(payload);
  const signature = signBody(WEBHOOK_SECRET, rawBody);

  let lastErr = null;
  const delays = [2_000, 5_000];

  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const res = await fetch(WEBHOOK_URL, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json; charset=utf-8',
          'X-Signature-256': signature,
        },
        body: rawBody,
        signal: AbortSignal.timeout(15_000),
      });

      const text = await res.text();
      if (res.ok) {
        console.log(`Webhook delivered (status=${payload.status}, HTTP ${res.status}): ${text}`);
        return;
      }

      lastErr = new Error(`Webhook HTTP ${res.status}: ${text.slice(0, 200)}`);
      console.warn(`Webhook attempt ${attempt}/3 failed: ${lastErr.message}`);
    } catch (err) {
      lastErr = err;
      console.warn(`Webhook attempt ${attempt}/3 error: ${err.message}`);
    }

    if (attempt < 3) {
      await new Promise((r) => setTimeout(r, delays[attempt - 1] ?? 5_000));
    }
  }

  throw lastErr || new Error('Webhook delivery failed');
}

main().catch((err) => {
  console.error('Fatal webhook error:', err.message);
  process.exit(1);
});
