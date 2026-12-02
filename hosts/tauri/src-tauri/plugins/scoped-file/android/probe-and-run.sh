#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/../../../../../.." && pwd)"
TAURI_DIR="${REPO_ROOT}/hosts/tauri/src-tauri"
ANDROID_GEN_DIR="${TAURI_DIR}/gen/android"
APP_PACKAGE_ID="com.aiapp.core.desktop"

SDK_ROOT="${ANDROID_HOME:-${ANDROID_SDK_ROOT:-}}"
SDK_PRESENT=false
if [[ -n "${SDK_ROOT}" && -d "${SDK_ROOT}/platforms" ]]; then
  SDK_PRESENT=true
fi

NDK_PRESENT=false
if [[ -n "${ANDROID_NDK_HOME:-}" && -d "${ANDROID_NDK_HOME}" ]]; then
  NDK_PRESENT=true
elif [[ -n "${SDK_ROOT}" && -d "${SDK_ROOT}/ndk" ]]; then
  for ndk_dir in "${SDK_ROOT}/ndk"/*; do
    if [[ -d "${ndk_dir}" ]]; then
      NDK_PRESENT=true
      break
    fi
  done
fi

RUST_TARGET_INSTALLED=false
if command -v rustup >/dev/null 2>&1; then
  if rustup target list --installed 2>/dev/null | grep -qx "aarch64-linux-android"; then
    RUST_TARGET_INSTALLED=true
  fi
fi

ADB_AVAILABLE=false
CONNECTED_DEVICE_COUNT=0
CONNECTED_DEVICE_OR_AVD=false
if command -v adb >/dev/null 2>&1; then
  ADB_AVAILABLE=true
  CONNECTED_DEVICE_COUNT="$(adb devices 2>/dev/null | awk 'NR > 1 && $2 == "device" && NF >= 2 { count++ } END { print count + 0 }')"
  if [[ "${CONNECTED_DEVICE_COUNT}" -gt 0 ]]; then
    CONNECTED_DEVICE_OR_AVD=true
  fi
fi

# Four-column verification status:
#   status: "unverified" | "compiled_not_executed" | "executed_no_behavior_receipt" | "verified"
IMPLEMENTED=true
COMPILED=false
EXECUTED=false
BEHAVIOR_PASSED=false
STATUS="unverified"

CARGO_CHECK_PASSED=false
GRADLE_TEST_PASSED=false
APK_BUILT=false
ADB_INSTALLED=false
APP_LAUNCHED=false
BEHAVIOR_RECEIPT_VERIFIED=false

FIRST_MISSING=""
UNVERIFIED_REASON=""
RERUN_COMMAND="export ANDROID_HOME=/opt/android-sdk ANDROID_NDK_HOME=/opt/android-sdk/ndk/26.1.10909125 && rustup target add aarch64-linux-android && cargo check --manifest-path ${TAURI_DIR}/Cargo.toml --target aarch64-linux-android && (cd ${REPO_ROOT}/hosts/tauri && pnpm dlx @tauri-apps/cli@2 android init --ci && pnpm dlx @tauri-apps/cli@2 android build --apk --debug) && bash ${SCRIPT_DIR}/probe-and-run.sh"

verify_android_behavior_receipt() {
  local expected_file="$1"
  local receipt_file="$2"
  if [[ -z "${expected_file}" || ! -f "${expected_file}" ]]; then
    return 1
  fi
  if [[ -z "${receipt_file}" || ! -f "${receipt_file}" ]]; then
    return 1
  fi
  if ! command -v pnpm >/dev/null 2>&1; then
    return 1
  fi
  pnpm --dir "${REPO_ROOT}" exec tsx "${REPO_ROOT}/hosts/tauri/scripts/mobile-behavior-receipt.ts" validate --expected "${expected_file}" --receipt "${receipt_file}" >/dev/null 2>&1
}

emit_json() {
  if command -v python3 >/dev/null 2>&1; then
    python3 - \
      "${IMPLEMENTED}" "${COMPILED}" "${EXECUTED}" "${BEHAVIOR_PASSED}" "${STATUS}" \
      "${SDK_PRESENT}" "${NDK_PRESENT}" "${RUST_TARGET_INSTALLED}" "${ADB_AVAILABLE}" \
      "${CONNECTED_DEVICE_OR_AVD}" "${CONNECTED_DEVICE_COUNT}" \
      "${CARGO_CHECK_PASSED}" "${GRADLE_TEST_PASSED}" "${APK_BUILT}" \
      "${ADB_INSTALLED}" "${APP_LAUNCHED}" "${BEHAVIOR_RECEIPT_VERIFIED}" \
      "${FIRST_MISSING}" "${UNVERIFIED_REASON}" "${RERUN_COMMAND}" <<'PY'
import json, sys

def b(v):
    return v == "true"

def opt(v):
    return v if v else None

payload = {
    "implemented": b(sys.argv[1]),
    "compiled": b(sys.argv[2]),
    "executed": b(sys.argv[3]),
    "behaviorPassed": b(sys.argv[4]),
    "status": sys.argv[5],
    "sdkPresent": b(sys.argv[6]),
    "ndkPresent": b(sys.argv[7]),
    "rustTargetInstalled": b(sys.argv[8]),
    "adbAvailable": b(sys.argv[9]),
    "connectedDeviceOrAvd": b(sys.argv[10]),
    "connectedDeviceCount": int(sys.argv[11]),
    "probes": {
        "cargoCheckPassed": b(sys.argv[12]),
        "gradleTestPassed": b(sys.argv[13]),
        "apkBuilt": b(sys.argv[14]),
        "adbInstalled": b(sys.argv[15]),
        "appLaunched": b(sys.argv[16]),
        "behaviorReceiptVerified": b(sys.argv[17]),
    },
    "firstMissing": opt(sys.argv[18]),
    "unverifiedReason": opt(sys.argv[19]),
    "rerunCommand": sys.argv[20],
}
print(json.dumps(payload))
PY
  else
    local fm="null"
    if [[ -n "${FIRST_MISSING}" ]]; then
      fm="\"${FIRST_MISSING}\""
    fi
    local ur="null"
    if [[ -n "${UNVERIFIED_REASON}" ]]; then
      ur="\"${UNVERIFIED_REASON}\""
    fi
    printf '{"implemented":%s,"compiled":%s,"executed":%s,"behaviorPassed":%s,"status":"%s","sdkPresent":%s,"ndkPresent":%s,"rustTargetInstalled":%s,"adbAvailable":%s,"connectedDeviceOrAvd":%s,"connectedDeviceCount":%d,"probes":{"cargoCheckPassed":%s,"gradleTestPassed":%s,"apkBuilt":%s,"adbInstalled":%s,"appLaunched":%s,"behaviorReceiptVerified":%s},"firstMissing":%s,"unverifiedReason":%s,"rerunCommand":"%s"}\n' \
      "${IMPLEMENTED}" "${COMPILED}" "${EXECUTED}" "${BEHAVIOR_PASSED}" "${STATUS}" \
      "${SDK_PRESENT}" "${NDK_PRESENT}" "${RUST_TARGET_INSTALLED}" "${ADB_AVAILABLE}" \
      "${CONNECTED_DEVICE_OR_AVD}" "${CONNECTED_DEVICE_COUNT}" \
      "${CARGO_CHECK_PASSED}" "${GRADLE_TEST_PASSED}" "${APK_BUILT}" \
      "${ADB_INSTALLED}" "${APP_LAUNCHED}" "${BEHAVIOR_RECEIPT_VERIFIED}" \
      "${fm}" "${ur}" "${RERUN_COMMAND}"
  fi
}

if [[ "${SDK_PRESENT}" != "true" ]]; then
  FIRST_MISSING="sdkPresent"
  UNVERIFIED_REASON="Android SDK platforms directory not found via ANDROID_HOME or ANDROID_SDK_ROOT."
  emit_json
  exit 0
elif [[ "${NDK_PRESENT}" != "true" ]]; then
  FIRST_MISSING="ndkPresent"
  UNVERIFIED_REASON="Android NDK not found via ANDROID_NDK_HOME or ANDROID_HOME/ndk."
  emit_json
  exit 0
elif [[ "${RUST_TARGET_INSTALLED}" != "true" ]]; then
  FIRST_MISSING="rustTargetInstalled"
  UNVERIFIED_REASON="Rust target aarch64-linux-android is not installed via rustup."
  emit_json
  exit 0
elif [[ "${CONNECTED_DEVICE_OR_AVD}" != "true" ]]; then
  FIRST_MISSING="connectedDeviceOrAvd"
  UNVERIFIED_REASON="No online Android device or emulator found via adb devices."
  emit_json
  exit 0
fi

# Step 1: Rust Android target check (never marks compiled/executed/verified by itself).
if cargo check --manifest-path "${TAURI_DIR}/Cargo.toml" --target aarch64-linux-android >/dev/null 2>&1; then
  CARGO_CHECK_PASSED=true
else
  FIRST_MISSING="cargo_check_android_failed"
  UNVERIFIED_REASON="cargo check --target aarch64-linux-android failed."
  emit_json
  exit 0
fi

# Step 2: Optional Gradle unit tests (never marks compiled/executed/verified by itself).
if [[ -x "${ANDROID_GEN_DIR}/gradlew" ]]; then
  if (cd "${ANDROID_GEN_DIR}" && ./gradlew :tauri-plugin-scoped-file:testDebugUnitTest >/dev/null 2>&1); then
    GRADLE_TEST_PASSED=true
  fi
elif [[ -x "${SCRIPT_DIR}/gradlew" ]]; then
  if (cd "${SCRIPT_DIR}" && ./gradlew test >/dev/null 2>&1); then
    GRADLE_TEST_PASSED=true
  fi
fi

# Step 3: Build Android APK; only after APK compilation succeeds can compiled=true.
if [[ ! -d "${ANDROID_GEN_DIR}" ]]; then
  FIRST_MISSING="tauri_android_project_uninitialized"
  UNVERIFIED_REASON="Android Rust target checked, but ${ANDROID_GEN_DIR} does not exist yet; run tauri android init first."
  emit_json
  exit 0
fi

APK_PATH="$(find "${ANDROID_GEN_DIR}/app/build/outputs/apk" -type f -name '*.apk' 2>/dev/null | head -n 1 || true)"
if [[ -z "${APK_PATH}" || ! -f "${APK_PATH}" ]]; then
  if ! (cd "${REPO_ROOT}/hosts/tauri" && pnpm dlx @tauri-apps/cli@2 android build --apk --debug >/dev/null 2>&1); then
    FIRST_MISSING="android_apk_build_failed"
    UNVERIFIED_REASON="tauri android build --apk failed; compiled remains false."
    emit_json
    exit 0
  fi
  APK_PATH="$(find "${ANDROID_GEN_DIR}/app/build/outputs/apk" -type f -name '*.apk' 2>/dev/null | head -n 1 || true)"
fi

if [[ -z "${APK_PATH}" || ! -f "${APK_PATH}" ]]; then
  FIRST_MISSING="android_apk_missing"
  UNVERIFIED_REASON="tauri android build completed, but no .apk artifact was produced."
  emit_json
  exit 0
fi

APK_BUILT=true
COMPILED=true
STATUS="compiled_not_executed"
FIRST_MISSING="android_apk_not_executed"
UNVERIFIED_REASON="Android Rust target and APK compiled, but adb install / app launch and behavior receipt have not been executed."

# Step 4: Install APK and launch app process on connected device/AVD.
if adb install -r "${APK_PATH}" >/dev/null 2>&1; then
  ADB_INSTALLED=true
  if adb shell monkey -p "${APP_PACKAGE_ID}" -c android.intent.category.LAUNCHER 1 >/dev/null 2>&1; then
    for _ in 1 2 3 4 5; do
      if adb shell pidof "${APP_PACKAGE_ID}" >/dev/null 2>&1; then
        APP_LAUNCHED=true
        EXECUTED=true
        STATUS="executed_no_behavior_receipt"
        FIRST_MISSING="behavior_receipt_missing"
        UNVERIFIED_REASON="Android APK installed and app process launched, but no verified device-file-reader@1.1.0 behavior receipt (select, utf8Bytes read, cancel, release) was pulled from the running app."
        break
      fi
      sleep 2
    done
  fi
fi

# Step 5: Pull and verify behavior receipt from running app (only path to verified).
if [[ "${EXECUTED}" == "true" ]]; then
  EXPECTED_PATH="${ANDROID_EXPECTED_RECEIPT_PATH:-}"
  RECEIPT_PATH="${ANDROID_BEHAVIOR_RECEIPT_PATH:-}"
  RECEIPT_TMP=""
  if [[ -z "${RECEIPT_PATH}" || ! -f "${RECEIPT_PATH}" ]]; then
    RECEIPT_TMP="$(mktemp)"
    trap 'rm -f "${RECEIPT_TMP}"' EXIT
    if adb shell run-as "${APP_PACKAGE_ID}" cat files/scoped-file-behavior-receipt.json > "${RECEIPT_TMP}" 2>/dev/null; then
      RECEIPT_PATH="${RECEIPT_TMP}"
    fi
  fi

  if [[ -n "${EXPECTED_PATH}" && -f "${EXPECTED_PATH}" && -n "${RECEIPT_PATH}" && -f "${RECEIPT_PATH}" ]]; then
    if verify_android_behavior_receipt "${EXPECTED_PATH}" "${RECEIPT_PATH}"; then
      BEHAVIOR_RECEIPT_VERIFIED=true
      BEHAVIOR_PASSED=true
      STATUS="verified"
      FIRST_MISSING=""
      UNVERIFIED_REASON=""
    else
      FIRST_MISSING="behavior_receipt_invalid"
      UNVERIFIED_REASON="Android behavior receipt failed strict mobile-behavior-receipt.ts validate against expected run receipt."
    fi
  elif [[ -z "${EXPECTED_PATH}" || ! -f "${EXPECTED_PATH}" ]]; then
    FIRST_MISSING="behavior_expected_missing"
    UNVERIFIED_REASON="ANDROID_EXPECTED_RECEIPT_PATH is missing or not found; cannot strictly validate behavior receipt."
  fi
fi

emit_json
