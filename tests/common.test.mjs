import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  buildArtifactRecord,
  clearErrorFile,
  isRetryableHttpStatus,
  normalizeArch,
  sanitizeSegment,
  withRetry,
  writeErrorFile,
} from '../scripts/lib/common.mjs';

test('sanitizeSegment strips unsafe characters and leading dots', () => {
  assert.equal(sanitizeSegment('  ../evil/slug?  ', 'fallback'), 'evil_slug_');
  assert.equal(sanitizeSegment('...', 'fallback'), 'fallback');
  assert.equal(sanitizeSegment('5.2.8722-rc1', '0.0.0'), '5.2.8722-rc1');
});

test('normalizeArch maps amd64/arm64 aliases consistently', () => {
  assert.equal(normalizeArch('amd64'), 'x86_64');
  assert.equal(normalizeArch('x86_64'), 'x86_64');
  assert.equal(normalizeArch('arm64'), 'aarch64');
  assert.equal(normalizeArch('aarch64'), 'aarch64');
  assert.equal(normalizeArch(''), 'x86_64');
});

test('isRetryableHttpStatus retries 408/429/5xx and fails fast on 400/401/403/404', () => {
  assert.equal(isRetryableHttpStatus(429), true);
  assert.equal(isRetryableHttpStatus(502), true);
  assert.equal(isRetryableHttpStatus(504), true);
  assert.equal(isRetryableHttpStatus(400), false);
  assert.equal(isRetryableHttpStatus(401), false);
  assert.equal(isRetryableHttpStatus(403), false);
  assert.equal(isRetryableHttpStatus(404), false);
});

test('withRetry stops immediately on non-retryable errors and succeeds after transient failures', async () => {
  let calls = 0;
  const result = await withRetry(
    async () => {
      calls += 1;
      if (calls < 3) {
        const err = new Error('temporary');
        err.retryable = true;
        throw err;
      }
      return 'ok';
    },
    { maxAttempts: 4, delaysMs: [1, 1, 1] }
  );
  assert.equal(result, 'ok');
  assert.equal(calls, 3);

  let nonRetryCalls = 0;
  await assert.rejects(
    withRetry(
      async () => {
        nonRetryCalls += 1;
        const err = new Error('bad request');
        err.status = 400;
        err.retryable = false;
        throw err;
      },
      { maxAttempts: 4, delaysMs: [1] }
    ),
    /bad request/
  );
  assert.equal(nonRetryCalls, 1);
});

test('writeErrorFile and clearErrorFile sanitize newlines and clean up', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bcc-common-test-'));
  const file = path.join(dir, 'nested', 'error.txt');
  try {
    writeErrorFile(file, 'Line 1\n\tLine 2   details');
    assert.equal(fs.readFileSync(file, 'utf8'), 'Line 1 Line 2 details\n');
    clearErrorFile(file);
    assert.equal(fs.existsSync(file), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('buildArtifactRecord normalizes fields and defaults cleanly', () => {
  const rec = buildArtifactRecord(
    { format: 'arch', arch: 'amd64', pkgrel: 2, installed_size: 4096, build_date: 1700000000, depends: ['glibc'] },
    { filename: 'pkg.pkg.tar.zst', sizeBytes: 1024, sha256: 'abc', mirrorUrl: 'https://example.com/pkg' }
  );
  assert.equal(rec.arch, 'x86_64');
  assert.equal(rec.pkgrel, 2);
  assert.equal(rec.vk_doc, null);
  assert.equal(rec.mirror_url, 'https://example.com/pkg');
});
