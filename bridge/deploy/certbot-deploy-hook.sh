#!/usr/bin/env bash
# certbot deploy hook for murphyinbox-bridge.
#
# The bridge runs as the unprivileged user "murphybridge", which cannot read
# /etc/letsencrypt/live (the private key there is root-only). This hook copies the
# certificate and key into /etc/murphyinbox-bridge/tls/ with group read access for
# murphybridge, then asks the bridge to reload them (SIGHUP via systemctl reload).
#
# Usage:
#   Automatic: install.sh passes it to certbot as
#     --deploy-hook /etc/murphyinbox-bridge/certbot-deploy-hook.sh
#   certbot stores that in the renewal config, so renewals call it too.
#   By hand (initial copy, or after fixing permissions):
#     sudo /etc/murphyinbox-bridge/certbot-deploy-hook.sh
#
# It acts only for the bridge's certificate lineage ($RENEWED_LINEAGE ending in
# /murphyinbox-bridge) and exits quietly for any other certificate.
set -euo pipefail

CERT_NAME="${MURPHYBRIDGE_CERT_NAME:-murphyinbox-bridge}"
TLS_DIR="${MURPHYBRIDGE_TLS_DIR:-/etc/murphyinbox-bridge/tls}"
SERVICE_GROUP="murphybridge"
SERVICE="murphyinbox-bridge"

log() { printf '[certbot-deploy-hook] %s\n' "$*"; }
die() { printf '[certbot-deploy-hook] ERROR: %s\n' "$*" >&2; exit 1; }

# certbot sets RENEWED_LINEAGE (e.g. /etc/letsencrypt/live/murphyinbox-bridge).
# When run by hand it is unset and we use the bridge's lineage.
lineage="${RENEWED_LINEAGE:-/etc/letsencrypt/live/${CERT_NAME}}"
lineage="${lineage%/}"
if [[ "$(basename -- "$lineage")" != "$CERT_NAME" ]]; then
  log "skipping ${lineage}: not the ${CERT_NAME} certificate"
  exit 0
fi

[[ ${EUID} -eq 0 ]] || die "must run as root"
for f in fullchain.pem privkey.pem; do
  [[ -r "${lineage}/${f}" ]] || die "missing ${lineage}/${f}"
done
getent group "$SERVICE_GROUP" >/dev/null || die "group ${SERVICE_GROUP} does not exist (run install.sh first)"

install -d -o root -g "$SERVICE_GROUP" -m 0750 "$TLS_DIR"

# Write to temporary files in the same directory, then rename, so the bridge's file
# watcher never sees a half-written PEM. The key is swapped first so that a reload
# triggered by the new certificate finds the matching key already in place.
tmp_key="${TLS_DIR}/.privkey.pem.new"
tmp_crt="${TLS_DIR}/.fullchain.pem.new"
trap 'rm -f -- "$tmp_key" "$tmp_crt"' EXIT

install -o root -g "$SERVICE_GROUP" -m 0640 "${lineage}/privkey.pem" "$tmp_key"
install -o root -g "$SERVICE_GROUP" -m 0644 "${lineage}/fullchain.pem" "$tmp_crt"
mv -f -- "$tmp_key" "${TLS_DIR}/privkey.pem"
mv -f -- "$tmp_crt" "${TLS_DIR}/fullchain.pem"
log "copied ${lineage}/{fullchain,privkey}.pem to ${TLS_DIR}"

if systemctl is-active --quiet "$SERVICE"; then
  systemctl reload "$SERVICE"
  log "reloaded ${SERVICE}"
else
  log "${SERVICE} is not running; it will load the new certificate when it starts"
fi
