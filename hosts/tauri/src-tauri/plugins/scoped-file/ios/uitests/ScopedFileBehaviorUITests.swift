import XCTest
import Foundation

final class ScopedFileBehaviorUITests: XCTestCase {
    private var lastSucceededAction = "none"
    private var firstFailedAction = ""

    override func setUpWithError() throws {
        continueAfterFailure = false
    }

    private func envValue(_ key: String) -> String? {
        let env = ProcessInfo.processInfo.environment
        if let direct = env[key], !direct.isEmpty {
            return direct
        }
        if let prefixed = env["TEST_RUNNER_\(key)"], !prefixed.isEmpty {
            return prefixed
        }
        return nil
    }

    private func recordFailure(
        _ action: String,
        message: String,
        file: StaticString = #filePath,
        line: UInt = #line
    ) {
        if firstFailedAction.isEmpty {
            firstFailedAction = action
        }
        print("[AIAPP_IOS_DIAG] lastSucceededAction=\(lastSucceededAction) firstFailedAction=\(firstFailedAction)")
        fflush(stdout)
        XCTFail(
            "[\(action)] \(message) (lastSucceededAction=\(lastSucceededAction), firstFailedAction=\(firstFailedAction))",
            file: file,
            line: line
        )
    }

    private func extractDetailsJSON(from element: XCUIElement) -> [String: Any]? {
        let labelText = element.label.trimmingCharacters(in: .whitespacesAndNewlines)
        let valueText = (element.value as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let candidate: String
        if labelText.hasPrefix("{") {
            candidate = labelText
        } else if !valueText.isEmpty {
            candidate = valueText
        } else {
            candidate = labelText
        }
        guard candidate.hasPrefix("{"),
              let data = candidate.data(using: .utf8),
              let parsed = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else {
            return nil
        }
        return parsed
    }

    private func readObservedDetails(
        in app: XCUIApplication,
        action: String,
        timeout: TimeInterval = 5
    ) -> [String: Any]? {
        let queries: [XCUIElementQuery] = [
            app.otherElements,
            app.staticTexts,
            app.textViews,
        ]
        let jsonPrefixPred = NSPredicate(format: "label BEGINSWITH '{' OR value BEGINSWITH '{'")
        let deadline = Date().addingTimeInterval(timeout)

        while Date() < deadline {
            for query in queries {
                let byId = query["details-output"].firstMatch
                if byId.exists, let parsed = extractDetailsJSON(from: byId) {
                    return parsed
                }
            }
            for query in queries {
                let byPrefix = query.matching(jsonPrefixPred).firstMatch
                if byPrefix.exists, let parsed = extractDetailsJSON(from: byPrefix) {
                    return parsed
                }
            }
            RunLoop.current.run(until: Date().addingTimeInterval(0.25))
        }

        recordFailure(action, message: "Failed to read or parse observed JSON from #details-output")
        return nil
    }

    private func waitForElementContaining(
        in app: XCUIApplication,
        substring: String,
        timeout: TimeInterval
    ) -> XCUIElement? {
        let predicate = NSPredicate(format: "label CONTAINS %@ OR value CONTAINS %@", substring, substring)
        let candidates: [XCUIElementQuery] = [
            app.staticTexts,
            app.otherElements,
            app.textViews,
        ]
        let deadline = Date().addingTimeInterval(timeout)
        while Date() < deadline {
            for query in candidates {
                let match = query.matching(predicate).firstMatch
                if match.exists {
                    return match
                }
            }
            RunLoop.current.run(until: Date().addingTimeInterval(0.3))
        }
        return nil
    }

    private func findButton(in app: XCUIApplication, title: String, timeout: TimeInterval = 15) -> XCUIElement? {
        let button = app.buttons[title].firstMatch
        if button.waitForExistence(timeout: timeout) {
            return button
        }
        let predicate = NSPredicate(format: "label CONTAINS %@", title)
        let fallback = app.buttons.matching(predicate).firstMatch
        if fallback.waitForExistence(timeout: 3) {
            return fallback
        }
        return nil
    }

    private func activeRoots(_ candidates: [XCUIApplication]) -> [XCUIApplication] {
        return candidates.filter { root in
            root.state == .runningForeground || root.state == .runningBackground
        }
    }

    private func findPickerCancelButton(
        roots: [XCUIApplication],
        timeout: TimeInterval
    ) -> XCUIElement? {
        let deadline = Date().addingTimeInterval(timeout)
        while Date() < deadline {
            for root in activeRoots(roots) {
                let candidates = [
                    root.navigationBars.buttons["Cancel"].firstMatch,
                    root.buttons["Cancel"].firstMatch,
                ]
                for btn in candidates where btn.exists && btn.isHittable {
                    return btn
                }
            }
            RunLoop.current.run(until: Date().addingTimeInterval(0.3))
        }
        return nil
    }

    private func findAnyElement(named name: String, in roots: [XCUIApplication]) -> XCUIElement? {
        let exactPred = NSPredicate(format: "label == %@ OR value == %@", name, name)
        let running = activeRoots(roots)
        for root in running {
            for query in [root.cells, root.buttons, root.staticTexts, root.otherElements] {
                let el = query.matching(exactPred).firstMatch
                if el.exists {
                    return el
                }
            }
        }
        let containsPred = NSPredicate(
            format: "(label CONTAINS %@ OR value CONTAINS %@) AND NOT (label BEGINSWITH 'Name Contains') AND NOT (label BEGINSWITH 'Filename Contains')",
            name,
            name
        )
        for root in running {
            for query in [root.cells, root.staticTexts, root.buttons] {
                let el = query.matching(containsPred).firstMatch
                if el.exists {
                    return el
                }
            }
        }
        return nil
    }

    private func tapElementSafely(_ el: XCUIElement) {
        if el.isHittable {
            el.tap()
        } else {
            el.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5)).tap()
        }
    }

    private func findFileElement(candidates: [String], in roots: [XCUIApplication]) -> XCUIElement? {
        for candidate in candidates {
            if let el = findAnyElement(named: candidate, in: roots) {
                return el
            }
        }
        return nil
    }

    private func conciseHierarchySummary(name: String, root: XCUIApplication) -> String {
        guard root.state == .runningForeground || root.state == .runningBackground else {
            return "\(name){state=notRunning}"
        }
        let navLabels = root.navigationBars.allElementsBoundByIndex.prefix(5).map { $0.identifier + ":" + $0.label }
        let btnLabels = root.buttons.allElementsBoundByIndex.prefix(15).map { $0.label }.filter { !$0.isEmpty }
        let cellLabels = root.cells.allElementsBoundByIndex.prefix(15).map { $0.label }.filter { !$0.isEmpty }
        let textLabels = root.staticTexts.allElementsBoundByIndex.prefix(15).map { $0.label }.filter { !$0.isEmpty }
        return "\(name){nav=\(navLabels), btns=\(btnLabels), cells=\(cellLabels), texts=\(textLabels)}"
    }

    private func printPickerHierarchyDiagnostic(roots: [(String, XCUIApplication)]) {
        let summary = roots.map { conciseHierarchySummary(name: $0.0, root: $0.1) }.joined(separator: " | ")
        print("[AIAPP_IOS_PICKER_TREE] \(summary)")
        fflush(stdout)
    }

    private func tapFileInDocumentPicker(
        fileName: String,
        stagingFolder: String?,
        app: XCUIApplication,
        filesApp: XCUIApplication,
        springboard: XCUIApplication,
        timeout: TimeInterval
    ) -> Bool {
        let roots = [app, filesApp, springboard]
        let fileStem = fileName.hasSuffix(".txt") ? String(fileName.dropLast(4)) : fileName
        let fileCandidates = fileStem == fileName ? [fileName] : [fileName, fileStem]

        let effectiveTimeout = max(timeout, 45.0)
        let deadline = Date().addingTimeInterval(effectiveTimeout)
        let searchFallbackAt = Date().addingTimeInterval(15.0)
        var tappedBrowse = false
        var tappedOnMyPhone = false
        var tappedStagingFolder = false
        var triedSearch = false

        while Date() < deadline {
            if let fileEl = findFileElement(candidates: fileCandidates, in: roots) {
                tapElementSafely(fileEl)
                return true
            }

            if let folder = stagingFolder,
               !folder.isEmpty,
               folder != "On My iPhone",
               !tappedStagingFolder {
                if let folderEl = findAnyElement(named: folder, in: roots) {
                    tapElementSafely(folderEl)
                    tappedStagingFolder = true
                    RunLoop.current.run(until: Date().addingTimeInterval(0.8))
                    continue
                }
            }

            if !tappedOnMyPhone {
                for locationName in ["On My iPhone", "On My iPad"] {
                    if let locEl = findAnyElement(named: locationName, in: roots) {
                        tapElementSafely(locEl)
                        tappedOnMyPhone = true
                        RunLoop.current.run(until: Date().addingTimeInterval(1.5))
                        break
                    }
                }
                if tappedOnMyPhone { continue }
            }

            if !tappedBrowse {
                for root in activeRoots(roots) {
                    let browseTab = root.tabBars.buttons["Browse"].firstMatch
                    if browseTab.exists && browseTab.isHittable {
                        browseTab.tap()
                        RunLoop.current.run(until: Date().addingTimeInterval(0.8))
                        if findAnyElement(named: "On My iPhone", in: roots) == nil && browseTab.exists && browseTab.isHittable {
                            browseTab.tap()
                            RunLoop.current.run(until: Date().addingTimeInterval(0.8))
                        }
                        tappedBrowse = true
                        break
                    }
                    let browseBtn = root.buttons["Browse"].firstMatch
                    if browseBtn.exists && browseBtn.isHittable {
                        browseBtn.tap()
                        tappedBrowse = true
                        break
                    }
                }
                if tappedBrowse { continue }
            }

            if !triedSearch && Date() >= searchFallbackAt {
                for root in activeRoots(roots) {
                    let searchField = root.searchFields.firstMatch
                    if searchField.exists && searchField.isHittable {
                        searchField.tap()
                        searchField.typeText(fileStem + "\n")
                        triedSearch = true
                        RunLoop.current.run(until: Date().addingTimeInterval(2.0))
                        break
                    }
                }
            }

            RunLoop.current.run(until: Date().addingTimeInterval(0.5))
        }

        printPickerHierarchyDiagnostic(roots: [
            ("app", app),
            ("filesApp", filesApp),
            ("springboard", springboard),
        ])
        return false
    }

    func testScopedFilePickerBehaviorE2E() throws {
        let targetBundleId = envValue("AIAPP_TARGET_BUNDLE_ID") ?? "com.aiapp.core.desktop"
        guard targetBundleId == "com.aiapp.core.desktop" else {
            recordFailure("env_setup", message: "Expected AIAPP_TARGET_BUNDLE_ID == com.aiapp.core.desktop, got \(targetBundleId)")
            return
        }

        guard let testFileName = envValue("AIAPP_TEST_FILENAME"),
              let runNonce = envValue("AIAPP_RUN_NONCE"),
              let expectedBytesStr = envValue("AIAPP_EXPECTED_BYTES"),
              let expectedBytes = Int(expectedBytesStr) else {
            recordFailure(
                "env_setup",
                message: "Missing required env vars: AIAPP_TEST_FILENAME, AIAPP_RUN_NONCE, AIAPP_EXPECTED_BYTES"
            )
            return
        }

        let expectedSha256Prefix16Env = envValue("AIAPP_EXPECTED_SHA256_PREFIX16")
        let expectedSha256FullEnv = envValue("AIAPP_EXPECTED_SHA256_FULL")
        let expectedSha256Legacy = envValue("AIAPP_EXPECTED_SHA256")
        let expectedSha256Full: String? = expectedSha256FullEnv
            ?? ((expectedSha256Legacy?.count == 64) ? expectedSha256Legacy : nil)
        guard let expectedSha256Prefix16 = expectedSha256Prefix16Env
            ?? expectedSha256Legacy.map({ String($0.prefix(16)) })
            ?? expectedSha256Full.map({ String($0.prefix(16)) }) else {
            recordFailure(
                "env_setup",
                message: "Missing expected sha256 env var (AIAPP_EXPECTED_SHA256_PREFIX16 / AIAPP_EXPECTED_SHA256 / AIAPP_EXPECTED_SHA256_FULL)"
            )
            return
        }

        let stagingFolder = envValue("AIAPP_STAGING_FOLDER")

        let app = XCUIApplication(bundleIdentifier: targetBundleId)
        app.launchEnvironment["AIAPP_IOS_BRIDGE_OBS"] = "1"
        app.terminate()
        app.launch()
        guard app.wait(for: .runningForeground, timeout: 30) else {
            recordFailure("app_launch", message: "App \(targetBundleId) did not reach runningForeground within 30s")
            return
        }

        let filesApp = XCUIApplication(bundleIdentifier: "com.apple.DocumentsApp")
        let springboard = XCUIApplication(bundleIdentifier: "com.apple.springboard")
        let pickerRoots = [app, filesApp, springboard]

        // 1. app_ready
        guard waitForElementContaining(in: app, substring: "ready=1|mode=normal|ver=1.1.0", timeout: 45) != nil else {
            recordFailure("app_ready", message: "Timed out waiting for ready=1|mode=normal|ver=1.1.0")
            return
        }
        guard let readyDetails = readObservedDetails(in: app, action: "app_ready") else { return }
        guard let observedReady = readyDetails["ready"] as? Bool, observedReady == true,
              let observedPlugin = readyDetails["plugin"] as? String, observedPlugin == "device-file-reader@1.1.0" else {
            recordFailure("app_ready", message: "Invalid observed ready details: \(readyDetails)")
            return
        }
        lastSucceededAction = "app_ready"

        // 2. ping
        guard let pingBtn = findButton(in: app, title: "Ping Plugin (Alt+P)") else {
            recordFailure("ping", message: "Ping Plugin (Alt+P) button not found")
            return
        }
        pingBtn.tap()
        guard waitForElementContaining(in: app, substring: "ping=ok|ver=1.1.0", timeout: 15) != nil else {
            recordFailure("ping", message: "Expected ping=ok|ver=1.1.0 after tapping Ping Plugin")
            return
        }
        lastSucceededAction = "ping"

        // 3. unauth
        guard let unauthBtn = findButton(in: app, title: "Check Unauth Guards (Alt+U)") else {
            recordFailure("unauth", message: "Check Unauth Guards (Alt+U) button not found")
            return
        }
        unauthBtn.tap()
        guard waitForElementContaining(in: app, substring: "unauth_path=denied|unauth_handle=denied", timeout: 15) != nil else {
            recordFailure("unauth", message: "Expected unauth_path=denied|unauth_handle=denied")
            return
        }
        guard let unauthDetails = readObservedDetails(in: app, action: "unauth") else { return }
        guard let observedUnauthPathCode = unauthDetails["unauthPathCode"] as? String,
              !observedUnauthPathCode.isEmpty,
              observedUnauthPathCode != "unexpected_success",
              let observedUnauthHandleCode = unauthDetails["unauthHandleCode"] as? String,
              !observedUnauthHandleCode.isEmpty,
              observedUnauthHandleCode != "unexpected_success" else {
            recordFailure("unauth", message: "Invalid observed unauth details: \(unauthDetails)")
            return
        }
        lastSucceededAction = "unauth"

        // 4. cancel
        guard let selectBtn = findButton(in: app, title: "Select & Read File (Alt+S)") else {
            recordFailure("cancel", message: "Select & Read File (Alt+S) button not found")
            return
        }
        selectBtn.tap()
        guard let cancelBtn = findPickerCancelButton(roots: pickerRoots, timeout: 20) else {
            recordFailure("cancel", message: "UIDocumentPickerViewController Cancel button did not appear")
            return
        }
        cancelBtn.tap()
        guard waitForElementContaining(in: app, substring: "select=cancelled|bytes=0", timeout: 15) != nil else {
            recordFailure("cancel", message: "Expected select=cancelled|bytes=0 after cancelling picker")
            return
        }
        guard let cancelDetails = readObservedDetails(in: app, action: "cancel") else { return }
        guard let observedCancelStatus = cancelDetails["status"] as? String,
              observedCancelStatus == "cancelled",
              let observedCancelBytes = cancelDetails["bytes"] as? Int,
              observedCancelBytes == 0,
              let observedCancelHandleIssued = cancelDetails["handleIssued"] as? Bool,
              observedCancelHandleIssued == false else {
            recordFailure("cancel", message: "Invalid observed cancel details: \(cancelDetails)")
            return
        }
        lastSucceededAction = "cancel"

        // 5. select_and_read
        guard let selectBtn2 = findButton(in: app, title: "Select & Read File (Alt+S)") else {
            recordFailure("select_and_read", message: "Select & Read File (Alt+S) button not found for second pick")
            return
        }
        selectBtn2.tap()
        guard findPickerCancelButton(roots: pickerRoots, timeout: 20) != nil else {
            recordFailure("select_and_read", message: "UIDocumentPickerViewController did not appear for file selection")
            return
        }
        guard tapFileInDocumentPicker(
            fileName: testFileName,
            stagingFolder: stagingFolder,
            app: app,
            filesApp: filesApp,
            springboard: springboard,
            timeout: 35
        ) else {
            recordFailure("select_and_read", message: "Could not locate/tap \(testFileName) in UIDocumentPickerViewController")
            return
        }

        guard waitForElementContaining(in: app, substring: "select=ok|utf8Bytes=", timeout: 25) != nil else {
            recordFailure("select_and_read", message: "Expected select=ok|utf8Bytes= after picking \(testFileName)")
            return
        }
        guard let selectDetails = readObservedDetails(in: app, action: "select_and_read") else { return }
        guard let observedUtf8Bytes = selectDetails["utf8Bytes"] as? Int,
              let observedSha256Prefix16 = selectDetails["sha256Prefix16"] as? String,
              let observedSha256Full = selectDetails["sha256Full"] as? String,
              let observedHandleScheme = selectDetails["handleScheme"] as? String,
              let observedHandleFp = selectDetails["handleFingerprint"] as? String else {
            recordFailure("select_and_read", message: "Missing required observed fields in select details: \(selectDetails)")
            return
        }

        guard observedUtf8Bytes == expectedBytes else {
            recordFailure("select_and_read", message: "Observed utf8Bytes \(observedUtf8Bytes) != expected \(expectedBytes)")
            return
        }
        guard observedSha256Prefix16 == expectedSha256Prefix16 else {
            recordFailure("select_and_read", message: "Observed sha256Prefix16 \(observedSha256Prefix16) != expected \(expectedSha256Prefix16)")
            return
        }
        if let expectedFull = expectedSha256Full {
            guard observedSha256Full == expectedFull else {
                recordFailure("select_and_read", message: "Observed sha256Full \(observedSha256Full) != expected \(expectedFull)")
                return
            }
        } else {
            guard observedSha256Full.count == 64 && observedSha256Full.hasPrefix(observedSha256Prefix16) else {
                recordFailure("select_and_read", message: "Observed sha256Full invalid: \(observedSha256Full)")
                return
            }
        }
        guard observedHandleScheme == "aiapp-file-ref://" else {
            recordFailure("select_and_read", message: "Observed handleScheme \(observedHandleScheme) != aiapp-file-ref://")
            return
        }
        guard observedHandleFp.count == 16 else {
            recordFailure("select_and_read", message: "Observed handleFingerprint length \(observedHandleFp.count) != 16")
            return
        }
        lastSucceededAction = "select_and_read"

        // 6. release
        guard let releaseBtn = findButton(in: app, title: "Release Handle (Alt+R)") else {
            recordFailure("release", message: "Release Handle (Alt+R) button not found")
            return
        }
        releaseBtn.tap()
        guard waitForElementContaining(in: app, substring: "release=ok|reread=handle_released", timeout: 15) != nil else {
            recordFailure("release", message: "Expected release=ok|reread=handle_released")
            return
        }
        guard let releaseDetails = readObservedDetails(in: app, action: "release") else { return }
        guard let observedReleased = releaseDetails["released"] as? Bool,
              observedReleased == true,
              let observedRereadCode = releaseDetails["rereadCode"] as? String,
              observedRereadCode == "handle_released",
              let observedReleaseHandleFp = releaseDetails["handleFingerprint"] as? String,
              let observedRereadHandleFp = releaseDetails["rereadHandleFingerprint"] as? String else {
            recordFailure("release", message: "Missing or invalid observed release details: \(releaseDetails)")
            return
        }
        guard observedReleaseHandleFp == observedHandleFp,
              observedRereadHandleFp == observedHandleFp else {
            recordFailure(
                "release",
                message: "Handle fingerprint mismatch: select=\(observedHandleFp), release=\(observedReleaseHandleFp), reread=\(observedRereadHandleFp)"
            )
            return
        }
        lastSucceededAction = "release"

        // 7. Emit observed behavior receipt JSON strictly from observed values
        let receipt: [String: Any] = [
            "schema": "aiapp-mobile-behavior-receipt-v1",
            "pluginId": "device-file-reader",
            "version": "1.1.0",
            "platform": "ios",
            "runNonce": runNonce,
            "targetBundleId": targetBundleId,
            "ready": [
                "passed": true,
                "plugin": observedPlugin,
            ],
            "cancel": [
                "passed": true,
                "bytes": observedCancelBytes,
                "handleIssued": observedCancelHandleIssued,
            ],
            "select": [
                "passed": true,
                "handleScheme": observedHandleScheme,
                "handleFingerprint": observedHandleFp,
                "utf8Bytes": observedUtf8Bytes,
                "sha256Prefix16": observedSha256Prefix16,
                "sha256Full": observedSha256Full,
            ],
            "read": [
                "passed": true,
                "handleFingerprint": observedHandleFp,
                "utf8Bytes": observedUtf8Bytes,
                "sha256Prefix16": observedSha256Prefix16,
                "sha256Full": observedSha256Full,
            ],
            "release": [
                "passed": true,
                "released": observedReleased,
                "rereadCode": observedRereadCode,
                "handleFingerprint": observedReleaseHandleFp,
                "rereadHandleFingerprint": observedRereadHandleFp,
            ],
            "unauth": [
                "passed": true,
                "pathDenied": true,
                "handleDenied": true,
            ],
        ]

        let jsonData = try JSONSerialization.data(withJSONObject: receipt, options: [.sortedKeys])
        guard let jsonString = String(data: jsonData, encoding: .utf8) else {
            recordFailure("emit_receipt", message: "Failed to serialize receipt JSON")
            return
        }
        print("[AIAPP_IOS_BEHAVIOR_RECEIPT] \(jsonString)")
        fflush(stdout)
    }
}
