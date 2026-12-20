#!/usr/bin/env bash
set -euo pipefail

# Builds an installable Arch Linux .pkg.tar.zst package and refreshes .SRCINFO.
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT_DIR="$(cd "${SCRIPT_DIR}/../.." && pwd)"

if [ ! -f "${ROOT_DIR}/target/release/emify-app" ]; then
  echo "Building Linux release binary first..."
  (cd "${ROOT_DIR}" && pnpm --filter @emify/desktop-mobile tauri build --no-bundle)
fi

mkdir -p "${ROOT_DIR}/releases"
cd "${SCRIPT_DIR}"
GAMIFY_REPO_ROOT="${ROOT_DIR}" makepkg -f --noconfirm
makepkg --printsrcinfo > .SRCINFO
cp gamify-bin-*.pkg.tar.* "${ROOT_DIR}/releases/"
echo "Built Arch package in ${ROOT_DIR}/releases/"
