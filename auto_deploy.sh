#!/bin/bash
# Auto-deploy Liquidity Radar as soon as a website seat frees up on Vela.
# Logs to /root/liquidity-radar/deploy.log; success marker -> /root/liquidity-radar/DEPLOYED.txt
set -u
LOG=/root/liquidity-radar/deploy.log
SCRIPTS=/root/.hermes/profiles/0c57620ed75eb45fea695d30e306d8442ddb35928dfcda81a18a2aa49d996d19/skills/website-builder/scripts
echo "[$(date -Is)] watcher tick" >> "$LOG"

(
  set +x
  . /etc/vela/website-credential.env >/dev/null 2>&1 || exit 0
  CAP=$(curl -s "$VELA_API_BASE/v1/websites/capability" -H "Authorization: Vela-Instance-Key $VELA_WEBSITE_KEY")
  USED=$(echo "$CAP" | python3 -c "import json,sys; d=json.load(sys.stdin)['data']; print(d.get('used_sites'), d.get('backend',{}).get('enabled'))")
  set -- $USED
  echo "[$(date -Is)] used_sites=$1 backend=$2" >> "$LOG"
  [ "$1" -lt 5 ] || exit 0
  [ "$2" = "True" ] || exit 0

  # Create the site (idempotent key = one site max)
  R=$(curl -s -X POST "$VELA_API_BASE/v1/websites" -H "Authorization: Vela-Instance-Key $VELA_WEBSITE_KEY" \
      -H "Content-Type: application/json" \
      -d '{"name":"Liquidity Radar","idempotency_key":"liquidity-radar-longtail-2026"}')
  SITE=$(echo "$R" | python3 -c "import json,sys; print(json.load(sys.stdin).get('data',{}).get('site_id',''))" 2>/dev/null)
  if [ -z "$SITE" ]; then
    echo "[$(date -Is)] create failed: $R" >> "$LOG"; exit 0
  fi
  echo "[$(date -Is)] site created: $SITE" >> "$LOG"
  sleep 8

  OUT=$(python3 "$SCRIPTS/release_and_deploy.py" \
    --static-dir /root/liquidity-radar/public \
    --backend /root/liquidity-radar/backend/app.mjs \
    --site-id "$SITE" \
    --note "Liquidity Radar v1 - Solana liquidity scanner (Long Tail hackathon, Trading track)" 2>&1)
  echo "[$(date -Is)] deploy: $OUT" >> "$LOG"
  case "$OUT" in
    DEPLOY_OK*) echo "$SITE $(date -Is) $OUT" >> /root/liquidity-radar/DEPLOYED.txt ;;
  esac
)
