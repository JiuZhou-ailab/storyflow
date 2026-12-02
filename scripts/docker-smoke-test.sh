#!/usr/bin/env bash
# =============================================================================
# Docker smoke test for Storyflow Server
#
# Starts the container, checks its startup logs, and validates RPC via the CLI
# when Bun is available. Cleans up on exit.
#
# Usage:
#   bash scripts/docker-smoke-test.sh <image:tag>
#
# Environment:
#   ANTHROPIC_API_KEY   — enables full --validate-server checks (also LLM_API_KEY)
#   STITCH_API_KEY      — optional, enables additional checks
#   SMOKE_TEST_TIMEOUT  — seconds to wait for server ready (default: 30)
# =============================================================================
set -euo pipefail

IMAGE="${1:?Usage: docker-smoke-test.sh <image:tag>}"
TIMEOUT="${SMOKE_TEST_TIMEOUT:-30}"
TOKEN="smoke-test-$(openssl rand -hex 16)"
CONTAINER_NAME="craft-smoke-$$"
PORT=9100

cleanup() {
  echo ""
  echo "=== Cleaning up ==="
  local logs
  logs=$(docker logs "$CONTAINER_NAME" 2>&1) || true
  printf '%s\n' "${logs//"$TOKEN"/[redacted]}"
  docker rm -f "$CONTAINER_NAME" 2>/dev/null || true
}
trap cleanup EXIT

echo "=== Docker Smoke Test ==="
echo "  Image:     $IMAGE"
echo "  Container: $CONTAINER_NAME"
echo "  Port:      $PORT"
echo ""

# --- Start the container ---
# The server listens on the container interface, with the port published only on host loopback.
echo "[1/3] Starting container..."
docker run -d \
  --name "$CONTAINER_NAME" \
  -p "127.0.0.1:$PORT:9100" \
  -e "CRAFT_SERVER_TOKEN=$TOKEN" \
  -e "CRAFT_RPC_HOST=0.0.0.0" \
  -e "CRAFT_RPC_PORT=9100" \
  "$IMAGE" --allow-insecure-bind

# --- Wait for server ready ---
echo "[2/3] Waiting for server to be ready (timeout: ${TIMEOUT}s)..."
ELAPSED=0
READY=false
while [ "$ELAPSED" -lt "$TIMEOUT" ]; do
  # Check if container is still running
  if ! docker inspect -f '{{.State.Running}}' "$CONTAINER_NAME" 2>/dev/null | grep -q true; then
    echo "ERROR: Container exited unexpectedly"
    exit 1
  fi

  # Use the URL as the ready indicator and the token supplied above for auth.
  if LOGS=$(docker logs "$CONTAINER_NAME" 2>&1) && grep -q '^CRAFT_SERVER_URL=' <<< "$LOGS"; then
    READY=true
    break
  fi

  sleep 1
  ELAPSED=$((ELAPSED + 1))
done

if [ "$READY" != "true" ]; then
  echo "ERROR: Server did not become ready within ${TIMEOUT}s"
  exit 1
fi

echo "  Server is ready!"

# --- Validate the running server ---
echo "[3/3] Checking server connectivity..."
SERVER_URL="ws://127.0.0.1:$PORT"

if command -v bun &>/dev/null && [ -f "apps/cli/src/index.ts" ]; then
  CLI_ARGS=(--url "$SERVER_URL" --token "$TOKEN")
  if [[ -n "${ANTHROPIC_API_KEY:-}${LLM_API_KEY:-}${LLM_PROVIDER:-}" ]]; then
    bun run apps/cli/src/index.ts "${CLI_ARGS[@]}" --validate-server --no-spinner
  else
    bun run apps/cli/src/index.ts "${CLI_ARGS[@]}" invoke system:versions
  fi
else
  # Fallback: basic connectivity check with a WebSocket ping
  echo "  CLI not available, running basic connectivity check..."

  # Use node/bun to test WebSocket connectivity
  node -e "
    const ws = new (require('ws'))('${SERVER_URL}', {
      headers: { 'x-craft-token': '${TOKEN}' }
    });
    const timer = setTimeout(() => { console.error('WebSocket timeout'); process.exit(1); }, 10000);
    ws.on('open', () => { clearTimeout(timer); console.log('  WebSocket connected successfully'); ws.close(); process.exit(0); });
    ws.on('error', (e) => { clearTimeout(timer); console.error('WebSocket error:', e.message); process.exit(1); });
  " 2>/dev/null || {
    # Even simpler fallback: just check the port is open
    echo "  Checking port connectivity..."
    if command -v nc &>/dev/null; then
      nc -z 127.0.0.1 "$PORT" && echo "  Port $PORT is open" || { echo "ERROR: Port $PORT not reachable"; exit 1; }
    else
      echo "  WARN: No connectivity tool available, relying on container-running check only"
    fi
  }
fi

LOGS=$(docker logs "$CONTAINER_NAME" 2>&1)
if [[ "$LOGS" == *"$TOKEN"* ]]; then
  echo "ERROR: Container logs include the RPC token"
  exit 1
fi

echo ""
echo "=== Smoke test passed ==="
