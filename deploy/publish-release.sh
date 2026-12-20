#!/usr/bin/env bash
set -euo pipefail

# Publishes local Gamify release artifacts from releases/<version>/ to /opt/emify/releases/ on your server
# so authenticated Gamify Link clients can auto-detect and download updates behind login.

LXC_HOST="${EMIFY_LXC_HOST:-root@your-server-ip}"
REMOTE_DIR="/opt/emify/releases"
LOCAL_DIR="${1:-releases/2.7.0}"

if [ ! -d "$LOCAL_DIR" ]; then
  echo "Error: local releases directory '$LOCAL_DIR' not found."
  exit 1
fi

echo "Publishing releases from ${LOCAL_DIR} -> ${LXC_HOST}:${REMOTE_DIR} ..."
ssh "$LXC_HOST" "mkdir -p ${REMOTE_DIR}"
# Flatten platform subdirectories (linux/, windows/, android/, companion/) so scan_local_releases sees all files directly in /opt/emify/releases
find "$LOCAL_DIR" -type f -print0 | xargs -0 tar --transform='s|.*/||' -czf - | ssh "$LXC_HOST" "tar -C ${REMOTE_DIR} -xzf - && ls -lh ${REMOTE_DIR}"
echo "Done! Authenticated clients will now see the latest update via /api/v1/updates/latest."
