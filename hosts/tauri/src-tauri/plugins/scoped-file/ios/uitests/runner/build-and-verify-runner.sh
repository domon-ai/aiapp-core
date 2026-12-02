#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
IOS_BUNDLE_ID="${IOS_BUNDLE_ID:-com.aiapp.core.desktop}"
DERIVED_DATA="${IOS_RUNNER_DERIVED_DATA:-${SCRIPT_DIR}/DerivedData}"
IOS_RUNNER_BUILD_LOG="${IOS_RUNNER_BUILD_LOG:-ios-runner-build.log}"

if [ "$(uname -s)" != "Darwin" ]; then
  echo "Error: build-and-verify-runner.sh requires macOS (Darwin) with Xcode and iOS Simulator." >&2
  exit 1
fi

for cmd in xcodegen xcodebuild xcrun python3; do
  if ! command -v "${cmd}" >/dev/null 2>&1; then
    echo "Error: required tool '${cmd}' is not available." >&2
    exit 1
  fi
done

SIMULATOR_UDID="${SIMULATOR_UDID:-}"
if [ -z "${SIMULATOR_UDID}" ]; then
  SIM_LINE="$(xcrun simctl list devices available | grep -E 'iPhone.*\((Booted|Shutdown)\)' | head -n 1 || true)"
  SIMULATOR_UDID="$(printf '%s' "${SIM_LINE}" | sed -nE 's/.*\(([0-9A-Fa-f-]{36})\)[[:space:]]+\((Booted|Shutdown)\).*/\1/p')"
fi
if [ -z "${SIMULATOR_UDID}" ]; then
  echo "Error: SIMULATOR_UDID is not set and no available iPhone Simulator UDID was found." >&2
  exit 1
fi

mkdir -p "${DERIVED_DATA}" "$(dirname "${IOS_RUNNER_BUILD_LOG}")"

(
  cd "${SCRIPT_DIR}"
  xcodegen generate --spec project.yml
)

if ! xcodebuild \
  -project "${SCRIPT_DIR}/ScopedFileBehaviorUITestsRunner.xcodeproj" \
  -scheme ScopedFileBehaviorUITests \
  -sdk iphonesimulator \
  -destination "id=${SIMULATOR_UDID}" \
  -derivedDataPath "${DERIVED_DATA}" \
  CODE_SIGNING_ALLOWED=NO \
  CODE_SIGNING_REQUIRED=NO \
  build-for-testing >"${IOS_RUNNER_BUILD_LOG}" 2>&1; then
  echo "Error: xcodebuild build-for-testing failed. Last 40 lines of ${IOS_RUNNER_BUILD_LOG}:" >&2
  tail -n 40 "${IOS_RUNNER_BUILD_LOG}" >&2 || true
  exit 1
fi

PRODUCTS_DIR="${DERIVED_DATA}/Build/Products/Debug-iphonesimulator"
HOST_APP="${PRODUCTS_DIR}/ScopedFileUITestHost.app"
RUNNER_APP="${PRODUCTS_DIR}/ScopedFileBehaviorUITests-Runner.app"

if [ ! -d "${HOST_APP}" ]; then
  echo "Error: ${HOST_APP} not found after build-for-testing." >&2
  exit 1
fi
if [ ! -d "${RUNNER_APP}" ]; then
  echo "Error: ${RUNNER_APP} not found after build-for-testing." >&2
  exit 1
fi

xcrun simctl install "${SIMULATOR_UDID}" "${HOST_APP}"

TARGET_APP_CONTAINER="$(xcrun simctl get_app_container "${SIMULATOR_UDID}" "${IOS_BUNDLE_ID}" app)"
if [ -z "${TARGET_APP_CONTAINER}" ] || [ ! -d "${TARGET_APP_CONTAINER}" ]; then
  echo "Error: Target app ${IOS_BUNDLE_ID} is not installed on simulator ${SIMULATOR_UDID}." >&2
  exit 1
fi

python3 - "${TARGET_APP_CONTAINER}" "${IOS_BUNDLE_ID}" "${HOST_APP}" "${RUNNER_APP}" "${SIMULATOR_UDID}" <<'PY'
import hashlib
import json
import os
import plistlib
import sys

app_container, expected_bundle_id, host_app_path, runner_app_path, simulator_udid = sys.argv[1:6]

info_plist_path = os.path.join(app_container, "Info.plist")
if not os.path.isfile(info_plist_path):
    print(f"Error: Info.plist not found in {app_container}", file=sys.stderr)
    sys.exit(1)

with open(info_plist_path, "rb") as f:
    plist = plistlib.load(f)

bundle_id = plist.get("CFBundleIdentifier", "")
executable_name = plist.get("CFBundleExecutable", "")

if not bundle_id:
    print(f"Error: CFBundleIdentifier missing in {info_plist_path}", file=sys.stderr)
    sys.exit(1)
if bundle_id != expected_bundle_id:
    print(f"Error: CFBundleIdentifier mismatch: expected {expected_bundle_id}, got {bundle_id}", file=sys.stderr)
    sys.exit(1)

exe_path = os.path.join(app_container, executable_name) if executable_name else ""
if not exe_path or not os.path.isfile(exe_path):
    print(f"Error: App executable not found at {exe_path}", file=sys.stderr)
    sys.exit(1)

digest = hashlib.sha256()
with open(exe_path, "rb") as f:
    for chunk in iter(lambda: f.read(65536), b""):
        digest.update(chunk)

summary = {
    "simulatorUdid": simulator_udid,
    "targetBundleId": bundle_id,
    "targetAppContainer": app_container,
    "targetExecutable": executable_name,
    "targetExecutableSha256": digest.hexdigest(),
    "hostAppPath": host_app_path,
    "runnerAppPath": runner_app_path,
}
print(json.dumps(summary, indent=2))
PY
