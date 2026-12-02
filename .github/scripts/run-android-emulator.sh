#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/../.." && pwd)"

export ANDROID_EXPECTED_RECEIPT_PATH="${ANDROID_EXPECTED_RECEIPT_PATH:-${REPO_ROOT}/android-expected.json}"
export ANDROID_BEHAVIOR_RECEIPT_PATH="${ANDROID_BEHAVIOR_RECEIPT_PATH:-${REPO_ROOT}/android-behavior-receipt.json}"
export ANDROID_RUNTIME_CHECKS_PATH="${ANDROID_RUNTIME_CHECKS_PATH:-${REPO_ROOT}/android-runtime-checks.json}"

echo "=== ADB Devices ==="
adb devices

APK_PATH="$(find hosts/tauri/src-tauri/gen/android/app/build/outputs/apk -type f -name '*.apk' 2>/dev/null | head -n 1 || true)"
if [ -z "${APK_PATH}" ] || [ ! -f "${APK_PATH}" ]; then
  echo "ERROR: No debug APK found under hosts/tauri/src-tauri/gen/android/app/build/outputs/apk (build exit: ${ANDROID_APK_BUILD_EXIT:-unknown})." >&2
  exit 1
fi

echo "Installing debug APK: ${APK_PATH}"
adb install -r "${APK_PATH}"

echo "Clearing logcat before app launch..."
adb logcat -c || true

echo "Launching com.aiapp.core.desktop..."
adb shell monkey -p com.aiapp.core.desktop -c android.intent.category.LAUNCHER 1 || true

APP_PID=""
for _ in 1 2 3 4 5; do
  APP_PID="$(adb shell pidof com.aiapp.core.desktop 2>/dev/null | tr -d '\r' | awk '{print $1}' || true)"
  if [ -n "${APP_PID}" ]; then
    break
  fi
  sleep 2
done
echo "Process com.aiapp.core.desktop pid=${APP_PID:-none}"
if [ -z "${APP_PID}" ]; then
  echo "ERROR: com.aiapp.core.desktop process did not start." >&2
  adb logcat -d > android-logcat.txt || true
  exit 1
fi

SAF_E2E_EXIT=0
echo "Running real Android WebView CDP + DocumentsUI SAF E2E..."
if ! bash "${SCRIPT_DIR}/android-saf-e2e.sh"; then
  SAF_E2E_EXIT=$?
  echo "ERROR: android-saf-e2e.sh exited with code ${SAF_E2E_EXIT}" >&2
fi

echo "Capturing adb logcat..."
adb logcat -d > android-logcat.txt || true

echo "Running scoped-file Android probe-and-run..."
bash hosts/tauri/src-tauri/plugins/scoped-file/android/probe-and-run.sh | tee android-probe-report.json

{
  echo "## Android KVM Emulator Report"
  echo ""
  echo "- **APK Build Exit Code**: \`${ANDROID_APK_BUILD_EXIT:-unknown}\`"
  echo "- **APK Path**: \`${APK_PATH:-none}\`"
  echo "- **SAF E2E Exit Code**: \`${SAF_E2E_EXIT}\`"
  echo ""
  if [ -f "${ANDROID_RUNTIME_CHECKS_PATH}" ]; then
    echo "### WebView + DocumentsUI Runtime Checks (\`android-runtime-checks.json\`)"
    echo '```json'
    cat "${ANDROID_RUNTIME_CHECKS_PATH}"
    echo '```'
    echo ""
  fi
  if [ -f "${ANDROID_BEHAVIOR_RECEIPT_PATH}" ]; then
    echo "### Observed Behavior Receipt (\`android-behavior-receipt.json\`)"
    echo '```json'
    cat "${ANDROID_BEHAVIOR_RECEIPT_PATH}"
    echo '```'
    echo ""
  fi
  echo "### \`probe-and-run.sh\` Output"
  echo '```json'
  cat android-probe-report.json
  echo '```'
} >> "${GITHUB_STEP_SUMMARY:-/dev/null}"

python3 - android-probe-report.json "${SAF_E2E_EXIT}" <<'PY'
import json, os, sys

with open(sys.argv[1], "r", encoding="utf-8") as f:
    data = json.load(f)

saf_exit = int(sys.argv[2])
require_behavior = os.environ.get("ANDROID_REQUIRE_BEHAVIOR", "true").lower() == "true"

assert data.get("compiled") is True, f"Expected compiled=true, got {data}"
assert data.get("executed") is True, f"Expected executed=true, got {data}"
probes = data.get("probes") or {}
assert probes.get("apkBuilt") is True, f"Expected apkBuilt=true, got {data}"
assert probes.get("adbInstalled") is True, f"Expected adbInstalled=true, got {data}"
assert probes.get("appLaunched") is True, f"Expected appLaunched=true, got {data}"

if saf_exit != 0:
    raise SystemExit(f"SAF E2E failed with exit code {saf_exit}; probe status={data.get('status')}")

if require_behavior:
    assert data.get("status") == "verified", f"Expected status=verified, got {data}"
    assert data.get("behaviorPassed") is True, f"Expected behaviorPassed=true, got {data}"
    assert probes.get("behaviorReceiptVerified") is True, f"Expected behaviorReceiptVerified=true, got {data}"
else:
    assert data.get("status") in ("executed_no_behavior_receipt", "verified"), f"Unexpected status: {data}"

print("Verified Android Emulator probe status:", data.get("status"))
PY
