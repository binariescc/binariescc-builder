import assert from 'node:assert/strict';
import test from 'node:test';
import { mergeStorageOutputs, signBody } from '../scripts/notify-webhook.mjs';

test('HF primary produces all artifacts and Global CDN mirror entry', () => {
  const hfArtifacts = [
    { format: 'tarball', arch: 'x86_64', filename: 'rg.tar.zst', mirror_url: 'https://huggingface.co/datasets/binariescc/binaries/resolve/main/rg/1.0/rg.tar.zst' },
    { format: 'arch', arch: 'x86_64', filename: 'rg.pkg.tar.zst', mirror_url: 'https://huggingface.co/datasets/binariescc/binaries/resolve/main/rg/1.0/rg.pkg.tar.zst' },
    { format: 'deb', arch: 'x86_64', filename: 'rg.deb', mirror_url: 'https://huggingface.co/datasets/binariescc/binaries/resolve/main/rg/1.0/rg.deb' },
    { format: 'rpm', arch: 'x86_64', filename: 'rg.rpm', mirror_url: 'https://huggingface.co/datasets/binariescc/binaries/resolve/main/rg/1.0/rg.rpm' },
  ];

  const { mergedArtifacts, mirrors } = mergeStorageOutputs([
    { label: 'Hugging Face Hub', region: 'Global CDN', artifacts: hfArtifacts },
    { label: 'SourceForge FRS', region: 'Global Mirrors', artifacts: [] },
  ]);

  assert.equal(mergedArtifacts.length, 4);
  assert.deepEqual(
    mergedArtifacts.map((a) => a.format),
    ['tarball', 'arch', 'deb', 'rpm']
  );
  assert.equal(mirrors.length, 1);
  assert.equal(mirrors[0].label, 'Hugging Face Hub');
  assert.equal(mirrors[0].url, hfArtifacts[0].mirror_url);
});

test('HF primary + optional SF mirror keeps HF primary URLs and records both mirrors', () => {
  const hfArtifacts = [
    { format: 'tarball', arch: 'amd64', filename: 'rg.tar.zst', mirror_url: 'https://huggingface.co/datasets/binariescc/binaries/resolve/main/rg/1.0/rg.tar.zst' },
    { format: 'arch', arch: 'amd64', filename: 'rg.pkg.tar.zst', mirror_url: 'https://huggingface.co/datasets/binariescc/binaries/resolve/main/rg/1.0/rg.pkg.tar.zst' },
  ];
  const sfArtifacts = [
    { format: 'tarball', arch: 'x86_64', filename: 'rg.tar.zst', mirror_url: 'https://downloads.sourceforge.net/project/binariescc/rg/1.0/rg.tar.zst' },
    { format: 'deb', arch: 'x86_64', filename: 'rg.deb', mirror_url: 'https://downloads.sourceforge.net/project/binariescc/rg/1.0/rg.deb' },
  ];

  const { mergedArtifacts, mirrors } = mergeStorageOutputs([
    { label: 'Hugging Face Hub', region: 'Global CDN', artifacts: hfArtifacts },
    { label: 'SourceForge FRS', region: 'Global Mirrors', artifacts: sfArtifacts },
  ]);

  assert.equal(mergedArtifacts.length, 3);
  assert.equal(mergedArtifacts[0].arch, 'x86_64');
  assert.equal(mergedArtifacts[0].mirror_url, hfArtifacts[0].mirror_url);
  assert.equal(mergedArtifacts[2].format, 'deb');
  assert.equal(mergedArtifacts[2].mirror_url, sfArtifacts[1].mirror_url);
  assert.deepEqual(
    mirrors.map((m) => m.label),
    ['Hugging Face Hub', 'SourceForge FRS']
  );
});

test('Secondary storage rescues build if primary layer is empty', () => {
  const sfArtifacts = [
    { format: 'tarball', arch: 'x86_64', filename: 'rg.tar.zst', mirror_url: 'https://downloads.sourceforge.net/project/binariescc/rg/1.0/rg.tar.zst' },
  ];
  const { mergedArtifacts, mirrors } = mergeStorageOutputs([
    { label: 'Hugging Face Hub', region: 'Global CDN', artifacts: [] },
    { label: 'SourceForge FRS', region: 'Global Mirrors', artifacts: sfArtifacts },
  ]);

  assert.equal(mergedArtifacts.length, 1);
  assert.equal(mirrors.length, 1);
  assert.equal(mirrors[0].label, 'SourceForge FRS');
});

test('signBody emits valid sha256 HMAC header format', () => {
  const sig = signBody('test-secret', '{"ok":true}');
  assert.match(sig, /^sha256=[a-f0-9]{64}$/);
  assert.equal(sig, signBody('test-secret', '{"ok":true}'));
  assert.notEqual(sig, signBody('other-secret', '{"ok":true}'));
});
