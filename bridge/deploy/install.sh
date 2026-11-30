#!/usr/bin/env bash
# Installer / upgrader for murphyinbox-bridge on Ubuntu 24.04 (arm64 or x86_64),
# for example an Oracle Cloud Always Free VM.
#
# Usage (as root, from a checkout of the repository):
#   sudo bash bridge/deploy/install.sh --domain murphylabs.org --email admin@murphylabs.org \
#     [--worker-url https://mail.murphylabs.org] [--token <hex>] [--skip-dns-check]
#     [--dns-cloudflare-credentials /etc/letsencrypt/cloudflare.ini]
#
#   --domain       main mail domain; the bridge answers on imap.<domain> and smtp.<domain>
#   --email        Let's Encrypt account email (recommended; expiry notices go there)
#   --worker-url   MurphyInbox Worker URL (default https://mail.<domain>)
#   --token        BRIDGE_TOKEN to use; default keeps the existing one or generates a new one
#   --skip-dns-check  do not verify that imap/smtp.<domain> resolve to this VM before certbot
#   --dns-cloudflare-credentials  get the certificate with a Cloudflare DNS challenge (a certbot
#                  credentials file holding dns_cloudflare_api_token = <DNS Edit token>) instead of
#                  over port 80, so a new VM can be set up before imap./smtp. point at it
#
# Safe to re-run: it upgrades the code, keeps /etc/murphyinbox-bridge/bridge.env, skips
# work that is already done, and restarts the service.
#
# What it does: swap on small VMs, Node.js 24 LTS, certbot, firewall rules, system user and
# directories, code in /opt/murphyinbox-bridge, config, Let's Encrypt certificate, systemd unit.
set -euo pipefail

readonly SERVICE=murphyinbox-bridge
readonly SVC_USER=murphybridge
readonly APP_DIR=/opt/murphyinbox-bridge
readonly DATA_DIR=/var/lib/murphyinbox-bridge
readonly ETC_DIR=/etc/murphyinbox-bridge
readonly TLS_DIR=${ETC_DIR}/tls
readonly ENV_FILE=${ETC_DIR}/bridge.env
readonly HOOK=${ETC_DIR}/certbot-deploy-hook.sh
readonly UNIT_FILE=/etc/systemd/system/${SERVICE}.service
readonly CERT_NAME=murphyinbox-bridge
readonly PORTS=(80 465 587 993)

SCRIPT_DIR=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
BRIDGE_DIR=$(dirname -- "$SCRIPT_DIR")
readonly SCRIPT_DIR BRIDGE_DIR

DOMAIN=""
EMAIL=""
WORKER_URL=""
WORKER_URL_GIVEN=0
TOKEN=""
SKIP_DNS_CHECK=0
CF_CREDENTIALS=""
TOKEN_CHANGED=0
UFW_ACTIVE=0

export DEBIAN_FRONTEND=noninteractive

log()  { printf '\n==> %s\n' "$*"; }
info() { printf '    %s\n' "$*"; }
warn() { printf 'WARNING: %s\n' "$*" >&2; }
die()  { printf 'ERROR: %s\n' "$*" >&2; exit 1; }

usage() {
  sed -n '2,/^set -euo pipefail/{/^set -euo/d;s/^# \{0,1\}//;p}' "${BASH_SOURCE[0]}"
  exit "${1:-0}"
}

# ---------------------------------------------------------------------------
# a. Preflight and flags
# ---------------------------------------------------------------------------
parse_args() {
  while [[ $# -gt 0 ]]; do
    case "$1" in
      --domain)       [[ $# -ge 2 ]] || die "--domain needs a value"; DOMAIN=$2; shift 2 ;;
      --domain=*)     DOMAIN=${1#*=}; shift ;;
      --email)        [[ $# -ge 2 ]] || die "--email needs a value"; EMAIL=$2; shift 2 ;;
      --email=*)      EMAIL=${1#*=}; shift ;;
      --worker-url)   [[ $# -ge 2 ]] || die "--worker-url needs a value"; WORKER_URL=$2; WORKER_URL_GIVEN=1; shift 2 ;;
      --worker-url=*) WORKER_URL=${1#*=}; WORKER_URL_GIVEN=1; shift ;;
      --token)        [[ $# -ge 2 ]] || die "--token needs a value"; TOKEN=$2; shift 2 ;;
      --token=*)      TOKEN=${1#*=}; shift ;;
      --skip-dns-check) SKIP_DNS_CHECK=1; shift ;;
      --dns-cloudflare-credentials) [[ $# -ge 2 ]] || die "--dns-cloudflare-credentials needs a value"; CF_CREDENTIALS=$2; shift 2 ;;
      --dns-cloudflare-credentials=*) CF_CREDENTIALS=${1#*=}; shift ;;
      -h|--help)      usage 0 ;;
      *)              warn "unknown argument: $1"; usage 2 ;;
    esac
  done

  [[ -n "$DOMAIN" ]] || { warn "--domain is required"; usage 2; }
  DOMAIN=${DOMAIN,,}
  DOMAIN=${DOMAIN%.}
  [[ "$DOMAIN" =~ ^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$ ]] \
    || die "--domain '$DOMAIN' does not look like a domain name"
  [[ -n "$WORKER_URL" ]] || WORKER_URL="https://mail.${DOMAIN}"
  WORKER_URL=${WORKER_URL%/}
  [[ "$WORKER_URL" == https://* ]] || die "--worker-url must start with https://"
  if [[ -n "$TOKEN" && ! "$TOKEN" =~ ^[A-Za-z0-9._~+/=-]{32,}$ ]]; then
    die "--token must be at least 32 characters of [A-Za-z0-9._~+/=-] (use: openssl rand -hex 32)"
  fi
}

preflight() {
  log "Preflight"
  [[ ${EUID} -eq 0 ]] || die "run as root (sudo bash $0 ...)"
  [[ -r /etc/os-release ]] || die "/etc/os-release missing; this installer targets Ubuntu 24.04"
  local os_id os_version
  # shellcheck source=/dev/null
  os_id=$(. /etc/os-release && printf '%s' "${ID:-}")
  # shellcheck source=/dev/null
  os_version=$(. /etc/os-release && printf '%s' "${VERSION_ID:-}")
  [[ "$os_id" == ubuntu ]] || die "this installer supports Ubuntu (found: ${os_id:-unknown})"
  [[ "$os_version" == 24.04 ]] || warn "tested on Ubuntu 24.04, found ${os_version}; continuing"

  local arch
  arch=$(uname -m)
  case "$arch" in
    x86_64|aarch64) info "architecture: ${arch}" ;;
    *) die "unsupported architecture ${arch} (need x86_64 or aarch64)" ;;
  esac
  command -v systemctl >/dev/null || die "systemd is required"

  [[ -f "${BRIDGE_DIR}/package.json" ]] || die "no package.json in ${BRIDGE_DIR}; run from a repository checkout"
  [[ -f "${BRIDGE_DIR}/src/index.js" ]] || die "no src/index.js in ${BRIDGE_DIR}"
  [[ -f "${BRIDGE_DIR}/bridge.env.example" ]] || die "no bridge.env.example in ${BRIDGE_DIR}"
  info "source: ${BRIDGE_DIR}"
  info "domain: ${DOMAIN} (imap.${DOMAIN}, smtp.${DOMAIN}); worker: ${WORKER_URL}"

  if command -v ufw >/dev/null && ufw status 2>/dev/null | grep -q '^Status: active'; then
    UFW_ACTIVE=1
  fi
}

# ---------------------------------------------------------------------------
# b. Swap (Always Free VMs can have 1 GB RAM; npm and Node spikes need headroom)
# ---------------------------------------------------------------------------
setup_swap() {
  log "Swap"
  local mem_kb
  mem_kb=$(awk '/^MemTotal:/ {print $2}' /proc/meminfo)
  if (( mem_kb >= 2 * 1024 * 1024 )); then
    info "RAM is $((mem_kb / 1024)) MB; no swap needed"
    return
  fi
  if [[ -n "$(swapon --show --noheadings 2>/dev/null)" ]]; then
    info "swap already active"
  else
    if [[ ! -f /swapfile ]]; then
      # 2 GB when the root filesystem has room to spare, else 1 GB.
      local free_kb size_mb
      free_kb=$(df -Pk / | awk 'NR==2 {print $4}')
      if (( free_kb > 8 * 1024 * 1024 )); then size_mb=2048; else size_mb=1024; fi
      info "creating ${size_mb} MB /swapfile"
      fallocate -l "${size_mb}M" /swapfile 2>/dev/null \
        || dd if=/dev/zero of=/swapfile bs=1M count="$size_mb" status=none
      chmod 600 /swapfile
      mkswap /swapfile >/dev/null
    else
      chmod 600 /swapfile
      info "/swapfile exists but is inactive; enabling it"
    fi
    swapon /swapfile
  fi
  if [[ -f /swapfile ]] && ! grep -qE '^/swapfile[[:space:]]' /etc/fstab; then
    printf '/swapfile none swap sw 0 0\n' >> /etc/fstab
    info "added /swapfile to /etc/fstab"
  fi
  printf 'vm.swappiness=10\n' > /etc/sysctl.d/99-murphyinbox-bridge-swap.conf
  sysctl -q -p /etc/sysctl.d/99-murphyinbox-bridge-swap.conf
  info "vm.swappiness=10"
}

# ---------------------------------------------------------------------------
# c. Packages: Node.js 24 LTS, certbot, firewall persistence
# ---------------------------------------------------------------------------
node_is_recent() {
  command -v node >/dev/null || return 1
  # node:sqlite is unflagged from Node 22.13.
  node -e 'const [a, b] = process.versions.node.split(".").map(Number); process.exit(a > 22 || (a === 22 && b >= 13) ? 0 : 1)' 2>/dev/null
}

install_packages() {
  log "Packages"
  apt-get update -qq
  apt-get install -y -qq curl ca-certificates gnupg openssl >/dev/null

  # Node.js comes from the NodeSource apt repository rather than a tarball: it publishes
  # .debs for both amd64 and arm64 on Ubuntu 24.04 (noble), pins itself above Ubuntu's older
  # "nodejs" package, and later security updates arrive through plain apt upgrades.
  if node_is_recent; then
    info "Node.js $(node --version) is recent enough"
  else
    info "installing Node.js 24 LTS from NodeSource"
    local setup
    setup=$(mktemp)
    curl -fsSL https://deb.nodesource.com/setup_24.x -o "$setup"
    bash "$setup" >/dev/null
    rm -f -- "$setup"
    apt-get install -y -qq nodejs >/dev/null
    node_is_recent || die "Node.js >= 22.13 still not available after install (found: $(node --version 2>/dev/null || echo none))"
    info "Node.js $(node --version)"
  fi
  command -v npm >/dev/null || die "npm not found (it ships with the NodeSource nodejs package)"

  apt-get install -y -qq certbot >/dev/null
  if [[ -n "$CF_CREDENTIALS" ]]; then
    apt-get install -y -qq python3-certbot-dns-cloudflare >/dev/null
  fi
  info "certbot $(certbot --version 2>&1 | awk '{print $2}')"

  if (( UFW_ACTIVE )); then
    # iptables-persistent conflicts with ufw on Ubuntu; installing it would remove ufw.
    info "ufw is active; using ufw instead of iptables-persistent"
  else
    # Preseed so the package does not open its "save current rules?" dialog.
    printf '%s\n' \
      'iptables-persistent iptables-persistent/autosave_v4 boolean true' \
      'iptables-persistent iptables-persistent/autosave_v6 boolean true' \
      | debconf-set-selections
    apt-get install -y -qq iptables-persistent netfilter-persistent >/dev/null
    info "iptables-persistent installed"
  fi
}

# ---------------------------------------------------------------------------
# d. User and directories
# ---------------------------------------------------------------------------
create_user_and_dirs() {
  log "User and directories"
  if id -u "$SVC_USER" >/dev/null 2>&1; then
    info "user ${SVC_USER} exists"
  else
    useradd --system --user-group --no-create-home --home-dir /nonexistent \
      --shell /usr/sbin/nologin "$SVC_USER"
    info "created system user ${SVC_USER}"
  fi
  install -d -o root -g root -m 0755 "$APP_DIR"
  install -d -o "$SVC_USER" -g "$SVC_USER" -m 0750 "$DATA_DIR"
  install -d -o root -g "$SVC_USER" -m 0750 "$ETC_DIR"
  install -d -o root -g "$SVC_USER" -m 0750 "$TLS_DIR"
}

# ---------------------------------------------------------------------------
# e. Code
# ---------------------------------------------------------------------------
install_code() {
  log "Code -> ${APP_DIR}"
  # Replace src/ wholesale so files deleted upstream disappear; keep node_modules for npm ci.
  rm -rf -- "${APP_DIR}/src"
  cp -R -- "${BRIDGE_DIR}/src" "${APP_DIR}/src"
  install -m 0644 "${BRIDGE_DIR}/package.json" "${APP_DIR}/package.json"
  if [[ -f "${BRIDGE_DIR}/package-lock.json" ]]; then
    install -m 0644 "${BRIDGE_DIR}/package-lock.json" "${APP_DIR}/package-lock.json"
  else
    rm -f -- "${APP_DIR}/package-lock.json"
  fi

  (
    cd "$APP_DIR"
    if [[ -f package-lock.json ]]; then
      npm ci --omit=dev --no-audit --no-fund --loglevel=error
    else
      warn "no package-lock.json; falling back to npm install"
      npm install --omit=dev --no-audit --no-fund --loglevel=error
    fi
  )

  # Owned by root, readable (not writable) by the service user.
  chown -R root:root "$APP_DIR"
  chmod -R u=rwX,go=rX "$APP_DIR"
  info "installed version $(node -p "require('${APP_DIR}/package.json').version" 2>/dev/null || echo unknown)"
}

# ---------------------------------------------------------------------------
# f. Config
# ---------------------------------------------------------------------------
env_get() {  # env_get KEY -> value of KEY in $ENV_FILE (last one wins)
  sed -n "s/^${1}=//p" "$ENV_FILE" | tail -n 1
}

env_set() {  # env_set KEY VALUE: replace KEY= line in $ENV_FILE, or append it
  local tmp
  tmp=$(mktemp "${ETC_DIR}/.bridge.env.XXXXXX")
  KEY=$1 VAL=$2 awk '
    BEGIN { k = ENVIRON["KEY"]; v = ENVIRON["VAL"]; done = 0 }
    index($0, k "=") == 1 { if (!done) print k "=" v; done = 1; next }
    { print }
    END { if (!done) print k "=" v }
  ' "$ENV_FILE" > "$tmp"
  chown root:"$SVC_USER" "$tmp"
  chmod 0640 "$tmp"
  mv -f -- "$tmp" "$ENV_FILE"
}

write_config() {
  log "Config ${ENV_FILE}"
  if [[ ! -f "$ENV_FILE" ]]; then
    install -o root -g "$SVC_USER" -m 0640 "${BRIDGE_DIR}/bridge.env.example" "$ENV_FILE"
    env_set WORKER_URL "$WORKER_URL"
    env_set SERVER_NAME "imap.${DOMAIN}"
    env_set TLS_CERT "${TLS_DIR}/fullchain.pem"
    env_set TLS_KEY "${TLS_DIR}/privkey.pem"
    env_set DATA_DIR "$DATA_DIR"
    info "created from bridge.env.example"
  else
    info "keeping existing values"
    # Add variables introduced by newer versions of the example, with their defaults.
    local line key
    while IFS= read -r line; do
      [[ "$line" =~ ^([A-Z0-9_]+)= ]] || continue
      key=${BASH_REMATCH[1]}
      if ! grep -q "^${key}=" "$ENV_FILE"; then
        env_set "$key" "${line#*=}"
        info "added new variable ${key}"
      fi
    done < "${BRIDGE_DIR}/bridge.env.example"
    if (( WORKER_URL_GIVEN )) && [[ "$(env_get WORKER_URL)" != "$WORKER_URL" ]]; then
      env_set WORKER_URL "$WORKER_URL"
      info "WORKER_URL updated to ${WORKER_URL}"
    fi
  fi

  local current
  current=$(env_get BRIDGE_TOKEN)
  if [[ -n "$TOKEN" ]]; then
    if [[ "$current" != "$TOKEN" ]]; then
      env_set BRIDGE_TOKEN "$TOKEN"
      TOKEN_CHANGED=1
      info "BRIDGE_TOKEN set from --token"
    fi
  elif [[ -z "$current" || "$current" == replace-* ]]; then
    env_set BRIDGE_TOKEN "$(openssl rand -hex 32)"
    TOKEN_CHANGED=1
    info "generated a new BRIDGE_TOKEN"
  else
    info "keeping existing BRIDGE_TOKEN"
  fi
  chown root:"$SVC_USER" "$ENV_FILE"
  chmod 0640 "$ENV_FILE"
}

# ---------------------------------------------------------------------------
# g. Firewall
# ---------------------------------------------------------------------------
# NOTE: Oracle Cloud also filters traffic outside the VM. The VCN security list (or the
# network security group on the VNIC) must allow ingress TCP 80, 465, 587 and 993 from
# 0.0.0.0/0. This script cannot change that; it prints a reminder at the end.
iptables_has_rule() {
  local port=$1
  iptables -C INPUT -p tcp -m conntrack --ctstate NEW --dport "$port" -j ACCEPT 2>/dev/null \
    || iptables -C INPUT -p tcp -m state --state NEW --dport "$port" -j ACCEPT 2>/dev/null \
    || iptables -C INPUT -p tcp --dport "$port" -j ACCEPT 2>/dev/null
}

configure_firewall() {
  log "Firewall"
  local port
  if (( UFW_ACTIVE )); then
    for port in "${PORTS[@]}"; do
      ufw allow "${port}/tcp" >/dev/null
    done
    info "ufw: allowed tcp ${PORTS[*]}"
    return
  fi

  # Oracle's Ubuntu images end the INPUT chain with
  #   -j REJECT --reject-with icmp-host-prohibited
  # so ACCEPT rules must go before it; appended rules would never match.
  local pos changed=0
  for port in "${PORTS[@]}"; do
    if iptables_has_rule "$port"; then
      info "tcp ${port}: already allowed"
      continue
    fi
    # Recompute every time: each insert shifts the REJECT rule down by one.
    pos=$(iptables -L INPUT -n --line-numbers | awk '$2 == "REJECT" {print $1; exit}')
    if [[ -n "$pos" ]]; then
      iptables -I INPUT "$pos" -p tcp -m conntrack --ctstate NEW --dport "$port" -j ACCEPT
      info "tcp ${port}: inserted ACCEPT at INPUT position ${pos} (before REJECT)"
    else
      iptables -A INPUT -p tcp -m conntrack --ctstate NEW --dport "$port" -j ACCEPT
      info "tcp ${port}: appended ACCEPT (no REJECT rule in INPUT)"
    fi
    changed=1
  done
  if (( changed )); then
    netfilter-persistent save >/dev/null
    info "saved rules with netfilter-persistent (/etc/iptables/rules.v4)"
  fi
}

# ---------------------------------------------------------------------------
# h. Certificate
# ---------------------------------------------------------------------------
public_ipv4() {
  local url ip
  for url in https://ifconfig.me https://api.ipify.org https://ipv4.icanhazip.com; do
    ip=$(curl -4 -fsS --max-time 8 "$url" 2>/dev/null | tr -d '[:space:]') || continue
    if [[ "$ip" =~ ^[0-9]{1,3}(\.[0-9]{1,3}){3}$ ]]; then
      printf '%s\n' "$ip"
      return 0
    fi
  done
  return 1
}

check_dns() {
  local ip host resolved ok=1
  ip=$(public_ipv4) || die "could not determine this VM's public IPv4 address (no outbound HTTPS?); re-run with --skip-dns-check to skip this test"
  info "public IPv4: ${ip}"
  for host in "imap.${DOMAIN}" "smtp.${DOMAIN}"; do
    resolved=$(getent ahostsv4 "$host" | awk '{print $1}' | sort -u | paste -sd ' ' -) || true
    if [[ " ${resolved} " == *" ${ip} "* ]]; then
      info "${host} -> ${resolved}"
    else
      warn "${host} resolves to '${resolved:-nothing}', expected ${ip}"
      ok=0
    fi
  done
  if (( ! ok )); then
    cat >&2 <<EOF

DNS is not ready, so Let's Encrypt cannot validate the certificate. Create these records
in the Cloudflare zone ${DOMAIN}, with the proxy status "DNS only" (grey cloud) -
Cloudflare's proxy only carries HTTP(S), not IMAP/SMTP:

    A   imap.${DOMAIN}   ${ip}   DNS only
    A   smtp.${DOMAIN}   ${ip}   DNS only

(or run: CF_API_TOKEN=... node bridge/deploy/dns-records.mjs --ip ${ip} --main ${DOMAIN} --apply)
Wait for them to resolve, then re-run this installer.
EOF
    exit 1
  fi
}

obtain_certificate() {
  log "TLS certificate"
  install -o root -g root -m 0755 "${SCRIPT_DIR}/certbot-deploy-hook.sh" "$HOOK"
  info "deploy hook installed at ${HOOK}"

  if [[ -f "/etc/letsencrypt/renewal/${CERT_NAME}.conf" && -d "/etc/letsencrypt/live/${CERT_NAME}" ]]; then
    info "certificate ${CERT_NAME} already exists; renewals run from certbot.timer"
  else
    local challenge=(--standalone)
    if [[ -n "$CF_CREDENTIALS" ]]; then
      [[ -f "$CF_CREDENTIALS" ]] || die "no such file: $CF_CREDENTIALS"
      chmod 600 "$CF_CREDENTIALS"
      # The DNS challenge works wherever imap./smtp. point, and renewals keep using it.
      challenge=(--dns-cloudflare --dns-cloudflare-credentials "$CF_CREDENTIALS" --dns-cloudflare-propagation-seconds 30)
    elif (( SKIP_DNS_CHECK )); then
      warn "skipping DNS check (--skip-dns-check)"
    else
      check_dns
    fi
    local email_args=(--register-unsafely-without-email)
    if [[ -n "$EMAIL" ]]; then
      email_args=(-m "$EMAIL")
    else
      warn "no --email given; Let's Encrypt cannot send you expiry warnings"
    fi
    # --standalone needs port 80 free on this machine for the HTTP-01 challenge.
    certbot certonly "${challenge[@]}" --non-interactive --agree-tos "${email_args[@]}" \
      --cert-name "$CERT_NAME" -d "imap.${DOMAIN}" -d "smtp.${DOMAIN}" \
      --deploy-hook "$HOOK"
  fi

  # Initial copy (and a repair on every re-run). Without RENEWED_LINEAGE the hook uses
  # /etc/letsencrypt/live/murphyinbox-bridge.
  "$HOOK"
}

# ---------------------------------------------------------------------------
# i. Service
# ---------------------------------------------------------------------------
install_service() {
  log "systemd service"
  local node_bin unit_tmp
  node_bin=$(command -v node)
  unit_tmp=$(mktemp)
  # The unit hard-codes /usr/bin/node (where NodeSource installs it); adjust if different.
  sed "s#^ExecStart=/usr/bin/node #ExecStart=${node_bin} #" \
    "${SCRIPT_DIR}/murphyinbox-bridge.service" > "$unit_tmp"
  install -o root -g root -m 0644 "$unit_tmp" "$UNIT_FILE"
  rm -f -- "$unit_tmp"

  systemctl daemon-reload
  systemctl enable "$SERVICE" >/dev/null 2>&1
  # restart = start on first install, pick up new code and config on upgrades.
  systemctl restart "$SERVICE"
  sleep 2
  systemctl --no-pager --lines=15 status "$SERVICE" || true
  if ! systemctl is-active --quiet "$SERVICE"; then
    warn "${SERVICE} is not running; check: journalctl -u ${SERVICE} -n 100 --no-pager"
  fi
}

print_next_steps() {
  log "Done. Next steps"
  local n=1
  if (( TOKEN_CHANGED )); then
    cat <<EOF
  ${n}. BRIDGE_TOKEN was set or changed. Give the Worker the same value. Show it with
       sudo sed -n 's/^BRIDGE_TOKEN=//p' ${ENV_FILE}
     then, in your MurphyInbox checkout on your workstation:
       npx wrangler secret put BRIDGE_TOKEN
     and redeploy the Worker (npx wrangler deploy).
EOF
  else
    cat <<EOF
  ${n}. BRIDGE_TOKEN is unchanged. If the Worker does not have it yet, show it with
       sudo sed -n 's/^BRIDGE_TOKEN=//p' ${ENV_FILE}
     and run: npx wrangler secret put BRIDGE_TOKEN, then npx wrangler deploy
EOF
  fi
  n=$((n + 1))
  cat <<EOF
  ${n}. Oracle Cloud: allow ingress TCP 80, 465, 587, 993 from 0.0.0.0/0 in the VCN security
     list (or the instance's network security group). This script only opened the host firewall.
  $((n + 1)). Test from another machine:
       openssl s_client -connect imap.${DOMAIN}:993 -quiet
       openssl s_client -starttls smtp -connect smtp.${DOMAIN}:587 -quiet
       openssl s_client -connect smtp.${DOMAIN}:465 -quiet
  $((n + 2)). Logs: journalctl -u ${SERVICE} -f      Config: ${ENV_FILE} (then systemctl restart ${SERVICE})
EOF
}

main() {
  parse_args "$@"
  preflight
  setup_swap
  install_packages
  create_user_and_dirs
  install_code
  write_config
  configure_firewall
  obtain_certificate
  install_service
  print_next_steps
}

main "$@"
