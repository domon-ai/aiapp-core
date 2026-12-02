#!/usr/bin/env bash
set -euo pipefail

echo "=== ADB Devices ==="
adb devices

APK_PATH="$(find hosts/tauri/src-tauri/gen/android/app/build/outputs/apk -type f -name '*.apk' 2>/dev/null | head -n 1 || true)"
if [ -n "${APK_PATH}" ] && [ -f "${APK_PATH}" ]; then
  echo "Installing debug APK: ${APK_PATH}"
  adb install -r "${APK_PATH}"
  echo "Launching com.aiapp.core.desktop..."
  adb shell monkey -p com.aiapp.core.desktop -c android.intent.category.LAUNCHER 1 || true
  sleep 3
  echo "Checking process pidof com.aiapp.core.desktop..."
  adb shell pidof com.aiapp.core.desktop || echo "Process com.aiapp.core.desktop not running"
else
  echo "No debug APK found (build exit: ${ANDROID_APK_BUILD_EXIT:-unknown}); skipping adb install and app launch."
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
  echo ""
  echo "### \`probe-and-run.sh\` Output"
  echo '```json'
  cat android-probe-report.json
  echo '```'
} >> "${GITHUB_STEP_SUMMARY}"
