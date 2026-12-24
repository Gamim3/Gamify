#!/usr/bin/env bash
set -euo pipefail

# Builds a distributable Gamify .flatpak bundle from the Chromium-powered Electron Linux build.
# Falls back to building @emify/desktop-electron first if linux-unpacked does not exist.

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT_DIR="$(cd "${SCRIPT_DIR}/../.." && pwd)"
RUNTIME_VERSION="${FLATPAK_RUNTIME_VERSION:-49}"
SDK_ID="${FLATPAK_SDK:-org.freedesktop.Sdk//25.08}"
VERSION="$(node -p "require('${ROOT_DIR}/package.json').version")"
INCLUDE_GCI="${INCLUDE_GCI:-0}"
for arg in "$@"; do
  case "$arg" in
    --with-gci) INCLUDE_GCI=1 ;;
  esac
done
if [ "${INCLUDE_GCI}" = "1" ]; then
  OUT_BUNDLE="${ROOT_DIR}/releases/${VERSION}/linux/Gamify-${VERSION}-GCI-x86_64.flatpak"
else
  OUT_BUNDLE="${ROOT_DIR}/releases/${VERSION}/linux/Gamify-${VERSION}-x86_64.flatpak"
fi
ELECTRON_UNPACKED="${ROOT_DIR}/apps/desktop-electron/dist-electron/linux-unpacked"

if ! command -v flatpak >/dev/null 2>&1; then
  echo "Error: flatpak is not installed."
  exit 1
fi

if [ "${SKIP_ELECTRON_BUILD:-0}" != "1" ] || [ ! -x "${ELECTRON_UNPACKED}/gamify" ]; then
  echo "Building fresh Web + Electron Linux bundle (v${VERSION})..."
  (cd "${ROOT_DIR}" && pnpm --filter @emify/web build && pnpm --filter @emify/desktop-electron build:dir)
fi

mkdir -p "${ROOT_DIR}/releases"
rm -rf "${SCRIPT_DIR}/build-dir" "${SCRIPT_DIR}/repo"

flatpak build-init "${SCRIPT_DIR}/build-dir" dev.emify.client "${SDK_ID}" "org.gnome.Platform" "${RUNTIME_VERSION}"

mkdir -p "${SCRIPT_DIR}/build-dir/files/lib/gamify" "${SCRIPT_DIR}/build-dir/files/bin"
cp -a "${ELECTRON_UNPACKED}/." "${SCRIPT_DIR}/build-dir/files/lib/gamify/"

if [ "${INCLUDE_GCI}" = "1" ]; then
  COMPANION_BIN="${ROOT_DIR}/target/release/emify-companion"
  if [ ! -x "${COMPANION_BIN}" ]; then
    echo "Building emify-companion (GCI - Toolset)..."
    (cd "${ROOT_DIR}" && cargo build --release -p emify-companion)
  fi
  echo "Bundling GCI - Toolset (emify-companion) into Flatpak..."
  install -Dm755 "${COMPANION_BIN}" "${SCRIPT_DIR}/build-dir/files/lib/gamify/resources/bin/emify-companion"
fi

cat > "${SCRIPT_DIR}/build-dir/files/bin/gamify" <<'EOF'
#!/usr/bin/env bash
# Put Chromium's TMPDIR inside the Flatpak's host-visible app runtime dir so
# host MPRIS2 widgets (KDE/GNOME/Waybar) can read Chromium's mpris:artUrl files!
if [ -n "${XDG_RUNTIME_DIR:-}" ]; then
  mkdir -p "${XDG_RUNTIME_DIR}/app/dev.emify.client/tmp"
  export TMPDIR="${XDG_RUNTIME_DIR}/app/dev.emify.client/tmp"
fi
ELECTRON_ARGS=(
  --autoplay-policy=no-user-gesture-required
  --ozone-platform-hint=auto
  --enable-features=UseOzonePlatform,WaylandWindowDecorations
  --disable-features=HardwareMediaKeyHandling,MediaSessionService
  --enable-gpu-rasterization
  --enable-zero-copy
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
