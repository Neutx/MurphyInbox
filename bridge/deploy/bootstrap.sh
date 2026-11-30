#!/usr/bin/env bash
# First-boot setup for a bridge VM that nobody logs in to (for example one an automatic claimer
# creates in Oracle Cloud). Installs the bridge from this checkout, gets the certificate through
# a Cloudflare DNS challenge, checks the bridge answers, then points imap./smtp. at this VM.
# Retried by murphyinbox-bootstrap.service until it succeeds once.
#
# Reads /etc/murphyinbox-bridge/bootstrap.env:
#   DOMAIN=murphylabs.org          mail domain (imap.<DOMAIN>, smtp.<DOMAIN>)
#   ZONE_ID=...                    Cloudflare zone of DOMAIN
#   CF_DNS_TOKEN=...               Cloudflare token with DNS Edit on that zone only
#   BRIDGE_TOKEN=...               same value as the Worker's BRIDGE_TOKEN secret
#   WORKER_URL=https://mail.murphylabs.org
#   EMAIL=admin@murphylabs.org     Let's Encrypt account (optional)
#   SWITCH_DNS=0                   set up and check only, leave imap./smtp. alone (for tests)
set -euo pipefail

readonly CONF=/etc/murphyinbox-bridge/bootstrap.env
readonly DONE=/var/lib/murphyinbox-bootstrap.done
readonly CREDS=/etc/letsencrypt/cloudflare.ini
SCRIPT_DIR=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
log() { echo "[bootstrap] $*"; }

[[ -f "$DONE" ]] && { log "already done"; exit 0; }
# shellcheck source=/dev/null
source "$CONF"
: "${DOMAIN:?} ${ZONE_ID:?} ${CF_DNS_TOKEN:?} ${BRIDGE_TOKEN:?} ${WORKER_URL:?}"

# cloud-init and unattended-upgrades hold the apt lock for a while after first boot.
cloud-init status --wait >/dev/null 2>&1 || true
for _ in $(seq 1 60); do
  fuser /var/lib/dpkg/lock-frontend /var/lib/apt/lists/lock >/dev/null 2>&1 || break
  sleep 10
done

install -d -m 0755 /etc/letsencrypt
umask 077
printf 'dns_cloudflare_api_token = %s\n' "$CF_DNS_TOKEN" > "$CREDS"
umask 022

log "installing the bridge"
bash "${SCRIPT_DIR}/install.sh" --domain "$DOMAIN" ${EMAIL:+--email "$EMAIL"} --worker-url "$WORKER_URL" \
  --token "$BRIDGE_TOKEN" --dns-cloudflare-credentials "$CREDS"

log "checking it answers"
sleep 3
for target in "993 imap" "465 smtp"; do
  set -- $target
  echo | timeout 20 openssl s_client -connect "127.0.0.1:$1" -servername "$2.${DOMAIN}" -verify_hostname "$2.${DOMAIN}" \
    -verify_return_error 2>/dev/null | grep -q 'Verify return code: 0' || { log "$2 on port $1 failed the check"; exit 1; }
done

if [[ "${SWITCH_DNS:-1}" == 0 ]]; then touch "$DONE"; log "done (SWITCH_DNS=0, DNS left alone)"; exit 0; fi

IP=$(curl -fsS https://1.1.1.1/cdn-cgi/trace | sed -n 's/^ip=//p')
[[ "$IP" =~ ^[0-9.]+$ ]] || { log "could not find this VM's public IPv4"; exit 1; }

cf() { curl -fsS -X "$1" -H "Authorization: Bearer $CF_DNS_TOKEN" -H 'Content-Type: application/json' \
  "https://api.cloudflare.com/client/v4/zones/${ZONE_ID}/dns_records$2" ${3:+--data "$3"}; }
for name in imap smtp; do
  host="${name}.${DOMAIN}"
  id=$(cf GET "?type=A&name=${host}" | python3 -c 'import json,sys; r=json.load(sys.stdin)["result"]; print(r[0]["id"] if r else "")')
  body="{\"type\":\"A\",\"name\":\"${host}\",\"content\":\"${IP}\",\"ttl\":300,\"proxied\":false,\"comment\":\"MurphyInbox IMAP/SMTP bridge\"}"
  if [[ -n "$id" ]]; then cf PATCH "/${id}" "$body" >/dev/null; else cf POST "" "$body" >/dev/null; fi
  log "${host} -> ${IP}"
done

touch "$DONE"
log "done"
