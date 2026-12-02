package com.aiapp.scopedfile

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class ScopedFileGuardTest {
    @Test
    fun permitsValidContentUri() {
        assertTrue(
            ScopedFileGuard.isPermittedContentUri(
                "content://com.android.providers.downloads/document/1"
            )
        )
    }

    @Test
    fun rejectsNonContentAndEmptyUris() {
        assertFalse(ScopedFileGuard.isPermittedContentUri("file:///etc/passwd"))
        assertFalse(ScopedFileGuard.isPermittedContentUri(""))
        assertFalse(ScopedFileGuard.isPermittedContentUri("content://"))
        assertFalse(ScopedFileGuard.isPermittedContentUri("/etc/hostname"))
    }

    @Test
    fun grantStoreMintsLooksUpAndReleasesGrants() {
        val store = ScopedGrantStore()
        val uri = "content://com.android.providers.downloads/document/1"

        assertFalse(store.hasGrant(uri))

        store.recordGrant(uri = uri, displayName = "sample.txt", persistableGranted = true)
        assertTrue(store.hasGrant(uri))

        val released = store.releaseGrant(uri)
        assertNotNull(released)
        assertEquals(uri, released?.uri)
        assertEquals("sample.txt", released?.displayName)
        assertEquals(true, released?.persistableGranted)

        assertFalse(store.hasGrant(uri))
        assertNull(store.releaseGrant(uri))
    }
}
