#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/../.." && pwd)"

APP_PACKAGE_ID="com.aiapp.core.desktop"
CDP_PORT="${ANDROID_CDP_PORT:-9222}"
EXPECTED_PATH="${ANDROID_EXPECTED_RECEIPT_PATH:-${REPO_ROOT}/android-expected.json}"
RECEIPT_PATH="${ANDROID_BEHAVIOR_RECEIPT_PATH:-${REPO_ROOT}/android-behavior-receipt.json}"
RUNTIME_CHECKS_PATH="${ANDROID_RUNTIME_CHECKS_PATH:-${REPO_ROOT}/android-runtime-checks.json}"

rm -f "${RECEIPT_PATH}"

STAGE_DIR="$(mktemp -d)"
cleanup() {
  adb forward --remove "tcp:${CDP_PORT}" >/dev/null 2>&1 || true
  rm -rf "${STAGE_DIR}"
}
trap cleanup EXIT

echo "Generating per-run Android UTF-8 test fixture and expected metadata..."
pnpm --dir "${REPO_ROOT}" exec tsx "${REPO_ROOT}/hosts/tauri/scripts/mobile-behavior-receipt.ts" generate \
  --platform android \
  --out-file "${STAGE_DIR}/payload.txt" \
  --out-expected "${EXPECTED_PATH}"

FILE_NAME="$(node -e 'const fs=require("fs"); console.log(JSON.parse(fs.readFileSync(process.argv[1],"utf8")).fileName)' "${EXPECTED_PATH}")"
if [[ -z "${FILE_NAME}" ]]; then
  echo "ERROR: Failed to resolve fileName from ${EXPECTED_PATH}" >&2
  exit 1
fi

echo "Pushing ${FILE_NAME} to /sdcard/Download/${FILE_NAME}..."
adb shell mkdir -p /sdcard/Download >/dev/null 2>&1 || true
adb push "${STAGE_DIR}/payload.txt" "/sdcard/Download/${FILE_NAME}"
adb shell am broadcast -a android.intent.action.MEDIA_SCANNER_SCAN_FILE -d "file:///sdcard/Download/${FILE_NAME}" >/dev/null 2>&1 || true
sleep 1

APP_PID="$(adb shell pidof "${APP_PACKAGE_ID}" 2>/dev/null | tr -d '\r' | awk '{print $1}' || true)"
if [[ -z "${APP_PID}" ]]; then
  echo "ERROR: ${APP_PACKAGE_ID} process is not running." >&2
  exit 1
fi
echo "Attaching WebView DevTools CDP to ${APP_PACKAGE_ID} (pid=${APP_PID}) on port ${CDP_PORT}..."

adb forward --remove "tcp:${CDP_PORT}" >/dev/null 2>&1 || true
adb forward "tcp:${CDP_PORT}" "localabstract:webview_devtools_remote_${APP_PID}"

DRIVER_EXIT=0
if ! node "${SCRIPT_DIR}/android-cdp-driver.mjs" \
  --port "${CDP_PORT}" \
  --expected "${EXPECTED_PATH}" \
  --receipt "${RECEIPT_PATH}" \
  --report "${RUNTIME_CHECKS_PATH}"; then
  DRIVER_EXIT=$?
fi

LOGCAT_SNAPSHOT="$(adb logcat -d 2>/dev/null | tr -d '\r' || true)"
node - "${RUNTIME_CHECKS_PATH}" "${LOGCAT_SNAPSHOT}" <<'NODE'
const fs = require('node:fs');
const reportPath = process.argv[2];
const logcat = process.argv[3] || '';
if (!fs.existsSync(reportPath)) {
  process.exit(0);
}
const report = JSON.parse(fs.readFileSync(reportPath, 'utf8'));
const markers = ['select_cancelled', 'select_granted', 'read_ok', 'read_denied_unauth', 'release_ok'];
const observedMarkers = {};
for (const m of markers) {
  observedMarkers[m] = logcat.includes(m);
}
report.logcatAudit = {
  readyMarker: logcat.includes('[aiapp-status] ready=1|mode=normal|ver=1.1.0'),
  scopedFileMarkers: observedMarkers,
};
fs.writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
NODE

exit "${DRIVER_EXIT}"
