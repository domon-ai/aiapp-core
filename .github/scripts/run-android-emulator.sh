#!/usr/bin/env bash
set -euo pipefail

echo "=== ADB Devices ==="
adb devices

APK_PATH="$(find hosts/tauri/src-tauri/gen/android/app/build/outputs/apk -type f -name '*.apk' 2>/dev/null | head -n 1 || true)"
if [ -z "${APK_PATH}" ] || [ ! -f "${APK_PATH}" ]; then
  echo "ERROR: No debug APK found under hosts/tauri/src-tauri/gen/android/app/build/outputs/apk (build exit: ${ANDROID_APK_BUILD_EXIT:-unknown})." >&2
  exit 1
fi

echo "Installing debug APK: ${APK_PATH}"
adb install -r "${APK_PATH}"
echo "Launching com.aiapp.core.desktop..."
adb shell monkey -p com.aiapp.core.desktop -c android.intent.category.LAUNCHER 1 || true

APP_PID=""
for _ in 1 2 3 4 5; do
  APP_PID="$(adb shell pidof com.aiapp.core.desktop 2>/dev/null | tr -d '\r' || true)"
  if [ -n "${APP_PID}" ]; then
    break
  fi
  sleep 2
done
echo "Process com.aiapp.core.desktop pid=${APP_PID:-none}"

echo "Capturing adb logcat..."
adb logcat -d > android-logcat.txt || true

echo "Running scoped-file Android probe-and-run..."
bash hosts/tauri/src-tauri/plugins/scoped-file/android/probe-and-run.sh | tee android-probe-report.json

{
  echo "## Android KVM Emulator Report"
  echo ""
  echo "- **APK Build Exit Code**: \`${ANDROID_APK_BUILD_EXIT:-unknown}\`"
  echo "- **APK Path**: \`${APK_PATH:-none}\`"
  echo ""
  echo "### \`probe-and-run.sh\` Output"
  echo '```json'
  cat android-probe-report.json
  echo '```'
} >> "${GITHUB_STEP_SUMMARY}"

python3 - android-probe-report.json <<'PY'
import json, sys

with open(sys.argv[1], "r", encoding="utf-8") as f:
    data = json.load(f)

assert data.get("compiled") is True, f"Expected compiled=true, got {data}"
assert data.get("executed") is True, f"Expected executed=true, got {data}"
probes = data.get("probes") or {}
assert probes.get("apkBuilt") is True, f"Expected apkBuilt=true, got {data}"
assert probes.get("adbInstalled") is True, f"Expected adbInstalled=true, got {data}"
assert probes.get("appLaunched") is True, f"Expected appLaunched=true, got {data}"
assert data.get("status") in ("executed_no_behavior_receipt", "verified"), f"Unexpected status: {data}"
print("Verified Android Emulator probe status:", data.get("status"))
PY
