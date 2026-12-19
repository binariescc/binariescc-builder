# binariescc-builder

Isolated Zero-VPS Linux package builder for [binaries.cc](https://binaries.cc).

Triggered strictly via `workflow_dispatch` from `binaries.cc/admin`.

## Pipeline
1. Frees ~30+ GB on `ubuntu-24.04` runner (supports upstream archives/AppImages up to 4 GB).
2. Fetches source from temporary Google Drive staging buffer (`source_type=gdrive`) or direct HTTPS URL (`source_type=url`).
3. Runs `scripts/repack.sh`:
   - `.AppImage`: extracts via `--appimage-extract` (no FUSE), installs under `/opt/binariescc/<slug>/`, symlinks `/usr/bin/<slug>`, patches `.desktop` + icon, 0 dependencies.
   - Tarballs / ELF: detects main ELF (`bin_path` or automatic), installs standalone binary to `/usr/bin/<slug>` or multi-file tree to `/opt/binariescc/<slug>/`, runs `readelf -d` dependency mapping + `deps_json` overrides.
   - Emits normalized `<slug>-<version>-<arch>.tar.zst` and Arch Linux `<slug>-<version>-1-<arch>.pkg.tar.zst` via `nFPM` with SHA-256 checksums and detached Ed25519 GPG signatures.
4. Streams artifacts to VK Docs via `scripts/upload-vk.mjs` (`fs.createReadStream`, O(1) RAM, IPv4-first, `Expect: 100-continue`, bad-shard skipping across up to 12 attempts; files >140 MiB are streamed as 128 MiB chunks and concatenated on the fly by `binaries.cc` Cloudflare Pages Functions, never logging raw VK URLs or tokens).
5. Always deletes the temporary Google Drive staging file (`if: always()`).
6. Always sends an HMAC-SHA256 signed webhook callback to `binaries.cc/api/internal/webhook`.

## Required GitHub Actions Secrets
- `VK_TOKEN` — VK Docs API token (`docs,offline`)
- `VK_GROUP_ID` *(optional)* — VK community ID if uploading to community docs
- `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `GOOGLE_REFRESH_TOKEN` — Google Drive `drive.file` staging access
- `WEBHOOK_URL` — `https://binaries.cc/api/internal/webhook`
- `WEBHOOK_SECRET` — shared HMAC-SHA256 secret matching Cloudflare Pages `WEBHOOK_SECRET`
