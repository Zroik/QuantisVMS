#!/usr/bin/env bash
# De-Gamed Clean-Clone Startup Verification (Gate G7.5)
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
TEMP_CLONE_DIR="$(mktemp -d -t quantis-clean-clone-XXXXXX)"

cleanup() {
  if [ -d "${TEMP_CLONE_DIR}" ]; then
    (cd "${TEMP_CLONE_DIR}" && docker compose down -v --remove-orphans >/dev/null 2>&1) || true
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

echo "[2/4] Generating fresh random secrets & provisioning verified YOLOv8n weights..."
node scripts/gen-env.mjs --force
node scripts/fetch-yolo-model.mjs

echo "[3/4] Validating docker compose configuration & starting stack..."
docker compose config -q
docker compose up -d --build --wait

echo "[4/4] Polling http://127.0.0.1:8080/readyz for HTTP 200..."
READY=0
for _ in $(seq 1 30); do
  HTTP_STATUS="$(curl -s -o /dev/null -w "%{http_code}" http://127.0.0.1:8080/readyz || true)"
  if [ "${HTTP_STATUS}" = "200" ]; then
    READY=1
    break
  fi
  sleep 2
done

if [ "${READY}" -ne 1 ]; then
  echo "[FAIL] Clean-clone stack did not reach HTTP 200 on /readyz within 60s."
  docker compose ps
  docker compose logs --tail=80
  exit 1
fi

echo "=========================================================="
echo "CLEAN-CLONE STARTUP TEST: PASS (HTTP 200 on /readyz)"
echo "=========================================================="
