#!/usr/bin/env bash
set -euo pipefail

# ==============================================================================
# Gamify — Unified Docker Quick-Install & Easy Updater
# ==============================================================================
# Usage:
#   bash deploy/install-docker.sh              # Interactive first-time install
#   bash deploy/install-docker.sh update       # Pull latest Gamify + images & rebuild
#   bash deploy/install-docker.sh status       # Show stack status & health
#   bash deploy/install-docker.sh logs         # Tail live container logs
# ==============================================================================

ACTION="${1:-install}"
BRANCH="${GAMIFY_BRANCH:-main}"

echo "=============================================="
echo "  Gamify — Docker Quick-Install & Updater"
echo "=============================================="

if ! command -v docker >/dev/null 2>&1; then
  echo "Docker not found. Install Docker Engine first:"
  echo "  curl -fsSL https://get.docker.com | sh"
  exit 1
fi

if ! docker compose version >/dev/null 2>&1; then
  echo "Error: 'docker compose' plugin is required."
  exit 1
fi

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
if [ -f "${SCRIPT_DIR}/docker-compose.yml" ]; then
  DEPLOY_DIR="${SCRIPT_DIR}"
  REPO_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
else
  REPO_DIR="${GAMIFY_INSTALL_DIR:-/opt/gamify}"
  REPO_URL="${GAMIFY_REPO_URL:-https://github.com/Gamim3/Gamify.git}"
  mkdir -p "${REPO_DIR}"
  if [ -d "${REPO_DIR}/.git" ]; then
    git -C "${REPO_DIR}" fetch --all --prune
    git -C "${REPO_DIR}" pull --ff-only origin "${BRANCH}" || true
  else
    git clone --branch "${BRANCH}" "${REPO_URL}" "${REPO_DIR}"
  fi
  DEPLOY_DIR="${REPO_DIR}/deploy"
fi

ENV_FILE="${DEPLOY_DIR}/.env"

if [ "${ACTION}" = "status" ]; then
  cd "${DEPLOY_DIR}"
  docker compose ps
  echo ""
  echo "Companion Health:"
  docker compose exec -T gamify-companion curl -fsS http://127.0.0.1:4534/health && echo ""
  exit 0
fi

if [ "${ACTION}" = "logs" ]; then
  cd "${DEPLOY_DIR}"
  exec docker compose logs -f --tail=100
fi

if [ "${ACTION}" = "update" ] || [ "${ACTION}" = "--update" ]; then
  echo "[1/4] Pulling latest Gamify source (${BRANCH})..."
  if [ -d "${REPO_DIR}/.git" ]; then
    git -C "${REPO_DIR}" fetch --all --prune
    git -C "${REPO_DIR}" pull --ff-only origin "${BRANCH}"
  fi
  cd "${DEPLOY_DIR}"
  echo "[2/4] Pulling updated upstream images (Navidrome / AudioMuse / LibreTranslate)..."
  docker compose pull --ignore-buildable || true
  echo "[3/4] Rebuilding Gamify Web & Companion containers..."
  docker compose build --pull
  echo "[4/4] Restarting stack & verifying health..."
  docker compose up -d --remove-orphans
  sleep 2
  docker compose exec -T gamify-companion curl -fsS http://127.0.0.1:4534/health && echo ""
  echo "Gamify Docker stack updated successfully!"
  exit 0
fi

# Interactive First-Time Setup
if [ ! -f "${ENV_FILE}" ]; then
  PROFILES=()

  read -r -p "Port to expose Gamify Web [8080]: " GAMIFY_PORT
  GAMIFY_PORT="${GAMIFY_PORT:-8080}"

  if [ -n "${GAMIFY_PRESET_MUSIC_DIR:-}" ]; then
    MUSIC_DIR="${GAMIFY_PRESET_MUSIC_DIR}"
    echo "Using pre-configured music directory: ${MUSIC_DIR}"
  else
    echo ""
    echo "Where is your music library stored?"
    echo "  1) Local directory or already-mounted path (e.g. ./music or /mnt/music)"
    echo "  2) NFS NAS share (TrueNAS / Unraid / Synology / Linux NFS)"
    echo "  3) SMB/CIFS NAS share (TrueNAS / Synology / Samba / Windows)"
    read -r -p "Select music storage type [1]: " STORAGE_MODE
    STORAGE_MODE="${STORAGE_MODE:-1}"

    case "${STORAGE_MODE}" in
      2)
        read -r -p "NFS export (e.g. nas.local:/mnt/music): " NFS_EXPORT
        read -r -p "Local mount point [/mnt/gamify-music]: " MUSIC_DIR
        MUSIC_DIR="${MUSIC_DIR:-/mnt/gamify-music}"
        mkdir -p "${MUSIC_DIR}"
        if [ "$(id -u)" -eq 0 ]; then
          if ! command -v mount.nfs >/dev/null 2>&1 && command -v apt-get >/dev/null 2>&1; then
            apt-get update -qq && apt-get install -y -qq nfs-common
          fi
          FSTAB_LINE="${NFS_EXPORT} ${MUSIC_DIR} nfs _netdev,nofail,soft,timeo=30 0 0"
          grep -Fq "${MUSIC_DIR}" /etc/fstab 2>/dev/null || echo "${FSTAB_LINE}" >> /etc/fstab
          mountpoint -q "${MUSIC_DIR}" || mount "${MUSIC_DIR}" || echo "Warning: NFS mount failed — check export permissions and run 'mount ${MUSIC_DIR}'."
        else
          echo "Note: Run as root (sudo) to auto-mount NFS, or add to /etc/fstab:"
          echo "  ${NFS_EXPORT} ${MUSIC_DIR} nfs _netdev,nofail,soft,timeo=30 0 0"
        fi
        ;;
      3)
        read -r -p "SMB share path (e.g. //nas.local/music): " SMB_SHARE
        read -r -p "Local mount point [/mnt/gamify-music]: " MUSIC_DIR
        MUSIC_DIR="${MUSIC_DIR:-/mnt/gamify-music}"
        read -r -p "SMB username (leave blank for guest): " SMB_USER
        SMB_PASS=""
        if [ -n "${SMB_USER}" ]; then
          read -r -s -p "SMB password: " SMB_PASS
          echo ""
        fi
        mkdir -p "${MUSIC_DIR}"
        if [ "$(id -u)" -eq 0 ]; then
          if ! command -v mount.cifs >/dev/null 2>&1 && command -v apt-get >/dev/null 2>&1; then
            apt-get update -qq && apt-get install -y -qq cifs-utils
          fi
          if [ -n "${SMB_USER}" ]; then
            CRED_FILE="/root/.gamify-smb-creds"
            (umask 077; printf "username=%s\npassword=%s\n" "${SMB_USER}" "${SMB_PASS}" > "${CRED_FILE}")
            chmod 600 "${CRED_FILE}"
            SMB_OPTS="credentials=${CRED_FILE},_netdev,nofail,vers=3.0,iocharset=utf8"
          else
            SMB_OPTS="guest,_netdev,nofail,vers=3.0,iocharset=utf8"
          fi
          FSTAB_LINE="${SMB_SHARE} ${MUSIC_DIR} cifs ${SMB_OPTS} 0 0"
          grep -Fq "${MUSIC_DIR}" /etc/fstab 2>/dev/null || echo "${FSTAB_LINE}" >> /etc/fstab
          mountpoint -q "${MUSIC_DIR}" || mount "${MUSIC_DIR}" || echo "Warning: SMB mount failed — verify share/credentials and run 'mount ${MUSIC_DIR}'."
        else
          echo "Note: Run as root (sudo) to auto-mount SMB/CIFS, or mount ${SMB_SHARE} at ${MUSIC_DIR} first."
        fi
        ;;
      *)
        read -r -p "Path to your music library directory [./music]: " MUSIC_DIR
        MUSIC_DIR="${MUSIC_DIR:-./music}"
        mkdir -p "${MUSIC_DIR}"
        ;;
    esac
  fi

  read -r -p "Install bundled Navidrome music server? [Y/n]: " BUNDLE_ND
  BUNDLE_ND="${BUNDLE_ND:-Y}"
  if [[ "${BUNDLE_ND}" =~ ^[Yy]$ ]]; then
    NAVIDROME_URL="http://navidrome:4533"
    PROFILES+=("with-navidrome")
  else
    read -r -p "Existing Navidrome URL (e.g. http://192.168.1.50:4533): " NAVIDROME_URL
    NAVIDROME_URL="${NAVIDROME_URL:-http://host.docker.internal:4533}"
  fi

  AUDIOMUSE_URL="http://audiomuse-ai:8000"
  AUDIOMUSE_NAVIDROME_USER=""
  AUDIOMUSE_NAVIDROME_PASS=""
  read -r -p "Install bundled AudioMuse-AI + Redis (AI sonic similarity & Bridge Path)? [Y/n]: " BUNDLE_AM
  BUNDLE_AM="${BUNDLE_AM:-Y}"
  if [[ "${BUNDLE_AM}" =~ ^[Yy]$ ]]; then
    PROFILES+=("with-audiomuse")
    read -r -p "  Navidrome username for AudioMuse-AI (optional, can set later in .env): " AUDIOMUSE_NAVIDROME_USER
    if [ -n "${AUDIOMUSE_NAVIDROME_USER}" ]; then
      read -r -s -p "  Navidrome password for AudioMuse-AI: " AUDIOMUSE_NAVIDROME_PASS
      echo ""
    fi
  else
    read -r -p "Existing AudioMuse-AI URL (leave blank if none): " AUDIOMUSE_URL
  fi

  EMIFY_ALLOW_LOCAL_TRANSLATE="0"
  read -r -p "Install bundled LibreTranslate (local offline lyrics/title translation)? [y/N]: " BUNDLE_LT
  if [[ "${BUNDLE_LT:-N}" =~ ^[Yy]$ ]]; then
    PROFILES+=("with-translate")
    EMIFY_ALLOW_LOCAL_TRANSLATE="1"
  fi

  read -r -p "Public URL if behind reverse proxy (optional, e.g. https://music.example.com): " EMIFY_PUBLIC_URL
  SHARE_SECRET="$(head -c 32 /dev/urandom | base64 | tr -d '\n')"
  COMPOSE_PROFILES="$(IFS=,; echo "${PROFILES[*]}")"

  env_escape() {
    local v="$1"
    v="${v//\\/\\\\}"
    v="${v//\"/\\\"}"
    printf '%s' "${v}"
  }

  (
    umask 077
    cat > "${ENV_FILE}" <<EOF
GAMIFY_PORT="$(env_escape "${GAMIFY_PORT}")"
MUSIC_DIR="$(env_escape "${MUSIC_DIR}")"
NAVIDROME_URL="$(env_escape "${NAVIDROME_URL}")"
AUDIOMUSE_URL="$(env_escape "${AUDIOMUSE_URL}")"
AUDIOMUSE_NAVIDROME_USER="$(env_escape "${AUDIOMUSE_NAVIDROME_USER}")"
AUDIOMUSE_NAVIDROME_PASS="$(env_escape "${AUDIOMUSE_NAVIDROME_PASS}")"
EMIFY_PUBLIC_URL="$(env_escape "${EMIFY_PUBLIC_URL}")"
EMIFY_ALLOWED_ORIGINS="$(env_escape "${EMIFY_PUBLIC_URL}")"
EMIFY_SHARE_SECRET="$(env_escape "${SHARE_SECRET}")"
EMIFY_ALLOW_LOCAL_TRANSLATE="$(env_escape "${EMIFY_ALLOW_LOCAL_TRANSLATE}")"
COMPOSE_PROFILES="$(env_escape "${COMPOSE_PROFILES}")"
EOF
  )
  chmod 600 "${ENV_FILE}"
  echo "Created ${ENV_FILE} (mode 0600)."
fi

cd "${DEPLOY_DIR}"
docker compose up -d --build

# Install convenient `gamify-update` CLI shortcut when running as root
if [ "$(id -u)" -eq 0 ]; then
  cat > /usr/local/bin/gamify-update <<EOF
#!/usr/bin/env bash
exec bash "${DEPLOY_DIR}/install-docker.sh" update "\$@"
EOF
  chmod 755 /usr/local/bin/gamify-update
fi

HOST_IP="$(hostname -I 2>/dev/null | awk '{print $1}' || echo localhost)"
PORT_SHOW="$(grep -E '^GAMIFY_PORT=' "${ENV_FILE}" | cut -d= -f2 | tr -d "\"'" || echo 8080)"
echo ""
echo "=============================================="
echo "  Gamify Docker Stack is LIVE!"
echo "  Web UI:  http://${HOST_IP}:${PORT_SHOW}"
echo "  Update:  bash ${DEPLOY_DIR}/install-docker.sh update"
if [ "$(id -u)" -eq 0 ]; then
  echo "           (or simply run: gamify-update)"
fi
echo "  Status:  bash ${DEPLOY_DIR}/install-docker.sh status"
echo "  Logs:    bash ${DEPLOY_DIR}/install-docker.sh logs"
echo "=============================================="
