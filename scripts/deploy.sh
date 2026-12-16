#!/usr/bin/env bash
# Deploys Crowdcheck to Cloudflare Workers + D1.
# Needs CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID in the environment.
# Optional: PI_API_KEY, VALIDATION_KEY, SESSION_SECRET (uploaded as Worker secrets when set).
set -euo pipefail
cd "$(dirname "$0")/.."

: "${CLOUDFLARE_API_TOKEN:?set CLOUDFLARE_API_TOKEN}"
: "${CLOUDFLARE_ACCOUNT_ID:?set CLOUDFLARE_ACCOUNT_ID}"

# 1. Make sure the D1 database exists and wrangler.jsonc points at it.
DB_ID=$(npx wrangler d1 list --json | node -e '
  let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{
    const db=JSON.parse(s).find(d=>d.name==="crowdcheck"); process.stdout.write(db?db.uuid:"");});')
if [ -z "$DB_ID" ]; then
  npx wrangler d1 create crowdcheck >/dev/null
  DB_ID=$(npx wrangler d1 list --json | node -e '
    let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{
      process.stdout.write(JSON.parse(s).find(d=>d.name==="crowdcheck").uuid);});')
fi
sed -i.bak "s/\"database_id\": \"[^\"]*\"/\"database_id\": \"$DB_ID\"/" wrangler.jsonc && rm -f wrangler.jsonc.bak
echo "D1 database: $DB_ID"

# 2. Schema migrations, then the Worker and its static files.
npx wrangler d1 migrations apply crowdcheck --remote
npx wrangler deploy

# 3. Secrets. SESSION_SECRET is generated once if it was never set.
existing=$(npx wrangler secret list --format json 2>/dev/null || echo "[]")
put() { printf '%s' "$2" | npx wrangler secret put "$1" >/dev/null && echo "secret $1 set"; }
[ -n "${PI_API_KEY:-}" ] && put PI_API_KEY "$PI_API_KEY"
[ -n "${VALIDATION_KEY:-}" ] && put VALIDATION_KEY "$VALIDATION_KEY"
if [ -n "${SESSION_SECRET:-}" ]; then
  put SESSION_SECRET "$SESSION_SECRET"
elif ! grep -q '"SESSION_SECRET"' <<<"$existing"; then
  put SESSION_SECRET "$(node -e 'console.log(require("crypto").randomBytes(32).toString("hex"))')"
fi
echo "Deployed."
