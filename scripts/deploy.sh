#!/usr/bin/env bash
# Build on this Mac, then copy the bundle to Vouch's own folder on the server. Touches only /opt/vouch/app and vouch-app.service.
set -euo pipefail
cd "$(dirname "$0")/.."
HOST="${VOUCH_HOST:-myvps}"
npm run build
test -f dist/server.mjs && test -d dist/web
ssh "$HOST" 'ss -tln | grep -q "127.0.0.1:18400 " && systemctl is-active --quiet vouch-app || { ss -tln | grep -q ":18400 " && { echo "port 18400 is used by something that is not vouch-app"; exit 1; } || true; }'
ssh "$HOST" 'install -d -m 0750 -o root -g vouch /opt/vouch/app && install -d -m 0700 -o vouch -g vouch /opt/vouch/app/data'
tar -C dist -cf - server.mjs web | ssh "$HOST" 'rm -rf /opt/vouch/app/web && tar -C /opt/vouch/app --no-same-owner -xf - && chown -R root:vouch /opt/vouch/app/server.mjs /opt/vouch/app/web && chmod -R g+rX,o-rwx /opt/vouch/app/server.mjs /opt/vouch/app/web'
scp -q deploy/vouch-app.service "$HOST":/etc/systemd/system/vouch-app.service
ssh "$HOST" 'systemctl daemon-reload && systemctl enable vouch-app >/dev/null 2>&1 && systemctl restart vouch-app && sleep 2 && systemctl is-active vouch-app && curl -fsS http://127.0.0.1:18400/api/health'
