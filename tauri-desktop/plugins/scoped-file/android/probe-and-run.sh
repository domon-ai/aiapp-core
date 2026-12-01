#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/../../../.." && pwd)"
TAURI_DIR="${REPO_ROOT}/tauri-desktop"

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

FIRST_MISSING=""
if [[ "${SDK_PRESENT}" != "true" ]]; then
  FIRST_MISSING="sdkPresent"
elif [[ "${NDK_PRESENT}" != "true" ]]; then
  FIRST_MISSING="ndkPresent"
elif [[ "${RUST_TARGET_INSTALLED}" != "true" ]]; then
  FIRST_MISSING="rustTargetInstalled"
elif [[ "${CONNECTED_DEVICE_OR_AVD}" != "true" ]]; then
  FIRST_MISSING="connectedDeviceOrAvd"
fi

RERUN_COMMAND="bash ${SCRIPT_DIR}/probe-and-run.sh"

if [[ -n "${FIRST_MISSING}" ]]; then
  printf '{"status":"unverified","sdkPresent":%s,"ndkPresent":%s,"rustTargetInstalled":%s,"adbAvailable":%s,"connectedDeviceOrAvd":%s,"connectedDeviceCount":%d,"firstMissing":"%s","rerunCommand":"%s"}\n' \
    "${SDK_PRESENT}" \
    "${NDK_PRESENT}" \
    "${RUST_TARGET_INSTALLED}" \
    "${ADB_AVAILABLE}" \
    "${CONNECTED_DEVICE_OR_AVD}" \
    "${CONNECTED_DEVICE_COUNT}" \
    "${FIRST_MISSING}" \
    "${RERUN_COMMAND}"
  exit 0
fi

# All 4 prerequisites are present: execute real Android build & verification.
cargo check --manifest-path "${TAURI_DIR}/Cargo.toml" --target aarch64-linux-android
if [[ -x "${SCRIPT_DIR}/gradlew" ]]; then
  (cd "${SCRIPT_DIR}" && ./gradlew test)
fi

printf '{"status":"verified","sdkPresent":true,"ndkPresent":true,"rustTargetInstalled":true,"adbAvailable":true,"connectedDeviceOrAvd":true,"connectedDeviceCount":%d,"firstMissing":null,"rerunCommand":"%s"}\n' \
  "${CONNECTED_DEVICE_COUNT}" \
  "${RERUN_COMMAND}"
