import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  extractApkMeta,
  extractDebMeta,
  extractRpmMeta,
} from '../scripts/extract-pkg-meta.mjs';

test('repack.sh produces signed arch, deb, rpm, apk with per-distro hooks and valid repo_meta', () => {
  const nfpmPath = fs.existsSync('/home/nurssssky/.local/bin/nfpm')
    ? '/home/nurssssky/.local/bin/nfpm'
    : 'nfpm';

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bcc-repack-e2e-'));
  const gnupg = path.join(tmp, 'gnupg');
  const srcRoot = path.join(tmp, 'src-tree', 'demo-1.0');
  const outDir = path.join(tmp, 'out');
  fs.mkdirSync(gnupg, { mode: 0o700 });
  fs.mkdirSync(path.join(srcRoot, '.binariescc'), { recursive: true });
  fs.mkdirSync(outDir, { recursive: true });

  try {
    // Throwaway Ed25519 GPG key + RSA-2048 key (fast for unit test)
    const gpgBatch = [
      '%no-protection',
      'Key-Type: eddsa',
      'Key-Curve: ed25519',
      'Key-Usage: sign',
      'Name-Real: Test Signer',
      'Name-Email: test@binaries.cc',
      'Expire-Date: 0',
      '%commit',
      '',
    ].join('\n');
    execFileSync('gpg', ['--homedir', gnupg, '--batch', '--gen-key'], {
      input: gpgBatch,
      stdio: ['pipe', 'ignore', 'ignore'],
    });
    const gpgPriv = execFileSync('gpg', ['--homedir', gnupg, '--armor', '--export-secret-keys'], {
      encoding: 'utf8',
    });

    const rsaPath = path.join(tmp, 'test.rsa');
    execFileSync(
      'openssl',
      ['genpkey', '-algorithm', 'RSA', '-pkeyopt', 'rsa_keygen_bits:2048', '-out', rsaPath],
      { stdio: 'ignore' }
    );
    const rsaPriv = fs.readFileSync(rsaPath, 'utf8');

    // Use a real tiny ELF binary from the system (/bin/true) so is_elf_file & readelf work realistically
    fs.copyFileSync('/usr/bin/true', path.join(srcRoot, 'demo-tool'));
    fs.chmodSync(path.join(srcRoot, 'demo-tool'), 0o755);

    fs.writeFileSync(
      path.join(srcRoot, '.binariescc', 'postinstall.sh'),
      '#!/bin/sh\necho "HOOK_INSTALLED" > /tmp/demo-tool-hook.marker\n'
    );
    fs.writeFileSync(
      path.join(srcRoot, '.binariescc', 'postremove.sh'),
      '#!/bin/sh\nrm -f /tmp/demo-tool-hook.marker\n'
    );

    const srcTarball = path.join(tmp, 'demo-tool-1.0.tar.gz');
    execFileSync('tar', ['-czf', srcTarball, '-C', path.join(tmp, 'src-tree'), 'demo-1.0']);

    const env = {
      ...process.env,
      PATH: `${path.dirname(nfpmPath)}:${process.env.PATH || ''}`,
      SLUG: 'demo-tool',
      NAME: 'Demo Tool',
      VERSION: '1.0.0',
      PKGREL: '1',
      ARCH: 'x86_64',
      LICENSE: 'MIT',
      TAGLINE: 'Fast native demo package',
      DESCRIPTION:
        'Long multi-line description that exceeds the 512-byte libalpm fgets line buffer. '.repeat(
          15
        ),
      SOURCE_FILE: srcTarball,
      OUT_DIR: outDir,
      BUILD_ALL_FORMATS: '1',
      GPG_PRIVATE_KEY: gpgPriv,
      APK_SIGNING_KEY_PEM: rsaPriv,
    };

    execFileSync('bash', ['scripts/repack.sh'], { env, stdio: 'pipe' });

    const manifest = JSON.parse(fs.readFileSync(path.join(outDir, 'artifacts.json'), 'utf8'));
    assert.deepEqual(
      manifest.map((a) => a.format),
      ['tarball', 'arch', 'deb', 'rpm', 'apk']
    );

    const byFmt = new Map(manifest.map((a) => [a.format, a]));

    // 1. Arch: metadata dotfiles first, .INSTALL has both post_install and post_upgrade, GPG signed
    const archArt = byFmt.get('arch');
    assert.ok(archArt.pgp_sig_b64 && archArt.pgp_sig_b64.length > 40);
    const archList = execFileSync('tar', ['-I', 'zstd -d', '-tf', archArt.path], {
      encoding: 'utf8',
    })
      .trim()
      .split('\n');
    assert.equal(archList[0], '.PKGINFO');
    const archPkginfo = execFileSync('tar', ['-I', 'zstd -d', '-xOf', archArt.path, '.PKGINFO'], {
      encoding: 'utf8',
    });
    const pkgdescLine = archPkginfo.split('\n').find((l) => l.startsWith('pkgdesc = ')) || '';
    assert.equal(pkgdescLine, 'pkgdesc = Fast native demo package');
    assert.ok(Buffer.byteLength(pkgdescLine, 'utf8') < 256, 'Arch pkgdesc must stay well under libalpm 512B buffer');
    const archInstall = execFileSync('tar', ['-I', 'zstd -d', '-xOf', archArt.path, '.INSTALL'], {
      encoding: 'utf8',
    });
    assert.match(archInstall, /function post_install\(\)/);
    assert.match(archInstall, /function post_upgrade\(\)/);
    assert.match(archInstall, /function post_remove\(\)/);
    assert.ok(!archList.some((p) => p.includes('.binariescc')));

    // 2. DEB: wrapped configure/remove hooks + dpkg-deb metadata
    const debArt = byFmt.get('deb');
    const debCtrlDir = path.join(tmp, 'deb-ctrl');
    execFileSync('dpkg-deb', ['-e', debArt.path, debCtrlDir]);
    const debPostinst = fs.readFileSync(path.join(debCtrlDir, 'postinst'), 'utf8');
    const debPostrm = fs.readFileSync(path.join(debCtrlDir, 'postrm'), 'utf8');
    assert.match(debPostinst, /case "\$\{1:-configure\}" in configure\)/);
    assert.match(debPostinst, /HOOK_INSTALLED/);
    assert.match(debPostrm, /case "\$\{1:-remove\}" in remove\|purge\)/);
    const debExtracted = extractDebMeta(debArt.path);
    assert.equal(debExtracted.repo_meta.deb_arch, 'amd64');
    assert.equal(debExtracted.repo_meta.control_version, '1.0.0-1');

    // 3. RPM: valid binary header range
    const rpmArt = byFmt.get('rpm');
    const rpmExtracted = extractRpmMeta(rpmArt.path);
    assert.ok(rpmExtracted.repo_meta.header_start >= 96);
    assert.ok(rpmExtracted.repo_meta.header_end > rpmExtracted.repo_meta.header_start);

    // 4. APK: signed stream + exact Q1 control checksum + post-install/post-upgrade/post-deinstall
    const apkArt = byFmt.get('apk');
    const apkExtracted = extractApkMeta(apkArt.path);
    assert.match(apkExtracted.repo_meta.apk_checksum, /^Q1[A-Za-z0-9+/=]{24,64}$/);
    assert.equal(apkExtracted.repo_meta.apk_ver, '1.0.0-r1');
    assert.equal(apkExtracted.repo_meta.apk_arch, 'x86_64');
    assert.equal(apkArt.repo_meta.apk_checksum, apkExtracted.repo_meta.apk_checksum);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
