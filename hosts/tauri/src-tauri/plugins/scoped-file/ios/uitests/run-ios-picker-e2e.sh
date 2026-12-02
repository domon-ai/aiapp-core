#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/../../../../../../.." && pwd)"
APPLE_GEN_DIR="${REPO_ROOT}/hosts/tauri/src-tauri/gen/apple"
REPORT_DIR="${IOS_REPORT_DIR:-${REPO_ROOT}/ios-simulator-report}"
EXPECTED_JSON_PATH="${IOS_EXPECTED_RECEIPT_PATH:-${REPORT_DIR}/ios-expected.json}"
BEHAVIOR_RECEIPT_PATH="${IOS_BEHAVIOR_RECEIPT_PATH:-${REPORT_DIR}/ios-behavior-receipt.json}"
UITEST_LOG_PATH="${IOS_UITEST_LOG_PATH:-${REPORT_DIR}/ios-uitest.log}"
BUNDLE_ID="${IOS_BUNDLE_ID:-com.aiapp.core.desktop}"
UITEST_SWIFT_PATH="${SCRIPT_DIR}/ScopedFileBehaviorUITests.swift"

mkdir -p "${REPORT_DIR}" "$(dirname "${EXPECTED_JSON_PATH}")" "$(dirname "${BEHAVIOR_RECEIPT_PATH}")" "$(dirname "${UITEST_LOG_PATH}")"

TMP_FIXTURE_DIR="$(mktemp -d)"
cleanup() {
  rm -rf "${TMP_FIXTURE_DIR}"
}
trap cleanup EXIT

if [ "$(uname -s)" != "Darwin" ]; then
  echo "Error: run-ios-picker-e2e.sh requires macOS (Darwin) with Xcode and iOS Simulator." >&2
  exit 1
fi

if ! command -v xcodebuild >/dev/null 2>&1 || ! command -v xcrun >/dev/null 2>&1; then
  echo "Error: xcodebuild or xcrun is not available." >&2
  exit 1
fi

if [ ! -d "${APPLE_GEN_DIR}" ]; then
  echo "Error: ${APPLE_GEN_DIR} does not exist. Run 'tauri ios init --ci' first." >&2
  exit 1
fi

# Resolve Simulator UDID
SIMULATOR_UDID="${SIMULATOR_UDID:-}"
if [ -z "${SIMULATOR_UDID}" ]; then
  SIM_LINE="$(xcrun simctl list devices available | grep -E 'iPhone.*\((Booted|Shutdown)\)' | head -n 1 || true)"
  SIMULATOR_UDID="$(printf '%s' "${SIM_LINE}" | sed -nE 's/.*\(([0-9A-Fa-f-]{36})\)[[:space:]]+\((Booted|Shutdown)\).*/\1/p')"
fi
if [ -z "${SIMULATOR_UDID}" ]; then
  echo "Error: No available iPhone Simulator UDID found." >&2
  exit 1
fi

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

# 1. Generate per-run unique multi-byte UTF-8 test file and expected fixture JSON
RAW_FIXTURE_FILE="${TMP_FIXTURE_DIR}/fixture.txt"
pnpm --dir "${REPO_ROOT}" exec tsx "${REPO_ROOT}/hosts/tauri/scripts/mobile-behavior-receipt.ts" generate \
  --platform ios \
  --out-file "${RAW_FIXTURE_FILE}" \
  --out-expected "${EXPECTED_JSON_PATH}"

read -r FILE_NAME RUN_NONCE EXPECTED_BYTES EXPECTED_SHA256 < <(python3 - "${EXPECTED_JSON_PATH}" <<'PY'
import json, sys
with open(sys.argv[1], "r", encoding="utf-8") as f:
    d = json.load(f)
print(d["fileName"], d["runNonce"], d["expectedUtf8Bytes"], d["expectedSha256Prefix16"])
PY
)

STAGED_FIXTURE_FILE="${TMP_FIXTURE_DIR}/${FILE_NAME}"
cp "${RAW_FIXTURE_FILE}" "${STAGED_FIXTURE_FILE}"

# 2. Patch generated Info.plist for iOS Files app visibility
python3 - "${APPLE_GEN_DIR}" <<'PY'
import os, plistlib, sys

apple_dir = sys.argv[1]
patched = 0
for root, dirs, files in os.walk(apple_dir):
    dirs[:] = [d for d in dirs if d not in ("Pods", "DerivedData", "build") and not d.endswith(".xcodeproj") and not d.endswith(".xcworkspace")]
    for name in files:
        if name != "Info.plist":
            continue
        path = os.path.join(root, name)
        if "UITests" in path or "Mac" in path or "macOS" in path:
            continue
        with open(path, "rb") as f:
            plist = plistlib.load(f)
        plist["UIFileSharingEnabled"] = True
        plist["LSSupportsOpeningDocumentsInPlace"] = True
        with open(path, "wb") as f:
            plistlib.dump(plist, f)
        patched += 1
        print(f"Patched Info.plist: {path}")

if patched == 0:
    print("Warning: no iOS Info.plist found to patch under", apple_dir, file=sys.stderr)
PY

# 3. Wire ScopedFileBehaviorUITests into project.yml and regenerate Xcode project
PROJECT_YML="${APPLE_GEN_DIR}/project.yml"
if [ ! -f "${PROJECT_YML}" ]; then
  echo "Error: ${PROJECT_YML} not found; cannot wire ScopedFileBehaviorUITests target." >&2
  exit 1
fi

REL_UITEST_SWIFT="$(python3 -c 'import os, sys; print(os.path.relpath(sys.argv[1], sys.argv[2]))' "${UITEST_SWIFT_PATH}" "${APPLE_GEN_DIR}")"

MAIN_IOS_TARGET="$(python3 - "${PROJECT_YML}" "${REL_UITEST_SWIFT}" <<'PY'
import sys

project_yml_path = sys.argv[1]
rel_swift = sys.argv[2]

try:
    import yaml
    with open(project_yml_path, "r", encoding="utf-8") as f:
        data = yaml.safe_load(f) or {}
    targets = data.setdefault("targets", {})
    main_target = None
    for tname, tcfg in targets.items():
        if isinstance(tcfg, dict) and tcfg.get("platform") == "iOS" and tcfg.get("type") == "application":
            main_target = tname
            break
    if not main_target:
        for tname in targets.keys():
            if "iOS" in str(tname):
                main_target = tname
                break
    if not main_target:
        main_target = next(iter(targets.keys()))

    targets["ScopedFileBehaviorUITests"] = {
        "type": "bundle.ui-testing",
        "platform": "iOS",
        "sources": [{"path": rel_swift}],
        "settings": {
            "base": {
                "PRODUCT_BUNDLE_IDENTIFIER": "com.aiapp.core.desktop.uitests",
                "TEST_TARGET_NAME": main_target,
                "CODE_SIGNING_ALLOWED": "NO",
                "CODE_SIGNING_REQUIRED": "NO",
                "SWIFT_VERSION": "5.0",
            }
        },
        "dependencies": [{"target": main_target}],
    }

    schemes = data.setdefault("schemes", {})
    schemes["ScopedFileBehaviorUITests"] = {
        "build": {
            "targets": {
                main_target: ["run", "testing"],
                "ScopedFileBehaviorUITests": ["testing"],
            }
        },
        "test": {
            "targets": ["ScopedFileBehaviorUITests"],
        },
    }

    with open(project_yml_path, "w", encoding="utf-8") as f:
        yaml.safe_dump(data, f, sort_keys=False)
    print(main_target)
except ImportError:
    with open(project_yml_path, "r", encoding="utf-8") as f:
        text = f.read()
    main_target = "tauri-desktop_iOS"
    for line in text.splitlines():
        stripped = line.strip()
        if stripped.endswith("_iOS:"):
            main_target = stripped[:-1]
            break
    if "ScopedFileBehaviorUITests:" not in text:
        addition = f"""
  ScopedFileBehaviorUITests:
    type: bundle.ui-testing
    platform: iOS
    sources:
      - path: {rel_swift}
    settings:
      base:
        PRODUCT_BUNDLE_IDENTIFIER: com.aiapp.core.desktop.uitests
        TEST_TARGET_NAME: {main_target}
        CODE_SIGNING_ALLOWED: "NO"
        CODE_SIGNING_REQUIRED: "NO"
        SWIFT_VERSION: "5.0"
    dependencies:
      - target: {main_target}
schemes:
  ScopedFileBehaviorUITests:
    build:
      targets:
        {main_target}: [run, testing]
        ScopedFileBehaviorUITests: [testing]
    test:
      targets:
        - ScopedFileBehaviorUITests
"""
        text = text.rstrip() + "\n" + addition
        with open(project_yml_path, "w", encoding="utf-8") as f:
            f.write(text)
    print(main_target)
PY
)"

if command -v xcodegen >/dev/null 2>&1; then
  (cd "${APPLE_GEN_DIR}" && xcodegen generate)
else
  echo "Error: xcodegen is required to regenerate the Xcode project with ScopedFileBehaviorUITests." >&2
  exit 1
fi

APPLE_WORKSPACE="$(find "${APPLE_GEN_DIR}" -maxdepth 2 -name '*.xcworkspace' 2>/dev/null | head -n 1 || true)"
APPLE_PROJECT="$(find "${APPLE_GEN_DIR}" -maxdepth 2 -name '*.xcodeproj' 2>/dev/null | head -n 1 || true)"
if [ -n "${APPLE_WORKSPACE}" ]; then
  XCODE_CONTAINER_ARGS=(-workspace "${APPLE_WORKSPACE}")
elif [ -n "${APPLE_PROJECT}" ]; then
  XCODE_CONTAINER_ARGS=(-project "${APPLE_PROJECT}")
else
  echo "Error: No .xcworkspace or .xcodeproj found under ${APPLE_GEN_DIR}" >&2
  exit 1
fi

# 4. Build app with patched Info.plist and install onto Simulator
xcodebuild "${XCODE_CONTAINER_ARGS[@]}" \
  -scheme "${MAIN_IOS_TARGET}" \
  -sdk iphonesimulator \
  -destination "id=${SIMULATOR_UDID}" \
  CODE_SIGNING_ALLOWED=NO \
  CODE_SIGNING_REQUIRED=NO \
  build > "${REPORT_DIR}/ios-uitest-build.log" 2>&1

BUILD_SETTINGS="$(xcodebuild "${XCODE_CONTAINER_ARGS[@]}" -scheme "${MAIN_IOS_TARGET}" -sdk iphonesimulator -destination "id=${SIMULATOR_UDID}" -showBuildSettings 2>/dev/null)"
BUILT_PRODUCTS_DIR="$(printf '%s\n' "${BUILD_SETTINGS}" | awk -F ' = ' '/BUILT_PRODUCTS_DIR =/{print $2; exit}' | tr -d '\r')"
FULL_PRODUCT_NAME="$(printf '%s\n' "${BUILD_SETTINGS}" | awk -F ' = ' '/FULL_PRODUCT_NAME =/{print $2; exit}' | tr -d '\r')"
APP_PATH="${BUILT_PRODUCTS_DIR}/${FULL_PRODUCT_NAME}"

if [ -z "${APP_PATH}" ] || [ ! -d "${APP_PATH}" ]; then
  echo "Error: Built .app bundle not found at ${APP_PATH}" >&2
  exit 1
fi

xcrun simctl install "${SIMULATOR_UDID}" "${APP_PATH}"

# Stage per-run test file into app's Files-visible Documents directory
APP_DATA_CONTAINER="$(xcrun simctl get_app_container "${SIMULATOR_UDID}" "${BUNDLE_ID}" data)"
mkdir -p "${APP_DATA_CONTAINER}/Documents"
cp "${STAGED_FIXTURE_FILE}" "${APP_DATA_CONTAINER}/Documents/${FILE_NAME}"

# 5. Run real XCUITest driving WebView + UIDocumentPickerViewController
set +e
TEST_RUNNER_AIAPP_TEST_FILENAME="${FILE_NAME}" \
TEST_RUNNER_AIAPP_RUN_NONCE="${RUN_NONCE}" \
TEST_RUNNER_AIAPP_EXPECTED_BYTES="${EXPECTED_BYTES}" \
TEST_RUNNER_AIAPP_EXPECTED_SHA256="${EXPECTED_SHA256}" \
xcodebuild test \
  "${XCODE_CONTAINER_ARGS[@]}" \
  -scheme "ScopedFileBehaviorUITests" \
  -sdk iphonesimulator \
  -destination "id=${SIMULATOR_UDID}" \
  CODE_SIGNING_ALLOWED=NO \
  CODE_SIGNING_REQUIRED=NO \
  2>&1 | tee "${UITEST_LOG_PATH}"
XCODE_TEST_EXIT=${PIPESTATUS[0]}
set -e

# 6. Extract observed [AIAPP_IOS_BEHAVIOR_RECEIPT] JSON line (never pre-written!)
RECEIPT_LINE="$(grep -F '[AIAPP_IOS_BEHAVIOR_RECEIPT] ' "${UITEST_LOG_PATH}" | tail -n 1 || true)"
if [ -z "${RECEIPT_LINE}" ]; then
  DIAG_LINE="$(grep -F '[AIAPP_IOS_DIAG] ' "${UITEST_LOG_PATH}" | tail -n 1 || true)"
  echo "Error: [AIAPP_IOS_BEHAVIOR_RECEIPT] not found in ${UITEST_LOG_PATH} (xcodebuild exit=${XCODE_TEST_EXIT}, simulatorOsVersion=${SIMULATOR_OS_VERSION}). ${DIAG_LINE}" >&2
  exit 1
fi

RECEIPT_JSON="${RECEIPT_LINE#*\[AIAPP_IOS_BEHAVIOR_RECEIPT\] }"
printf '%s\n' "${RECEIPT_JSON}" > "${BEHAVIOR_RECEIPT_PATH}"

# 7. Strictly validate observed receipt against ios-expected.json
pnpm --dir "${REPO_ROOT}" exec tsx "${REPO_ROOT}/hosts/tauri/scripts/mobile-behavior-receipt.ts" validate \
  --expected "${EXPECTED_JSON_PATH}" \
  --receipt "${BEHAVIOR_RECEIPT_PATH}"

if [ "${XCODE_TEST_EXIT}" -ne 0 ]; then
  echo "Error: xcodebuild test exited with ${XCODE_TEST_EXIT} even though receipt was emitted." >&2
  exit "${XCODE_TEST_EXIT}"
fi

echo "iOS XCUITest picker E2E succeeded (simulatorOsVersion=${SIMULATOR_OS_VERSION}, receipt=${BEHAVIOR_RECEIPT_PATH})."
