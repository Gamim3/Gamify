#!/usr/bin/env bash
set -euo pipefail

# Builds an installable Arch Linux .pkg.tar.zst package and refreshes .SRCINFO.
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT_DIR="$(cd "${SCRIPT_DIR}/../.." && pwd)"

ELECTRON_BIN="${ROOT_DIR}/apps/desktop-electron/dist-electron/linux-unpacked/gamify"
if [ ! -f "${ELECTRON_BIN}" ]; then
  echo "Building Electron Linux bundle first..."
  (cd "${ROOT_DIR}" && pnpm --filter @emify/web build && cargo build --release -p emify-audio --bin emify-audio-daemon && pnpm --filter @emify/desktop-electron build:dir)
fi

mkdir -p "${ROOT_DIR}/releases"
cd "${SCRIPT_DIR}"
GAMIFY_REPO_ROOT="${ROOT_DIR}" makepkg -f --noconfirm
makepkg --printsrcinfo > .SRCINFO
cp gamify-bin-*.pkg.tar.* "${ROOT_DIR}/releases/"
echo "Built Arch package in ${ROOT_DIR}/releases/"
