#!/usr/bin/env bash
set -euo pipefail

# Optional Gamify Link Integrated (Link Toolset) Installer
# Desktop add-on (NOT installed by default). Unlocks local:
#   - Casting (Chromecast / DLNA / UPnP / AirPlay)
#   - Local Library Upload (drag-and-drop your own audio files)
#   - On-Disk Library Tools (Tag Studio, BPM Analysis, Multi-Album Merge)
#   - Richer Scrobbling & Metadata (ListenBrainz / Last.fm sync, Smart Playlists)

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
OS="$(uname -s)"

if [[ "$OS" == "Darwin" ]]; then
  DEFAULT_DEST="${HOME}/Library/Application Support/Gamify/gci-toolset"
else
  DEFAULT_DEST="${XDG_CONFIG_HOME:-$HOME/.config}/Gamify/gci-toolset"
fi

DEST_DIR="${1:-$DEFAULT_DEST}"
mkdir -p "$DEST_DIR"

echo "==> Installing optional Gamify Connect Integrated (GCI - Toolset)..."
echo "    Target directory: ${DEST_DIR}"

if [[ -x "${ROOT_DIR}/target/release/emify-companion" ]]; then
  echo "==> Using existing release binary at target/release/emify-companion"
else
  echo "==> Building emify-companion (Rust release)..."
  (cd "$ROOT_DIR" && cargo build --release -p emify-companion)
fi

install -m 0755 "${ROOT_DIR}/target/release/emify-companion" "${DEST_DIR}/emify-companion"
echo "==> Installed GCI - Toolset to ${DEST_DIR}/emify-companion"
echo "    Open Gamify -> Settings -> Account & Server and enable:"
echo "    \"Use Gamify Connect Integrated toolset (GCI - Toolset)\""
