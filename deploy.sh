#!/bin/sh
# Deploy PhoneBox to your own Cloudflare account.
#
#   export CLOUDFLARE_API_TOKEN=...      # token with Workers Scripts:Edit and Workers KV Storage:Edit
#   export CLOUDFLARE_ACCOUNT_ID=...
#   export SETUP_KEY=...                 # optional, see README
#   sh deploy.sh
set -e
: "${CLOUDFLARE_API_TOKEN:?set CLOUDFLARE_API_TOKEN}"
: "${CLOUDFLARE_ACCOUNT_ID:?set CLOUDFLARE_ACCOUNT_ID}"
NAME="${WORKER_NAME:-phonebox}"
API="https://api.cloudflare.com/client/v4/accounts/$CLOUDFLARE_ACCOUNT_ID"
AUTH="Authorization: Bearer $CLOUDFLARE_API_TOKEN"

python3 build.py
node --check worker.js

NS=$(curl -sS -H "$AUTH" "$API/storage/kv/namespaces" | jq -r --arg t "$NAME" '.result[]?|select(.title==$t)|.id')
if [ -z "$NS" ]; then
  NS=$(curl -sS -X POST "$API/storage/kv/namespaces" -H "$AUTH" -H 'content-type: application/json' \
        --data "{\"title\":\"$NAME\"}" | jq -r '.result.id')
  echo "created KV namespace $NS"
fi

META=$(jq -nc --arg ns "$NS" --arg setup "$SETUP_KEY" \
  '{main_module:"worker.js",compatibility_date:"2025-09-01",
    bindings:([{type:"kv_namespace",name:"BUCKET",namespace_id:$ns}]
              + (if $setup == "" then [] else [{type:"plain_text",name:"SETUP_KEY",text:$setup}] end))}')

curl -sS -X PUT "$API/workers/scripts/$NAME" -H "$AUTH" \
  -F "metadata=$META;type=application/json" \
  -F "worker.js=@worker.js;type=application/javascript+module" | jq -c '{success,errors}'

curl -sS -X POST "$API/workers/scripts/$NAME/subdomain" -H "$AUTH" \
  -H 'content-type: application/json' --data '{"enabled":true}' | jq -c '{success}'

SUB=$(curl -sS -H "$AUTH" "$API/workers/subdomain" | jq -r '.result.subdomain')
echo "live at https://$NAME.$SUB.workers.dev"
