#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/../../../.." && pwd)"
TAURI_MANIFEST="${REPO_ROOT}/tauri-desktop/Cargo.toml"
APPLE_WORKSPACE="${REPO_ROOT}/tauri-desktop/gen/apple/tauri-desktop.xcworkspace"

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
if command -v xcrun >/dev/null 2>&1; then
  if SIM_LIST="$(xcrun simctl list devices available 2>/dev/null)"; then
    FIRST_IPHONE="$(printf '%s\n' "${SIM_LIST}" | grep -E "iPhone.*\((Booted|Shutdown)\)" | head -n 1 | sed -E 's/^[[:space:]]+//; s/[[:space:]]+\([^)]+\)[[:space:]]+\((Booted|Shutdown)\).*$//' || true)"
    if [ -n "${FIRST_IPHONE}" ]; then
      AVAILABLE_SIMULATOR=true
      SIMULATOR_DEVICE="${FIRST_IPHONE}"
    fi
  fi
fi

SIM_NAME_FOR_CMD="${SIMULATOR_DEVICE:-iPhone 16}"
RERUN_COMMAND="rustup target add aarch64-apple-ios-sim && cargo check --manifest-path ${TAURI_MANIFEST} --target aarch64-apple-ios-sim && pnpm --dir ${REPO_ROOT} exec tauri ios init && xcodebuild -workspace ${APPLE_WORKSPACE} -scheme tauri-desktop_iOS -sdk iphonesimulator -destination 'platform=iOS Simulator,name=${SIM_NAME_FOR_CMD}' CODE_SIGNING_ALLOWED=NO CODE_SIGNING_REQUIRED=NO build"

STATUS="unverified"
IMPLEMENTED=true
COMPILED=false
EXECUTED=false
FIRST_MISSING=""
UNVERIFIED_REASON=""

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
  # All four prerequisites are present: run unsigned iOS Simulator check/build.
  if cargo check --manifest-path "${TAURI_MANIFEST}" --target aarch64-apple-ios-sim >/dev/null 2>&1; then
    COMPILED=true
    if [ -d "${APPLE_WORKSPACE}" ]; then
      if xcodebuild -workspace "${APPLE_WORKSPACE}" -scheme "tauri-desktop_iOS" -sdk iphonesimulator -destination "platform=iOS Simulator,name=${SIM_NAME_FOR_CMD}" CODE_SIGNING_ALLOWED=NO CODE_SIGNING_REQUIRED=NO build >/dev/null 2>&1; then
        EXECUTED=true
        STATUS="verified"
      else
        FIRST_MISSING="xcodebuild_simulator_failed"
        UNVERIFIED_REASON="xcodebuild unsigned iOS Simulator build failed."
      fi
    else
      FIRST_MISSING="tauri_ios_project_uninitialized"
      UNVERIFIED_REASON="Rust aarch64-apple-ios-sim target compiled, but ${APPLE_WORKSPACE} does not exist yet; run tauri ios init first."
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
  STATUS="${STATUS}" \
  IMPLEMENTED="${IMPLEMENTED}" \
  COMPILED="${COMPILED}" \
  EXECUTED="${EXECUTED}" \
  FIRST_MISSING="${FIRST_MISSING}" \
  UNVERIFIED_REASON="${UNVERIFIED_REASON}" \
  RERUN_COMMAND="${RERUN_COMMAND}" \
  python3 - <<'PY'
import json, os

def b(name: str) -> bool:
    return os.environ.get(name, "false").lower() == "true"

payload = {
    "host": "tauri-ios",
    "status": os.environ["STATUS"],
    "implemented": b("IMPLEMENTED"),
    "compiled": b("COMPILED"),
    "executed": b("EXECUTED"),
    "probes": {
        "hostOs": os.environ["HOST_OS"],
        "isDarwin": b("IS_DARWIN"),
        "xcodeAvailable": b("XCODE_AVAILABLE"),
        "xcodeVersion": os.environ["XCODE_VERSION"] or None,
        "rustIosSimTarget": b("RUST_IOS_SIM_TARGET"),
        "availableSimulator": b("AVAILABLE_SIMULATOR"),
        "simulatorDevice": os.environ["SIMULATOR_DEVICE"] or None,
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
  printf '{"host":"tauri-ios","status":"%s","implemented":%s,"compiled":%s,"executed":%s,"probes":{"hostOs":"%s","isDarwin":%s,"xcodeAvailable":%s,"rustIosSimTarget":%s,"availableSimulator":%s},"firstMissing":"%s","unverifiedReason":"%s","signingRequired":false,"paidAccountRequired":false,"rerunCommand":"%s"}\n' \
    "${STATUS}" "${IMPLEMENTED}" "${COMPILED}" "${EXECUTED}" \
    "${HOST_OS}" "${IS_DARWIN}" "${XCODE_AVAILABLE}" "${RUST_IOS_SIM_TARGET}" "${AVAILABLE_SIMULATOR}" \
    "${FIRST_MISSING}" "${UNVERIFIED_REASON}" "${RERUN_COMMAND}"
fi
