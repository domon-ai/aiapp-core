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

echo "Clearing logcat before app launch..."
adb logcat -c || true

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
if [ -z "${APP_PID}" ]; then
  echo "ERROR: com.aiapp.core.desktop process did not start." >&2
  adb logcat -d > android-logcat.txt || true
  exit 1
fi

READY_OK=false
READY_LINE=""
PING_OK=false
PING_LINE=""
UNAUTH_OK=false
UNAUTH_LINE=""
PICKER_FOCUS=""
CANCEL_OK=false
CANCEL_LINE=""

write_runtime_checks_json() {
  READY_OK="${READY_OK}" \
  READY_LINE="${READY_LINE}" \
  PING_OK="${PING_OK}" \
  PING_LINE="${PING_LINE}" \
  UNAUTH_OK="${UNAUTH_OK}" \
  UNAUTH_LINE="${UNAUTH_LINE}" \
  PICKER_FOCUS="${PICKER_FOCUS}" \
  CANCEL_OK="${CANCEL_OK}" \
  CANCEL_LINE="${CANCEL_LINE}" \
  python3 - <<'PY' > android-runtime-checks.json
import json, os

def b(name: str) -> bool:
    return os.environ.get(name, "false").lower() == "true"

payload = {
    "ready": b("READY_OK"),
    "readyLine": os.environ.get("READY_LINE") or None,
    "ping": b("PING_OK"),
    "pingLine": os.environ.get("PING_LINE") or None,
    "unauth": b("UNAUTH_OK"),
    "unauthLine": os.environ.get("UNAUTH_LINE") or None,
    "pickerFocus": os.environ.get("PICKER_FOCUS") or None,
    "cancel": b("CANCEL_OK"),
    "cancelLine": os.environ.get("CANCEL_LINE") or None,
}
print(json.dumps(payload, indent=2, ensure_ascii=False))
PY
}

poll_logcat_for() {
  local pattern="$1"
  local max_seconds="$2"
  local elapsed=0
  local matched=""
  while [ "${elapsed}" -le "${max_seconds}" ]; do
    matched="$(adb logcat -d 2>/dev/null | tr -d '\r' | grep -F "${pattern}" | tail -n 1 || true)"
    if [ -n "${matched}" ]; then
      printf '%s' "${matched}"
      return 0
    fi
    if [ "${elapsed}" -ge "${max_seconds}" ]; then
      break
    fi
    sleep 2
    elapsed=$((elapsed + 2))
  done
  return 1
}

tap_ui_or_keycombo() {
  local target_label="$1"
  local key1="$2"
  local key2="$3"

  adb shell uiautomator dump /sdcard/ui.xml >/dev/null 2>&1 || true
  local ui_xml
  ui_xml="$(adb shell cat /sdcard/ui.xml 2>/dev/null | tr -d '\r' || true)"

  local coords=""
  if [ -n "${ui_xml}" ]; then
    coords="$(TARGET_LABEL="${target_label}" python3 -c '
import os, re, sys, xml.etree.ElementTree as ET

target = os.environ["TARGET_LABEL"]
xml_text = sys.stdin.read()
try:
    root = ET.fromstring(xml_text)
except Exception:
    sys.exit(0)

bounds_re = re.compile(r"\[(\d+),(\d+)\]\[(\d+),(\d+)\]")
for node in root.iter("node"):
    text = node.attrib.get("text", "") or ""
    desc = node.attrib.get("content-desc", "") or ""
    if target in text or target in desc:
        m = bounds_re.search(node.attrib.get("bounds", "") or "")
        if m:
            x1, y1, x2, y2 = map(int, m.groups())
            print(f"{(x1 + x2) // 2} {(y1 + y2) // 2}")
            sys.exit(0)
' <<< "${ui_xml}" || true)"
  fi

  if [ -n "${coords}" ]; then
    local tap_x tap_y
    tap_x="$(printf '%s' "${coords}" | awk '{print $1}')"
    tap_y="$(printf '%s' "${coords}" | awk '{print $2}')"
    echo "Tapping UI node '${target_label}' at (${tap_x}, ${tap_y})..."
    adb shell input tap "${tap_x}" "${tap_y}"
  else
    echo "UI node '${target_label}' bounds not found; falling back to keycombination ${key1} ${key2}..."
    adb shell input keycombination "${key1}" "${key2}" || true
  fi
}

echo "Polling logcat up to 25s for [aiapp-status] ready=1|mode=normal|ver=1.1.0..."
if READY_LINE="$(poll_logcat_for "[aiapp-status] ready=1|mode=normal|ver=1.1.0" 25)"; then
  READY_OK=true
  echo "Observed ready: ${READY_LINE}"
else
  echo "ERROR: Timed out waiting for [aiapp-status] ready=1|mode=normal|ver=1.1.0 in logcat." >&2
  adb logcat -d > android-logcat.txt || true
  write_runtime_checks_json
  exit 1
fi

echo "Pushing UTF-8 multi-byte test file to /sdcard/Download/aiapp-android-test.txt..."
TMP_TEST_FILE="$(mktemp)"
printf '你好世界🌍-aiapp-android-r7\n' > "${TMP_TEST_FILE}"
adb push "${TMP_TEST_FILE}" /sdcard/Download/aiapp-android-test.txt
rm -f "${TMP_TEST_FILE}"

echo "Triggering Ping Plugin..."
tap_ui_or_keycombo "Ping Plugin" 57 44
if PING_LINE="$(poll_logcat_for "[aiapp-status] ping=ok|ver=1.1.0" 8)"; then
  PING_OK=true
  echo "Observed ping: ${PING_LINE}"
else
  echo "ERROR: Timed out waiting for [aiapp-status] ping=ok|ver=1.1.0 in logcat." >&2
  adb logcat -d > android-logcat.txt || true
  write_runtime_checks_json
  exit 1
fi

echo "Triggering Check Unauth Guards..."
tap_ui_or_keycombo "Check Unauth Guards" 57 49
if UNAUTH_LINE="$(poll_logcat_for "[aiapp-status] unauth_path=denied|unauth_handle=denied" 8)"; then
  UNAUTH_OK=true
  echo "Observed unauth guards: ${UNAUTH_LINE}"
else
  echo "ERROR: Timed out waiting for [aiapp-status] unauth_path=denied|unauth_handle=denied in logcat." >&2
  adb logcat -d > android-logcat.txt || true
  write_runtime_checks_json
  exit 1
fi

echo "Triggering Select & Read File..."
tap_ui_or_keycombo "Select & Read File" 57 47
sleep 3
PICKER_FOCUS="$(adb shell dumpsys window 2>/dev/null | grep -iE 'mCurrentFocus|mFocusedApp' | tr -d '\r' || true)"
echo "Picker focus snapshot:"
printf '%s\n' "${PICKER_FOCUS:-none}"

echo "Sending KEYCODE_BACK (4) to dismiss system picker if open..."
adb shell input keyevent 4 || true
if CANCEL_LINE="$(poll_logcat_for "[aiapp-status] select=cancelled|bytes=0" 5)"; then
  CANCEL_OK=true
  echo "Observed cancel: ${CANCEL_LINE}"
else
  echo "Note: [aiapp-status] select=cancelled|bytes=0 not observed within 5s after KEYCODE_BACK (continuing honestly)."
fi

write_runtime_checks_json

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
  echo "### WebView Runtime Checks (\`android-runtime-checks.json\`)"
  echo '```json'
  cat android-runtime-checks.json
  echo '```'
  echo ""
  echo "### \`probe-and-run.sh\` Output"
  echo '```json'
  cat android-probe-report.json
  echo '```'
} >> "${GITHUB_STEP_SUMMARY:-/dev/null}"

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
