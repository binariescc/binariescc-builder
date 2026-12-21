# binariescc-builder

Isolated Zero-VPS Linux package builder for [binaries.cc](https://binaries.cc).

Triggered via `workflow_dispatch` from `binaries.cc/admin`.

## Pipeline
1. Checks runner disk space (`>= 18 GB` free on `RUNNER_TEMP`, pruning heavy runner caches only if needed) and installs `nFPM`.
2. Fetches source from temporary Google Drive staging buffer (`source_type=gdrive`) or direct HTTPS URL (`source_type=url`).
3. Runs `scripts/repack.sh`:
   - `.AppImage`: extracts via `--appimage-extract` (no FUSE), installs under `/opt/binariescc/<slug>/` (or `install_dir`), symlinks `/usr/bin/<slug>`, patches `.desktop` + icon, 0 default dependencies.
   - Tarballs / ELF: detects main ELF (`bin_path` or automatic), installs standalone binary to `/usr/bin/<slug>` or multi-file tree to `/opt/binariescc/<slug>/` (or validated `install_dir` under `/opt/<name>`), maps Arch ELF dependencies via `readelf -d` + `deps_json` / `arch_deps` overrides.
   - Optional `.binariescc/postinstall.sh` and `.binariescc/postremove.sh` hooks are syntax-checked (`sh -n`), stripped from the shipped payload, and wired into `nFPM` `scripts`.
   - Uses per-packager `overrides` in `nfpm.yaml` so Arch dependencies (`overrides.archlinux.depends`) never pollute `.deb` / `.rpm` packages.
   - Emits normalized `<slug>-<version>-<arch>.tar.zst`, GPG-signed Arch `<slug>-<version>-<pkgrel>-<arch>.pkg.tar.zst`, plus `.deb` and `.rpm` when `BUILD_ALL_FORMATS=1`.
4. Uploads artifacts across three resilient storage tiers:
   - **SourceForge FRS** (`scripts/upload-sf.mjs`): primary SFTP + resumable `rsync` over Ed25519 SSH (`downloads.sourceforge.net`).
   - **VK Docs** (`scripts/upload-vk.mjs`): fallback for `tarball` / `arch` when SourceForge fails (fail-fast on fatal VK API codes `5/9/14/15`).
   - **Hugging Face Hub** (`scripts/upload-hf.mjs`): always mirrors all formats (`tarball`, `arch`, `deb`, `rpm`) to dataset `binariescc/binaries` using O(1) RAM LFS streaming (`huggingface.co/datasets/.../resolve/main/...`).
5. Always deletes the temporary Google Drive staging file (`if: always() && source_type == 'gdrive'`) so failed builds never exhaust Drive quota.
6. Always sends an HMAC-SHA256 signed webhook callback (`scripts/notify-webhook.mjs`) to `binaries.cc/api/internal/webhook`, attaching Hugging Face CDN `mirror_url` onto VK fallback artifacts and appending HF-only `deb`/`rpm` formats.

## Required GitHub Actions Secrets
- `HF_TOKEN` — fine-grained Hugging Face token with write access to `binariescc/binaries`
- `SF_USERNAME` — SourceForge personal username (`binariescc`)
- `SF_PROJECT` — SourceForge project unixname (`binariescc`)
- `SF_SSH_KEY` — Ed25519 private SSH key registered in SourceForge Shell Services
- `VK_TOKEN` — long-lived VK Docs API token (`docs,offline`, fallback backend)
- `VK_WEB_TOKEN` *(optional)* — fresh `vk.ru` web session token; auto-falls back to `VK_TOKEN` on expiry (`code 5`)
- `VK_GROUP_ID` *(optional)* — VK community ID for community docs uploads
- `GPG_PRIVATE_KEY` — ASCII-armored Ed25519 signing key for Arch `pacman` packages
- `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `GOOGLE_REFRESH_TOKEN` — Google Drive `drive.file` staging access
- `WEBHOOK_URL` — `https://binaries.cc/api/internal/webhook`
- `WEBHOOK_SECRET` — shared HMAC-SHA256 secret matching Cloudflare Pages `WEBHOOK_SECRET`

## Tests
```bash
node --test tests/*.test.mjs
```
