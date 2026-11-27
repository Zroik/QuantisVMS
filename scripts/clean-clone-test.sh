#!/usr/bin/env bash
# De-Gamed Clean-Clone Startup Verification (Gate G7.5)
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
TEMP_CLONE_DIR="$(mktemp -d -t quantis-clean-clone-XXXXXX)"
export COMPOSE_PROJECT_NAME="quantis-clean-clone-$$"
export VMS_CONTAINER_PREFIX="quantis-cc-$$"
export WEB_PORT="${CLEAN_CLONE_WEB_PORT:-18080}"
export MEDIAMTX_HLS_PORT="${CLEAN_CLONE_HLS_PORT:-18888}"
export MEDIAMTX_WEBRTC_PORT="${CLEAN_CLONE_WEBRTC_PORT:-18889}"
export MEDIAMTX_WEBRTC_ICE_PORT="${CLEAN_CLONE_ICE_PORT:-18189}"
STACK_STARTED=0

cleanup() {
  if [ -d "${TEMP_CLONE_DIR}" ]; then
    if [ "${STACK_STARTED}" -eq 1 ]; then
      (cd "${TEMP_CLONE_DIR}" && docker compose -p "${COMPOSE_PROJECT_NAME}" down -v --remove-orphans >/dev/null 2>&1) || true
    fi
    rm -rf "${TEMP_CLONE_DIR}"
  fi
}
trap cleanup EXIT

echo "=========================================================="
echo "QUANTIS CLEAN-CLONE STARTUP TEST (GATE G7.5)"
echo "=========================================================="

echo "[1/4] Cloning working tree into isolated temp directory ${TEMP_CLONE_DIR}..."
git clone --quiet "${REPO_ROOT}" "${TEMP_CLONE_DIR}"
cd "${TEMP_CLONE_DIR}"

echo "[2/4] Generating fresh random secrets & provisioning verified YOLO26n weights..."
node scripts/gen-env.mjs --force
node scripts/fetch-yolo-model.mjs

echo "[3/4] Validating docker compose configuration & starting isolated stack (${COMPOSE_PROJECT_NAME})..."
docker compose -p "${COMPOSE_PROJECT_NAME}" config -q
STACK_STARTED=1
docker compose -p "${COMPOSE_PROJECT_NAME}" up -d --build --wait

echo "[4/4] Polling http://127.0.0.1:${WEB_PORT}/readyz for HTTP 200..."
READY=0
for _ in $(seq 1 30); do
  HTTP_STATUS="$(curl -s -o /dev/null -w "%{http_code}" "http://127.0.0.1:${WEB_PORT}/readyz" || true)"
  if [ "${HTTP_STATUS}" = "200" ]; then
    READY=1
    break
  fi
  sleep 2
done

if [ "${READY}" -ne 1 ]; then
  echo "[FAIL] Clean-clone stack did not reach HTTP 200 on /readyz within 60s."
  docker compose -p "${COMPOSE_PROJECT_NAME}" ps
  docker compose -p "${COMPOSE_PROJECT_NAME}" logs --tail=80
  exit 1
fi

echo "=========================================================="
echo "CLEAN-CLONE STARTUP TEST: PASS (HTTP 200 on /readyz)"
echo "=========================================================="
