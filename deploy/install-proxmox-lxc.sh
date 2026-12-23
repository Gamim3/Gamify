#!/usr/bin/env bash
set -euo pipefail

# Gamify + Gamify Connect — Proxmox VE LXC Installer
# Run this on your Proxmox VE host (as root) to create a Debian 12 LXC container
# running Gamify Web (nginx) + Gamify Connect (emify-companion systemd service).
#
# Supports either:
#   - GAMIFY_REPO_URL="https://github.com/<you>/gamify.git"
#   - GAMIFY_SRC_TAR="/path/to/gamify-source.tar.gz" (for local installs before pushing to GitHub)

if ! command -v pct >/dev/null 2>&1; then
  echo "Error: 'pct' not found. Run this script directly on a Proxmox VE host as root."
  exit 1
fi

echo "=============================================="
echo "  Gamify — Proxmox VE LXC Installer"
echo "=============================================="

NEXT_ID="$(pvesh get /cluster/nextid 2>/dev/null || echo 120)"
read -r -p "Container ID [${NEXT_ID}]: " CTID
CTID="${CTID:-${NEXT_ID}}"

read -r -p "Hostname [gamify]: " HOSTNAME
HOSTNAME="${HOSTNAME:-gamify}"

read -r -p "Storage pool for rootfs [local-lvm]: " STORAGE
STORAGE="${STORAGE:-local-lvm}"

read -r -p "Template storage [local]: " TEMPLATE_STORAGE
TEMPLATE_STORAGE="${TEMPLATE_STORAGE:-local}"

read -r -p "Bridge [vmbr0]: " BRIDGE
BRIDGE="${BRIDGE:-vmbr0}"

read -r -p "RAM in MB [2048]: " RAM_MB
RAM_MB="${RAM_MB:-2048}"

read -r -p "CPU cores [2]: " CORES
CORES="${CORES:-2}"

read -r -p "Disk size in GB [12]: " DISK_GB
DISK_GB="${DISK_GB:-12}"

read -r -p "Navidrome URL (e.g. http://192.168.1.50:4533): " NAVIDROME_URL
NAVIDROME_URL="${NAVIDROME_URL:-http://127.0.0.1:4533}"

read -r -p "Public URL if behind reverse proxy (optional, e.g. https://music.example.com): " PUBLIC_URL

REPO_URL="${GAMIFY_REPO_URL:-}"
SRC_TAR="${GAMIFY_SRC_TAR:-}"
if [ -z "${REPO_URL}" ] && [ -z "${SRC_TAR}" ]; then
  read -r -p "Git repo URL (or path to local .tar.gz source archive) [https://github.com/Gamim3/Gamify.git]: " SOURCE_INPUT
  SOURCE_INPUT="${SOURCE_INPUT:-https://github.com/Gamim3/Gamify.git}"
  if [[ "${SOURCE_INPUT}" == http*://* || "${SOURCE_INPUT}" == git@* ]]; then
    REPO_URL="${SOURCE_INPUT}"
  else
    SRC_TAR="${SOURCE_INPUT}"
  fi
fi

# Ensure Debian 12 template is available
pveam update >/dev/null
TEMPLATE="$(pveam available -section system | awk '/debian-12-standard/ {print $2}' | sort -V | tail -n1)"
if [ -z "${TEMPLATE}" ]; then
  echo "Error: Could not find debian-12-standard template in pveam."
  exit 1
fi
if ! pveam list "${TEMPLATE_STORAGE}" | grep -q "${TEMPLATE}"; then
  echo "Downloading ${TEMPLATE}..."
  pveam download "${TEMPLATE_STORAGE}" "${TEMPLATE}"
fi

echo "Creating LXC ${CTID} (${HOSTNAME})..."
pct create "${CTID}" "${TEMPLATE_STORAGE}:vztmpl/${TEMPLATE}" \
  --hostname "${HOSTNAME}" \
  --cores "${CORES}" \
  --memory "${RAM_MB}" \
  --swap 512 \
  --rootfs "${STORAGE}:${DISK_GB}" \
  --net0 "name=eth0,bridge=${BRIDGE},ip=dhcp" \
  --unprivileged 1 \
  --features nesting=1 \
  --onboot 1 \
  --start 1

echo "Waiting for container network..."
sleep 5

if [ -n "${SRC_TAR}" ] && [ -f "${SRC_TAR}" ]; then
  pct push "${CTID}" "${SRC_TAR}" /tmp/gamify-src.tar.gz
fi

SHARE_SECRET="$(head -c 32 /dev/urandom | base64 | tr -d '\n')"

pct exec "${CTID}" -- bash -s -- "${NAVIDROME_URL}" "${PUBLIC_URL}" "${REPO_URL}" "${SHARE_SECRET}" <<'INNER_EOF'
set -euo pipefail
NAVIDROME_URL="$1"
PUBLIC_URL="$2"
REPO_URL="$3"
SHARE_SECRET="$4"

export DEBIAN_FRONTEND=noninteractive
apt-get update
apt-get install -y --no-install-recommends \
  ca-certificates curl git build-essential pkg-config libssl-dev \
  nginx ffmpeg python3 python3-mutagen nodejs

# Install Node 22 + pnpm
curl -fsSL https://deb.nodesource.com/setup_22.x | bash -
apt-get install -y nodejs
corepack enable && corepack prepare pnpm@12.22.0 --activate

# Install Rust
curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh -s -- -y --profile minimal
export PATH="/root/.cargo/bin:${PATH}"

mkdir -p /opt/gamify /var/www/emify /var/lib/emify-companion /music
if [ -f /tmp/gamify-src.tar.gz ]; then
  tar -xzf /tmp/gamify-src.tar.gz -C /opt/gamify
  rm -f /tmp/gamify-src.tar.gz
elif [ -n "${REPO_URL}" ]; then
  git clone "${REPO_URL}" /opt/gamify
else
  echo "Error: No source archive or repo URL provided."
  exit 1
fi

cd /opt/gamify
pnpm install --frozen-lockfile --filter @emify/web...
VITE_NAVIDROME_URL=same-origin VITE_COMPANION_URL=same-origin pnpm --filter @emify/web build
cp -r apps/web/dist/* /var/www/emify/

cargo build --release -p emify-companion
install -m 0755 target/release/emify-companion /usr/local/bin/emify-companion

useradd --system --no-create-home --shell /usr/sbin/nologin emify || true
chown -R emify:emify /var/lib/emify-companion
chmod 700 /var/lib/emify-companion

env_escape() {
  local v="$1"
  v="${v//\\/\\\\}"
  v="${v//\"/\\\"}"
  printf '%s' "${v}"
}

(
  umask 077
  cat > /etc/emify-companion.env <<ENV_EOF
EMIFY_BIND="127.0.0.1:4534"
NAVIDROME_URL="$(env_escape "${NAVIDROME_URL}")"
MUSIC_DIR="/music"
DATA_DIR="/var/lib/emify-companion"
EMIFY_PUBLIC_URL="$(env_escape "${PUBLIC_URL}")"
EMIFY_ALLOWED_ORIGINS="$(env_escape "${PUBLIC_URL}")"
EMIFY_SHARE_SECRET="$(env_escape "${SHARE_SECRET}")"
ENV_EOF
)
chown emify:emify /etc/emify-companion.env
chmod 600 /etc/emify-companion.env

cat > /etc/systemd/system/emify-companion.service <<'UNIT_EOF'
[Unit]
Description=Gamify Connect Companion Service
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=emify
Group=emify
EnvironmentFile=/etc/emify-companion.env
ExecStart=/usr/local/bin/emify-companion
Restart=on-failure
RestartSec=3
NoNewPrivileges=true
ProtectSystem=strict
PrivateTmp=true
# Add /music to ReadWritePaths if using Companion local ingest/tag writes
ReadWritePaths=/var/lib/emify-companion

[Install]
WantedBy=multi-user.target
UNIT_EOF

systemctl daemon-reload
systemctl enable --now emify-companion

cat > /etc/nginx/sites-available/gamify <<NGINX_EOF
server {
    listen 80 default_server;
    listen [::]:80 default_server;
    server_name _;
    root /var/www/emify;
    index index.html;
    client_max_body_size 16M;

    add_header X-Content-Type-Options "nosniff" always;
    add_header X-Frame-Options "SAMEORIGIN" always;
    add_header Referrer-Policy "strict-origin-when-cross-origin" always;
    add_header Permissions-Policy "camera=(), geolocation=(), microphone=(), payment=(), usb=()" always;
    add_header Content-Security-Policy "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob: https:; media-src 'self' blob: https: http:; connect-src 'self' ws: wss: https: http:; font-src 'self' data:; worker-src 'self' blob:; object-src 'none'; base-uri 'self'; frame-ancestors 'self'" always;

    location = /sw.js {
        add_header X-Content-Type-Options "nosniff" always;
        add_header X-Frame-Options "SAMEORIGIN" always;
        add_header Referrer-Policy "strict-origin-when-cross-origin" always;
        add_header Permissions-Policy "camera=(), geolocation=(), microphone=(), payment=(), usb=()" always;
        add_header Content-Security-Policy "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob: https:; media-src 'self' blob: https: http:; connect-src 'self' ws: wss: https: http:; font-src 'self' data:; worker-src 'self' blob:; object-src 'none'; base-uri 'self'; frame-ancestors 'self'" always;
        add_header Cache-Control "no-cache, no-store, must-revalidate";
        try_files \$uri =404;
    }

    location ^~ /share/ {
        proxy_set_header Host \$host;
        proxy_set_header X-Real-IP \$remote_addr;
        proxy_set_header X-Forwarded-For \$proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto \$http_x_forwarded_proto;
        if (\$http_user_agent ~* "(Discordbot|WhatsApp|TelegramBot|Slackbot|Twitterbot|facebookexternalhit|LinkedInBot|Signal|Teams|Applebot|Facebot|Embedly)") {
            proxy_pass http://127.0.0.1:4534;
            break;
        }
        try_files \$uri /index.html;
    }

    location /rest/ {
        proxy_pass ${NAVIDROME_URL}/rest/;
        proxy_http_version 1.1;
        proxy_buffering off;
        proxy_request_buffering off;
        proxy_set_header Host \$host;
        proxy_set_header X-Real-IP \$remote_addr;
        proxy_set_header X-Forwarded-For \$proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto \$scheme;
        proxy_read_timeout 300s;
    }

    location = /api/v1/ingest/upload {
        client_max_body_size 300M;
        proxy_pass http://127.0.0.1:4534;
        proxy_http_version 1.1;
        proxy_request_buffering off;
        proxy_set_header Host \$host;
        proxy_set_header X-Real-IP \$remote_addr;
        proxy_set_header X-Forwarded-For \$proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto \$http_x_forwarded_proto;
        proxy_read_timeout 300s;
    }

    location /api/ {
        proxy_pass http://127.0.0.1:4534;
        proxy_http_version 1.1;
        proxy_set_header Host \$host;
        proxy_set_header X-Real-IP \$remote_addr;
        proxy_set_header X-Forwarded-For \$proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto \$http_x_forwarded_proto;
    }

    location /ws/ {
        proxy_pass http://127.0.0.1:4534;
        proxy_http_version 1.1;
        proxy_set_header Upgrade \$http_upgrade;
        proxy_set_header Connection "upgrade";
        proxy_set_header Host \$host;
        proxy_set_header X-Real-IP \$remote_addr;
        proxy_set_header X-Forwarded-For \$proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto \$http_x_forwarded_proto;
        proxy_read_timeout 3600s;
    }

    location = /health {
        proxy_pass http://127.0.0.1:4534/health;
    }

    location / {
        try_files \$uri \$uri/ /index.html;
    }
}
NGINX_EOF

rm -f /etc/nginx/sites-enabled/default
ln -sf /etc/nginx/sites-available/gamify /etc/nginx/sites-enabled/gamify
nginx -t
systemctl enable --now nginx
systemctl reload nginx
INNER_EOF

CT_IP="$(pct exec "${CTID}" -- hostname -I | awk '{print $1}')"
echo ""
echo "=============================================="
echo "  Gamify LXC ${CTID} is ready!"
echo "  Web UI: http://${CT_IP}"
echo "  Health: http://${CT_IP}/health"
echo "=============================================="
