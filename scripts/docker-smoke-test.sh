#!/usr/bin/env bash
# =============================================================================
# Docker smoke test for Storyflow Server
#
# Starts the container and waits for a secure WebSocket connection.
# Runs CLI validation when the CLI and an API key are available.
#
# Usage:
#   bash scripts/docker-smoke-test.sh <image:tag>
# Requires OpenSSL and Bun or Node.js with a built-in WebSocket client.
#
# Environment:
#   ANTHROPIC_API_KEY or LLM_API_KEY — enables full --validate-server checks
#   STITCH_API_KEY      — optional, enables additional checks
#   SMOKE_TEST_TIMEOUT  — seconds to wait for server ready (default: 30)
# =============================================================================
set -euo pipefail

IMAGE="${1:?Usage: docker-smoke-test.sh <image:tag>}"
TIMEOUT="${SMOKE_TEST_TIMEOUT:-30}"
TOKEN="smoke-test-$(openssl rand -hex 16)"
CONTAINER_NAME="craft-smoke-$$"

if command -v bun &>/dev/null; then
  WS_RUNTIME=bun
elif command -v node &>/dev/null && node -e 'if (typeof WebSocket !== "function") process.exit(1)'; then
  WS_RUNTIME=node
else
  echo "ERROR: Bun or Node.js with a built-in WebSocket client is required" >&2
  exit 1
fi

TLS_DIR=$(mktemp -d "${TMPDIR:-/tmp}/storyflow-smoke.XXXXXXXX")
CERT_DIR="$TLS_DIR/certs"

cleanup() {
  echo ""
  echo "=== Cleaning up ==="
  local logs
  logs=$(docker logs "$CONTAINER_NAME" 2>&1) || true
  printf '%s\n' "${logs//"$TOKEN"/[redacted]}"
  docker rm -f "$CONTAINER_NAME" 2>/dev/null || true
  rm -rf "$TLS_DIR"
}
trap cleanup EXIT

# Only the container sees the mounted directory. The private parent directory
# keeps the test key inaccessible to other local users.
bash "$(dirname "${BASH_SOURCE[0]}")/generate-dev-cert.sh" "$CERT_DIR" >/dev/null
chmod 755 "$CERT_DIR"
chmod 644 "$CERT_DIR/key.pem" "$CERT_DIR/cert.pem"

echo "=== Docker Smoke Test ==="
echo "  Image:     $IMAGE"
echo "  Container: $CONTAINER_NAME"
echo ""

# --- Start the container ---
# The server listens on the container interface. The port is published on host loopback.
echo "[1/3] Starting container..."
docker run -d \
  --name "$CONTAINER_NAME" \
  -p "127.0.0.1::9100" \
  -e "CRAFT_SERVER_TOKEN=$TOKEN" \
  -e "CRAFT_RPC_HOST=0.0.0.0" \
  -e "CRAFT_RPC_PORT=9100" \
  -e "CRAFT_RPC_TLS_CERT=/certs/cert.pem" \
  -e "CRAFT_RPC_TLS_KEY=/certs/key.pem" \
  -v "$CERT_DIR:/certs:ro" \
  "$IMAGE"

SERVER_URL="wss://$(docker port "$CONTAINER_NAME" 9100/tcp)"
export NODE_EXTRA_CA_CERTS="$CERT_DIR/cert.pem"

# --- Wait for server ready ---
echo "[2/3] Waiting for server to be ready (timeout: ${TIMEOUT}s)..."
DEADLINE=$((SECONDS + TIMEOUT))
READY=false
while [ "$SECONDS" -lt "$DEADLINE" ]; do
  if [ "$(docker inspect -f '{{.State.Running}}' "$CONTAINER_NAME" 2>/dev/null)" != "true" ]; then
    echo "ERROR: Container exited unexpectedly"
    exit 1
  fi

  if SMOKE_SERVER_URL="$SERVER_URL" "$WS_RUNTIME" -e '
    const timeout = setTimeout(() => process.exit(1), 1000);
    const ws = new WebSocket(process.env.SMOKE_SERVER_URL);
    ws.addEventListener("open", () => {
      clearTimeout(timeout);
      // Exiting releases the socket. Closing it here can trigger the failure handler.
      process.exit(0);
    });
    ws.addEventListener("error", () => process.exit(1));
    ws.addEventListener("close", () => process.exit(1));
  '; then
    READY=true
    break
  fi

  sleep 1
done

if [ "$READY" != "true" ]; then
  echo "ERROR: WebSocket connection to $SERVER_URL did not succeed within ${TIMEOUT}s"
  exit 1
fi

echo "  WebSocket connected successfully to $SERVER_URL"

# --- Validate over RPC when the CLI is available ---
if [ "$WS_RUNTIME" = "bun" ] && [ -f "apps/cli/src/index.ts" ]; then
  CLI_ARGS=(--url "$SERVER_URL" --token "$TOKEN")
  if [[ -n "${ANTHROPIC_API_KEY:-}${LLM_API_KEY:-}${LLM_PROVIDER:-}" ]]; then
    echo "[3/3] Running --validate-server..."
    bun run apps/cli/src/index.ts "${CLI_ARGS[@]}" \
      --validate-server --workspace-dir "/tmp/$CONTAINER_NAME" --no-spinner
  else
    echo "[3/3] Checking authenticated RPC..."
    bun run apps/cli/src/index.ts "${CLI_ARGS[@]}" invoke system:versions
  fi
else
  echo "[3/3] CLI not available; WebSocket connectivity check complete."
fi

LOGS=$(docker logs "$CONTAINER_NAME" 2>&1)
if [[ "$LOGS" == *"$TOKEN"* ]]; then
  echo "ERROR: Container logs include the RPC token"
  exit 1
fi

echo ""
echo "=== Smoke test passed ==="
