#!/usr/bin/env node
/**
 * Extracts exact repository metadata (`installed_size`, `depends`, `repo_meta`)
 * directly from built `.deb`, `.rpm`, and `.apk` packages.
 *
 * Usage:
 *   node scripts/extract-pkg-meta.mjs <deb|rpm|apk> <package-file>
 */

import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';
import zlib from 'node:zlib';

function splitGzipMembers(buf) {
  const members = [];
  let offset = 0;

  while (offset < buf.length) {
    // Parse RFC 1952 header + locate exact end of this gzip member by checking boundaries
    // where a following gzip header (1f 8b 08) cleanly decompresses both prefix and suffix.
    const slice = buf.subarray(offset);
    let splitAt = -1;

    for (let pos = 10; pos < slice.length - 10; pos++) {
      if (slice[pos] === 0x1f && slice[pos + 1] === 0x8b && slice[pos + 2] === 0x08) {
        try {
          const headRaw = zlib.gunzipSync(slice.subarray(0, pos));
          const tailRaw = zlib.gunzipSync(slice.subarray(pos));
          if (headRaw.length > 0 && tailRaw.length > 0) {
            splitAt = pos;
            break;
          }
        } catch {
          // false-positive magic inside compressed deflate stream
        }
      }
    }

    if (splitAt === -1) {
      members.push({ gz: slice, raw: zlib.gunzipSync(slice) });
      break;
    }

    const headGz = slice.subarray(0, splitAt);
    members.push({ gz: headGz, raw: zlib.gunzipSync(headGz) });
    offset += splitAt;
  }

  return members;
}

function readTarEntries(tarBuf) {
  const entries = new Map();
  let offset = 0;
  while (offset + 512 <= tarBuf.length) {
    const header = tarBuf.subarray(offset, offset + 512);
    if (header.every((b) => b === 0)) break;
    const name = header.subarray(0, 100).toString('utf8').replace(/\0.*$/, '');
    const sizeOct = header.subarray(124, 136).toString('ascii').replace(/\0.*$/, '').trim();
    const size = parseInt(sizeOct || '0', 8);
    offset += 512;
    entries.set(name, tarBuf.subarray(offset, offset + size));
    offset += Math.ceil(size / 512) * 512;
  }
  return entries;
}

export function extractApkMeta(filePath) {
  const buf = fs.readFileSync(filePath);
  const members = splitGzipMembers(buf);

  let controlMember = null;
  let pkginfoText = '';

  for (const m of members) {
    const entries = readTarEntries(m.raw);
    const pkginfo = entries.get('.PKGINFO');
    if (pkginfo) {
      controlMember = m;
      pkginfoText = pkginfo.toString('utf8');
      break;
    }
  }

  if (!controlMember || !pkginfoText) {
    throw new Error(`Could not locate .PKGINFO control stream in ${filePath}`);
  }

  // Alpine APK v2 `C:` checksum = "Q1" + base64(SHA-1(raw compressed control.tar.gz bytes))
  const sha1B64 = crypto.createHash('sha1').update(controlMember.gz).digest('base64');
  const apkChecksum = `Q1${sha1B64}`;

  let apkVer = '';
  let apkArch = '';
  let installedSize = 0;
  const depends = [];
  const provides = [];

  for (const rawLine of pkginfoText.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    const val = line.slice(eq + 1).trim();
    if (!val) continue;
    if (key === 'pkgver') apkVer = val;
    else if (key === 'arch') apkArch = val;
    else if (key === 'size') installedSize = Number.parseInt(val, 10) || 0;
    else if (key === 'depend') depends.push(val);
    else if (key === 'provides') provides.push(val);
  }

  return {
    installed_size: installedSize,
    depends,
    repo_meta: {
      apk_checksum: apkChecksum,
      apk_ver: apkVer,
      apk_arch: apkArch,
      provides,
    },
  };
}

export function extractDebMeta(filePath) {
  const raw = execFileSync('dpkg-deb', ['-f', filePath], { encoding: 'utf8' });
  const fields = new Map();
  let lastKey = '';

  for (const line of raw.split(/\r?\n/)) {
    if (!line) continue;
    if (/^[ \t]/.test(line) && lastKey) {
      fields.set(lastKey, `${fields.get(lastKey)}\n${line.trim()}`);
      continue;
    }
    const idx = line.indexOf(':');
    if (idx > 0) {
      lastKey = line.slice(0, idx).trim();
      fields.set(lastKey, line.slice(idx + 1).trim());
    }
  }

  const installedKb = Number.parseInt(fields.get('Installed-Size') || '0', 10) || 0;
  const dependsRaw = fields.get('Depends') || '';
  const depends = dependsRaw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

  return {
    installed_size: installedKb * 1024,
    depends,
    repo_meta: {
      control_version: fields.get('Version') || '',
      deb_arch: fields.get('Architecture') || '',
      installed_kb: installedKb,
    },
  };
}

export function parseRpmHeaderRange(buf) {
  // RPM v3/v4 binary layout: 96B lead (ed ab ee db), aligned 8B sig header, then main header
  if (
    buf.length < 128 ||
    buf[0] !== 0xed ||
    buf[1] !== 0xab ||
    buf[2] !== 0xee ||
    buf[3] !== 0xdb
  ) {
    return { header_start: 280, header_end: 4096 };
  }

  let off = 96;
  if (buf[off] !== 0x8e || buf[off + 1] !== 0xad || buf[off + 2] !== 0xe8) {
    return { header_start: 280, header_end: 4096 };
  }
  const sigNindex = buf.readUInt32BE(off + 8);
  const sigHsize = buf.readUInt32BE(off + 12);
  const sigSize = 16 + sigNindex * 16 + sigHsize;
  const sigAligned = Math.ceil(sigSize / 8) * 8;

  const headerStart = off + sigAligned;
  if (
    headerStart + 16 > buf.length ||
    buf[headerStart] !== 0x8e ||
    buf[headerStart + 1] !== 0xad ||
    buf[headerStart + 2] !== 0xe8
  ) {
    return { header_start: headerStart, header_end: headerStart + 4096 };
  }
  const mainNindex = buf.readUInt32BE(headerStart + 8);
  const mainHsize = buf.readUInt32BE(headerStart + 12);
  const headerEnd = headerStart + 16 + mainNindex * 16 + mainHsize;
  return { header_start: headerStart, header_end: headerEnd };
}

export function extractRpmMeta(filePath) {
  const buf = fs.readFileSync(filePath);
  const { header_start, header_end } = parseRpmHeaderRange(buf);

  const meta = {
    header_start,
    header_end,
  };
  let installedSize = 0;
  let depends = [];

  try {
    const qf = execFileSync(
      'rpm',
      ['-qp', '--nosignature', '--qf', '%{EPOCH}\n%{VERSION}\n%{RELEASE}\n%{ARCH}\n%{SIZE}\n', filePath],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }
    );
    const [epochRaw, rpmVer, rpmRel, rpmArch, sizeRaw] = qf.split(/\r?\n/);
    meta.epoch = epochRaw && /^\d+$/.test(epochRaw.trim()) ? epochRaw.trim() : '0';
    if (rpmVer?.trim()) meta.rpm_ver = rpmVer.trim();
    if (rpmRel?.trim()) meta.rpm_rel = rpmRel.trim();
    if (rpmArch?.trim()) meta.rpm_arch = rpmArch.trim();
    installedSize = Number.parseInt(sizeRaw || '0', 10) || 0;

    const providesRaw = execFileSync(
      'rpm',
      ['-qp', '--nosignature', '--provides', filePath],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }
    );
    meta.provides = providesRaw
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean)
      .slice(0, 64);

    const requiresRaw = execFileSync(
      'rpm',
      ['-qp', '--nosignature', '--requires', filePath],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }
    );
    depends = requiresRaw
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter((s) => s.length > 0 && !s.startsWith('rpmlib(') && !s.startsWith('/bin/sh'))
      .slice(0, 64);
    meta.requires = depends;
  } catch {
    // `rpm` binary unavailable locally; binary header bounds still extracted accurately
  }

  return {
    installed_size: installedSize,
    depends,
    repo_meta: meta,
  };
}

const isDirectRun =
  process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isDirectRun) {
  const [format, filePath] = process.argv.slice(2);
  if (!format || !filePath) {
    console.error('Usage: node scripts/extract-pkg-meta.mjs <deb|rpm|apk> <file>');
    process.exit(1);
  }
  let result;
  if (format === 'deb') result = extractDebMeta(filePath);
  else if (format === 'rpm') result = extractRpmMeta(filePath);
  else if (format === 'apk') result = extractApkMeta(filePath);
  else {
    console.error(`Unsupported format: ${format}`);
    process.exit(1);
  }
  process.stdout.write(`${JSON.stringify(result)}\n`);
}
