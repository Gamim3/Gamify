#!/usr/bin/env bash
set -euo pipefail

# ==============================================================================
# Gamify — Turnkey Proxmox VE LXC Quick-Installer
# ==============================================================================
# Run directly on a Proxmox VE host (as root) to provision a brand-new Debian 12
# LXC with Gamify + optional Navidrome, AudioMuse-AI & LibreTranslate, OR run
# inside an existing Debian/Ubuntu LXC to set up the stack in place.
# ==============================================================================

REPO_URL="${GAMIFY_REPO_URL:-https://github.com/Gamim3/Gamify.git}"
BRANCH="${GAMIFY_BRANCH:-main}"

echo "=============================================="
echo "  Gamify — Proxmox VE Quick-Installer"
echo "=============================================="

if command -v pct >/dev/null 2>&1; then
  # ---------------------------------------------------------------------------
  # MODE A: Running on Proxmox VE Host — Create & Provision a New LXC Container
  # ---------------------------------------------------------------------------
  NEXT_ID="$(pvesh get /cluster/nextid 2>/dev/null || echo 120)"
  read -r -p "LXC Container ID [${NEXT_ID}]: " CTID
  CTID="${CTID:-${NEXT_ID}}"

  read -r -p "Hostname [gamify]: " HOSTNAME
  HOSTNAME="${HOSTNAME:-gamify}"

  read -r -p "Target storage pool [local-lvm]: " STORAGE
  STORAGE="${STORAGE:-local-lvm}"

  read -r -p "Template storage [local]: " TMPL_STORAGE
  TMPL_STORAGE="${TMPL_STORAGE:-local}"

  read -r -p "Memory in MB [4096]: " MEMORY
  MEMORY="${MEMORY:-4096}"

  read -r -p "CPU Cores [4]: " CORES
  CORES="${CORES:-4}"

  read -r -p "Root Disk Size in GB [24]: " DISK_GB
  DISK_GB="${DISK_GB:-24}"

  read -r -p "Network Bridge [vmbr0]: " BRIDGE
  BRIDGE="${BRIDGE:-vmbr0}"

  read -r -p "IPv4 CIDR or 'dhcp' [dhcp]: " NET_IP
  NET_IP="${NET_IP:-dhcp}"
  NET_CFG="name=eth0,bridge=${BRIDGE},ip=${NET_IP}"
  if [ "${NET_IP}" != "dhcp" ]; then
    read -r -p "IPv4 Gateway (e.g. 192.168.1.1): " NET_GW
    if [ -n "${NET_GW}" ]; then
      NET_CFG="${NET_CFG},gw=${NET_GW}"
    fi
  fi

  echo ""
  echo "Where is your music library stored? (Mounted on Proxmox host & bind-mounted into LXC /music)"
  echo "  1) Local / already-mounted host directory (e.g. /mnt/music)"
  echo "  2) NFS NAS share (TrueNAS / Unraid / Synology / Linux NFS)"
  echo "  3) SMB/CIFS NAS share (TrueNAS / Synology / Samba / Windows)"
  echo "  4) Skip (use container-local ./music or configure later)"
  read -r -p "Select music storage type [4]: " PVE_MUSIC_MODE
  PVE_MUSIC_MODE="${PVE_MUSIC_MODE:-4}"

  HOST_MUSIC_DIR=""
  case "${PVE_MUSIC_MODE}" in
    1)
      read -r -p "Host directory path (e.g. /mnt/music): " HOST_MUSIC_DIR
      ;;
    2)
      read -r -p "NFS export (e.g. nas.local:/mnt/music): " NFS_EXPORT
      HOST_MUSIC_DIR="/mnt/pve/gamify-music-${CTID}"
      mkdir -p "${HOST_MUSIC_DIR}"
      if ! command -v mount.nfs >/dev/null 2>&1; then
        apt-get update -qq && apt-get install -y -qq nfs-common
      fi
      FSTAB_LINE="${NFS_EXPORT} ${HOST_MUSIC_DIR} nfs _netdev,nofail,soft,timeo=30 0 0"
      grep -Fq "${HOST_MUSIC_DIR}" /etc/fstab 2>/dev/null || echo "${FSTAB_LINE}" >> /etc/fstab
      mountpoint -q "${HOST_MUSIC_DIR}" || mount "${HOST_MUSIC_DIR}" || echo "Warning: NFS mount failed — check export permissions and run 'mount ${HOST_MUSIC_DIR}'."
      ;;
    3)
      read -r -p "SMB share path (e.g. //nas.local/music): " SMB_SHARE
      read -r -p "SMB username (leave blank for guest): " SMB_USER
      SMB_PASS=""
      if [ -n "${SMB_USER}" ]; then
        read -r -s -p "SMB password: " SMB_PASS
        echo ""
      fi
      HOST_MUSIC_DIR="/mnt/pve/gamify-music-${CTID}"
      mkdir -p "${HOST_MUSIC_DIR}"
      if ! command -v mount.cifs >/dev/null 2>&1; then
        apt-get update -qq && apt-get install -y -qq cifs-utils
      fi
      # uid=100000,gid=100000 maps SMB ownership cleanly to root inside an unprivileged LXC
      if [ -n "${SMB_USER}" ]; then
        CRED_FILE="/root/.gamify-smb-${CTID}.cred"
        (umask 077; printf "username=%s\npassword=%s\n" "${SMB_USER}" "${SMB_PASS}" > "${CRED_FILE}")
        chmod 600 "${CRED_FILE}"
        SMB_OPTS="credentials=${CRED_FILE},uid=100000,gid=100000,_netdev,nofail,vers=3.0,iocharset=utf8"
      else
        SMB_OPTS="guest,uid=100000,gid=100000,_netdev,nofail,vers=3.0,iocharset=utf8"
      fi
      FSTAB_LINE="${SMB_SHARE} ${HOST_MUSIC_DIR} cifs ${SMB_OPTS} 0 0"
      grep -Fq "${HOST_MUSIC_DIR}" /etc/fstab 2>/dev/null || echo "${FSTAB_LINE}" >> /etc/fstab
      mountpoint -q "${HOST_MUSIC_DIR}" || mount "${HOST_MUSIC_DIR}" || echo "Warning: SMB mount failed — verify share/credentials and run 'mount ${HOST_MUSIC_DIR}'."
      ;;
    *)
      HOST_MUSIC_DIR=""
      ;;
  esac

  echo "[1/4] Locating Debian 12 LXC template..."
  pveam update >/dev/null
  TEMPLATE_NAME="$(pveam available -section system | awk '/debian-12-standard/ {print $2}' | sort -V | tail -n 1)"
  if [ -z "${TEMPLATE_NAME}" ]; then
    echo "Error: Could not find debian-12-standard template via pveam."
    exit 1
  fi
  if ! pveam list "${TMPL_STORAGE}" | grep -q "${TEMPLATE_NAME}"; then
    echo "Downloading ${TEMPLATE_NAME} to ${TMPL_STORAGE}..."
    pveam download "${TMPL_STORAGE}" "${TEMPLATE_NAME}"
  fi

  echo "[2/4] Creating unprivileged LXC ${CTID} (${HOSTNAME}) with nesting enabled..."
  pct create "${CTID}" "${TMPL_STORAGE}:vztmpl/${TEMPLATE_NAME}" \
    --hostname "${HOSTNAME}" \
    --memory "${MEMORY}" \
    --swap 1024 \
    --cores "${CORES}" \
    --rootfs "${STORAGE}:${DISK_GB}" \
    --net0 "${NET_CFG}" \
    --unprivileged 1 \
    --features nesting=1,keyctl=1 \
    --onboot 1 \
    --start 1

  if [ -n "${HOST_MUSIC_DIR}" ] && [ -d "${HOST_MUSIC_DIR}" ]; then
    echo "Bind-mounting ${HOST_MUSIC_DIR} -> /music inside LXC ${CTID}..."
    pct set "${CTID}" -mp0 "${HOST_MUSIC_DIR},mp=/music"
  fi

  echo "[3/4] Bootstrapping base tools & Docker inside LXC ${CTID}..."
  sleep 4
  pct exec "${CTID}" -- bash -euo pipefail -c '
    apt-get update -qq
    apt-get install -y -qq curl ca-certificates git gnupg
    if ! command -v docker >/dev/null 2>&1; then
      curl -fsSL https://get.docker.com | sh
      systemctl enable --now docker
    fi
    if [ ! -d /opt/gamify/.git ]; then
      git clone --branch "$1" "$2" /opt/gamify
    fi
  ' _ "${BRANCH}" "${REPO_URL}"

  echo "[4/4] Launching interactive Gamify stack installer inside LXC ${CTID}..."
  if [ -n "${HOST_MUSIC_DIR}" ]; then
    pct exec "${CTID}" -- env GAMIFY_PRESET_MUSIC_DIR=/music bash /opt/gamify/deploy/install-docker.sh
  else
    pct exec "${CTID}" -- bash /opt/gamify/deploy/install-docker.sh
  fi

  echo ""
  echo "=============================================="
  echo "  Proxmox LXC ${CTID} (${HOSTNAME}) is READY!"
  echo "  Update anytime from Proxmox host:"
  echo "    pct exec ${CTID} -- gamify-update"
  echo "=============================================="
  exit 0
fi

# -----------------------------------------------------------------------------
# MODE B: Running directly INSIDE an existing LXC container
# -----------------------------------------------------------------------------
echo "Running inside container/VM."
echo "Choose installation mode:"
echo "  1) Docker Stack (Gamify + optional Navidrome, AudioMuse-AI & LibreTranslate) [Recommended]"
echo "  2) Bare-Metal Native LXC (Nginx + Rust systemd Companion, no Docker)"
read -r -p "Select mode [1]: " MODE
MODE="${MODE:-1}"

if [ "${MODE}" = "2" ]; then
  SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
  exec bash "${SCRIPT_DIR}/install-proxmox-lxc.sh"
fi

if ! command -v docker >/dev/null 2>&1; then
  echo "Installing Docker Engine + Compose..."
  curl -fsSL https://get.docker.com | sh
  systemctl enable --now docker || true
fi

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
if [ -f "${SCRIPT_DIR}/install-docker.sh" ]; then
  exec bash "${SCRIPT_DIR}/install-docker.sh"
else
  mkdir -p /opt/gamify
  if [ ! -d /opt/gamify/.git ]; then
    git clone --branch "${BRANCH}" "${REPO_URL}" /opt/gamify
  fi
  exec bash /opt/gamify/deploy/install-docker.sh
fi
