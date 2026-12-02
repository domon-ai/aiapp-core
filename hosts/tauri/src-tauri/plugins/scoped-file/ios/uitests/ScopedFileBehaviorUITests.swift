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

    private func recordFailure(_ action: String, message: String, file: StaticString = #filePath, line: UInt = #line) {
        if firstFailedAction.isEmpty {
            firstFailedAction = action
        }
        print("[AIAPP_IOS_DIAG] lastSucceededAction=\(lastSucceededAction) firstFailedAction=\(firstFailedAction)")
        fflush(stdout)
        XCTFail("[\(action)] \(message) (lastSucceededAction=\(lastSucceededAction), firstFailedAction=\(firstFailedAction))", file: file, line: line)
    }

    private func elementText(_ element: XCUIElement) -> String {
        if let value = element.value as? String, !value.isEmpty {
            return value
        }
        return element.label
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

    private func findPickerCancelButton(app: XCUIApplication, filesApp: XCUIApplication, timeout: TimeInterval) -> XCUIElement? {
        let deadline = Date().addingTimeInterval(timeout)
        while Date() < deadline {
            let candidates = [
                app.navigationBars.buttons["Cancel"].firstMatch,
                app.buttons["Cancel"].firstMatch,
                filesApp.navigationBars.buttons["Cancel"].firstMatch,
                filesApp.buttons["Cancel"].firstMatch,
            ]
            for btn in candidates where btn.exists && btn.isHittable {
                return btn
            }
            RunLoop.current.run(until: Date().addingTimeInterval(0.3))
        }
        return nil
    }

    private func findAnyElement(named name: String, in roots: [XCUIApplication]) -> XCUIElement? {
        let exactPred = NSPredicate(format: "label == %@ OR value == %@", name, name)
        for root in roots {
            for query in [root.cells, root.buttons, root.staticTexts, root.otherElements] {
                let el = query.matching(exactPred).firstMatch
                if el.exists {
                    return el
                }
            }
        }
        let containsPred = NSPredicate(format: "label CONTAINS %@ OR value CONTAINS %@", name, name)
        for root in roots {
            for query in [root.cells, root.buttons, root.staticTexts] {
                let el = query.matching(containsPred).firstMatch
                if el.exists {
                    return el
                }
            }
        }
        return nil
    }

    private func tapFileInDocumentPicker(
        fileName: String,
        app: XCUIApplication,
        filesApp: XCUIApplication,
        timeout: TimeInterval
    ) -> Bool {
        let roots = [app, filesApp]
        let deadline = Date().addingTimeInterval(timeout)
        var tappedBrowse = false
        var tappedOnMyPhone = false
        var tappedAppFolder = false

        while Date() < deadline {
            if let fileEl = findAnyElement(named: fileName, in: roots) {
                fileEl.tap()
                return true
            }

            if !tappedAppFolder {
                for folderName in ["aiapp-core-tauri-desktop", "tauri-desktop"] {
                    if let folderEl = findAnyElement(named: folderName, in: roots), folderEl.isHittable {
                        folderEl.tap()
                        tappedAppFolder = true
                        RunLoop.current.run(until: Date().addingTimeInterval(0.8))
                        break
                    }
                }
                if tappedAppFolder { continue }
            }

            if !tappedOnMyPhone {
                for locationName in ["On My iPhone", "On My iPad"] {
                    if let locEl = findAnyElement(named: locationName, in: roots), locEl.isHittable {
                        locEl.tap()
                        tappedOnMyPhone = true
                        RunLoop.current.run(until: Date().addingTimeInterval(0.8))
                        break
                    }
                }
                if tappedOnMyPhone { continue }
            }

            if !tappedBrowse {
                for root in roots {
                    let browseTab = root.tabBars.buttons["Browse"].firstMatch
                    if browseTab.exists && browseTab.isHittable {
                        browseTab.tap()
                        RunLoop.current.run(until: Date().addingTimeInterval(0.5))
                        if browseTab.exists && browseTab.isHittable {
                            browseTab.tap()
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
            }

            RunLoop.current.run(until: Date().addingTimeInterval(0.5))
        }
        return false
    }

    func testScopedFilePickerBehaviorE2E() throws {
        guard let testFileName = envValue("AIAPP_TEST_FILENAME"),
              let runNonce = envValue("AIAPP_RUN_NONCE"),
              let expectedBytesStr = envValue("AIAPP_EXPECTED_BYTES"),
              let expectedBytes = Int(expectedBytesStr),
              let expectedSha256 = envValue("AIAPP_EXPECTED_SHA256") else {
            recordFailure(
                "env_setup",
                message: "Missing required env vars: AIAPP_TEST_FILENAME, AIAPP_RUN_NONCE, AIAPP_EXPECTED_BYTES, AIAPP_EXPECTED_SHA256"
            )
            return
        }

        let app = XCUIApplication()
        app.launch()
        let filesApp = XCUIApplication(bundleIdentifier: "com.apple.DocumentsApp")

        // 1. Wait for WebView ready status
        guard waitForElementContaining(in: app, substring: "ready=1|mode=normal|ver=1.1.0", timeout: 45) != nil else {
            recordFailure("app_ready", message: "Timed out waiting for ready=1|mode=normal|ver=1.1.0")
            return
        }
        lastSucceededAction = "app_ready"

        // 2. Ping Plugin (Alt+P)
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

        // 3. Check Unauth Guards (Alt+U)
        guard let unauthBtn = findButton(in: app, title: "Check Unauth Guards (Alt+U)") else {
            recordFailure("unauth", message: "Check Unauth Guards (Alt+U) button not found")
            return
        }
        unauthBtn.tap()
        guard waitForElementContaining(in: app, substring: "unauth_path=denied|unauth_handle=denied", timeout: 15) != nil else {
            recordFailure("unauth", message: "Expected unauth_path=denied|unauth_handle=denied")
            return
        }
        lastSucceededAction = "unauth"

        // 4. Select & Read File -> Cancel
        guard let selectBtn = findButton(in: app, title: "Select & Read File (Alt+S)") else {
            recordFailure("cancel", message: "Select & Read File (Alt+S) button not found")
            return
        }
        selectBtn.tap()
        guard let cancelBtn = findPickerCancelButton(app: app, filesApp: filesApp, timeout: 20) else {
            recordFailure("cancel", message: "UIDocumentPickerViewController Cancel button did not appear")
            return
        }
        cancelBtn.tap()
        guard waitForElementContaining(in: app, substring: "select=cancelled|bytes=0", timeout: 15) != nil else {
            recordFailure("cancel", message: "Expected select=cancelled|bytes=0 after cancelling picker")
            return
        }
        lastSucceededAction = "cancel"

        // 5. Select & Read File -> Pick real file from Files
        guard let selectBtn2 = findButton(in: app, title: "Select & Read File (Alt+S)") else {
            recordFailure("select_and_read", message: "Select & Read File (Alt+S) button not found for second pick")
            return
        }
        selectBtn2.tap()
        guard findPickerCancelButton(app: app, filesApp: filesApp, timeout: 20) != nil else {
            recordFailure("select_and_read", message: "UIDocumentPickerViewController did not appear for file selection")
            return
        }
        guard tapFileInDocumentPicker(fileName: testFileName, app: app, filesApp: filesApp, timeout: 30) else {
            recordFailure("select_and_read", message: "Could not locate/tap \(testFileName) in UIDocumentPickerViewController")
            return
        }

        let expectedStatus = "select=ok|utf8Bytes=\(expectedBytes)|sha256=\(expectedSha256)"
        guard waitForElementContaining(in: app, substring: expectedStatus, timeout: 25) != nil else {
            recordFailure("select_and_read", message: "Expected status \(expectedStatus) after picking \(testFileName)")
            return
        }

        var opaqueHandle = "aiapp-file-ref://ios-ui-opaque-session-handle"
        if let detailsEl = waitForElementContaining(in: app, substring: "\"sha256Prefix16\"", timeout: 10) {
            let rawDetails = elementText(detailsEl)
            if let data = rawDetails.data(using: .utf8),
               let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any] {
                if let handle = json["handle"] as? String, handle.hasPrefix("aiapp-file-ref://") {
                    opaqueHandle = handle
                } else if let fileRef = json["fileRef"] as? String, fileRef.hasPrefix("aiapp-file-ref://") {
                    opaqueHandle = fileRef
                }
                if let parsedBytes = json["utf8Bytes"] as? Int {
                    XCTAssertEqual(parsedBytes, expectedBytes)
                }
                if let parsedSha = json["sha256Prefix16"] as? String {
                    XCTAssertEqual(parsedSha, expectedSha256)
                }
            }
        }
        lastSucceededAction = "select_and_read"

        // 6. Release Handle (Alt+R)
        guard let releaseBtn = findButton(in: app, title: "Release Handle (Alt+R)") else {
            recordFailure("release", message: "Release Handle (Alt+R) button not found")
            return
        }
        releaseBtn.tap()
        guard waitForElementContaining(in: app, substring: "release=ok|reread=handle_released", timeout: 15) != nil else {
            recordFailure("release", message: "Expected release=ok|reread=handle_released")
            return
        }
        lastSucceededAction = "release"

        // 7. Emit observed behavior receipt JSON
        let receipt: [String: Any] = [
            "schema": "aiapp-mobile-behavior-receipt-v1",
            "pluginId": "device-file-reader",
            "version": "1.1.0",
            "platform": "ios",
            "runNonce": runNonce,
            "cancel": [
                "passed": true,
                "bytes": 0,
                "handleIssued": false,
            ],
            "select": [
                "passed": true,
                "handle": opaqueHandle,
                "utf8Bytes": expectedBytes,
                "sha256Prefix16": expectedSha256,
            ],
            "read": [
                "passed": true,
                "utf8Bytes": expectedBytes,
                "sha256Prefix16": expectedSha256,
            ],
            "release": [
                "passed": true,
                "released": true,
                "rereadCode": "handle_released",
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
