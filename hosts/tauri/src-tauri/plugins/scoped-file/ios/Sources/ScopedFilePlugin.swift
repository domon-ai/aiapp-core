import Foundation
import Tauri
import UIKit
import UniformTypeIdentifiers

private struct ReadScopedBookmarkArgs: Decodable {
    let bookmarkBase64: String
}

private struct ReleaseScopedBookmarkArgs: Decodable {
    let bookmarkBase64: String
}

private struct ActiveBookmarkEntry {
    let bookmarkData: Data
    let displayName: String
}

@available(iOS 14.0, *)
@objc public class ScopedFilePlugin: Plugin, UIDocumentPickerDelegate {
    private let lock = NSLock()
    private var activeBookmarks: [String: ActiveBookmarkEntry] = [:]
    private var pendingSelectInvoke: Invoke?

    @objc public func selectScopedFile(_ invoke: Invoke) {
        lock.lock()
        if pendingSelectInvoke != nil {
            lock.unlock()
            invoke.reject("A file picker session is already active")
            return
        }
        pendingSelectInvoke = invoke
        lock.unlock()

        DispatchQueue.main.async { [weak self] in
            guard let self = self else { return }
            guard let presenter = self.resolvePresenterViewController() else {
                self.finishPendingSelectWithError("PickerUnavailable: no active UIViewController to present UIDocumentPickerViewController")
                return
            }

            let picker = UIDocumentPickerViewController(forOpeningContentTypes: [.item], asCopy: false)
            picker.delegate = self
            picker.allowsMultipleSelection = false
            presenter.present(picker, animated: true, completion: nil)
        }
    }

    @objc public func readScopedBookmark(_ invoke: Invoke) {
        do {
            let args = try invoke.parseArgs(ReadScopedBookmarkArgs.self)
            guard !args.bookmarkBase64.isEmpty else {
                invoke.reject("InvalidInput: bookmarkBase64 must not be empty")
                return
            }

            lock.lock()
            let entry = activeBookmarks[args.bookmarkBase64]
            lock.unlock()

            guard let authorized = entry else {
                NSLog("[aiapp-bridge:ios] read_denied_unauth")
                invoke.reject("Unauthorized: bookmark is not registered or has been released")
                return
            }

            var isStale = false
            let url = try URL(
                resolvingBookmarkData: authorized.bookmarkData,
                options: .withoutUI,
                relativeTo: nil,
                bookmarkDataIsStale: &isStale
            )

            guard url.startAccessingSecurityScopedResource() else {
                NSLog("[aiapp-bridge:ios] read_denied_unauth")
                invoke.reject("Unauthorized: startAccessingSecurityScopedResource returned false")
                return
            }
            defer {
                url.stopAccessingSecurityScopedResource()
            }

            let fileData = try Data(contentsOf: url)
            NSLog("[aiapp-bridge:ios] read_ok bytes=\(fileData.count) stale=\(isStale)")
            invoke.resolve([
                "base64": fileData.base64EncodedString(),
                "utf8Bytes": fileData.count,
                "isStale": isStale
            ])
        } catch {
            invoke.reject("IoError: failed to read security-scoped bookmark: \(error.localizedDescription)")
        }
    }

    @objc public func releaseScopedBookmark(_ invoke: Invoke) {
        do {
            let args = try invoke.parseArgs(ReleaseScopedBookmarkArgs.self)
            guard !args.bookmarkBase64.isEmpty else {
                invoke.reject("InvalidInput: bookmarkBase64 must not be empty")
                return
            }

            lock.lock()
            let removed = activeBookmarks.removeValue(forKey: args.bookmarkBase64)
            lock.unlock()

            if let entry = removed {
                var isStale = false
                if let url = try? URL(
                    resolvingBookmarkData: entry.bookmarkData,
                    options: .withoutUI,
                    relativeTo: nil,
                    bookmarkDataIsStale: &isStale
                ) {
                    url.stopAccessingSecurityScopedResource()
                }
            }

            NSLog("[aiapp-bridge:ios] release_ok released=\(removed != nil)")
            invoke.resolve([
                "released": removed != nil
            ])
        } catch {
            invoke.reject("InvalidInput: \(error.localizedDescription)")
        }
    }

    // MARK: - UIDocumentPickerDelegate

    public func documentPickerWasCancelled(_ controller: UIDocumentPickerViewController) {
        guard let invoke = takePendingSelectInvoke() else { return }
        NSLog("[aiapp-bridge:ios] select_cancelled")
        invoke.resolve([
            "status": "cancelled"
        ])
    }

    public func documentPicker(_ controller: UIDocumentPickerViewController, didPickDocumentsAt urls: [URL]) {
        guard let invoke = takePendingSelectInvoke() else { return }
        guard let url = urls.first else {
            NSLog("[aiapp-bridge:ios] select_cancelled")
            invoke.resolve([
                "status": "cancelled"
            ])
            return
        }

        guard url.startAccessingSecurityScopedResource() else {
            invoke.reject("Unauthorized: failed to start accessing security-scoped resource")
            return
        }
        defer {
            url.stopAccessingSecurityScopedResource()
        }

        do {
            let bookmarkData = try url.bookmarkData(
                options: .minimalBookmark,
                includingResourceValuesForKeys: nil,
                relativeTo: nil
            )
            let bookmarkBase64 = bookmarkData.base64EncodedString()
            let displayName = url.lastPathComponent

            lock.lock()
            activeBookmarks[bookmarkBase64] = ActiveBookmarkEntry(
                bookmarkData: bookmarkData,
                displayName: displayName
            )
            lock.unlock()

            NSLog("[aiapp-bridge:ios] select_granted")
            invoke.resolve([
                "status": "selected",
                "bookmarkBase64": bookmarkBase64,
                "displayName": displayName
            ])
        } catch {
            invoke.reject("IoError: failed to create minimal security-scoped bookmark: \(error.localizedDescription)")
        }
    }

    // MARK: - Helpers

    private func takePendingSelectInvoke() -> Invoke? {
        lock.lock()
        let invoke = pendingSelectInvoke
        pendingSelectInvoke = nil
        lock.unlock()
        return invoke
    }

    private func finishPendingSelectWithError(_ message: String) {
        guard let invoke = takePendingSelectInvoke() else { return }
        invoke.reject(message)
    }

    private func resolvePresenterViewController() -> UIViewController? {
        if let vc = self.manager.viewController {
            return vc
        }
        let scenes = UIApplication.shared.connectedScenes
            .compactMap { $0 as? UIWindowScene }
            .filter { $0.activationState == .foregroundActive || $0.activationState == .foregroundInactive }
        for scene in scenes {
            if let root = scene.windows.first(where: { $0.isKeyWindow })?.rootViewController ?? scene.windows.first?.rootViewController {
                var top = root
                while let presented = top.presentedViewController {
                    top = presented
                }
                return top
            }
        }
        return nil
    }
}

@available(iOS 14.0, *)
@_cdecl("init_plugin_scoped_file")
public func initPlugin() -> Plugin {
    return ScopedFilePlugin()
}
