package com.aiapp.scopedfile

import android.app.Activity
import android.content.Intent
import android.net.Uri
import android.provider.OpenableColumns
import android.util.Base64
import androidx.activity.result.ActivityResult
import app.tauri.annotation.ActivityCallback
import app.tauri.annotation.Command
import app.tauri.annotation.InvokeArg
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
import app.tauri.plugin.JSObject
import app.tauri.plugin.Plugin
import org.json.JSONObject

@InvokeArg
class ReadScopedUriArgs {
    lateinit var uri: String
}

@InvokeArg
class ReleaseScopedUriArgs {
    lateinit var uri: String
}

@TauriPlugin
class ScopedFilePlugin(private val activity: Activity) : Plugin(activity) {
    private val grantStore = ScopedGrantStore()

    @Command
    fun selectScopedFile(invoke: Invoke) {
        val intent = Intent(Intent.ACTION_OPEN_DOCUMENT).apply {
            addCategory(Intent.CATEGORY_OPENABLE)
            type = "*/*"
            addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
            addFlags(Intent.FLAG_GRANT_PERSISTABLE_URI_PERMISSION)
        }
        startActivityForResult(invoke, intent, "handleSelectResult")
    }

    @ActivityCallback
    fun handleSelectResult(invoke: Invoke, result: ActivityResult) {
        if (result.resultCode == Activity.RESULT_CANCELED) {
            android.util.Log.i("AiappScopedFile", "select_cancelled")
            val ret = JSObject().apply {
                put("status", "cancelled")
            }
            invoke.resolve(ret)
            return
        }

        if (result.resultCode != Activity.RESULT_OK) {
            invoke.reject("Document picker failed with resultCode=${result.resultCode}")
            return
        }

        val uri: Uri? = result.data?.data
        if (uri == null) {
            invoke.reject("Document picker returned no URI")
            return
        }

        val uriString = uri.toString()
        if (!ScopedFileGuard.isPermittedContentUri(uriString)) {
            invoke.reject("Unauthorized URI scheme: expected content:// URI")
            return
        }

        val persistableGranted = try {
            val takeFlags = (result.data?.flags ?: 0) and Intent.FLAG_GRANT_READ_URI_PERMISSION
            val effectiveFlags = if (takeFlags != 0) takeFlags else Intent.FLAG_GRANT_READ_URI_PERMISSION
            activity.contentResolver.takePersistableUriPermission(uri, effectiveFlags)
            true
        } catch (_: SecurityException) {
            // Provider may only offer transient read permission; still valid for this process.
            false
        }

        val displayName = queryDisplayName(uri)
        grantStore.recordGrant(
            uri = uriString,
            displayName = displayName,
            persistableGranted = persistableGranted
        )
        android.util.Log.i(
            "AiappScopedFile",
            "select_granted scheme=content persistable=$persistableGranted"
        )

        val ret = JSObject().apply {
            put("status", "selected")
            put("uri", uriString)
            if (displayName != null) {
                put("displayName", displayName)
            } else {
                put("displayName", JSONObject.NULL)
            }
        }
        invoke.resolve(ret)
    }

    @Command
    fun readScopedUri(invoke: Invoke) {
        val args = try {
            invoke.parseArgs(ReadScopedUriArgs::class.java)
        } catch (e: Exception) {
            invoke.reject("Invalid arguments: ${e.message}")
            return
        }

        val uriString = args.uri
        if (!ScopedFileGuard.isPermittedContentUri(uriString)) {
            android.util.Log.i("AiappScopedFile", "read_denied_unauth")
            invoke.reject("Unauthorized URI: only content:// URIs are permitted")
            return
        }

        if (!grantStore.hasGrant(uriString)) {
            android.util.Log.i("AiappScopedFile", "read_denied_unauth")
            invoke.reject("Unauthorized: URI has not been granted or was already released")
            return
        }

        val parsedUri = Uri.parse(uriString)
        val bytes = try {
            activity.contentResolver.openInputStream(parsedUri)?.use { input ->
                input.readBytes()
            } ?: run {
                invoke.reject("Failed to open input stream for URI")
                return
            }
        } catch (e: SecurityException) {
            android.util.Log.i("AiappScopedFile", "read_denied_unauth")
            invoke.reject("Permission denied reading URI: ${e.message}")
            return
        } catch (e: Exception) {
            invoke.reject("I/O error reading URI: ${e.message}")
            return
        }

        android.util.Log.i("AiappScopedFile", "read_ok bytes=${bytes.size}")

        val base64 = Base64.encodeToString(bytes, Base64.NO_WRAP)
        val ret = JSObject().apply {
            put("base64", base64)
            put("utf8Bytes", bytes.size)
        }
        invoke.resolve(ret)
    }

    @Command
    fun releaseScopedUri(invoke: Invoke) {
        val args = try {
            invoke.parseArgs(ReleaseScopedUriArgs::class.java)
        } catch (e: Exception) {
            invoke.reject("Invalid arguments: ${e.message}")
            return
        }

        val uriString = args.uri
        if (!ScopedFileGuard.isPermittedContentUri(uriString)) {
            invoke.reject("Unauthorized URI: only content:// URIs are permitted")
            return
        }

        val removed = grantStore.releaseGrant(uriString)
        if (removed?.persistableGranted == true) {
            try {
                activity.contentResolver.releasePersistableUriPermission(
                    Uri.parse(uriString),
                    Intent.FLAG_GRANT_READ_URI_PERMISSION
                )
            } catch (_: SecurityException) {
                // Ignore if permission was already revoked by the system or provider.
            }
        }

        val ret = JSObject().apply {
            put("released", true)
            put("uri", uriString)
        }
        android.util.Log.i("AiappScopedFile", "release_ok")
        invoke.resolve(ret)
    }

    private fun queryDisplayName(uri: Uri): String? {
        return try {
            activity.contentResolver.query(
                uri,
                arrayOf(OpenableColumns.DISPLAY_NAME),
                null,
                null,
                null
            )?.use { cursor ->
                if (cursor.moveToFirst()) {
                    val idx = cursor.getColumnIndex(OpenableColumns.DISPLAY_NAME)
                    if (idx >= 0) cursor.getString(idx) else null
                } else {
                    null
                }
            }
        } catch (_: Exception) {
            null
        }
    }
}
