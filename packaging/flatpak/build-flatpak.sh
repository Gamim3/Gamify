#!/usr/bin/env bash
set -euo pipefail

# Builds a distributable Gamify .flatpak bundle.
# Defaults to the Optimized Electron Thin-View + Rust emify-audio-daemon Linux bundle.
# Pass --tauri (or FLATPAK_ENGINE=tauri) to build the Tauri 2 Thin-View WebKitGTK Linux bundle instead.

export RUSTUP_TOOLCHAIN="${RUSTUP_TOOLCHAIN:-stable}"

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT_DIR="$(cd "${SCRIPT_DIR}/../.." && pwd)"
RUNTIME_VERSION="${FLATPAK_RUNTIME_VERSION:-49}"
SDK_ID="${FLATPAK_SDK:-org.freedesktop.Sdk//25.08}"
VERSION="$(node -p "require('${ROOT_DIR}/package.json').version")"
ENGINE="${FLATPAK_ENGINE:-electron}"
INCLUDE_GCI="${INCLUDE_GCI:-0}"
for arg in "$@"; do
  case "$arg" in
    --with-gci) INCLUDE_GCI=1 ;;
    --tauri) ENGINE="tauri" ;;
    --electron) ENGINE="electron" ;;
  esac
done
if [ "${INCLUDE_GCI}" = "1" ]; then
  OUT_BUNDLE="${ROOT_DIR}/releases/${VERSION}/linux/Gamify-${VERSION}-GCI-x86_64.flatpak"
else
  OUT_BUNDLE="${ROOT_DIR}/releases/${VERSION}/linux/Gamify-${VERSION}-x86_64.flatpak"
fi
TAURI_BIN="${ROOT_DIR}/target/release/emify-app"
DAEMON_BIN="${ROOT_DIR}/target/release/emify-audio-daemon"
ELECTRON_UNPACKED="${ROOT_DIR}/apps/desktop-electron/dist-electron/linux-unpacked"

if ! command -v flatpak >/dev/null 2>&1; then
  echo "Error: flatpak is not installed."
  exit 1
fi

# If the host glibc is newer than GNOME 49's glibc 2.42 (e.g. Arch with glibc 2.43+),
# auto-select GNOME 51 / Freedesktop SDK 26.08 when installed and not explicitly pinned.
auto_select_runtime_for_binary() {
  local target_bin="$1"
  if [ -z "${FLATPAK_RUNTIME_VERSION:-}" ] && [ -f "${target_bin}" ] && command -v objdump >/dev/null 2>&1; then
    local MAX_GLIBC
    MAX_GLIBC="$(objdump -T "${target_bin}" 2>/dev/null | grep -oE 'GLIBC_[0-9]+\.[0-9]+' | sort -Vu | tail -n1 || true)"
    if [ -n "${MAX_GLIBC}" ] && [ "$(printf '%s\nGLIBC_2.42\n' "${MAX_GLIBC}" | sort -V | tail -n1)" != "GLIBC_2.42" ]; then
      if flatpak info org.gnome.Platform//51 >/dev/null 2>&1 && flatpak info org.freedesktop.Sdk//26.08 >/dev/null 2>&1; then
        echo "Detected $(basename "${target_bin}") requires ${MAX_GLIBC} (> 2.42); using org.gnome.Platform//51 and org.freedesktop.Sdk//26.08."
        RUNTIME_VERSION="51"
        SDK_ID="org.freedesktop.Sdk//26.08"
      fi
    fi
  fi
}

if [ "${ENGINE}" = "tauri" ]; then
  if [ "${SKIP_TAURI_BUILD:-0}" != "1" ] || [ ! -x "${TAURI_BIN}" ]; then
    echo "Building fresh Web + Tauri 2 Thin-View Linux binary (v${VERSION}, RUSTUP_TOOLCHAIN=${RUSTUP_TOOLCHAIN})..."
    (cd "${ROOT_DIR}" && RUSTUP_TOOLCHAIN="${RUSTUP_TOOLCHAIN}" pnpm --filter @emify/desktop-mobile tauri build --no-bundle)
  fi
  if [ ! -x "${TAURI_BIN}" ]; then
    echo "Error: Expected Tauri binary not found at ${TAURI_BIN}"
    exit 1
  fi
  auto_select_runtime_for_binary "${TAURI_BIN}"
else
  echo "Building fresh Rust emify-audio-daemon (v${VERSION}, RUSTUP_TOOLCHAIN=${RUSTUP_TOOLCHAIN})..."
  (cd "${ROOT_DIR}" && RUSTUP_TOOLCHAIN="${RUSTUP_TOOLCHAIN}" cargo build --release -p emify-audio --bin emify-audio-daemon)
  if [ ! -x "${DAEMON_BIN}" ]; then
    echo "Error: Expected Rust audio daemon binary not found at ${DAEMON_BIN}"
    exit 1
  fi
  if [ "${SKIP_ELECTRON_BUILD:-0}" != "1" ] || [ ! -x "${ELECTRON_UNPACKED}/gamify" ]; then
    echo "Building fresh Web + Electron Thin-View Linux bundle (v${VERSION})..."
    (cd "${ROOT_DIR}" && pnpm --filter @emify/web build && pnpm --filter @emify/desktop-electron build:dir)
  else
    install -Dm755 "${DAEMON_BIN}" "${ELECTRON_UNPACKED}/resources/bin/emify-audio-daemon"
  fi
  auto_select_runtime_for_binary "${DAEMON_BIN}"
fi

mkdir -p "${ROOT_DIR}/releases"
rm -rf "${SCRIPT_DIR}/build-dir" "${SCRIPT_DIR}/repo"

flatpak build-init "${SCRIPT_DIR}/build-dir" dev.emify.client "${SDK_ID}" "org.gnome.Platform" "${RUNTIME_VERSION}"

mkdir -p "${SCRIPT_DIR}/build-dir/files/bin"

if [ "${ENGINE}" = "tauri" ]; then
  install -Dm755 "${TAURI_BIN}" "${SCRIPT_DIR}/build-dir/files/bin/emify-app"
  if [ "${INCLUDE_GCI}" = "1" ]; then
    COMPANION_BIN="${ROOT_DIR}/target/release/emify-companion"
    if [ ! -x "${COMPANION_BIN}" ]; then
      echo "Building emify-companion (GCI - Toolset)..."
      (cd "${ROOT_DIR}" && RUSTUP_TOOLCHAIN="${RUSTUP_TOOLCHAIN}" cargo build --release -p emify-companion)
    fi
    echo "Bundling GCI - Toolset (emify-companion) into Tauri Flatpak..."
    install -Dm755 "${COMPANION_BIN}" "${SCRIPT_DIR}/build-dir/files/bin/emify-companion"
  fi
  cat > "${SCRIPT_DIR}/build-dir/files/bin/gamify" <<'EOF'
#!/usr/bin/env bash
if [ -n "${XDG_RUNTIME_DIR:-}" ]; then
  mkdir -p "${XDG_RUNTIME_DIR}/app/dev.emify.client/tmp"
  # Reclaim stale .tmp* audio temp files left in RAM-backed tmpfs by prior force-killed sessions
  find "${XDG_RUNTIME_DIR}/app/dev.emify.client/tmp" -maxdepth 1 -type f -name '.tmp*' -mmin +10 -delete 2>/dev/null || true
  export TMPDIR="${XDG_RUNTIME_DIR}/app/dev.emify.client/tmp"
fi
exec /app/bin/emify-app "$@"
EOF
  chmod 755 "${SCRIPT_DIR}/build-dir/files/bin/gamify"
else
  mkdir -p "${SCRIPT_DIR}/build-dir/files/lib/gamify"
  cp -a "${ELECTRON_UNPACKED}/." "${SCRIPT_DIR}/build-dir/files/lib/gamify/"

  if [ "${INCLUDE_GCI}" = "1" ]; then
    COMPANION_BIN="${ROOT_DIR}/target/release/emify-companion"
    if [ ! -x "${COMPANION_BIN}" ]; then
      echo "Building emify-companion (GCI - Toolset)..."
      (cd "${ROOT_DIR}" && RUSTUP_TOOLCHAIN="${RUSTUP_TOOLCHAIN}" cargo build --release -p emify-companion)
    fi
    echo "Bundling GCI - Toolset (emify-companion) into Electron Flatpak..."
    install -Dm755 "${COMPANION_BIN}" "${SCRIPT_DIR}/build-dir/files/lib/gamify/resources/bin/emify-companion"
  fi

  cat > "${SCRIPT_DIR}/build-dir/files/bin/gamify" <<'EOF'
#!/usr/bin/env bash
# Put Chromium's TMPDIR inside the Flatpak's host-visible app runtime dir so
# host MPRIS2 widgets (KDE/GNOME/Waybar) can read Chromium's mpris:artUrl files!
if [ -n "${XDG_RUNTIME_DIR:-}" ]; then
  mkdir -p "${XDG_RUNTIME_DIR}/app/dev.emify.client/tmp"
  # Reclaim stale .tmp* audio temp files left in RAM-backed tmpfs by prior force-killed sessions
  find "${XDG_RUNTIME_DIR}/app/dev.emify.client/tmp" -maxdepth 1 -type f -name '.tmp*' -mmin +10 -delete 2>/dev/null || true
  export TMPDIR="${XDG_RUNTIME_DIR}/app/dev.emify.client/tmp"
fi
ELECTRON_ARGS=(
  --autoplay-policy=no-user-gesture-required
  --ozone-platform-hint=auto
  --enable-features=UseOzonePlatform,WaylandWindowDecorations
  --disable-features=HardwareMediaKeyHandling,MediaSessionService,Translate,Spellcheck,AutofillServerCommunication,MediaRouter,OptimizationHints
  --enable-gpu-rasterization
  --enable-zero-copy
  "--js-flags=--max-old-space-size=256 --expose-gc"
  --audio-service-quit-timeout-ms=3000
)
if command -v zypak-wrapper >/dev/null 2>&1; then
  exec zypak-wrapper /app/lib/gamify/gamify "${ELECTRON_ARGS[@]}" "$@"
else
  # Flatpak's bubblewrap sandbox isolates the app; without Electron2.BaseApp's
  # zypak-wrapper, Chromium's SUID chrome-sandbox cannot run inside /app.
  exec /app/lib/gamify/gamify --no-sandbox "${ELECTRON_ARGS[@]}" "$@"
fi
EOF
  chmod 755 "${SCRIPT_DIR}/build-dir/files/bin/gamify"
fi

install -Dm644 "${SCRIPT_DIR}/dev.emify.client.desktop" "${SCRIPT_DIR}/build-dir/files/share/applications/dev.emify.client.desktop"
install -Dm644 "${SCRIPT_DIR}/dev.emify.client.metainfo.xml" "${SCRIPT_DIR}/build-dir/files/share/metainfo/dev.emify.client.metainfo.xml"
install -Dm644 "${ROOT_DIR}/apps/desktop-mobile/src-tauri/icons/128x128.png" "${SCRIPT_DIR}/build-dir/files/share/icons/hicolor/128x128/apps/dev.emify.client.png"
install -Dm644 "${ROOT_DIR}/apps/desktop-mobile/src-tauri/icons/128x128@2x.png" "${SCRIPT_DIR}/build-dir/files/share/icons/hicolor/256x256/apps/dev.emify.client.png"
install -Dm644 "${ROOT_DIR}/apps/desktop-mobile/src-tauri/icons/32x32.png" "${SCRIPT_DIR}/build-dir/files/share/icons/hicolor/32x32/apps/dev.emify.client.png"

flatpak build-finish "${SCRIPT_DIR}/build-dir" \
  --command=gamify \
  --share=ipc \
  --share=network \
  --socket=fallback-x11 \
  --socket=wayland \
  --socket=pulseaudio \
  --filesystem=xdg-run/pipewire-0:ro \
  --device=dri \
  --filesystem=xdg-music:ro \
  --filesystem=xdg-run/discord-ipc-0 \
  --filesystem=xdg-run/discord-ipc-1 \
  --filesystem=xdg-run/app/com.discordapp.Discord:create \
  --talk-name=org.freedesktop.Notifications \
  --talk-name=org.kde.StatusNotifierWatcher \
  --own-name=org.mpris.MediaPlayer2.chromium.* \
  --own-name=org.mpris.MediaPlayer2.gamify \
  --own-name=org.mpris.MediaPlayer2.gamify.* \
  --own-name=org.mpris.MediaPlayer2.dev.emify.client \
  --own-name=org.mpris.MediaPlayer2.dev.emify.client.*

mkdir -p "$(dirname "${OUT_BUNDLE}")"
flatpak build-export "${SCRIPT_DIR}/repo" "${SCRIPT_DIR}/build-dir"
flatpak build-bundle "${SCRIPT_DIR}/repo" "${OUT_BUNDLE}" dev.emify.client
echo "Built: ${OUT_BUNDLE}"
