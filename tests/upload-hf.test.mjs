import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  buildCommitOperation,
  buildHfResolveUrl,
  classifyUploadMode,
} from '../scripts/upload-hf.mjs';
import { pickSafeFilename } from '../scripts/source-stage.mjs';

test('buildHfResolveUrl encodes special characters per path segment', () => {
  const url = buildHfResolveUrl('binariescc/binaries', 'main', 'my-app', '1.0+rc1', 'my app.tar.zst');
  assert.equal(
    url,
    'https://huggingface.co/datasets/binariescc/binaries/resolve/main/my-app/1.0%2Brc1/my%20app.tar.zst'
  );
});

test('classifyUploadMode respects preupload mode and enforces LFS for large files', () => {
  assert.equal(classifyUploadMode('lfs', 100), 'lfs');
  assert.equal(classifyUploadMode('regular', 1024), 'regular');
  assert.equal(classifyUploadMode('regular', 20 * 1024 * 1024), 'lfs');
  assert.equal(classifyUploadMode(undefined, 15 * 1024 * 1024), 'lfs');
  assert.equal(classifyUploadMode(undefined, 500), 'regular');
});

test('buildCommitOperation creates lfsFile or base64 file commit entries', () => {
  const lfsOp = buildCommitOperation({
    mode: 'lfs',
    remotePath: 'rg/1.0/rg.tar.zst',
    sha256: 'deadbeef',
    size: 999999,
  });
  assert.deepEqual(lfsOp, {
    key: 'lfsFile',
    value: { path: 'rg/1.0/rg.tar.zst', algo: 'sha256', oid: 'deadbeef', size: 999999 },
  });

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bcc-hf-test-'));
  const smallFile = path.join(dir, 'tiny.bin');
  try {
    fs.writeFileSync(smallFile, 'hello');
    const regOp = buildCommitOperation({
      mode: 'regular',
      localPath: smallFile,
      remotePath: 'rg/1.0/tiny.bin',
    });
    assert.equal(regOp.key, 'file');
    assert.equal(regOp.value.encoding, 'base64');
    assert.equal(regOp.value.content, Buffer.from('hello').toString('base64'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('pickSafeFilename neutralizes path traversal and query strings', () => {
  assert.equal(pickSafeFilename('app-1.0.tar.zst?dl=1', 'fallback.tar.zst'), 'app-1.0.tar.zst');
  assert.equal(pickSafeFilename('../../etc/passwd', 'fallback.tar.zst'), '.._.._etc_passwd');
  assert.equal(pickSafeFilename('..', 'fallback.tar.zst'), 'fallback.tar.zst');
  assert.equal(pickSafeFilename('', 'fallback.tar.zst'), 'fallback.tar.zst');
});
