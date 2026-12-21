import assert from 'node:assert/strict';
import test from 'node:test';
import { mergeArtifactsAndMirrors, signBody } from '../scripts/notify-webhook.mjs';

test('VK fallback + HF mirror attaches HF mirror_url onto VK artifacts and appends deb/rpm', () => {
  const vkPrimary = [
    { format: 'tarball', filename: 'rg.tar.zst', vk_doc: 'doc1_2', mirror_url: null },
    { format: 'arch', filename: 'rg.pkg.tar.zst', vk_doc: 'doc1_3', mirror_url: null },
  ];
  const hfMirror = [
    { format: 'tarball', filename: 'rg.tar.zst', vk_doc: null, mirror_url: 'https://huggingface.co/datasets/binariescc/binaries/resolve/main/rg/1.0/rg.tar.zst' },
    { format: 'arch', filename: 'rg.pkg.tar.zst', vk_doc: null, mirror_url: 'https://huggingface.co/datasets/binariescc/binaries/resolve/main/rg/1.0/rg.pkg.tar.zst' },
    { format: 'deb', filename: 'rg.deb', vk_doc: null, mirror_url: 'https://huggingface.co/datasets/binariescc/binaries/resolve/main/rg/1.0/rg.deb' },
    { format: 'rpm', filename: 'rg.rpm', vk_doc: null, mirror_url: 'https://huggingface.co/datasets/binariescc/binaries/resolve/main/rg/1.0/rg.rpm' },
  ];

  const { mergedArtifacts, hfMirrors } = mergeArtifactsAndMirrors(vkPrimary, hfMirror);
  assert.equal(mergedArtifacts.length, 4);
  assert.equal(mergedArtifacts[0].vk_doc, 'doc1_2');
  assert.equal(mergedArtifacts[0].mirror_url, hfMirror[0].mirror_url);
  assert.equal(mergedArtifacts[1].vk_doc, 'doc1_3');
  assert.equal(mergedArtifacts[1].mirror_url, hfMirror[1].mirror_url);
  assert.deepEqual(
    mergedArtifacts.map((a) => a.format),
    ['tarball', 'arch', 'deb', 'rpm']
  );
  assert.equal(hfMirrors.length, 1);
  assert.equal(hfMirrors[0].label, 'Hugging Face Hub');
});

test('SF primary + HF mirror preserves SF primary URL and appends HF-only formats', () => {
  const sfPrimary = [
    { format: 'tarball', filename: 'rg.tar.zst', vk_doc: null, mirror_url: 'https://downloads.sourceforge.net/project/binariescc/rg/1.0/rg.tar.zst' },
    { format: 'arch', filename: 'rg.pkg.tar.zst', vk_doc: null, mirror_url: 'https://downloads.sourceforge.net/project/binariescc/rg/1.0/rg.pkg.tar.zst' },
  ];
  const hfMirror = [
    { format: 'tarball', filename: 'rg.tar.zst', vk_doc: null, mirror_url: 'https://huggingface.co/datasets/binariescc/binaries/resolve/main/rg/1.0/rg.tar.zst' },
    { format: 'deb', filename: 'rg.deb', vk_doc: null, mirror_url: 'https://huggingface.co/datasets/binariescc/binaries/resolve/main/rg/1.0/rg.deb' },
  ];

  const { mergedArtifacts } = mergeArtifactsAndMirrors(sfPrimary, hfMirror);
  assert.equal(mergedArtifacts.length, 3);
  assert.equal(mergedArtifacts[0].mirror_url, sfPrimary[0].mirror_url);
  assert.equal(mergedArtifacts[2].format, 'deb');
});

test('HF-only rescue works when both SF and VK failed', () => {
  const hfMirror = [
    { format: 'tarball', filename: 'rg.tar.zst', vk_doc: null, mirror_url: 'https://huggingface.co/datasets/binariescc/binaries/resolve/main/rg/1.0/rg.tar.zst' },
    { format: 'arch', filename: 'rg.pkg.tar.zst', vk_doc: null, mirror_url: 'https://huggingface.co/datasets/binariescc/binaries/resolve/main/rg/1.0/rg.pkg.tar.zst' },
  ];
  const { mergedArtifacts } = mergeArtifactsAndMirrors([], hfMirror);
  assert.equal(mergedArtifacts.length, 2);
  assert.equal(mergedArtifacts[0].mirror_url, hfMirror[0].mirror_url);
});

test('signBody emits valid sha256 HMAC header format', () => {
  const sig = signBody('test-secret', '{"ok":true}');
  assert.match(sig, /^sha256=[a-f0-9]{64}$/);
  assert.equal(sig, signBody('test-secret', '{"ok":true}'));
  assert.notEqual(sig, signBody('other-secret', '{"ok":true}'));
});
