package com.aiapp.scopedfile

import java.util.concurrent.ConcurrentHashMap

internal data class GrantRecord(
    val uri: String,
    val displayName: String?,
    val persistableGranted: Boolean
)

object ScopedFileGuard {
    fun isPermittedContentUri(uri: String): Boolean =
        uri.startsWith("content://") && uri.length > "content://".length
}

class ScopedGrantStore {
    private val grants = ConcurrentHashMap<String, GrantRecord>()

    fun recordGrant(uri: String, displayName: String?, persistableGranted: Boolean) {
        grants[uri] = GrantRecord(
            uri = uri,
            displayName = displayName,
            persistableGranted = persistableGranted
        )
    }

    fun hasGrant(uri: String): Boolean = grants.containsKey(uri)

    internal fun releaseGrant(uri: String): GrantRecord? = grants.remove(uri)
}
