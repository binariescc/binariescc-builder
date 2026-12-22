# binariescc-builder

Automated Linux package builder for [binaries.cc](https://binaries.cc) running on GitHub Actions (`workflow_dispatch`).

## Pipeline

1. **Source download (`scripts/source-stage.mjs download`)** — streams a staged Google Drive archive or direct `https://` release URL to disk (`O(1)` RAM, retry with atomic `.part` rename).
2. **Repack & sign (`scripts/repack.sh` + `scripts/extract-pkg-meta.mjs`)** — produces clean native artifacts via `nFPM` + multi-threaded `zstd -T0`:
   - Portable `.tar.zst`
   - GPG-signed Arch Linux `.pkg.tar.zst` (Ed25519 detached signature, metadata dotfiles ordered first, `post_install` mirrored to `post_upgrade`)
   - Debian/Ubuntu `.deb` (with `configure` / `remove|purge` lifecycle hook wrappers + `dpkg-deb` metadata)
   - GPG-signed Fedora/RHEL `.rpm` (with `$1 == 0` `%postun` upgrade guard + RPM header metadata)
   - RSA-4096 signed Alpine Linux `.apk` (with `.post-install` + `.post-upgrade` + `.post-deinstall` + exact `Q1...` control checksum)
3. **Storage upload:**
   - **Hugging Face Hub (`scripts/upload-hf.mjs`, primary)** — uploads all formats to `<HF_DATASET>` (default `binariescc/binaries`) in **one atomic commit** (batch `preupload` → batch Git LFS + streaming S3 `PUT` + LFS `verify` → single NDJSON commit).
   - **SourceForge FRS (`scripts/upload-sf.mjs`, opt-in mirror)** — disabled by default; enable via repository variable `ENABLE_SF_UPLOAD=1` with `SF_USERNAME`, `SF_PROJECT`, and `SF_SSH_KEY`.
4. **Drive staging cleanup (`scripts/source-stage.mjs cleanup`)** — runs with `if: always()` for `gdrive` sources so failed runs never leak Google Drive quota.
5. **Webhook notification (`scripts/notify-webhook.mjs`)** — merges storage layer outputs and sends an HMAC-SHA256 signed payload (`X-Signature-256`) to `binaries.cc/api/internal/webhook`.

## Required GitHub Secrets

| Secret | Purpose |
| :--- | :--- |
| `HF_TOKEN` | Fine-grained Hugging Face token with write access to `binariescc/binaries` |
| `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `GOOGLE_REFRESH_TOKEN` | Google Drive staging buffer download & automatic cleanup |
| `GPG_PRIVATE_KEY` | Unified Ed25519 OpenPGP signing key for Arch `.pkg.tar.zst` and Fedora/RHEL `.rpm` packages |
| `APK_SIGNING_KEY_PEM` | RSA-4096 private key (PEM) for signing Alpine `.apk` packages (`binariescc.rsa.pub`) |
| `WEBHOOK_URL`, `WEBHOOK_SECRET` | Signed callback to `https://binaries.cc/api/internal/webhook` |

### Optional Repository Variables & Mirror Secrets

| Name | Type | Purpose |
| :--- | :--- | :--- |
| `HF_DATASET` | Variable | Override target HF dataset (default: `binariescc/binaries`) |
| `ENABLE_SF_UPLOAD` | Variable | Set to `1` to enable optional SourceForge FRS mirroring |
| `SF_USERNAME`, `SF_PROJECT`, `SF_SSH_KEY` | Secrets | Credentials for optional SourceForge FRS mirror |

## Optional Packaging Inputs

- `install_dir`: custom install root under `/opt/<name>` (forces `LAYOUT=opt`).
- `arch_deps`: space-separated Arch dependency override.
- `.binariescc/postinstall.sh` / `.binariescc/postremove.sh` inside the source archive: validated with `sh -n`, stripped from the payload tree, and wired into `nFPM` scripts for all package formats.

## Local Checks & Tests

```bash
bash -n scripts/repack.sh
for f in scripts/*.mjs scripts/lib/*.mjs; do node --check "$f"; done
node --test tests/*.test.mjs
```

## License

Licensed under the **[GNU General Public License v3.0 (GPL-3.0)](./LICENSE)**.
