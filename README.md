# binariescc-builder

Isolated Zero-VPS Linux package builder for [binaries.cc](https://binaries.cc).

Triggered strictly via `workflow_dispatch` from `binaries.cc/admin`.

## Pipeline
1. Checks runner disk space (`>= 18 GB` free on `RUNNER_TEMP`, pruning heavy runner caches only if needed) and installs `nFPM`.
2. Fetches source from temporary Google Drive staging buffer (`source_type=gdrive`) or direct HTTPS URL (`source_type=url`).
3. Runs `scripts/repack.sh`:
   - `.AppImage`: extracts via `--appimage-extract` (no FUSE), installs under `/opt/binariescc/<slug>/`, symlinks `/usr/bin/<slug>`, patches `.desktop` + icon, 0 dependencies.
   - Tarballs / ELF: detects main ELF (`bin_path` or automatic), installs standalone binary to `/usr/bin/<slug>` or multi-file tree to `/opt/binariescc/<slug>/`, runs `readelf -d` Arch dependency mapping + `deps_json` overrides.
   - Emits normalized `<slug>-<version>-<arch>.tar.zst` and Arch Linux `<slug>-<version>-<pkgrel>-<arch>.pkg.tar.zst` via `nFPM` with SHA-256 checksums and detached Ed25519 GPG signatures.
4. Streams each whole artifact to VK Docs via `scripts/upload-vk.mjs` (`web.api.vk.ru` `v=5.293` web2 backend → `pu.vk.ru/.../upload_doc.php`, O(1) RAM, IPv4-first, two-tier dead/cooldown shard tracking, automatic cleanup on failure; never logs tokens or raw VK URLs). If VK answers with a captcha (`error_code: 14`), the script solves it (`CAPTCHA_API_KEY` / `CAPTCHA_SOLVER_URL`) and retries the same call with `captcha_sid` + `captcha_key`.
5. Always deletes the temporary Google Drive staging file (`if: always()`).
6. Always sends an HMAC-SHA256 signed webhook callback to `binaries.cc/api/internal/webhook` (including exact sanitized error details on failure).

## Required GitHub Actions Secrets
- `VK_TOKEN` — long-lived VK Docs API token (`docs,offline`, primary or automatic fallback if `VK_WEB_TOKEN` expires)
- `VK_WEB_TOKEN` *(optional)* — fresh `vk.ru` web session `vk1.a...` token (`client_id=6287487`); auto-falls back to `VK_TOKEN` on expiry (`code 5`)
- `VK_GROUP_ID` *(optional)* — VK community ID if uploading to community docs
- `CAPTCHA_VLM_URL` *(optional variable)* — OpenAI-compatible endpoint base (e.g. `https://apindexx.duckdns.org:20525/v1`) for the vision-LLM captcha solver; takes priority over the other solvers
- `CAPTCHA_VLM_KEY` *(optional secret)* — bearer key for `CAPTCHA_VLM_URL`
- `CAPTCHA_VLM_MODEL` *(optional variable)* — vision model id (e.g. `DeepSeek V4.1 Flash`)
- `CAPTCHA_API_KEY` *(optional)* — API key of a 2captcha/rucaptcha/capmonster-compatible solver; used when VK returns a captcha (`error_code: 14`)
- `CAPTCHA_SERVICE` *(optional variable)* — solver host, default `rucaptcha.com`
- `CAPTCHA_SOLVER_URL` *(optional variable)* — custom HTTP solver endpoint (`POST {captcha_sid, captcha_img, captcha_type}` → `{captcha_key}`)
- `GPG_PRIVATE_KEY` — ASCII-armored Ed25519 signing key for Arch `pacman` packages
- `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `GOOGLE_REFRESH_TOKEN` — Google Drive `drive.file` staging access
- `WEBHOOK_URL` — `https://binaries.cc/api/internal/webhook`
- `WEBHOOK_SECRET` — shared HMAC-SHA256 secret matching Cloudflare Pages `WEBHOOK_SECRET`
