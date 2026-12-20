#!/usr/bin/env bash
set -euo pipefail

# ==============================================================================
# Gamify — Proxmox LXC Zero-Downtime In-Place Updater
# ==============================================================================
# Usage (inside LXC as root):
#   gamify-update [branch]
#   bash /opt/gamify/deploy/update-proxmox-lxc.sh [branch]
# Or from Proxmox VE host:
#   pct exec <CTID> -- gamify-update
# ==============================================================================

BRANCH="${1:-main}"
APP_DIR="${GAMIFY_APP_DIR:-/opt/gamify}"
WEB_ROOT="${GAMIFY_WEB_ROOT:-/var/www/emify}"

export PATH="/root/.cargo/bin:${PATH}"

if [ ! -d "${APP_DIR}/.git" ]; then
  echo "Error: ${APP_DIR} is not a git repository. Run quick-install-proxmox.sh first."
  exit 1
fi

# If this LXC uses the Docker stack, delegate to the Docker updater automatically
if [ -f "${APP_DIR}/deploy/.env" ] && command -v docker >/dev/null 2>&1 && docker ps --format '{{.Names}}' 2>/dev/null | grep -q '^gamify-companion$'; then
  exec bash "${APP_DIR}/deploy/install-docker.sh" update
fi

echo "=============================================="
echo "  Updating Gamify Native LXC (branch: ${BRANCH})"
echo "=============================================="

cd "${APP_DIR}"
git fetch --all --prune
git checkout "${BRANCH}"
git pull --ff-only origin "${BRANCH}"

echo "[1/5] Installing web dependencies & building Gamify Web UI..."
pnpm install --frozen-lockfile --filter @emify/web...
VITE_NAVIDROME_URL=same-origin VITE_COMPANION_URL=same-origin pnpm --filter @emify/web build

echo "[2/5] Performing zero-downtime atomic Web swap (${WEB_ROOT})..."
rm -rf "${WEB_ROOT}.new" "${WEB_ROOT}.old"
mkdir -p "${WEB_ROOT}.new"
cp -r apps/web/dist/* "${WEB_ROOT}.new/"
if [ -d "${WEB_ROOT}" ]; then
  mv "${WEB_ROOT}" "${WEB_ROOT}.old"
fi
mv "${WEB_ROOT}.new" "${WEB_ROOT}"
rm -rf "${WEB_ROOT}.old"

echo "[3/5] Building emify-companion (Rust release)..."
cargo build --release -p emify-companion

echo "[4/5] Installing binary & restarting emify-companion..."
systemctl stop emify-companion || true
install -m 0755 target/release/emify-companion /usr/local/bin/emify-companion
systemctl start emify-companion

# Also refresh any optional companion Docker services (Navidrome / AudioMuse / LibreTranslate) if present
if [ -f "${APP_DIR}/deploy/.env" ] && command -v docker >/dev/null 2>&1; then
  echo "Updating optional Docker services (Navidrome / AudioMuse-AI / LibreTranslate)..."
  (cd "${APP_DIR}/deploy" && docker compose pull --ignore-buildable && docker compose up -d) || true
fi

# Ensure global `gamify-update` symlink is installed
ln -sf "${APP_DIR}/deploy/update-proxmox-lxc.sh" /usr/local/bin/gamify-update

echo "[5/5] Reloading nginx & verifying Companion health..."
nginx -t
systemctl reload nginx
sleep 1
curl -fsS http://127.0.0.1:4534/health && echo ""
echo "=============================================="
echo "  Gamify LXC updated to $(git rev-parse --short HEAD)!"
echo "=============================================="
