#!/usr/bin/env bash
set -euo pipefail

# Repacks a Linux AppImage, tarball (.tar.gz/.tar.xz/.tar.zst/.tbz/.zip), or raw ELF
# into clean native Linux artifacts:
#   1. tarball (.tar.zst)
#   2. arch    (.pkg.tar.zst via nFPM + detached Ed25519 GPG signature)
#   3. deb/rpm/apk (when BUILD_ALL_FORMATS=1, signed + per-distro hook wrappers + repo_meta)
#
# Required env vars:
#   SLUG, NAME, VERSION, ARCH, LICENSE, DESCRIPTION, SOURCE_FILE, OUT_DIR
# Optional env vars:
#   BIN_PATH, DEPS_JSON, HOMEPAGE
#   INSTALL_DIR    install root inside /opt (default: /opt/binariescc/<slug>)
#   LAYOUT         auto|single|opt  (default: auto; "opt" = always install tree under INSTALL_DIR)
#   ARCH_DEPS      space separated list of arch dependencies (overrides auto-detection)

: "${SLUG:?SLUG is required}"
: "${NAME:?NAME is required}"
: "${VERSION:?VERSION is required}"
: "${PKGREL:=1}"
: "${ARCH:=x86_64}"
: "${LICENSE:=MIT}"
: "${DESCRIPTION:=${NAME} for Linux}"
: "${TAGLINE:=}"
: "${SOURCE_FILE:?SOURCE_FILE is required}"
: "${OUT_DIR:?OUT_DIR is required}"
: "${BIN_PATH:=}"
: "${DEPS_JSON:=}"
: "${HOMEPAGE:=https://binaries.cc}"
: "${PACKAGER_ID:=binaries.cc <maintainers@binaries.cc>}"

fail() {
  local msg="$1"
  if [[ -n "${ERROR_FILE:-}" ]]; then
    mkdir -p "$(dirname "$ERROR_FILE")" 2>/dev/null || true
    printf '%s\n' "$msg" > "$ERROR_FILE" 2>/dev/null || true
  fi
  echo "ERROR: $msg" >&2
  exit 1
}

if [[ ! "$PKGREL" =~ ^[1-9][0-9]*$ ]]; then
  fail "Invalid PKGREL '$PKGREL'"
fi

if [[ ! "$SLUG" =~ ^[a-z0-9][a-z0-9-]{0,63}$ ]]; then
  fail "Invalid SLUG '$SLUG'"
fi

if [[ ! -f "$SOURCE_FILE" ]]; then
  fail "SOURCE_FILE not found: $SOURCE_FILE"
fi

WORK_DIR="$(mktemp -d "${RUNNER_TEMP:-${TMPDIR:-/tmp}}/binariescc-repack.XXXXXX")"
trap 'rm -rf "$WORK_DIR"' EXIT

STAGE_DIR="$WORK_DIR/stage"
EXTRACT_DIR="$WORK_DIR/extract"
mkdir -p "$STAGE_DIR" "$EXTRACT_DIR" "$OUT_DIR"

# Normalize architecture label for nFPM
case "$ARCH" in
  x86_64|amd64) NFPM_ARCH="amd64"; PKG_ARCH="x86_64" ;;
  aarch64|arm64) NFPM_ARCH="arm64"; PKG_ARCH="aarch64" ;;
  *) fail "Unsupported ARCH '$ARCH'" ;;
esac

# Normalize version for Arch Linux pkgver (strip leading v, replace hyphens/spaces)
CLEAN_VER="${VERSION#v}"
ARCH_PKGVER="${CLEAN_VER//-/.}"
ARCH_PKGVER="${ARCH_PKGVER// /.}"

SOURCE_BASENAME="$(basename "$SOURCE_FILE")"
SOURCE_LOWER="$(printf '%s' "$SOURCE_BASENAME" | tr '[:upper:]' '[:lower:]')"

IS_APPIMAGE=0
if [[ "$SOURCE_LOWER" == *.appimage ]]; then
  IS_APPIMAGE=1
fi

ARCH_DEPS_OVERRIDE="${ARCH_DEPS:-}"
OPT_DEST="/opt/binariescc/$SLUG/"
if [[ -n "${INSTALL_DIR:-}" ]]; then
  CLEAN_INSTALL_DIR="${INSTALL_DIR%/}"
  if [[ ! "$CLEAN_INSTALL_DIR" =~ ^/opt/[a-zA-Z0-9._-]+(/[a-zA-Z0-9._-]+)*$ ]] || [[ "$CLEAN_INSTALL_DIR" == *".."* ]]; then
    fail "INSTALL_DIR must be a safe path under /opt/<name> (got: $INSTALL_DIR)"
  fi
  OPT_DEST="${CLEAN_INSTALL_DIR}/"
fi

# ---------------------------------------------------------------------------
# Map common ELF SONAMEs to Arch Linux package names
# ---------------------------------------------------------------------------
declare -A LIB_TO_ARCH=(
  ["libc.so.6"]="glibc"
  ["libm.so.6"]="glibc"
  ["libpthread.so.0"]="glibc"
  ["libdl.so.2"]="glibc"
  ["librt.so.1"]="glibc"
  ["libstdc++.so.6"]="gcc-libs"
  ["libgcc_s.so.1"]="gcc-libs"
  ["libz.so.1"]="zlib"
  ["libzstd.so.1"]="zstd"
  ["libbz2.so.1.0"]="bzip2"
  ["liblzma.so.5"]="xz"
  ["libssl.so.3"]="openssl"
  ["libcrypto.so.3"]="openssl"
  ["libcurl.so.4"]="curl"
  ["libsqlite3.so.0"]="sqlite"
  ["libexpat.so.1"]="expat"
  ["libffi.so.8"]="libffi"
  ["libdbus-1.so.3"]="dbus"
  ["libudev.so.1"]="systemd-libs"
  ["libglib-2.0.so.0"]="glib2"
  ["libgobject-2.0.so.0"]="glib2"
  ["libgio-2.0.so.0"]="glib2"
  ["libgtk-3.so.0"]="gtk3"
  ["libgtk-4.so.1"]="gtk4"
  ["libadwaita-1.so.0"]="libadwaita"
  ["libfontconfig.so.1"]="fontconfig"
  ["libfreetype.so.6"]="freetype2"
  ["libharfbuzz.so.0"]="harfbuzz"
  ["libpng16.so.16"]="libpng"
  ["libjpeg.so.8"]="libjpeg-turbo"
  ["libwebp.so.7"]="libwebp"
  ["libX11.so.6"]="libx11"
  ["libxcb.so.1"]="libxcb"
  ["libxkbcommon.so.0"]="libxkbcommon"
  ["libwayland-client.so.0"]="wayland"
  ["libdrm.so.2"]="libdrm"
  ["libgbm.so.1"]="mesa"
  ["libGL.so.1"]="libglvnd"
  ["libEGL.so.1"]="libglvnd"
  ["libvulkan.so.1"]="vulkan-icd-loader"
  ["libasound.so.2"]="alsa-lib"
  ["libpulse.so.0"]="libpulse"
  ["libpipewire-0.3.so.0"]="libpipewire"
  ["libSDL2-2.0.so.0"]="sdl2"
)

detect_arch_deps() {
  local elf_path="$1"
  local bundle_root="$2"
  local -A bundled_libs=()
  local -A resolved_deps=()

  # Collect all shared objects shipped inside the archive itself so we don't double-require them
  if [[ -n "$bundle_root" && -d "$bundle_root" ]]; then
    while IFS= read -r -d '' so_file; do
      bundled_libs["$(basename "$so_file")"]=1
    done < <(find "$bundle_root" -type f -name '*.so*' -print0 2>/dev/null || true)
  fi

  if command -v readelf >/dev/null 2>&1; then
    while IFS= read -r needed; do
      [[ -z "$needed" ]] && continue
      [[ -n "${bundled_libs[$needed]:-}" ]] && continue
      local pkg="${LIB_TO_ARCH[$needed]:-}"
      if [[ -n "$pkg" ]]; then
        resolved_deps["$pkg"]=1
      fi
    done < <(
      LC_ALL=C readelf -d "$elf_path" 2>/dev/null \
        | sed -n 's/.*(NEEDED).*Shared library: \[\([^]]*\)\].*/\1/p'
    )
  fi

  # Merge optional DEPS_JSON (supports {"arch": [...]} or plain ["pkg1", "pkg2"])
  if [[ -n "$DEPS_JSON" ]]; then
    while IFS= read -r extra_dep; do
      [[ -n "$extra_dep" ]] && resolved_deps["$extra_dep"]=1
    done < <(
      jq -r '
        if type == "array" then .[]
        elif type == "object" and (.arch | type == "array") then .arch[]
        else empty
        end
      ' <<<"$DEPS_JSON" 2>/dev/null || true
    )
  fi

  if [[ "${#resolved_deps[@]}" -gt 0 ]]; then
    printf '%s\n' "${!resolved_deps[@]}" | sed '/^$/d' | sort -u
  fi
}

is_elf_file() {
  local target="$1"
  [[ -f "$target" ]] || return 1
  local magic
  magic="$(od -An -tx1 -N4 "$target" 2>/dev/null | tr -d ' \n')"
  [[ "$magic" == "7f454c46" ]]
}

# Build nfpm contents array entries as JSON objects for clean YAML emission
CONTENTS_JSON="[]"
append_content() {
  local obj="$1"
  CONTENTS_JSON="$(jq --argjson item "$obj" '. + [$item]' <<<"$CONTENTS_JSON")"
}

ARCH_DEPS=()
if [[ -n "$ARCH_DEPS_OVERRIDE" ]]; then
  read -r -a ARCH_DEPS <<<"$ARCH_DEPS_OVERRIDE"
fi
HOOK_STAGE=""
HOOK_POSTINSTALL=""
HOOK_POSTREMOVE=""
HOOK_DEB_POSTINSTALL=""
HOOK_DEB_POSTREMOVE=""
HOOK_RPM_POSTREMOVE=""
IS_TAR_ZST=0
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
TARBALL_OUT="$OUT_DIR/${SLUG}-${CLEAN_VER}-${PKG_ARCH}.tar.zst"
ARCH_OUT="$OUT_DIR/${SLUG}-${ARCH_PKGVER}-${PKGREL}-${PKG_ARCH}.pkg.tar.zst"

# Wrap a POSIX hook body inside a safe distro lifecycle guard (e.g., deb configure, rpm $1==0)
wrap_posix_hook() {
  local src="$1"
  local dst="$2"
  local guard_open="$3"
  local guard_close="$4"
  {
    printf '#!/bin/sh\n'
    printf '%s\n' "$guard_open"
    # Strip optional leading shebang line from the inner script body
    sed '1{/^#!/d}' "$src"
    printf '\n%s\n' "$guard_close"
  } > "$dst"
  chmod +x "$dst"
  sh -n "$dst" || fail "Invalid generated hook wrapper syntax in $(basename "$dst")"
}

# ---------------------------------------------------------------------------
# Branch 1: AppImage -> --appimage-extract into /opt/binariescc/<slug>/ (0 deps, no FUSE)
# ---------------------------------------------------------------------------
if [[ "$IS_APPIMAGE" -eq 1 ]]; then
  echo "Detected AppImage: extracting squashfs-root (no FUSE required)..."
  cp "$SOURCE_FILE" "$EXTRACT_DIR/input.AppImage"
  chmod +x "$EXTRACT_DIR/input.AppImage"
  (
    cd "$EXTRACT_DIR"
    ./input.AppImage --appimage-extract >/dev/null
  )

  if [[ ! -d "$EXTRACT_DIR/squashfs-root" ]]; then
    fail "AppImage extraction did not produce squashfs-root"
  fi

  OPT_STAGE="$STAGE_DIR/opt-payload"
  mv "$EXTRACT_DIR/squashfs-root" "$OPT_STAGE"
  chmod +x "$OPT_STAGE/AppRun" 2>/dev/null || true

  append_content "$(jq -n --arg src "$OPT_STAGE/" --arg dst "${OPT_DEST}" \
    '{src: $src, dst: $dst, type: "tree"}')"
  append_content "$(jq -n --arg src "${OPT_DEST%/}/AppRun" --arg dst "/usr/bin/$SLUG" \
    '{src: $src, dst: $dst, type: "symlink"}')"

  # Extract and patch .desktop file if present
  DESKTOP_SRC="$(find "$OPT_STAGE" -maxdepth 2 -name '*.desktop' -type f | head -n 1 || true)"
  if [[ -n "$DESKTOP_SRC" ]]; then
    DESKTOP_OUT="$STAGE_DIR/${SLUG}.desktop"
    sed -E \
      -e "s|^Exec=.*|Exec=/usr/bin/${SLUG} %U|" \
      -e "s|^Icon=.*|Icon=${SLUG}|" \
      "$DESKTOP_SRC" > "$DESKTOP_OUT"
    append_content "$(jq -n --arg src "$DESKTOP_OUT" --arg dst "/usr/share/applications/${SLUG}.desktop" \
      '{src: $src, dst: $dst}')"
  fi

  # Extract best icon (SVG or largest PNG) if present
  ICON_SVG="$(find "$OPT_STAGE" -maxdepth 3 -name '*.svg' -type f | head -n 1 || true)"
  ICON_PNG="$(find "$OPT_STAGE" -maxdepth 3 -name '*.png' -type f -printf '%s %p\n' 2>/dev/null | sort -rn | head -n 1 | cut -d' ' -f2- || true)"
  if [[ -n "$ICON_SVG" ]]; then
    append_content "$(jq -n --arg src "$ICON_SVG" --arg dst "/usr/share/icons/hicolor/scalable/apps/${SLUG}.svg" \
      '{src: $src, dst: $dst}')"
  elif [[ -n "$ICON_PNG" ]]; then
    append_content "$(jq -n --arg src "$ICON_PNG" --arg dst "/usr/share/icons/hicolor/256x256/apps/${SLUG}.png" \
      '{src: $src, dst: $dst}')"
  fi

  # Package standalone portable tarball (.tar.zst) from extracted AppImage payload
  echo "Building portable tarball: $(basename "$TARBALL_OUT")"
  tar -I 'zstd -T0 -6' -cf "$TARBALL_OUT" -C "$OPT_STAGE" .

  # AppImage bundles its runtime libraries -> 0 mandatory deps (only optional DEPS_JSON / ARCH_DEPS overrides)
  if [[ -z "$ARCH_DEPS_OVERRIDE" && -n "$DEPS_JSON" ]]; then
    mapfile -t ARCH_DEPS < <(
      jq -r 'if type == "array" then .[] elif (.arch | type == "array") then .arch[] else empty end' <<<"$DEPS_JSON" 2>/dev/null | sort -u
    )
  fi
else
  # ---------------------------------------------------------------------------
  # Branch 2: Archive (.tar.gz/.tar.xz/.tar.zst/.tbz/.zip) or raw ELF binary
  # ---------------------------------------------------------------------------
  case "$SOURCE_LOWER" in
    *.tar.gz|*.tgz)
      tar -xzf "$SOURCE_FILE" -C "$EXTRACT_DIR"
      ;;
    *.tar.xz|*.txz)
      tar -xJf "$SOURCE_FILE" -C "$EXTRACT_DIR"
      ;;
    *.tar.zst|*.tzst)
      tar -I 'zstd -d -T0' -xf "$SOURCE_FILE" -C "$EXTRACT_DIR"
      IS_TAR_ZST=1
      ;;
    *.tar.bz2|*.tbz|*.tbz2)
      tar -xjf "$SOURCE_FILE" -C "$EXTRACT_DIR"
      ;;
    *.zip)
      unzip -q "$SOURCE_FILE" -d "$EXTRACT_DIR"
      ;;
    *)
      if is_elf_file "$SOURCE_FILE"; then
        cp "$SOURCE_FILE" "$EXTRACT_DIR/$SLUG"
        chmod +x "$EXTRACT_DIR/$SLUG"
      else
        fail "Unsupported archive/file format: $SOURCE_BASENAME"
      fi
      ;;
  esac

  # Unwrap single top-level directory if present
  PAYLOAD_ROOT="$EXTRACT_DIR"
  TOP_ENTRIES=()
  while IFS= read -r -d '' entry; do
    TOP_ENTRIES+=("$entry")
  done < <(find "$EXTRACT_DIR" -mindepth 1 -maxdepth 1 -print0)

  if [[ "${#TOP_ENTRIES[@]}" -eq 1 && -d "${TOP_ENTRIES[0]}" ]]; then
    PAYLOAD_ROOT="${TOP_ENTRIES[0]}"
  fi

  # Optional .binariescc/{postinstall,postremove}.sh hooks (nFPM scripts) — staged and stripped
  # BEFORE the portable tarball is built, so hooks never ship inside payload files.
  RAW_POSTINSTALL=""
  RAW_POSTREMOVE=""
  if [[ -f "$PAYLOAD_ROOT/.binariescc/postinstall.sh" ]]; then
    RAW_POSTINSTALL="$PAYLOAD_ROOT/.binariescc/postinstall.sh"
  elif [[ -f "$PAYLOAD_ROOT/.binariescc/postinstall" ]]; then
    RAW_POSTINSTALL="$PAYLOAD_ROOT/.binariescc/postinstall"
  fi
  if [[ -f "$PAYLOAD_ROOT/.binariescc/postremove.sh" ]]; then
    RAW_POSTREMOVE="$PAYLOAD_ROOT/.binariescc/postremove.sh"
  elif [[ -f "$PAYLOAD_ROOT/.binariescc/postremove" ]]; then
    RAW_POSTREMOVE="$PAYLOAD_ROOT/.binariescc/postremove"
  fi
  if [[ -n "$RAW_POSTINSTALL" || -n "$RAW_POSTREMOVE" ]]; then
    HOOK_STAGE="$WORK_DIR/hook"
    mkdir -p "$HOOK_STAGE"
    if [[ -n "$RAW_POSTINSTALL" ]]; then
      cp "$RAW_POSTINSTALL" "$HOOK_STAGE/postinstall.sh"
      chmod +x "$HOOK_STAGE/postinstall.sh"
      sh -n "$HOOK_STAGE/postinstall.sh" || fail "Invalid POSIX shell syntax in .binariescc/postinstall.sh"
      HOOK_POSTINSTALL="$HOOK_STAGE/postinstall.sh"
      # Debian dpkg passes "configure" on both install and upgrade (skip on abort-upgrade/abort-remove)
      wrap_posix_hook \
        "$HOOK_POSTINSTALL" \
        "$HOOK_STAGE/deb-postinstall.sh" \
        'case "${1:-configure}" in configure)' \
        ';; *) exit 0 ;; esac'
      HOOK_DEB_POSTINSTALL="$HOOK_STAGE/deb-postinstall.sh"
      echo "Post-install hook staged from .binariescc/ (arch/deb/rpm/apk)"
    fi
    if [[ -n "$RAW_POSTREMOVE" ]]; then
      cp "$RAW_POSTREMOVE" "$HOOK_STAGE/postremove.sh"
      chmod +x "$HOOK_STAGE/postremove.sh"
      sh -n "$HOOK_STAGE/postremove.sh" || fail "Invalid POSIX shell syntax in .binariescc/postremove.sh"
      HOOK_POSTREMOVE="$HOOK_STAGE/postremove.sh"
      # Debian postrm runs on remove/purge only (not upgrade); RPM %postun runs ONLY when $1 == 0
      wrap_posix_hook \
        "$HOOK_POSTREMOVE" \
        "$HOOK_STAGE/deb-postremove.sh" \
        'case "${1:-remove}" in remove|purge)' \
        ';; *) exit 0 ;; esac'
      HOOK_DEB_POSTREMOVE="$HOOK_STAGE/deb-postremove.sh"
      wrap_posix_hook \
        "$HOOK_POSTREMOVE" \
        "$HOOK_STAGE/rpm-postremove.sh" \
        'if [ "${1:-0}" -eq 0 ]; then' \
        'fi'
      HOOK_RPM_POSTREMOVE="$HOOK_STAGE/rpm-postremove.sh"
      echo "Post-remove hook staged from .binariescc/ (arch/deb/rpm/apk)"
    fi
    find "$PAYLOAD_ROOT" -name '.binariescc' -type d -prune -exec rm -rf {} + 2>/dev/null || true
  fi

  # Reuse verified .tar.zst as-is when no .binariescc hooks were stripped; otherwise rebuild cleanly
  if [[ "$IS_TAR_ZST" -eq 1 && -z "$HOOK_STAGE" ]]; then
    cp "$SOURCE_FILE" "$TARBALL_OUT"
  else
    echo "Normalizing tarball to .tar.zst: $(basename "$TARBALL_OUT")"
    tar -I 'zstd -T0 -6' -cf "$TARBALL_OUT" -C "$PAYLOAD_ROOT" .
  fi

  # Locate main ELF executable
  MAIN_BIN=""
  if [[ -n "$BIN_PATH" ]]; then
    if [[ -f "$PAYLOAD_ROOT/$BIN_PATH" ]]; then
      MAIN_BIN="$PAYLOAD_ROOT/$BIN_PATH"
    elif [[ -f "$EXTRACT_DIR/$BIN_PATH" ]]; then
      MAIN_BIN="$EXTRACT_DIR/$BIN_PATH"
    else
      fail "Specified BIN_PATH '$BIN_PATH' not found inside archive"
    fi
  else
    # 1) Exact basename match with SLUG (executable ELF)
    while IFS= read -r -d '' cand; do
      if is_elf_file "$cand" && [[ "$(basename "$cand")" == "$SLUG" ]]; then
        MAIN_BIN="$cand"
        break
      fi
    done < <(find "$PAYLOAD_ROOT" -type f -print0)

    # 2) Fallback: first executable ELF (prefer bin/ directory, shortest path)
    if [[ -z "$MAIN_BIN" ]]; then
      while IFS= read -r cand; do
        if is_elf_file "$cand" && [[ "$cand" != *.so && "$cand" != *.so.* ]]; then
          MAIN_BIN="$cand"
          break
        fi
      done < <(
        find "$PAYLOAD_ROOT" -type f -perm /111 2>/dev/null \
          | awk '{ print length($0), $0 }' | sort -n | cut -d' ' -f2-
      )
    fi

    # 3) Final fallback: any non-.so ELF file
    if [[ -z "$MAIN_BIN" ]]; then
      while IFS= read -r cand; do
        if is_elf_file "$cand" && [[ "$cand" != *.so && "$cand" != *.so.* ]]; then
          MAIN_BIN="$cand"
          break
        fi
      done < <(find "$PAYLOAD_ROOT" -type f 2>/dev/null | awk '{ print length($0), $0 }' | sort -n | cut -d' ' -f2-)
    fi
  fi

  if [[ -z "$MAIN_BIN" ]]; then
    fail "Could not locate an ELF executable inside $SOURCE_BASENAME (set bin_path manually)"
  fi

  chmod +x "$MAIN_BIN"
  REL_BIN="${MAIN_BIN#"$PAYLOAD_ROOT"/}"
  echo "Detected main ELF binary: $REL_BIN"

  # Decide single binary (/usr/bin/<slug>) vs multi-file bundle (/opt/binariescc/<slug>/)
  FILE_COUNT="$(find "$PAYLOAD_ROOT" -type f | wc -l | tr -d ' ')"
  SO_COUNT="$(find "$PAYLOAD_ROOT" -type f -name '*.so*' | wc -l | tr -d ' ')"
  BIN_BASENAME="$(basename "$REL_BIN")"

  if [[ "${LAYOUT:-auto}" != "opt" && "$FILE_COUNT" -le 3 && "$SO_COUNT" -eq 0 ]]; then
    echo "Layout: single standalone binary -> /usr/bin/$SLUG"
    append_content "$(jq -n --arg src "$MAIN_BIN" --arg dst "/usr/bin/$SLUG" \
      '{src: $src, dst: $dst, file_info: {mode: 493}}')"
    if [[ "$BIN_BASENAME" != "$SLUG" && "$BIN_BASENAME" =~ ^[a-zA-Z0-9._+-]+$ ]]; then
      append_content "$(jq -n --arg src "/usr/bin/$SLUG" --arg dst "/usr/bin/$BIN_BASENAME" \
        '{src: $src, dst: $dst, type: "symlink"}')"
    fi
    if [[ -z "$ARCH_DEPS_OVERRIDE" ]]; then
      mapfile -t ARCH_DEPS < <(detect_arch_deps "$MAIN_BIN" "")
    fi
  else
    echo "Layout: multi-file bundle ($FILE_COUNT files) -> ${OPT_DEST} + symlink /usr/bin/${SLUG}"
    append_content "$(jq -n --arg src "$PAYLOAD_ROOT/" --arg dst "${OPT_DEST}" \
      '{src: $src, dst: $dst, type: "tree"}')"
    append_content "$(jq -n --arg src "${OPT_DEST%/}/$REL_BIN" --arg dst "/usr/bin/$SLUG" \
      '{src: $src, dst: $dst, type: "symlink"}')"
    if [[ "$BIN_BASENAME" != "$SLUG" && "$BIN_BASENAME" =~ ^[a-zA-Z0-9._+-]+$ ]]; then
      append_content "$(jq -n --arg src "${OPT_DEST%/}/$REL_BIN" --arg dst "/usr/bin/$BIN_BASENAME" \
        '{src: $src, dst: $dst, type: "symlink"}')"
    fi
    if [[ -z "$ARCH_DEPS_OVERRIDE" ]]; then
      mapfile -t ARCH_DEPS < <(detect_arch_deps "$MAIN_BIN" "$PAYLOAD_ROOT")
    fi
  fi
fi

# ---------------------------------------------------------------------------
# Generate nfpm.yaml safely via JSON (valid YAML 1.2) and build .pkg.tar.zst
# ---------------------------------------------------------------------------
NFPM_CONFIG="$WORK_DIR/nfpm.yaml"
ARCH_DEPS_JSON="[]"
if [[ "${#ARCH_DEPS[@]}" -gt 0 ]]; then
  ARCH_DEPS_JSON="$(printf '%s\n' "${ARCH_DEPS[@]}" | jq -R . | jq -s .)"
fi

DEB_DEPS_JSON="[]"
RPM_DEPS_JSON="[]"
APK_DEPS_JSON="[]"
if [[ -n "$DEPS_JSON" ]]; then
  DEB_DEPS_JSON="$(jq -c 'if type == "object" and (.deb | type == "array") then .deb else [] end' <<<"$DEPS_JSON" 2>/dev/null || echo '[]')"
  RPM_DEPS_JSON="$(jq -c 'if type == "object" and (.rpm | type == "array") then .rpm else [] end' <<<"$DEPS_JSON" 2>/dev/null || echo '[]')"
  APK_DEPS_JSON="$(jq -c 'if type == "object" and (.apk | type == "array") then .apk else [] end' <<<"$DEPS_JSON" 2>/dev/null || echo '[]')"
fi

# Per-packager script blocks so postinstall/postupgrade/postremove follow every distro's lifecycle
SCRIPTS_JSON="{}"
DEB_SCRIPTS_JSON="{}"
RPM_SCRIPTS_JSON="{}"
APK_EXTRA_JSON="{}"

if [[ -n "$HOOK_POSTINSTALL" ]]; then
  SCRIPTS_JSON="$(jq --arg p "$HOOK_POSTINSTALL" '. + {postinstall: $p}' <<<"$SCRIPTS_JSON")"
  DEB_SCRIPTS_JSON="$(jq --arg p "$HOOK_DEB_POSTINSTALL" '. + {postinstall: $p}' <<<"$DEB_SCRIPTS_JSON")"
  RPM_SCRIPTS_JSON="$(jq --arg p "$HOOK_POSTINSTALL" '. + {postinstall: $p}' <<<"$RPM_SCRIPTS_JSON")"
  # Alpine apk calls .post-upgrade (not .post-install) on upgrade/reinstall
  APK_EXTRA_JSON="$(jq --arg p "$HOOK_POSTINSTALL" '. + {scripts: {postupgrade: $p}}' <<<"$APK_EXTRA_JSON")"
fi
if [[ -n "$HOOK_POSTREMOVE" ]]; then
  SCRIPTS_JSON="$(jq --arg p "$HOOK_POSTREMOVE" '. + {postremove: $p}' <<<"$SCRIPTS_JSON")"
  DEB_SCRIPTS_JSON="$(jq --arg p "$HOOK_DEB_POSTREMOVE" '. + {postremove: $p}' <<<"$DEB_SCRIPTS_JSON")"
  RPM_SCRIPTS_JSON="$(jq --arg p "$HOOK_RPM_POSTREMOVE" '. + {postremove: $p}' <<<"$RPM_SCRIPTS_JSON")"
fi

# Build a short single-line summary (<= 160 chars) for Arch/Alpine .PKGINFO and RPM Summary.
# libalpm reads local DB lines with a 512-byte fgets() buffer, so long multi-line pkgdesc
# strings corrupt `/var/lib/pacman/local/*/desc` with `unknown key '...'` warnings.
RAW_SUMMARY="${TAGLINE:-${DESCRIPTION}}"
PKG_SUMMARY="$(printf '%s' "$RAW_SUMMARY" | tr '\r\n' '  ' | sed -E 's/[[:space:]]+/ /g; s/^ //; s/ $//' | cut -c1-160)"
: "${PKG_SUMMARY:=${NAME} for Linux}"
DEB_RPM_DESC="${PKG_SUMMARY}"
CLEAN_FULL_DESC="$(printf '%s' "$DESCRIPTION" | tr '\r' ' ' | sed -E 's/^[[:space:]]+//; s/[[:space:]]+$//')"
if [[ -n "$CLEAN_FULL_DESC" && "$CLEAN_FULL_DESC" != "$PKG_SUMMARY" ]]; then
  DEB_RPM_DESC="${PKG_SUMMARY}"$'\n'"${CLEAN_FULL_DESC}"
fi

# Stage signing keys for nFPM RPM (OpenPGP Ed25519) and APK (RSA-4096) signatures
RPM_EXTRA_JSON="$(jq -n --arg s "$PKG_SUMMARY" '{summary: $s}')"
if [[ -n "${GPG_PRIVATE_KEY:-}" ]]; then
  RPM_GPG_KEY_FILE="$WORK_DIR/rpm-signing-key.asc"
  printf '%s\n' "$GPG_PRIVATE_KEY" > "$RPM_GPG_KEY_FILE"
  chmod 600 "$RPM_GPG_KEY_FILE"
  RPM_EXTRA_JSON="$(jq --arg k "$RPM_GPG_KEY_FILE" '. + {signature: {key_file: $k}}' <<<"$RPM_EXTRA_JSON")"
fi
if [[ -n "${APK_SIGNING_KEY_PEM:-}" ]]; then
  APK_RSA_KEY_FILE="$WORK_DIR/apk-signing-key.rsa"
  printf '%s\n' "$APK_SIGNING_KEY_PEM" > "$APK_RSA_KEY_FILE"
  chmod 600 "$APK_RSA_KEY_FILE"
  APK_EXTRA_JSON="$(jq --arg k "$APK_RSA_KEY_FILE" --arg n "binariescc.rsa.pub" \
    '. + {signature: {key_file: $k, key_name: $n}}' <<<"$APK_EXTRA_JSON")"
fi

NFPM_FULL_DESC_CONFIG="$WORK_DIR/nfpm-full-desc.yaml"
jq -n \
  --arg name "$SLUG" \
  --arg arch "$NFPM_ARCH" \
  --arg version "$ARCH_PKGVER" \
  --arg release "$PKGREL" \
  --arg packager "$PACKAGER_ID" \
  --arg license "$LICENSE" \
  --arg description "$PKG_SUMMARY" \
  --arg homepage "$HOMEPAGE" \
  --argjson contents "$CONTENTS_JSON" \
  --argjson arch_deps "$ARCH_DEPS_JSON" \
  --argjson deb_deps "$DEB_DEPS_JSON" \
  --argjson rpm_deps "$RPM_DEPS_JSON" \
  --argjson apk_deps "$APK_DEPS_JSON" \
  --argjson scripts "$SCRIPTS_JSON" \
  --argjson deb_scripts "$DEB_SCRIPTS_JSON" \
  --argjson rpm_scripts "$RPM_SCRIPTS_JSON" \
  --argjson rpm_extra "$RPM_EXTRA_JSON" \
  --argjson apk_extra "$APK_EXTRA_JSON" \
  '{
    name: $name,
    arch: $arch,
    platform: "linux",
    version: $version,
    release: $release,
    maintainer: $packager,
    description: $description,
    vendor: "binaries.cc",
    homepage: $homepage,
    license: $license,
    archlinux: {
      packager: $packager
    },
    overrides: {
      archlinux: { depends: $arch_deps },
      deb: ({ depends: $deb_deps } + (if ($deb_scripts | length) > 0 then {scripts: $deb_scripts} else {} end)),
      rpm: ({ depends: $rpm_deps } + (if ($rpm_scripts | length) > 0 then {scripts: $rpm_scripts} else {} end)),
      apk: { depends: $apk_deps }
    },
    contents: $contents
  }
  + (if ($scripts | length) > 0 then {scripts: $scripts} else {} end)
  + (if ($rpm_extra | length) > 0 then {rpm: $rpm_extra} else {} end)
  + (if ($apk_extra | length) > 0 then {apk: $apk_extra} else {} end)' > "$NFPM_CONFIG"

# DEB and RPM support rich multi-line descriptions while Arch/APK require a short single-line pkgdesc
jq --arg desc "$DEB_RPM_DESC" '.description = $desc' "$NFPM_CONFIG" > "$NFPM_FULL_DESC_CONFIG"

echo "Generated nFPM config (pkgrel=${PKGREL}, depends: ${ARCH_DEPS[*]:-none})"
nfpm package --config "$NFPM_CONFIG" --packager archlinux --target "$ARCH_OUT"

# ---------------------------------------------------------------------------
# Arch pacman invokes post_upgrade (not post_install) on -S over an existing
# package. nFPM only emits post_install, so mirror it into post_upgrade in
# .INSTALL and repack with metadata dotfiles first + multi-threaded zstd.
# ---------------------------------------------------------------------------
if tar -I 'zstd -d -T0' -tf "$ARCH_OUT" .INSTALL >/dev/null 2>&1; then
  INSTALL_TMP="$(mktemp -d "${WORK_DIR:-${TMPDIR:-/tmp}}/install-hook.XXXXXX")"
  tar -I 'zstd -d -T0' -xf "$ARCH_OUT" -C "$INSTALL_TMP" .INSTALL 2>/dev/null || true
  if [[ -f "$INSTALL_TMP/.INSTALL" ]] && grep -q '^function post_install()' "$INSTALL_TMP/.INSTALL" \
     && ! grep -q '^function post_upgrade()' "$INSTALL_TMP/.INSTALL"; then
    awk '
      function braces(line,   t, o, c) {
        t = line
        o = gsub(/\{/, "", t)
        c = gsub(/\}/, "", t)
        return o - c
      }
      /^function post_install\(\) \{/ {
        in_block = 1; depth = braces($0); block = $0 "\n"; next
      }
      in_block {
        block = block $0 "\n"
        depth += braces($0)
        if (depth <= 0) {
          printf "%s", block
          copy = block
          sub(/^function post_install\(\) \{/, "function post_upgrade() {", copy)
          printf "%s", copy
          in_block = 0
          next
        }
        next
      }
      { print }
    ' "$INSTALL_TMP/.INSTALL" > "$INSTALL_TMP/.INSTALL.new"
    mv "$INSTALL_TMP/.INSTALL.new" "$INSTALL_TMP/.INSTALL"

    REWRAP_DIR="$INSTALL_TMP/rewrap"
    mkdir -p "$REWRAP_DIR"
    tar -I 'zstd -d -T0' -xf "$ARCH_OUT" -C "$REWRAP_DIR"
    cp -f "$INSTALL_TMP/.INSTALL" "$REWRAP_DIR/.INSTALL"

    # Keep Arch metadata dotfiles first in the archive (standard makepkg layout)
    # and avoid GNU tar --transform so relative symlinks are never rewritten.
    REWRAP_ITEMS=()
    for meta in .PKGINFO .MTREE .BUILDINFO .INSTALL; do
      [[ -e "$REWRAP_DIR/$meta" ]] && REWRAP_ITEMS+=("$meta")
    done
    while IFS= read -r -d '' entry; do
      base="${entry#"$REWRAP_DIR"/}"
      case "$base" in
        .PKGINFO|.MTREE|.BUILDINFO|.INSTALL) continue ;;
      esac
      REWRAP_ITEMS+=("$base")
    done < <(find "$REWRAP_DIR" -mindepth 1 -maxdepth 1 -print0 | LC_ALL=C sort -z)

    tar -I 'zstd -T0 -6' -cf "$ARCH_OUT" -C "$REWRAP_DIR" "${REWRAP_ITEMS[@]}"
    echo "Mirrored post_install into post_upgrade in .INSTALL"
  fi
  rm -rf "$INSTALL_TMP"
fi

# ---------------------------------------------------------------------------
# Build deb / rpm / apk from the same nfpm.yaml (signed + per-packager hooks)
# ---------------------------------------------------------------------------
EXTRA_NFPM_FILES=()
if [[ "${BUILD_ALL_FORMATS:-0}" == "1" ]]; then
  for PACKAGER in deb rpm apk; do
    if [[ "$PACKAGER" == "apk" ]]; then
      TARGET="$OUT_DIR/${SLUG}-${ARCH_PKGVER}-r${PKGREL}-${PKG_ARCH}.apk"
      PACKAGER_CFG="$NFPM_CONFIG"
    else
      TARGET="$OUT_DIR/${SLUG}-${ARCH_PKGVER}-${PKGREL}-${PKG_ARCH}.${PACKAGER}"
      PACKAGER_CFG="$NFPM_FULL_DESC_CONFIG"
    fi
    echo "Building ${PACKAGER} package -> $(basename "$TARGET")"
    if nfpm package --config "$PACKAGER_CFG" --packager "$PACKAGER" --target "$TARGET"; then
      EXTRA_NFPM_FILES+=("${PACKAGER}:${TARGET}")
    else
      echo "WARNING: nfpm failed for packager ${PACKAGER}; skipping" >&2
      rm -f "$TARGET"
    fi
  done
fi

# ---------------------------------------------------------------------------
# Extract exact pacman repo metadata from generated .pkg.tar.zst (.PKGINFO + files)
# ---------------------------------------------------------------------------
PKGINFO_RAW="$(tar -I 'zstd -d -T0' -xOf "$ARCH_OUT" .PKGINFO)"
INSTALLED_SIZE="$(awk -F' = ' '$1 == "size" {print $2; exit}' <<<"$PKGINFO_RAW" | tr -dc '0-9')"
BUILD_DATE="$(awk -F' = ' '$1 == "builddate" {print $2; exit}' <<<"$PKGINFO_RAW" | tr -dc '0-9')"
PKG_PACKAGER="$(awk -F' = ' '$1 == "packager" {print $2; exit}' <<<"$PKGINFO_RAW")"
: "${INSTALLED_SIZE:=0}"
: "${BUILD_DATE:=$(date +%s)}"
: "${PKG_PACKAGER:=$PACKAGER_ID}"

PKG_DEPS_JSON="$(
  awk -F' = ' '$1 == "depend" && $2 != "" {print $2}' <<<"$PKGINFO_RAW" \
    | jq -R . | jq -s .
)"

PKG_FILES_JSON="$(
  tar -I 'zstd -d -T0' -tf "$ARCH_OUT" \
    | awk '
      {
        sub(/^\.\//, "")
        if ($0 == "" || $0 ~ /^\.(PKGINFO|MTREE|BUILDINFO|INSTALL)$/) next
        if ($0 ~ /^usr\//) {
          if (u < 200) usr[u++] = $0
        } else {
          if (o < 500) other[o++] = $0
        }
      }
      END {
        limit = 500
        emitted = 0
        for (i = 0; i < u && emitted < limit; i++) { print usr[i]; emitted++ }
        for (i = 0; i < o && emitted < limit; i++) { print other[i]; emitted++ }
      }
    ' \
    | jq -R . | jq -s .
)"

# ---------------------------------------------------------------------------
# Create raw binary detached GPG signature for Arch pacman (%PGPSIG% + .sig)
# ---------------------------------------------------------------------------
PGP_SIG_B64=""
if [[ -n "${GPG_PRIVATE_KEY:-}" ]]; then
  GPG_HOME="$WORK_DIR/gnupg"
  mkdir -p "$GPG_HOME"
  chmod 700 "$GPG_HOME"
  printf '%s\n' "$GPG_PRIVATE_KEY" | gpg --homedir "$GPG_HOME" --batch --quiet --import
  gpg --homedir "$GPG_HOME" --batch --yes --pinentry-mode loopback \
    --detach-sign --output "${ARCH_OUT}.sig" "$ARCH_OUT"
  gpg --homedir "$GPG_HOME" --batch --quiet --trust-model always --verify "${ARCH_OUT}.sig" "$ARCH_OUT"
  PGP_SIG_B64="$(base64 -w0 "${ARCH_OUT}.sig")"
  rm -rf "$GPG_HOME"
  echo "Signed and verified Arch package with GPG (${#PGP_SIG_B64} base64 chars)"
else
  echo "WARNING: GPG_PRIVATE_KEY not set — Arch package will be unsigned" >&2
fi

# ---------------------------------------------------------------------------
# Compute exact sizes & SHA-256 checksums and write artifacts.json
# ---------------------------------------------------------------------------
ARTIFACTS_MANIFEST="$OUT_DIR/artifacts.json"
printf '[]\n' > "$ARTIFACTS_MANIFEST"

append_artifact_json() {
  local fmt="$1"
  local fpath="$2"
  local inst_size="$3"
  local deps_json="$4"
  local files_json="$5"
  local sig_b64="$6"
  local repo_meta_json="${7:-"{}"}"

  local fname fsize fsha tmp_file
  fname="$(basename "$fpath")"
  fsize="$(stat -c %s "$fpath")"
  fsha="$(sha256sum "$fpath" | awk '{print $1}')"
  tmp_file="$WORK_DIR/artifacts.tmp.json"

  jq --arg fmt "$fmt" \
     --arg arch "$PKG_ARCH" \
     --arg fn "$fname" \
     --arg fp "$fpath" \
     --arg sha "$fsha" \
     --arg packager "$PKG_PACKAGER" \
     --arg pgp_sig_b64 "$sig_b64" \
     --argjson pkgrel "$PKGREL" \
     --argjson size "$fsize" \
     --argjson installed_size "$inst_size" \
     --argjson build_date "$BUILD_DATE" \
     --argjson depends "$deps_json" \
     --argjson files "$files_json" \
     --argjson repo_meta "$repo_meta_json" \
     '. + [{
        format: $fmt,
        arch: $arch,
        filename: $fn,
        pkgrel: $pkgrel,
        path: $fp,
        size_bytes: $size,
        installed_size: $installed_size,
        build_date: $build_date,
        packager: $packager,
        depends: $depends,
        files: $files,
        repo_meta: $repo_meta,
        sha256: $sha,
        pgp_sig_b64: (if ($pgp_sig_b64 | length) > 0 then $pgp_sig_b64 else null end)
      }]' "$ARTIFACTS_MANIFEST" > "$tmp_file"
  mv "$tmp_file" "$ARTIFACTS_MANIFEST"
  printf '  %-8s %s (%s bytes, sha256=%s...)\n' "${fmt}:" "$fname" "$fsize" "${fsha:0:16}"
}

echo "Repack complete:"
append_artifact_json "tarball" "$TARBALL_OUT" 0 '[]' '[]' '' '{}'
append_artifact_json "arch" "$ARCH_OUT" "$INSTALLED_SIZE" "$PKG_DEPS_JSON" "$PKG_FILES_JSON" "$PGP_SIG_B64" '{}'
for PAIR in "${EXTRA_NFPM_FILES[@]}"; do
  FMT="${PAIR%%:*}"
  FPATH="${PAIR#*:}"
  [[ -f "$FPATH" ]] || continue
  EXTRA_INST="$INSTALLED_SIZE"
  EXTRA_DEPS="[]"
  EXTRA_META="{}"
  EXTRA_FILES="[]"
  if [[ "$FMT" == "rpm" ]]; then
    EXTRA_FILES="$PKG_FILES_JSON"
  fi
  if command -v node >/dev/null 2>&1 && [[ -f "$SCRIPT_DIR/extract-pkg-meta.mjs" ]]; then
    if META_RAW="$(node "$SCRIPT_DIR/extract-pkg-meta.mjs" "$FMT" "$FPATH")"; then
      PARSED_INST="$(jq -r '.installed_size // 0' <<<"$META_RAW")"
      [[ "$PARSED_INST" -gt 0 ]] && EXTRA_INST="$PARSED_INST"
      EXTRA_DEPS="$(jq -c '.depends // []' <<<"$META_RAW")"
      EXTRA_META="$(jq -c '.repo_meta // {}' <<<"$META_RAW")"
    else
      echo "WARNING: failed to extract ${FMT} metadata from $(basename "$FPATH")" >&2
    fi
  fi
  append_artifact_json "$FMT" "$FPATH" "$EXTRA_INST" "$EXTRA_DEPS" "$EXTRA_FILES" '' "$EXTRA_META"
done
