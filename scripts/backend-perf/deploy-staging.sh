#!/usr/bin/env bash
# input: CLOUDFLARE_API_TOKEN, CLOUDFLARE_ACCOUNT_ID, and optional scenario/duration flags
# output: Isolated Cloudflare Staging Workers + Staging D1 (storyflow-access-staging) + optional 10x perf report
# pos: Staging-only provisioning and 10x load-test entrypoint; never touches production Workers, D1, or domains
set -euo pipefail

SCENARIO="${STAGING_SCENARIO:-sustained-10x}"
USERS="${STAGING_USERS:-1500}"
DURATION="${STAGING_DURATION:-}"
RUN_LOAD_TEST="${STAGING_RUN_LOAD_TEST:-true}"
OUTPUT_DIR="${STAGING_OUTPUT_DIR:-$(git rev-parse --git-dir)/tmp/backend-perf/remote-staging}"

test -n "${CLOUDFLARE_API_TOKEN:-}" || { echo "Missing CLOUDFLARE_API_TOKEN" >&2; exit 1; }
test -n "${CLOUDFLARE_ACCOUNT_ID:-}" || { echo "Missing CLOUDFLARE_ACCOUNT_ID" >&2; exit 1; }

# Verify staging isolation and query-plan guards before touching Cloudflare.
bun test \
  scripts/build/staging-isolation.test.ts \
  apps/auth-broker-worker/src/billing-query-plan.test.ts \
  apps/staging-mock-upstream/src/index.test.ts

# Generate ephemeral staging-only secrets (never reuse production signing or provider keys).
STAGING_ADMIN_TOKEN="$(openssl rand -hex 24)"
MOCK_NEWAPI_API_KEY="stg-newapi-$(openssl rand -hex 16)"
MOCK_JUMENG_INTERNAL_KEY="stg-jumeng-$(openssl rand -hex 16)"
STAGING_CLIENT_SESSION_SECRET="stg-session-$(openssl rand -hex 24)"
STAGING_MODEL_ACCESS_SECRET="stg-model-$(openssl rand -hex 24)"
STAGING_SKILLS_MARKET_SECRET="stg-market-$(openssl rand -hex 24)"

KEY_TMP_DIR="$(mktemp -d)"
trap 'rm -rf "$KEY_TMP_DIR"' EXIT

bun --eval "
  import { exportPKCS8, exportSPKI, generateKeyPair } from 'jose';
  const { privateKey, publicKey } = await generateKeyPair('ES256', { extractable: true });
  await Bun.write('$KEY_TMP_DIR/stg-tool-private.pem', await exportPKCS8(privateKey));
  await Bun.write('$KEY_TMP_DIR/stg-tool-public.pem', await exportSPKI(publicKey));
"

# 1. Deploy staging mock upstream Worker.
MOCK_DEPLOY_OUT="$(bunx wrangler@4.123.0 deploy --config apps/staging-mock-upstream/wrangler.staging.toml 2>&1)"
echo "$MOCK_DEPLOY_OUT"
MOCK_URL="$(printf '%s\n' "$MOCK_DEPLOY_OUT" | grep -Eo 'https://storyflow-staging-mock-upstream\.[a-zA-Z0-9-]+\.workers\.dev' | head -n1)"
test -n "$MOCK_URL" || { echo "Could not resolve staging mock upstream URL" >&2; exit 1; }

printf '%s' "$STAGING_ADMIN_TOKEN" | bunx wrangler@4.123.0 secret put STAGING_ADMIN_TOKEN --config apps/staging-mock-upstream/wrangler.staging.toml >/dev/null
printf '%s' "$MOCK_NEWAPI_API_KEY" | bunx wrangler@4.123.0 secret put MOCK_NEWAPI_API_KEY --config apps/staging-mock-upstream/wrangler.staging.toml >/dev/null
printf '%s' "$MOCK_JUMENG_INTERNAL_KEY" | bunx wrangler@4.123.0 secret put MOCK_JUMENG_INTERNAL_KEY --config apps/staging-mock-upstream/wrangler.staging.toml >/dev/null

# 2. Provision staging queues (idempotent), deploy isolated auth-broker-staging,
#    and apply migrations ONLY to storyflow-access-staging.
STAGING_QUEUES="$(bunx wrangler@4.123.0 queues list --config apps/auth-broker-worker/wrangler.staging.toml 2>/dev/null || true)"
for staging_queue in storyflow-payment-dispatch-staging storyflow-usage-record-retry-staging; do
  if ! printf '%s\n' "$STAGING_QUEUES" | grep -Fq "$staging_queue"; then
    bunx wrangler@4.123.0 queues create "$staging_queue" --config apps/auth-broker-worker/wrangler.staging.toml
  fi
done
BROKER_DEPLOY_OUT="$(bunx wrangler@4.123.0 deploy \
  --config apps/auth-broker-worker/wrangler.staging.toml \
  --var "JUMENG_WALLET_BASE_URL:$MOCK_URL" \
  --var "CRAFT_WEBUI_FEISHU_APP_ID:staging-feishu-app" \
  --var "CRAFT_WEBUI_FEISHU_ALLOW_ALL_USERS:true" 2>&1)"
echo "$BROKER_DEPLOY_OUT"
BROKER_URL="$(printf '%s\n' "$BROKER_DEPLOY_OUT" | grep -Eo 'https://storyflow-auth-broker-staging\.[a-zA-Z0-9-]+\.workers\.dev' | head -n1)"
test -n "$BROKER_URL" || { echo "Could not resolve staging auth broker URL" >&2; exit 1; }

printf '%s' "$STAGING_CLIENT_SESSION_SECRET" | bunx wrangler@4.123.0 secret put STORYFLOW_CLIENT_SESSION_JWT_CURRENT_SECRET --config apps/auth-broker-worker/wrangler.staging.toml >/dev/null
printf '%s' "$STAGING_MODEL_ACCESS_SECRET" | bunx wrangler@4.123.0 secret put STORYFLOW_GATEWAY_JWT_CURRENT_SECRET --config apps/auth-broker-worker/wrangler.staging.toml >/dev/null
printf '%s' "$STAGING_SKILLS_MARKET_SECRET" | bunx wrangler@4.123.0 secret put STORYFLOW_SKILLS_MARKET_JWT_CURRENT_SECRET --config apps/auth-broker-worker/wrangler.staging.toml >/dev/null
printf '%s' "staging-feishu-secret" | bunx wrangler@4.123.0 secret put CRAFT_WEBUI_FEISHU_APP_SECRET --config apps/auth-broker-worker/wrangler.staging.toml >/dev/null
printf '%s' "$MOCK_JUMENG_INTERNAL_KEY" | bunx wrangler@4.123.0 secret put JUMENG_WALLET_INTERNAL_KEY --config apps/auth-broker-worker/wrangler.staging.toml >/dev/null
bunx wrangler@4.123.0 secret put STORYFLOW_TOOL_GATEWAY_JWT_PRIVATE_KEY --config apps/auth-broker-worker/wrangler.staging.toml < "$KEY_TMP_DIR/stg-tool-private.pem" >/dev/null
bunx wrangler@4.123.0 d1 migrations apply storyflow-access-staging --remote --config apps/auth-broker-worker/wrangler.staging.toml

STAGING_D1_ID="$(bunx wrangler@4.123.0 d1 info storyflow-access-staging --config apps/auth-broker-worker/wrangler.staging.toml --json \
  | bun --eval 'const raw = await new Response(Bun.stdin.stream()).text(); const parsed = JSON.parse(raw); console.log(parsed.uuid ?? parsed.database_id ?? "");')"
test -n "$STAGING_D1_ID" || { echo "Could not resolve storyflow-access-staging UUID" >&2; exit 1; }

# 3. Deploy isolated model-gateway-staging pointing ONLY at mock upstream and auth-broker-staging.
MODEL_DEPLOY_OUT="$(bunx wrangler@4.123.0 deploy \
  --config apps/model-gateway-worker/wrangler.staging.toml \
  --var "NEWAPI_UPSTREAM_BASE_URL:$MOCK_URL" 2>&1)"
echo "$MODEL_DEPLOY_OUT"
MODEL_URL="$(printf '%s\n' "$MODEL_DEPLOY_OUT" | grep -Eo 'https://storyflow-model-gateway-staging\.[a-zA-Z0-9-]+\.workers\.dev' | head -n1)"
test -n "$MODEL_URL" || { echo "Could not resolve staging model gateway URL" >&2; exit 1; }

printf '%s' "$STAGING_MODEL_ACCESS_SECRET" | bunx wrangler@4.123.0 secret put STORYFLOW_GATEWAY_JWT_CURRENT_SECRET --config apps/model-gateway-worker/wrangler.staging.toml >/dev/null
printf '%s' "$MOCK_NEWAPI_API_KEY" | bunx wrangler@4.123.0 secret put NEWAPI_API_KEY --config apps/model-gateway-worker/wrangler.staging.toml >/dev/null

# 4. Deploy isolated tool-gateway-staging pointing ONLY at mock upstream and auth-broker-staging.
TOOL_PUB_KEY="$(cat "$KEY_TMP_DIR/stg-tool-public.pem")"
bunx wrangler@4.123.0 deploy \
  --config apps/tool-gateway-worker/wrangler.staging.toml \
  --var "ANYSEARCH_UPSTREAM_URL:$MOCK_URL/mock-tools/anysearch" \
  --var "FIRECRAWL_UPSTREAM_URL:$MOCK_URL/mock-tools/firecrawl" \
  --var "STORYFLOW_TOOL_GATEWAY_JWT_CURRENT_PUBLIC_KEY:$TOOL_PUB_KEY"
printf '%s' "stg-anysearch-key" | bunx wrangler@4.123.0 secret put ANYSEARCH_API_KEY --config apps/tool-gateway-worker/wrangler.staging.toml >/dev/null
printf '%s' "stg-firecrawl-key" | bunx wrangler@4.123.0 secret put FIRECRAWL_API_KEY --config apps/tool-gateway-worker/wrangler.staging.toml >/dev/null

curl --fail --silent --show-error --retry 5 --retry-delay 2 "$MOCK_URL/ready" >/dev/null
curl --fail --silent --show-error --retry 5 --retry-delay 2 "$BROKER_URL/ready" >/dev/null
curl --fail --silent --show-error --retry 5 --retry-delay 2 "$MODEL_URL/ready" >/dev/null

if [ "$RUN_LOAD_TEST" = "true" ]; then
  EXTRA_ARGS=()
  if [ -n "$DURATION" ]; then
    EXTRA_ARGS+=(--duration "$DURATION")
  fi
  STAGING_ADMIN_TOKEN="$STAGING_ADMIN_TOKEN" \
  STAGING_CLIENT_SESSION_SECRET="$STAGING_CLIENT_SESSION_SECRET" \
  STAGING_MODEL_ACCESS_SECRET="$STAGING_MODEL_ACCESS_SECRET" \
  STAGING_D1_ID="$STAGING_D1_ID" \
  bun run scripts/backend-perf/backend-load-test.ts \
    --mode remote \
    --scenario "$SCENARIO" \
    --users "$USERS" \
    --newapi-latency realistic \
    --broker-url "$BROKER_URL" \
    --model-url "$MODEL_URL" \
    --mock-url "$MOCK_URL" \
    --staging-d1-id "$STAGING_D1_ID" \
    --seed-remote-d1 \
    --output-dir "$OUTPUT_DIR" \
    "${EXTRA_ARGS[@]}"
fi
