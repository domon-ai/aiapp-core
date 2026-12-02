#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/../../../../../../.." && pwd)"
TAURI_DIR="${REPO_ROOT}/hosts/tauri"
APPLE_GEN_DIR="${TAURI_DIR}/src-tauri/gen/apple"

REPORT_DIR="${IOS_REPORT_DIR:-${REPO_ROOT}/ios-simulator-report}"
EXPECTED_JSON_PATH="${IOS_EXPECTED_RECEIPT_PATH:-${REPORT_DIR}/ios-expected.json}"
BEHAVIOR_RECEIPT_PATH="${IOS_BEHAVIOR_RECEIPT_PATH:-${REPORT_DIR}/ios-behavior-receipt.json}"
UITEST_LOG_PATH="${IOS_UITEST_LOG_PATH:-${REPORT_DIR}/ios-uitest.log}"
XCRESULT_PATH="${IOS_XCRESULT_PATH:-${REPORT_DIR}/ios-uitest.xcresult}"
SIM_RUNTIME_LOG_PATH="${IOS_SIM_RUNTIME_LOG_PATH:-${REPORT_DIR}/ios-sim-runtime.log}"
SUMMARY_JSON_PATH="${IOS_E2E_SUMMARY_PATH:-${REPORT_DIR}/ios-e2e-summary.json}"

BUNDLE_ID="${IOS_BUNDLE_ID:-com.aiapp.core.desktop}"
TEST_HOST_BUNDLE_ID="${IOS_TEST_HOST_BUNDLE_ID:-com.aiapp.core.desktop.uitest-host}"
IOS_STAGE1_MANIFEST_PATH="${IOS_STAGE1_MANIFEST_PATH:-}"

RUNNER_DIR="${SCRIPT_DIR}/runner"
RUNNER_PROJECT="${RUNNER_DIR}/ScopedFileBehaviorUITestsRunner.xcodeproj"
RUNNER_SCHEME="ScopedFileBehaviorUITests"
export IOS_RUNNER_BUILD_LOG="${IOS_RUNNER_BUILD_LOG:-${REPORT_DIR}/ios-runner-build.log}"
export IOS_RUNNER_DERIVED_DATA="${IOS_RUNNER_DERIVED_DATA:-${RUNNER_DIR}/DerivedData}"
export IOS_BUNDLE_ID="${BUNDLE_ID}"

BUILD_APP=false
while [ "$#" -gt 0 ]; do
  case "$1" in
    --build-app)
      BUILD_APP=true
      shift
      ;;
    -h|--help)
      cat <<'EOF'
Usage: run-ios-picker-e2e.sh [--build-app]

Options:
  --build-app   Force running tauri ios init/build and reinstalling com.aiapp.core.desktop
                even if it is already installed on the target iOS Simulator.
EOF
      exit 0
      ;;
    *)
      echo "Error: Unknown argument: $1" >&2
      exit 1
      ;;
  esac
done

mkdir -p \
  "${REPORT_DIR}" \
  "$(dirname "${EXPECTED_JSON_PATH}")" \
  "$(dirname "${BEHAVIOR_RECEIPT_PATH}")" \
  "$(dirname "${UITEST_LOG_PATH}")" \
  "$(dirname "${SIM_RUNTIME_LOG_PATH}")" \
  "$(dirname "${SUMMARY_JSON_PATH}")" \
  "$(dirname "${IOS_RUNNER_BUILD_LOG}")"

TMP_FIXTURE_DIR="$(mktemp -d)"

LAST_SUCCEEDED_ACTION=""
CURRENT_ACTION="preflight"
FIRST_FAILED_ACTION=""
FIRST_ERROR_TEXT=""
EXECUTED_TEST_COUNT=0
PASSED_TEST_COUNT=0
FAILED_TEST_COUNT=0
SKIPPED_TEST_COUNT=0
STAGING_MODE=""
STAGING_FOLDER=""
SIMULATOR_UDID="${SIMULATOR_UDID:-}"
SIMULATOR_OS_VERSION="unknown"

die() {
  local msg="$1"
  if [ -z "${FIRST_FAILED_ACTION}" ]; then
    FIRST_FAILED_ACTION="${CURRENT_ACTION}"
  fi
  if [ -z "${FIRST_ERROR_TEXT}" ]; then
    FIRST_ERROR_TEXT="${msg}"
  fi
  echo "Error: ${msg}" >&2
  exit 1
}

on_err() {
  local exit_code=$?
  local line_no=$1
  if [ -z "${FIRST_FAILED_ACTION}" ]; then
    FIRST_FAILED_ACTION="${CURRENT_ACTION}"
  fi
  if [ -z "${FIRST_ERROR_TEXT}" ]; then
    FIRST_ERROR_TEXT="Command failed at line ${line_no} during ${CURRENT_ACTION} (exit=${exit_code})"
  fi
}

write_summary_json() {
  local xcresult_present="false"
  if [ -e "${XCRESULT_PATH}" ]; then
    xcresult_present="true"
  fi
  python3 - "${SUMMARY_JSON_PATH}" \
    "${LAST_SUCCEEDED_ACTION}" \
    "${FIRST_FAILED_ACTION}" \
    "${FIRST_ERROR_TEXT}" \
    "${EXECUTED_TEST_COUNT}" \
    "${PASSED_TEST_COUNT}" \
    "${FAILED_TEST_COUNT}" \
    "${SKIPPED_TEST_COUNT}" \
    "${xcresult_present}" \
    "${STAGING_MODE}" \
    "${BUNDLE_ID}" <<'PY' || true
import json, sys

(
    out_path,
    last_ok,
    first_fail,
    first_err,
    executed,
    passed,
    failed,
    skipped,
    xcresult_present,
    staging_mode,
    target_bundle_id,
) = sys.argv[1:12]

def to_int(val):
    try:
        return int(val)
    except Exception:
        return 0

summary = {
    "lastSucceededAction": last_ok or None,
    "firstFailedAction": first_fail or None,
    "firstErrorText": first_err or None,
    "executedTestCount": to_int(executed),
    "passedTestCount": to_int(passed),
    "failedTestCount": to_int(failed),
    "skippedTestCount": to_int(skipped),
    "xcresultPresent": xcresult_present == "true",
    "stagingMode": staging_mode or None,
    "targetBundleId": target_bundle_id,
}

with open(out_path, "w", encoding="utf-8") as f:
    json.dump(summary, f, indent=2)
    f.write("\n")
PY
}

cleanup() {
  write_summary_json
  rm -rf "${TMP_FIXTURE_DIR}"
}

trap 'on_err $LINENO' ERR
trap cleanup EXIT

# 0. Preflight checks
if [ "$(uname -s)" != "Darwin" ]; then
  die "run-ios-picker-e2e.sh requires macOS (Darwin) with Xcode and iOS Simulator."
fi

for cmd in xcodebuild xcrun python3 pnpm; do
  if ! command -v "${cmd}" >/dev/null 2>&1; then
    die "Required tool '${cmd}' is not available."
  fi
done

# Resolve and boot Simulator UDID
if [ -z "${SIMULATOR_UDID}" ]; then
  SIM_LINE="$(xcrun simctl list devices available | grep -E 'iPhone.*\((Booted|Shutdown)\)' | head -n 1 || true)"
  SIMULATOR_UDID="$(printf '%s' "${SIM_LINE}" | sed -nE 's/.*\(([0-9A-Fa-f-]{36})\)[[:space:]]+\((Booted|Shutdown)\).*/\1/p')"
fi
if [ -z "${SIMULATOR_UDID}" ]; then
  die "No available iPhone Simulator UDID found."
fi
export SIMULATOR_UDID

SIMULATOR_OS_VERSION="$(python3 - "${SIMULATOR_UDID}" <<'PY'
import json, subprocess, sys

udid = sys.argv[1]
try:
    raw = subprocess.check_output(["xcrun", "simctl", "list", "devices", "-j"], text=True)
    data = json.loads(raw)
    for runtime, devices in data.get("devices", {}).items():
        for dev in devices:
            if dev.get("udid") == udid:
                print(runtime.replace("com.apple.CoreSimulator.SimRuntime.", ""))
                sys.exit(0)
except Exception:
    pass
print("unknown")
PY
)"

xcrun simctl boot "${SIMULATOR_UDID}" >/dev/null 2>&1 || true
xcrun simctl bootstatus "${SIMULATOR_UDID}" -b
LAST_SUCCEEDED_ACTION="simulator_booted"

# 1. Stage-1 CI mode vs standalone clean-checkout execution
# NOTE: Never mutate hosts/tauri/src-tauri/gen/apple/**/Info.plist or project.yml.
CURRENT_ACTION="prepare_target_app"
if [ -n "${IOS_STAGE1_MANIFEST_PATH}" ] && [ ! -f "${IOS_STAGE1_MANIFEST_PATH}" ]; then
  die "IOS_STAGE1_MANIFEST_PATH was set to '${IOS_STAGE1_MANIFEST_PATH}' but the file does not exist."
fi

INSTALLED_APP_CONTAINER="$(xcrun simctl get_app_container "${SIMULATOR_UDID}" "${BUNDLE_ID}" app 2>/dev/null || true)"
if [ "${BUILD_APP}" = "true" ] || [ -z "${INSTALLED_APP_CONTAINER}" ]; then
  echo "Building and installing ${BUNDLE_ID} on Simulator ${SIMULATOR_UDID}..."
  (cd "${TAURI_DIR}" && pnpm dlx @tauri-apps/cli@2 ios init --ci)
  (cd "${TAURI_DIR}" && pnpm dlx @tauri-apps/cli@2 ios build --debug --target aarch64-sim --ci)

  BUILT_APP_PATH="$(find "${APPLE_GEN_DIR}" -type d -name '*.app' 2>/dev/null | head -n 1 || true)"
  if [ -z "${BUILT_APP_PATH}" ]; then
    APPLE_WORKSPACE="$(find "${APPLE_GEN_DIR}" -maxdepth 2 -name '*.xcworkspace' 2>/dev/null | head -n 1 || true)"
    if [ -n "${APPLE_WORKSPACE}" ]; then
      IOS_SCHEME="$(xcodebuild -workspace "${APPLE_WORKSPACE}" -list -json | python3 -c "import json,sys; d=json.load(sys.stdin); schemes=d.get('workspace',{}).get('schemes',[]); ios=[s for s in schemes if 'iOS' in s]; print(ios[0] if ios else (schemes[0] if schemes else 'tauri-desktop_iOS'))")"
      BUILD_SETTINGS="$(xcodebuild -workspace "${APPLE_WORKSPACE}" -scheme "${IOS_SCHEME}" -sdk iphonesimulator -destination "id=${SIMULATOR_UDID}" -showBuildSettings 2>/dev/null)"
      BUILT_PRODUCTS_DIR="$(printf '%s\n' "${BUILD_SETTINGS}" | awk -F ' = ' '/BUILT_PRODUCTS_DIR =/{print $2; exit}' | tr -d '\r')"
      FULL_PRODUCT_NAME="$(printf '%s\n' "${BUILD_SETTINGS}" | awk -F ' = ' '/FULL_PRODUCT_NAME =/{print $2; exit}' | tr -d '\r')"
      BUILT_APP_PATH="${BUILT_PRODUCTS_DIR}/${FULL_PRODUCT_NAME}"
    fi
  fi
  if [ -z "${BUILT_APP_PATH}" ] || [ ! -d "${BUILT_APP_PATH}" ]; then
    die "Built .app bundle not found under ${APPLE_GEN_DIR}."
  fi

  xcrun simctl install "${SIMULATOR_UDID}" "${BUILT_APP_PATH}"
  INSTALLED_APP_CONTAINER="$(xcrun simctl get_app_container "${SIMULATOR_UDID}" "${BUNDLE_ID}" app 2>/dev/null || true)"
fi

if [ -z "${INSTALLED_APP_CONTAINER}" ]; then
  die "${BUNDLE_ID} is not installed on Simulator ${SIMULATOR_UDID}."
fi
LAST_SUCCEEDED_ACTION="prepare_target_app"

# 2. Generate per-run random multi-byte UTF-8 test file + ios-expected.json
CURRENT_ACTION="generate_expected_fixture"
RAW_FIXTURE_FILE="${TMP_FIXTURE_DIR}/fixture.txt"
pnpm --dir "${REPO_ROOT}" exec tsx "${REPO_ROOT}/hosts/tauri/scripts/mobile-behavior-receipt.ts" generate \
  --platform ios \
  --out-file "${RAW_FIXTURE_FILE}" \
  --out-expected "${EXPECTED_JSON_PATH}"

read -r FILE_NAME RUN_NONCE EXPECTED_BYTES EXPECTED_SHA256_PREFIX16 EXPECTED_SHA256_FULL < <(python3 - "${EXPECTED_JSON_PATH}" <<'PY'
import json, sys
with open(sys.argv[1], "r", encoding="utf-8") as f:
    d = json.load(f)
print(
    d["fileName"],
    d["runNonce"],
    d["expectedUtf8Bytes"],
    d["expectedSha256Prefix16"],
    d["expectedSha256Full"],
)
PY
)

STAGED_FIXTURE_FILE="${TMP_FIXTURE_DIR}/${FILE_NAME}"
cp "${RAW_FIXTURE_FILE}" "${STAGED_FIXTURE_FILE}"
LAST_SUCCEEDED_ACTION="generate_expected_fixture"

# 3. Build and verify standalone XCUITest runner
CURRENT_ACTION="build_runner"
bash "${SCRIPT_DIR}/runner/build-and-verify-runner.sh"
LAST_SUCCEEDED_ACTION="build_runner"

# 4. Stage test file in a Files-visible directory strictly OUTSIDE com.aiapp.core.desktop's data container
CURRENT_ACTION="stage_fixture_outside_app"
TARGET_APP_DATA_CONTAINER="$(xcrun simctl get_app_container "${SIMULATOR_UDID}" "${BUNDLE_ID}" data)"
if [ -z "${TARGET_APP_DATA_CONTAINER}" ]; then
  die "Could not resolve data container for ${BUNDLE_ID} on Simulator ${SIMULATOR_UDID}."
fi

probe_file_provider_storage() {
  local app_group_root="${HOME}/Library/Developer/CoreSimulator/Devices/${SIMULATOR_UDID}/data/Containers/Shared/AppGroup"
  if [ ! -d "${app_group_root}" ]; then
    return 0
  fi
  find "${app_group_root}" -maxdepth 2 -type d -name "File Provider Storage" 2>/dev/null | head -n 1 || true
}

FILE_PROVIDER_STORAGE_DIR="$(probe_file_provider_storage)"
if [ -z "${FILE_PROVIDER_STORAGE_DIR}" ]; then
  xcrun simctl launch "${SIMULATOR_UDID}" com.apple.DocumentsApp >/dev/null 2>&1 || true
  sleep 2
  xcrun simctl terminate "${SIMULATOR_UDID}" com.apple.DocumentsApp >/dev/null 2>&1 || true
  FILE_PROVIDER_STORAGE_DIR="$(probe_file_provider_storage)"
fi

if [ -n "${FILE_PROVIDER_STORAGE_DIR}" ] && [ -d "${FILE_PROVIDER_STORAGE_DIR}" ]; then
  STAGING_MODE="local_file_provider_storage"
  STAGING_FOLDER="On My iPhone"
  STAGED_FILE_PATH="${FILE_PROVIDER_STORAGE_DIR}/${FILE_NAME}"
  cp "${STAGED_FIXTURE_FILE}" "${STAGED_FILE_PATH}"
else
  TEST_HOST_DATA_CONTAINER="$(xcrun simctl get_app_container "${SIMULATOR_UDID}" "${TEST_HOST_BUNDLE_ID}" data 2>/dev/null || true)"
  if [ -z "${TEST_HOST_DATA_CONTAINER}" ]; then
    die "Neither File Provider Storage nor ${TEST_HOST_BUNDLE_ID} data container was found for staging."
  fi
  STAGING_MODE="external_test_host_documents"
  STAGING_FOLDER="AIAppTestFixtures"
  mkdir -p "${TEST_HOST_DATA_CONTAINER}/Documents"
  STAGED_FILE_PATH="${TEST_HOST_DATA_CONTAINER}/Documents/${FILE_NAME}"
  cp "${STAGED_FIXTURE_FILE}" "${STAGED_FILE_PATH}"
fi

python3 - "${STAGED_FILE_PATH}" "${TARGET_APP_DATA_CONTAINER}" <<'PY'
import os, sys

staged = os.path.realpath(sys.argv[1])
target_data = os.path.realpath(sys.argv[2])

if not os.path.isfile(staged):
    print(f"Staged file missing at {staged}", file=sys.stderr)
    sys.exit(1)

if staged == target_data or staged.startswith(target_data + os.sep):
    print(
        f"Security violation: staged file {staged} is inside target app data container {target_data}",
        file=sys.stderr,
    )
    sys.exit(1)
PY
LAST_SUCCEEDED_ACTION="stage_fixture_outside_app"

# 5. Run real XCUITest driving WebView + UIDocumentPickerViewController
CURRENT_ACTION="run_xcuitest"
rm -rf "${XCRESULT_PATH}"
if [ ! -d "${RUNNER_PROJECT}" ]; then
  die "Standalone runner project not found at ${RUNNER_PROJECT}"
fi

set +e
TEST_RUNNER_AIAPP_TEST_FILENAME="${FILE_NAME}" \
TEST_RUNNER_AIAPP_RUN_NONCE="${RUN_NONCE}" \
TEST_RUNNER_AIAPP_EXPECTED_BYTES="${EXPECTED_BYTES}" \
TEST_RUNNER_AIAPP_EXPECTED_SHA256_PREFIX16="${EXPECTED_SHA256_PREFIX16}" \
TEST_RUNNER_AIAPP_EXPECTED_SHA256_FULL="${EXPECTED_SHA256_FULL}" \
TEST_RUNNER_AIAPP_TARGET_BUNDLE_ID="${BUNDLE_ID}" \
TEST_RUNNER_AIAPP_STAGING_MODE="${STAGING_MODE}" \
TEST_RUNNER_AIAPP_STAGING_FOLDER="${STAGING_FOLDER}" \
xcodebuild test-without-building \
  -project "${RUNNER_PROJECT}" \
  -scheme "${RUNNER_SCHEME}" \
  -sdk iphonesimulator \
  -destination "id=${SIMULATOR_UDID}" \
  -derivedDataPath "${IOS_RUNNER_DERIVED_DATA}" \
  -resultBundlePath "${XCRESULT_PATH}" \
  CODE_SIGNING_ALLOWED=NO \
  CODE_SIGNING_REQUIRED=NO \
  2>&1 | tee "${UITEST_LOG_PATH}"
XCODE_TEST_EXIT=${PIPESTATUS[0]}
set -e

if [ "${XCODE_TEST_EXIT}" -eq 0 ]; then
  LAST_SUCCEEDED_ACTION="run_xcuitest"
else
  DIAG_LINE="$(grep -F '[AIAPP_IOS_DIAG] ' "${UITEST_LOG_PATH}" | tail -n 1 || true)"
  DIAG_FAILED_ACTION="$(printf '%s\n' "${DIAG_LINE}" | sed -nE 's/.*firstFailedAction=([^[:space:]]+).*/\1/p')"
  if [ -n "${DIAG_FAILED_ACTION}" ] && [ "${DIAG_FAILED_ACTION}" != "none" ] && [ "${DIAG_FAILED_ACTION}" != "null" ]; then
    FIRST_FAILED_ACTION="${DIAG_FAILED_ACTION}"
  else
    FIRST_FAILED_ACTION="run_xcuitest"
  fi
  FIRST_ERROR_TEXT="xcodebuild test-without-building exited with ${XCODE_TEST_EXIT}${DIAG_LINE:+ (${DIAG_LINE})}"
fi

# 6. Collect Simulator logs
xcrun simctl spawn "${SIMULATOR_UDID}" log show --style compact --last 5m \
  --predicate 'process == "aiapp-core-tauri-desktop" OR eventMessage CONTAINS "[aiapp-status]" OR eventMessage CONTAINS "[aiapp-bridge:ios]"' \
  > "${SIM_RUNTIME_LOG_PATH}" 2>&1 || true

# 7. Parse ios-uitest.xcresult (with fallback regex on ios-uitest.log)
read -r EXECUTED_TEST_COUNT PASSED_TEST_COUNT FAILED_TEST_COUNT SKIPPED_TEST_COUNT < <(python3 - "${XCRESULT_PATH}" "${UITEST_LOG_PATH}" <<'PY'
import json, os, re, subprocess, sys

xcresult_path, log_path = sys.argv[1], sys.argv[2]
executed = passed = failed = skipped = None

if os.path.exists(xcresult_path):
    try:
        raw = subprocess.check_output(
            ["xcrun", "xcresulttool", "get", "test-results", "summary", "--path", xcresult_path],
            text=True,
            stderr=subprocess.DEVNULL,
        )
        data = json.loads(raw)
        if isinstance(data, dict):
            if "totalTestCount" in data:
                executed = int(data.get("totalTestCount") or 0)
                passed = int(data.get("passedTests") or 0)
                failed = int(data.get("failedTests") or 0)
                skipped = int(data.get("skippedTests") or 0)
            elif "metrics" in data and isinstance(data["metrics"], dict):
                m = data["metrics"]
                executed = int(m.get("testsCount") or 0)
                failed = int(m.get("testsFailedCount") or 0)
                skipped = int(m.get("testsSkippedCount") or 0)
                passed = max(0, executed - failed - skipped)
    except Exception:
        pass

if executed is None and os.path.isfile(log_path):
    with open(log_path, "r", encoding="utf-8", errors="replace") as f:
        text = f.read()
    matches = re.findall(
        r"Executed\s+(\d+)\s+tests?,\s+with\s+(\d+)\s+failures?(?:\s+\((\d+)\s+skipped\))?",
        text,
    )
    if matches:
        last = matches[-1]
        executed = int(last[0])
        failed = int(last[1])
        skipped = int(last[2] or 0)
        passed = max(0, executed - failed - skipped)

if executed is None:
    executed = passed = failed = skipped = 0

print(executed, passed, failed, skipped)
PY
)

# 8. Extract [AIAPP_IOS_BEHAVIOR_RECEIPT] and enrich receipt
CURRENT_ACTION="extract_and_enrich_receipt"
RECEIPT_LINE="$(grep -F '[AIAPP_IOS_BEHAVIOR_RECEIPT] ' "${UITEST_LOG_PATH}" | tail -n 1 || true)"
if [ -z "${RECEIPT_LINE}" ]; then
  DIAG_LINE="$(grep -F '[AIAPP_IOS_DIAG] ' "${UITEST_LOG_PATH}" | tail -n 1 || true)"
  die "[AIAPP_IOS_BEHAVIOR_RECEIPT] not found in ${UITEST_LOG_PATH} (xcodebuild exit=${XCODE_TEST_EXIT}, simulatorOsVersion=${SIMULATOR_OS_VERSION}). ${DIAG_LINE}"
fi

RECEIPT_JSON="${RECEIPT_LINE#*\[AIAPP_IOS_BEHAVIOR_RECEIPT\] }"

python3 - \
  "${RECEIPT_JSON}" \
  "${BEHAVIOR_RECEIPT_PATH}" \
  "${SIM_RUNTIME_LOG_PATH}" \
  "${EXECUTED_TEST_COUNT}" \
  "${PASSED_TEST_COUNT}" \
  "${FAILED_TEST_COUNT}" \
  "${SKIPPED_TEST_COUNT}" \
  "${XCODE_TEST_EXIT}" \
  "${STAGING_MODE}" \
  "${STAGING_FOLDER}" <<'PY'
import json, os, re, sys

(
    receipt_raw,
    out_path,
    sim_log_path,
    executed,
    passed,
    failed,
    skipped,
    xcode_exit,
    staging_mode,
    staging_folder,
) = sys.argv[1:11]

receipt = json.loads(receipt_raw)

receipt["xcuitest"] = {
    "executedTestCount": int(executed),
    "passedTestCount": int(passed),
    "failedTestCount": int(failed),
    "skippedTestCount": int(skipped),
    "xcodeTestExit": int(xcode_exit),
}
receipt["staging"] = {
    "mode": staging_mode,
    "folder": staging_folder,
    "outsideTargetAppContainer": True,
}

bridge_obs = {}
if os.path.isfile(sim_log_path):
    with open(sim_log_path, "r", encoding="utf-8", errors="replace") as f:
        sim_log = f.read()
    m_sel = re.findall(r"\[aiapp-bridge:ios\]\s+select_minted\s+fp=([0-9a-fA-F]+)", sim_log)
    if m_sel:
        bridge_obs["selectMintedFp"] = m_sel[-1]
    m_rok = re.findall(r"\[aiapp-bridge:ios\]\s+read_ok\s+fp=([0-9a-fA-F]+)\s+bytes=(\d+)", sim_log)
    if m_rok:
        bridge_obs["readOkFp"] = m_rok[-1][0]
        bridge_obs["readOkBytes"] = int(m_rok[-1][1])
    m_rel = re.findall(r"\[aiapp-bridge:ios\]\s+release_ok\s+fp=([0-9a-fA-F]+)", sim_log)
    if m_rel:
        bridge_obs["releaseOkFp"] = m_rel[-1]
    m_rden = re.findall(r"\[aiapp-bridge:ios\]\s+read_denied\s+fp=([0-9a-fA-F]+)\s+code=([^\s]+)", sim_log)
    if m_rden:
        bridge_obs["rereadDeniedFp"] = m_rden[-1][0]
        bridge_obs["rereadDeniedCode"] = m_rden[-1][1]

if bridge_obs:
    receipt["bridgeObservation"] = bridge_obs

with open(out_path, "w", encoding="utf-8") as f:
    json.dump(receipt, f, indent=2)
    f.write("\n")
PY
LAST_SUCCEEDED_ACTION="extract_and_enrich_receipt"

# 9. Strictly validate observed receipt and enforce XCUITest execution gates
CURRENT_ACTION="validate_behavior_receipt"
pnpm --dir "${REPO_ROOT}" exec tsx "${REPO_ROOT}/hosts/tauri/scripts/mobile-behavior-receipt.ts" validate \
  --expected "${EXPECTED_JSON_PATH}" \
  --receipt "${BEHAVIOR_RECEIPT_PATH}"

if [ "${XCODE_TEST_EXIT}" -ne 0 ]; then
  die "xcodebuild test-without-building exited with ${XCODE_TEST_EXIT}."
fi
if [ "${EXECUTED_TEST_COUNT}" -lt 1 ]; then
  die "No XCUITest cases executed (executedTestCount=${EXECUTED_TEST_COUNT})."
fi
if [ "${FAILED_TEST_COUNT}" -gt 0 ]; then
  die "XCUITest reported ${FAILED_TEST_COUNT} failed test(s)."
fi
if [ "${SKIPPED_TEST_COUNT}" -gt 0 ]; then
  die "XCUITest reported ${SKIPPED_TEST_COUNT} skipped test(s)."
fi

LAST_SUCCEEDED_ACTION="validate_behavior_receipt"
FIRST_FAILED_ACTION=""
FIRST_ERROR_TEXT=""

echo "iOS XCUITest picker E2E succeeded (simulatorOsVersion=${SIMULATOR_OS_VERSION}, executed=${EXECUTED_TEST_COUNT}, passed=${PASSED_TEST_COUNT}, stagingMode=${STAGING_MODE}, receipt=${BEHAVIOR_RECEIPT_PATH})."
