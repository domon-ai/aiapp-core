# CI/CD & Mobile Verification Guide

This document describes the GitHub Actions workflows for `aiapp-core`, the recommended Android emulator / VM options, and the honest mobile verification status semantics used by our Android and iOS probe scripts.

---

## 1. GitHub Actions Workflows Overview

| Workflow | File | Triggers | Runner | Scope & Key Capabilities |
| :--- | :--- | :--- | :--- | :--- |
| **CI Linux** | `.github/workflows/ci-linux.yml` | `push` (`main`), `pull_request`, `workflow_dispatch` | `ubuntu-latest` (1x) | Full Playwright E2E suite (`263+` tests via `pnpm run test:e2e`), `pnpm typecheck`, Linux Tauri desktop build & tests (`cargo build` / `cargo test`), and real Linux desktop file picker integration via `xvfb`, `zenity`, `xdotool`, and WebKitGTK (`libwebkit2gtk-4.1-dev`). Uploads `linux-playwright-test-results` on failure. |
| **CI macOS & iOS** | `.github/workflows/ci-macos-ios.yml` | `push` (`main`), `pull_request`, `workflow_dispatch` | `macos-15` (10x) | **Job 1 (`macos-desktop-core`)**: Native macOS Tauri desktop build & tests plus core Playwright E2E.<br>**Job 2 (`ios-simulator`)**: Checks `aarch64-apple-ios-sim` Rust target, runs `tauri ios init` + `tauri ios build --debug --target aarch64-sim` (unsigned), boots an iOS Simulator via `xcrun simctl`, installs/launches the `.app`, captures Simulator runtime logs (`xcrun simctl spawn ... log show` into `ios-simulator-report/ios-sim-runtime.log` and `$GITHUB_STEP_SUMMARY`), executes `hosts/tauri/src-tauri/plugins/scoped-file/ios/probe-and-run-sim.sh`, asserts `executed_no_behavior_receipt` (or `verified`), and uploads `ios-simulator-report`. |
| **CI Android Emulator** | `.github/workflows/ci-android-emulator.yml` | `push` (`main`), `pull_request`, `workflow_dispatch` | `ubuntu-latest` (1x, KVM) | Enables `/dev/kvm`, resolves `ANDROID_HOME` and `ANDROID_NDK_HOME`, runs `cargo check` for `aarch64-linux-android` and `x86_64-linux-android`, runs `tauri android init --ci`, Android Gradle Kotlin JUnit tests (`testDebugUnitTest`), and builds a debug `x86_64` APK (hard-gated), then boots an API 34 `x86_64` (`aosp_atd`, `pixel_6`) AVD via `reactivecircus/android-emulator-runner@v2`, installs/launches the APK, drives WebView real runtime verification (`ready`, `ping`, `unauth`, `cancel` probe via `uiautomator` / `adb input`, recorded in `android-runtime-checks.json`), captures `adb logcat -d`, runs `hosts/tauri/src-tauri/plugins/scoped-file/android/probe-and-run.sh`, asserts `executed_no_behavior_receipt` (or `verified`), and uploads `android-emulator-report`. |
| **CI Official Web Live** | `.github/workflows/ci-official-web-live.yml` | `workflow_dispatch` (manual) | `ubuntu-latest` (1x) | Manual gate for `pnpm run test:live:official` (`playwright.live.config.ts`). Accepts `prepare_pnpm` (default `true`, provisions & caches `pnpm@11.28.5` `prepared-executable` material via `scripts/prepare-pnpm-11-28-5.mjs`) and `expect_blocked` (default `true`): when `true`, asserts non-zero exit when upstream git / prebuilt web distribution is absent and records `blocked-offline` in `$GITHUB_STEP_SUMMARY`; when `false`, requires exit code `0`. |

> [!NOTE]
> **GitHub Actions Minutes & Private Repositories**
> Public repositories receive unlimited free standard GitHub-hosted runner minutes. **Private repositories** consume account Actions minutes according to GitHub's OS multipliers:
> - **`ubuntu-latest`**: **1x** minute multiplier (standard rate).
> - **`macos-15`**: **10x** minute multiplier (each wall-clock minute counts as 10 billed minutes).
> Keep `macos-15` jobs focused on macOS-native and iOS Simulator verification, and run the full 263+ E2E suite and Android KVM emulator on `ubuntu-latest`.

---

## 2. Recommended Android VM & Runner Options

| Option | Architecture & Acceleration | Actions Minute Cost | Best Used For | Trade-offs |
| :--- | :--- | :--- | :--- | :--- |
| **`ubuntu-latest` KVM `x86_64` AVD** *(Recommended)* | `x86_64` AVD with hardware `/dev/kvm` acceleration (`reactivecircus/android-emulator-runner@v2`, API 34, `google_apis`, `-gpu swiftshader_indirect`) | **1x** | Default PR & `main` CI: fast emulator boot, `cargo check` for both `aarch64-linux-android` & `x86_64-linux-android`, debug APK build/install/launch, `adb logcat`, and probe scripts. | Requires `x86_64` ABI support (handled by `--target x86_64`); does not execute `arm64-only` native binaries. |
| **`macos-15` `arm64-v8a` AVD** | `arm64-v8a` AVD on Apple Silicon (`macos-15`) | **10x** | Alternative when `arm64-only` native libraries or `aarch64` runtime behavior must be tested in an emulator. | 10x Actions minute billing; slower ROI for routine PRs compared to `ubuntu-latest` KVM. |
| **Self-hosted Linux `/dev/kvm` runner** | `x86_64` (or `arm64`) Linux host with `/dev/kvm` | **0x** (zero GitHub Actions minute billing) | High-frequency mobile builds or private repos needing persistent Gradle, Android SDK/NDK, and Cargo target caches. | Requires maintaining runner host security, disk cleanup, and KVM permissions (`udev` / `kvm` group). |
| **Real-device / Cloud device farm** (e.g., Firebase Test Lab, AWS Device Farm, BrowserStack) | Physical Android & iOS hardware | External / provider-billed | Automating interactive **SAF (Storage Access Framework)** or **iOS system file picker** UI flows, OEM-specific WebView quirks, and hardware-backed behavior beyond APK/Simulator boot. | External credentials/cost; headless CI emulators/simulators cannot interactively drive OS system picker dialogs without UI-automator/XCUITest harness or real-device orchestration. |

---

## 3. Honest Mobile Verification Status Semantics

Both mobile probe scripts—[`hosts/tauri/src-tauri/plugins/scoped-file/android/probe-and-run.sh`](../hosts/tauri/src-tauri/plugins/scoped-file/android/probe-and-run.sh) and [`hosts/tauri/src-tauri/plugins/scoped-file/ios/probe-and-run-sim.sh`](../hosts/tauri/src-tauri/plugins/scoped-file/ios/probe-and-run-sim.sh)—enforce an **honest four-stage status model**. CI workflows must **never** report `verified` unless a real behavior receipt has been produced and validated.

### Status Progression

```text
unverified
   │
   ▼  (Toolchain compiles targets / builds APK or .app, but no device/emulator/simulator execution)
compiled_not_executed (Android) / built_not_executed (iOS)
   │
   ▼  (App installed & launched on AVD / iOS Simulator, but no end-to-end behavior receipt JSON)
executed_no_behavior_receipt
   │
   ▼  (Behavior receipt JSON verified: select + read (utf8Bytes > 0) + cancel + release all passed)
verified
```

### Stage Definitions

1. **`unverified`**
   - Missing prerequisite (e.g., `ANDROID_HOME` / NDK missing, `hostOs_not_Darwin`, `xcode_missing`, Rust target missing) or compilation/build failed before producing a runnable artifact.
   - Probe output records `firstMissing`, `unverifiedReason`, and an exact `rerunCommand`.
2. **`compiled_not_executed`** *(Android)* / **`built_not_executed`** *(iOS)*
   - `cargo check` / Gradle / `xcodebuild` succeeded and produced a buildable target or `.apk` / `.app`, **but** no connected `adb` device/AVD or booted iOS Simulator executed the app.
3. **`executed_no_behavior_receipt`**
   - The `.apk` or `.app` was installed and launched on a running Android AVD or booted iOS Simulator, **but** no behavior receipt JSON was provided/verified for interactive file-picker operations (`select`, `read`, `cancel`, `release`).
   - This is the expected honest ceiling for headless CI smoke runs that boot and launch the app without an interactive UI-automation driver for the OS system picker.
4. **`verified`**
   - Reserved strictly for runs where the app executed on a device/emulator/simulator **and** a behavior receipt JSON passed validation (`select`, `read` with `utf8Bytes > 0`, `cancel`, and `release` all reported as passed).
