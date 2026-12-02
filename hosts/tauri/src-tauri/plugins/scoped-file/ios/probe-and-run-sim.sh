#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/../../../../../.." && pwd)"
TAURI_MANIFEST="${REPO_ROOT}/hosts/tauri/src-tauri/Cargo.toml"
APPLE_GEN_DIR="${REPO_ROOT}/hosts/tauri/src-tauri/gen/apple"
DETECTED_WORKSPACE="$(find "${APPLE_GEN_DIR}" -maxdepth 2 -name '*.xcworkspace' 2>/dev/null | head -n 1 || true)"
APPLE_WORKSPACE="${DETECTED_WORKSPACE:-${APPLE_GEN_DIR}/tauri-desktop.xcworkspace}"

HOST_OS="$(uname -s)"
IS_DARWIN=false
if [ "${HOST_OS}" = "Darwin" ]; then
  IS_DARWIN=true
fi

XCODE_AVAILABLE=false
XCODE_VERSION=""
if command -v xcodebuild >/dev/null 2>&1; then
  if XCODE_OUT="$(xcodebuild -version 2>/dev/null)"; then
    XCODE_AVAILABLE=true
    XCODE_VERSION="$(printf '%s' "${XCODE_OUT}" | head -n 1 | tr -d '\r')"
  fi
fi

RUST_IOS_SIM_TARGET=false
if command -v rustup >/dev/null 2>&1; then
  if rustup target list --installed 2>/dev/null | grep -qx "aarch64-apple-ios-sim"; then
    RUST_IOS_SIM_TARGET=true
  fi
fi

AVAILABLE_SIMULATOR=false
SIMULATOR_DEVICE=""
SIMULATOR_OS_VERSION=""
SIMULATOR_UDID="${SIMULATOR_UDID:-}"
if command -v xcrun >/dev/null 2>&1; then
  if SIM_LIST="$(xcrun simctl list devices available 2>/dev/null)"; then
    if [ -n "${SIMULATOR_UDID}" ]; then
      MATCHED_LINE="$(printf '%s\n' "${SIM_LIST}" | grep -F "(${SIMULATOR_UDID})" | head -n 1 || true)"
      if [ -n "${MATCHED_LINE}" ]; then
        AVAILABLE_SIMULATOR=true
        SIMULATOR_DEVICE="$(printf '%s' "${MATCHED_LINE}" | sed -E 's/^[[:space:]]+//; s/[[:space:]]+\([0-9A-Fa-f-]{36}\)[[:space:]]+\((Booted|Shutdown)\).*$//; s/[[:space:]]+\([0-9A-Fa-f-]{36}\).*$//')"
      fi
    fi
    if [ "${AVAILABLE_SIMULATOR}" = false ]; then
      FIRST_IPHONE_LINE="$(printf '%s\n' "${SIM_LIST}" | grep -E "iPhone.*\((Booted|Shutdown)\)" | head -n 1 || true)"
      if [ -n "${FIRST_IPHONE_LINE}" ]; then
        AVAILABLE_SIMULATOR=true
        SIMULATOR_DEVICE="$(printf '%s' "${FIRST_IPHONE_LINE}" | sed -E 's/^[[:space:]]+//; s/[[:space:]]+\([0-9A-Fa-f-]{36}\)[[:space:]]+\((Booted|Shutdown)\).*$//')"
        SIMULATOR_UDID="$(printf '%s' "${FIRST_IPHONE_LINE}" | sed -nE 's/.*\(([0-9A-Fa-f-]{36})\)[[:space:]]+\((Booted|Shutdown)\).*/\1/p')"
      fi
    fi
    if [ -n "${SIMULATOR_UDID}" ]; then
      SIMULATOR_OS_VERSION="$(printf '%s\n' "${SIM_LIST}" | awk -v udid="${SIMULATOR_UDID}" '
        /^-- / {
          hdr = $0
          sub(/^-- /, "", hdr)
          sub(/ --$/, "", hdr)
        }
        index($0, "(" udid ")") > 0 {
          print hdr
          exit
        }
      ')"
    fi
  fi
fi

SIM_NAME_FOR_CMD="${SIMULATOR_DEVICE:-iPhone 16}"
RERUN_COMMAND="rustup target add aarch64-apple-ios-sim && cargo check --manifest-path ${TAURI_MANIFEST} --target aarch64-apple-ios-sim && (cd ${REPO_ROOT}/hosts/tauri && pnpm dlx @tauri-apps/cli@2 ios init --ci && pnpm dlx @tauri-apps/cli@2 ios build --debug --target aarch64-sim --ci) && bash ${SCRIPT_DIR}/uitests/run-ios-picker-e2e.sh && bash ${SCRIPT_DIR}/probe-and-run-sim.sh"

# Status must be one of:
#   "unverified" | "built_not_executed" | "executed_no_behavior_receipt" | "verified"
STATUS="unverified"
IMPLEMENTED=true
COMPILED=false
EXECUTED=false
BEHAVIOR_PASSED=false
SIMULATOR_BOOTED=false
APP_INSTALLED=false
APP_LAUNCHED=false
BEHAVIOR_RECEIPT_VERIFIED=false
FIRST_MISSING=""
UNVERIFIED_REASON=""

IOS_STAGE1_MANIFEST_PATH="${IOS_STAGE1_MANIFEST_PATH:-}"
IOS_E2E_SUMMARY_PATH="${IOS_E2E_SUMMARY_PATH:-${REPO_ROOT}/ios-simulator-report/ios-e2e-summary.json}"
IOS_EXPECTED_RECEIPT_PATH="${IOS_EXPECTED_RECEIPT_PATH:-}"
IOS_BEHAVIOR_RECEIPT_PATH="${IOS_BEHAVIOR_RECEIPT_PATH:-}"
IOS_XCRESULT_PATH="${IOS_XCRESULT_PATH:-${REPO_ROOT}/ios-simulator-report/ios-uitest.xcresult}"

EXECUTED_TEST_COUNT=0
PASSED_TEST_COUNT=0
FAILED_TEST_COUNT=0
SKIPPED_TEST_COUNT=0
XCRESULT_PRESENT=false
LAST_SUCCEEDED_ACTION=""
FIRST_FAILED_ACTION=""
FIRST_ERROR_TEXT=""

if [ -n "${IOS_XCRESULT_PATH}" ] && [ -e "${IOS_XCRESULT_PATH}" ]; then
  XCRESULT_PRESENT=true
fi

if [ -n "${IOS_E2E_SUMMARY_PATH}" ] && [ -f "${IOS_E2E_SUMMARY_PATH}" ] && command -v python3 >/dev/null 2>&1; then
  {
    IFS= read -r -d '' EXECUTED_TEST_COUNT || true
    IFS= read -r -d '' PASSED_TEST_COUNT || true
    IFS= read -r -d '' FAILED_TEST_COUNT || true
    IFS= read -r -d '' SKIPPED_TEST_COUNT || true
    IFS= read -r -d '' LAST_SUCCEEDED_ACTION || true
    IFS= read -r -d '' FIRST_FAILED_ACTION || true
    IFS= read -r -d '' FIRST_ERROR_TEXT || true
  } < <(python3 - "${IOS_E2E_SUMMARY_PATH}" <<'PY'
import json, sys
try:
    with open(sys.argv[1], "r", encoding="utf-8") as f:
        d = json.load(f)
except Exception:
    d = {}

def to_int(val):
    try:
        return int(val)
    except Exception:
        return 0

fields = [
    str(to_int(d.get("executedTestCount", 0))),
    str(to_int(d.get("passedTestCount", 0))),
    str(to_int(d.get("failedTestCount", 0))),
    str(to_int(d.get("skippedTestCount", 0))),
    str(d.get("lastSucceededAction") or ""),
    str(d.get("firstFailedAction") or ""),
    str(d.get("firstErrorText") or ""),
]
sys.stdout.write("\0".join(fields) + "\0")
PY
)
fi

MANIFEST_APP_PATH=""
MANIFEST_BUNDLE_ID=""
MANIFEST_APP_INSTALLED=false
MANIFEST_APP_LAUNCHED=false
if [ -n "${IOS_STAGE1_MANIFEST_PATH}" ] && [ -f "${IOS_STAGE1_MANIFEST_PATH}" ] && command -v python3 >/dev/null 2>&1; then
  {
    IFS= read -r -d '' MANIFEST_APP_PATH || true
    IFS= read -r -d '' MANIFEST_BUNDLE_ID || true
    IFS= read -r -d '' MANIFEST_APP_INSTALLED || true
    IFS= read -r -d '' MANIFEST_APP_LAUNCHED || true
    IFS= read -r -d '' _MANIFEST_SIM_UDID || true
    IFS= read -r -d '' _MANIFEST_SIM_DEVICE || true
    IFS= read -r -d '' _MANIFEST_SIM_OS || true
    IFS= read -r -d '' _MANIFEST_XCODE_VER || true
  } < <(python3 - "${IOS_STAGE1_MANIFEST_PATH}" <<'PY'
import json, sys
try:
    with open(sys.argv[1], "r", encoding="utf-8") as f:
        d = json.load(f)
except Exception:
    d = {}

fields = [
    str(d.get("appPath") or ""),
    str(d.get("bundleId") or ""),
    "true" if d.get("appInstalled") is True else "false",
    "true" if d.get("appLaunched") is True else "false",
    str(d.get("simulatorUdid") or ""),
    str(d.get("simulatorDevice") or ""),
    str(d.get("simulatorOsVersion") or ""),
    str(d.get("xcodeVersion") or ""),
]
sys.stdout.write("\0".join(fields) + "\0")
PY
)
  if [ -n "${_MANIFEST_SIM_UDID}" ]; then SIMULATOR_UDID="${_MANIFEST_SIM_UDID}"; fi
  if [ -n "${_MANIFEST_SIM_DEVICE}" ]; then SIMULATOR_DEVICE="${_MANIFEST_SIM_DEVICE}"; fi
  if [ -n "${_MANIFEST_SIM_OS}" ]; then SIMULATOR_OS_VERSION="${_MANIFEST_SIM_OS}"; fi
  if [ -n "${_MANIFEST_XCODE_VER}" ]; then XCODE_VERSION="${_MANIFEST_XCODE_VER}"; fi
fi

verify_behavior_receipt() {
  local expected_file="$1"
  local receipt_file="$2"
  if [ -z "${expected_file}" ] || [ ! -f "${expected_file}" ]; then
    return 1
  fi
  if [ -z "${receipt_file}" ] || [ ! -f "${receipt_file}" ]; then
    return 1
  fi
  if ! command -v pnpm >/dev/null 2>&1; then
    return 1
  fi
  pnpm --dir "${REPO_ROOT}" exec tsx "${REPO_ROOT}/hosts/tauri/scripts/mobile-behavior-receipt.ts" validate --expected "${expected_file}" --receipt "${receipt_file}" >/dev/null 2>&1
}

if [ "${IS_DARWIN}" = false ]; then
  FIRST_MISSING="hostOs_not_Darwin"
  UNVERIFIED_REASON="Host OS is ${HOST_OS}; iOS Simulator compilation and execution require macOS (Darwin) with Xcode."
elif [ "${XCODE_AVAILABLE}" = false ]; then
  FIRST_MISSING="xcode_missing"
  UNVERIFIED_REASON="xcodebuild is unavailable or Xcode license/CLI tools are not configured."
elif [ "${RUST_IOS_SIM_TARGET}" = false ]; then
  FIRST_MISSING="rust_ios_sim_target_missing"
  UNVERIFIED_REASON="Rust target aarch64-apple-ios-sim is not installed via rustup."
elif [ "${AVAILABLE_SIMULATOR}" = false ]; then
  FIRST_MISSING="ios_simulator_missing"
  UNVERIFIED_REASON="No available iPhone Simulator runtime found via xcrun simctl list devices available."
else
  # All four host prerequisites are present: check Rust target, then use Stage 1 manifest / prebuilt .app or build Xcode project.
  if cargo check --manifest-path "${TAURI_MANIFEST}" --target aarch64-apple-ios-sim >/dev/null 2>&1; then
    EXISTING_APP=""
    if [ -n "${MANIFEST_APP_PATH}" ] && [ -d "${MANIFEST_APP_PATH}" ]; then
      EXISTING_APP="${MANIFEST_APP_PATH}"
    elif [ -n "${IOS_APP_PATH:-}" ] && [ -d "${IOS_APP_PATH}" ]; then
      EXISTING_APP="${IOS_APP_PATH}"
    else
      EXISTING_APP="$(find "${APPLE_GEN_DIR}" -type d -name '*.app' 2>/dev/null | head -n 1 || true)"
    fi
    APP_PATH=""
    BUNDLE_ID=""
    BUILD_OK=false

    if [ -n "${EXISTING_APP}" ] && [ -d "${EXISTING_APP}" ]; then
      APP_PATH="${EXISTING_APP}"
      BUNDLE_ID="${MANIFEST_BUNDLE_ID:-$(plutil -extract CFBundleIdentifier raw -o - "${APP_PATH}/Info.plist" 2>/dev/null || echo "com.aiapp.core.desktop")}"
      BUILD_OK=true
    elif [ ! -d "${APPLE_WORKSPACE}" ]; then
      FIRST_MISSING="tauri_ios_project_uninitialized"
      UNVERIFIED_REASON="Rust aarch64-apple-ios-sim target checked, but ${APPLE_WORKSPACE} does not exist yet; run tauri ios init first."
    else
      DETECTED_SCHEME="$(xcodebuild -workspace "${APPLE_WORKSPACE}" -list -json 2>/dev/null | python3 -c "import json,sys; d=json.load(sys.stdin); schemes=d.get('workspace',{}).get('schemes',[]); ios=[s for s in schemes if 'iOS' in s]; print(ios[0] if ios else (schemes[0] if schemes else 'tauri-desktop_iOS'))" 2>/dev/null || echo "tauri-desktop_iOS")"
      if xcodebuild -workspace "${APPLE_WORKSPACE}" -scheme "${DETECTED_SCHEME}" -sdk iphonesimulator -destination "platform=iOS Simulator,name=${SIM_NAME_FOR_CMD}" CODE_SIGNING_ALLOWED=NO CODE_SIGNING_REQUIRED=NO build >/dev/null 2>&1; then
        BUILD_OK=true
        BUILD_SETTINGS="$(xcodebuild -workspace "${APPLE_WORKSPACE}" -scheme "${DETECTED_SCHEME}" -sdk iphonesimulator -destination "platform=iOS Simulator,name=${SIM_NAME_FOR_CMD}" -showBuildSettings 2>/dev/null || true)"
        BUILT_PRODUCTS_DIR="$(printf '%s\n' "${BUILD_SETTINGS}" | awk -F ' = ' '/BUILT_PRODUCTS_DIR =/{print $2; exit}' | tr -d '\r')"
        FULL_PRODUCT_NAME="$(printf '%s\n' "${BUILD_SETTINGS}" | awk -F ' = ' '/FULL_PRODUCT_NAME =/{print $2; exit}' | tr -d '\r')"
        BUNDLE_ID="$(printf '%s\n' "${BUILD_SETTINGS}" | awk -F ' = ' '/PRODUCT_BUNDLE_IDENTIFIER =/{print $2; exit}' | tr -d '\r')"
        if [ -n "${BUILT_PRODUCTS_DIR}" ] && [ -n "${FULL_PRODUCT_NAME}" ]; then
          APP_PATH="${BUILT_PRODUCTS_DIR}/${FULL_PRODUCT_NAME}"
        fi
      else
        FIRST_MISSING="xcodebuild_simulator_failed"
        UNVERIFIED_REASON="xcodebuild unsigned iOS Simulator build failed."
      fi
    fi

    if [ "${BUILD_OK}" = true ]; then
      # Strictly mark built_not_executed after build succeeds; never mark executed or verified here.
      COMPILED=true
      STATUS="built_not_executed"
      FIRST_MISSING="simulator_not_executed"
      UNVERIFIED_REASON="iOS Simulator build succeeded, but Simulator boot/install/launch and plugin behavior receipt have not been executed."

      if [ -z "${SIMULATOR_UDID}" ]; then
        FIRST_MISSING="ios_simulator_udid_missing"
        UNVERIFIED_REASON="iOS Simulator build succeeded, but Simulator UDID could not be resolved for xcrun simctl boot."
      elif [ -z "${APP_PATH}" ] || [ ! -d "${APP_PATH}" ] || [ -z "${BUNDLE_ID}" ]; then
        FIRST_MISSING="simulator_app_bundle_not_found"
        UNVERIFIED_REASON="iOS Simulator build succeeded, but built .app bundle or bundle identifier was not found for simctl install."
      else
        if [ "${MANIFEST_APP_INSTALLED}" = true ] && [ "${MANIFEST_APP_LAUNCHED}" = true ] && xcrun simctl get_app_container "${SIMULATOR_UDID}" "${BUNDLE_ID}" app >/dev/null 2>&1; then
          SIMULATOR_BOOTED=true
          APP_INSTALLED=true
          APP_LAUNCHED=true
          EXECUTED=true
        elif xcrun simctl boot "${SIMULATOR_UDID}" >/dev/null 2>&1 || xcrun simctl bootstatus "${SIMULATOR_UDID}" -b >/dev/null 2>&1; then
          SIMULATOR_BOOTED=true
          if xcrun simctl install "${SIMULATOR_UDID}" "${APP_PATH}" >/dev/null 2>&1; then
            APP_INSTALLED=true
            if xcrun simctl launch "${SIMULATOR_UDID}" "${BUNDLE_ID}" >/dev/null 2>&1; then
              APP_LAUNCHED=true
              EXECUTED=true
            else
              FIRST_MISSING="simulator_launch_failed"
              UNVERIFIED_REASON="App installed on iOS Simulator, but xcrun simctl launch failed."
            fi
          else
            FIRST_MISSING="simulator_install_failed"
            UNVERIFIED_REASON="iOS Simulator booted, but xcrun simctl install failed."
          fi
        else
          FIRST_MISSING="simulator_boot_failed"
          UNVERIFIED_REASON="iOS Simulator build succeeded, but xcrun simctl boot failed."
        fi

        if [ "${EXECUTED}" = true ]; then
          STATUS="executed_no_behavior_receipt"
          FIRST_MISSING="ios_behavior_receipt_missing"
          UNVERIFIED_REASON="App built, installed, and launched on iOS Simulator, but no verified plugin behavior receipt (select/read/cancel/release) was collected."

          RECEIPT_CANDIDATE="${IOS_BEHAVIOR_RECEIPT_PATH:-}"
          if [ -z "${RECEIPT_CANDIDATE}" ]; then
            APP_DATA_DIR="$(xcrun simctl get_app_container "${SIMULATOR_UDID}" "${BUNDLE_ID}" data 2>/dev/null || true)"
            if [ -n "${APP_DATA_DIR}" ] && [ -f "${APP_DATA_DIR}/Documents/scoped-file-behavior-receipt.json" ]; then
              RECEIPT_CANDIDATE="${APP_DATA_DIR}/Documents/scoped-file-behavior-receipt.json"
            fi
          fi

          if verify_behavior_receipt "${IOS_EXPECTED_RECEIPT_PATH}" "${RECEIPT_CANDIDATE}"; then
            BEHAVIOR_RECEIPT_VERIFIED=true
          fi

          XCUITEST_COUNTS_VALID=false
          if [ "${EXECUTED_TEST_COUNT}" -ge 1 ] && [ "${FAILED_TEST_COUNT}" -eq 0 ] && [ "${SKIPPED_TEST_COUNT}" -eq 0 ] && [ "${XCRESULT_PRESENT}" = true ]; then
            XCUITEST_COUNTS_VALID=true
          fi

          if [ "${BEHAVIOR_RECEIPT_VERIFIED}" = true ] && [ "${XCUITEST_COUNTS_VALID}" = true ]; then
            BEHAVIOR_PASSED=true
            STATUS="verified"
            FIRST_MISSING=""
            UNVERIFIED_REASON=""
          elif [ "${XCRESULT_PRESENT}" != true ]; then
            FIRST_MISSING="ios_xcresult_missing"
            UNVERIFIED_REASON="XCUITest .xcresult bundle is missing (${IOS_XCRESULT_PATH})."
          elif [ "${EXECUTED_TEST_COUNT}" -lt 1 ]; then
            FIRST_MISSING="ios_xcuitest_zero_tests"
            UNVERIFIED_REASON="XCUITest executed 0 tests (executedTestCount=${EXECUTED_TEST_COUNT})."
          elif [ "${FAILED_TEST_COUNT}" -gt 0 ]; then
            FIRST_MISSING="ios_xcuitest_failed"
            UNVERIFIED_REASON="XCUITest reported ${FAILED_TEST_COUNT} failure(s)${FIRST_ERROR_TEXT:+: ${FIRST_ERROR_TEXT}}."
          elif [ "${SKIPPED_TEST_COUNT}" -gt 0 ]; then
            FIRST_MISSING="ios_xcuitest_skipped"
            UNVERIFIED_REASON="XCUITest reported ${SKIPPED_TEST_COUNT} skipped test(s); skipped tests are not allowed."
          elif [ -n "${RECEIPT_CANDIDATE}" ] && [ -f "${RECEIPT_CANDIDATE}" ]; then
            FIRST_MISSING="ios_behavior_receipt_invalid"
            UNVERIFIED_REASON="App built, installed, and launched on iOS Simulator, but behavior receipt failed strict validation via mobile-behavior-receipt.ts validate."
          fi
        fi
      fi
    fi
  else
    FIRST_MISSING="cargo_check_ios_sim_failed"
    UNVERIFIED_REASON="cargo check --target aarch64-apple-ios-sim failed."
  fi
fi

if command -v python3 >/dev/null 2>&1; then
  HOST_OS="${HOST_OS}" \
  IS_DARWIN="${IS_DARWIN}" \
  XCODE_AVAILABLE="${XCODE_AVAILABLE}" \
  XCODE_VERSION="${XCODE_VERSION}" \
  RUST_IOS_SIM_TARGET="${RUST_IOS_SIM_TARGET}" \
  AVAILABLE_SIMULATOR="${AVAILABLE_SIMULATOR}" \
  SIMULATOR_DEVICE="${SIMULATOR_DEVICE}" \
  SIMULATOR_OS_VERSION="${SIMULATOR_OS_VERSION}" \
  SIMULATOR_BOOTED="${SIMULATOR_BOOTED}" \
  APP_INSTALLED="${APP_INSTALLED}" \
  APP_LAUNCHED="${APP_LAUNCHED}" \
  BEHAVIOR_RECEIPT_VERIFIED="${BEHAVIOR_RECEIPT_VERIFIED}" \
  EXECUTED_TEST_COUNT="${EXECUTED_TEST_COUNT}" \
  PASSED_TEST_COUNT="${PASSED_TEST_COUNT}" \
  FAILED_TEST_COUNT="${FAILED_TEST_COUNT}" \
  SKIPPED_TEST_COUNT="${SKIPPED_TEST_COUNT}" \
  XCRESULT_PRESENT="${XCRESULT_PRESENT}" \
  LAST_SUCCEEDED_ACTION="${LAST_SUCCEEDED_ACTION}" \
  FIRST_FAILED_ACTION="${FIRST_FAILED_ACTION}" \
  FIRST_ERROR_TEXT="${FIRST_ERROR_TEXT}" \
  STATUS="${STATUS}" \
  IMPLEMENTED="${IMPLEMENTED}" \
  COMPILED="${COMPILED}" \
  EXECUTED="${EXECUTED}" \
  BEHAVIOR_PASSED="${BEHAVIOR_PASSED}" \
  FIRST_MISSING="${FIRST_MISSING}" \
  UNVERIFIED_REASON="${UNVERIFIED_REASON}" \
  RERUN_COMMAND="${RERUN_COMMAND}" \
  python3 - <<'PY'
import json, os

def b(name: str) -> bool:
    return os.environ.get(name, "false").lower() == "true"

def i(name: str) -> int:
    try:
        return int(os.environ.get(name, "0"))
    except ValueError:
        return 0

payload = {
    "host": "tauri-ios",
    "status": os.environ["STATUS"],
    "implemented": b("IMPLEMENTED"),
    "compiled": b("COMPILED"),
    "executed": b("EXECUTED"),
    "behaviorPassed": b("BEHAVIOR_PASSED"),
    "probes": {
        "hostOs": os.environ["HOST_OS"],
        "isDarwin": b("IS_DARWIN"),
        "xcodeAvailable": b("XCODE_AVAILABLE"),
        "xcodeVersion": os.environ["XCODE_VERSION"] or None,
        "rustIosSimTarget": b("RUST_IOS_SIM_TARGET"),
        "availableSimulator": b("AVAILABLE_SIMULATOR"),
        "simulatorDevice": os.environ["SIMULATOR_DEVICE"] or None,
        "simulatorOsVersion": os.environ["SIMULATOR_OS_VERSION"] or None,
        "simulatorBooted": b("SIMULATOR_BOOTED"),
        "appInstalled": b("APP_INSTALLED"),
        "appLaunched": b("APP_LAUNCHED"),
        "behaviorReceiptVerified": b("BEHAVIOR_RECEIPT_VERIFIED"),
        "executedTestCount": i("EXECUTED_TEST_COUNT"),
        "passedTestCount": i("PASSED_TEST_COUNT"),
        "failedTestCount": i("FAILED_TEST_COUNT"),
        "skippedTestCount": i("SKIPPED_TEST_COUNT"),
        "xcresultPresent": b("XCRESULT_PRESENT"),
        "lastSucceededAction": os.environ["LAST_SUCCEEDED_ACTION"] or None,
        "firstFailedAction": os.environ["FIRST_FAILED_ACTION"] or None,
        "firstErrorText": os.environ["FIRST_ERROR_TEXT"] or None,
    },
    "firstMissing": os.environ["FIRST_MISSING"] or None,
    "unverifiedReason": os.environ["UNVERIFIED_REASON"] or None,
    "signingRequired": False,
    "paidAccountRequired": False,
    "rerunCommand": os.environ["RERUN_COMMAND"],
}
print(json.dumps(payload, ensure_ascii=False, indent=2))
PY
else
  printf '{"host":"tauri-ios","status":"%s","implemented":%s,"compiled":%s,"executed":%s,"behaviorPassed":%s,"probes":{"hostOs":"%s","isDarwin":%s,"xcodeAvailable":%s,"rustIosSimTarget":%s,"availableSimulator":%s,"simulatorOsVersion":"%s","simulatorBooted":%s,"appInstalled":%s,"appLaunched":%s,"behaviorReceiptVerified":%s,"executedTestCount":%s,"passedTestCount":%s,"failedTestCount":%s,"skippedTestCount":%s,"xcresultPresent":%s},"firstMissing":"%s","unverifiedReason":"%s","signingRequired":false,"paidAccountRequired":false,"rerunCommand":"%s"}\n' \
    "${STATUS}" "${IMPLEMENTED}" "${COMPILED}" "${EXECUTED}" "${BEHAVIOR_PASSED}" \
    "${HOST_OS}" "${IS_DARWIN}" "${XCODE_AVAILABLE}" "${RUST_IOS_SIM_TARGET}" "${AVAILABLE_SIMULATOR}" \
    "${SIMULATOR_OS_VERSION}" "${SIMULATOR_BOOTED}" "${APP_INSTALLED}" "${APP_LAUNCHED}" "${BEHAVIOR_RECEIPT_VERIFIED}" \
    "${EXECUTED_TEST_COUNT}" "${PASSED_TEST_COUNT}" "${FAILED_TEST_COUNT}" "${SKIPPED_TEST_COUNT}" "${XCRESULT_PRESENT}" \
    "${FIRST_MISSING}" "${UNVERIFIED_REASON}" "${RERUN_COMMAND}"
fi
