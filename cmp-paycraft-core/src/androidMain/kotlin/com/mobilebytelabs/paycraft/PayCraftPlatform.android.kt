package com.mobilebytelabs.paycraft

import android.app.Activity
import android.app.Application
import android.content.Intent
import android.net.Uri
import android.os.Bundle
import androidx.security.crypto.EncryptedSharedPreferences
import androidx.security.crypto.MasterKey
import com.mobilebytelabs.paycraft.debug.PayCraftLogLevel
import com.mobilebytelabs.paycraft.debug.platformLog
import com.mobilebytelabs.paycraft.platform.DeviceTokenStore
import com.russhwolf.settings.Settings
import com.russhwolf.settings.SharedPreferencesSettings
import kotlinx.coroutines.channels.BufferOverflow
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.SharedFlow
import kotlinx.coroutines.flow.asSharedFlow
import java.lang.ref.WeakReference

actual object PayCraftPlatform {
    private var appContext: android.content.Context? = null

    @Volatile
    private var currentActivityRef: WeakReference<Activity>? = null

    fun init(context: android.content.Context) {
        appContext = context.applicationContext
        DeviceTokenStore.init(context.applicationContext)
    }

    /**
     * The captured Application context, or null if [init] never ran (startup
     * Initializer disabled and no manual handoff). Used by the auto-wired
     * default native billing client so a commonMain-only consumer gets real
     * Google Play Billing with no androidMain wiring.
     */
    internal fun applicationContextOrNull(): android.content.Context? = appContext

    /** The current foreground [Activity] (or null), tracked via [startActivityTracking]. */
    internal fun currentActivityOrNull(): Activity? = currentActivityRef?.get()

    private val pauses = MutableSharedFlow<Unit>(extraBufferCapacity = 1, onBufferOverflow = BufferOverflow.DROP_OLDEST)
    private val resumes =
        MutableSharedFlow<Unit>(extraBufferCapacity = 1, onBufferOverflow = BufferOverflow.DROP_OLDEST)

    /**
     * Every Activity pause / resume, for a flow that has to wait on the user — the notification-permission dialog
     * pauses the foreground Activity and the user's answer resumes it.
     */
    internal val activityPauses: SharedFlow<Unit> = pauses.asSharedFlow()
    internal val activityResumes: SharedFlow<Unit> = resumes.asSharedFlow()

    /**
     * Register foreground-Activity tracking on [app] so `launchBillingFlow` can
     * resolve the resumed Activity WITHOUT the consumer supplying an
     * activityProvider. Called once by [PayCraftInitializer] at app start;
     * idempotent-safe (a second registration just adds a second callback that
     * writes the same ref). Uses a WeakReference so a finished Activity is not
     * leaked.
     */
    internal fun startActivityTracking(app: Application) {
        app.registerActivityLifecycleCallbacks(object : Application.ActivityLifecycleCallbacks {
            // Started-activity count → a background→foreground transition. The very first start is
            // skipped: process start already syncs in the billing manager's init.
            private var started = 0
            private var seenFirstStart = false

            override fun onActivityStarted(activity: Activity) {
                if (started++ == 0) {
                    if (seenFirstStart) PayCraft.onAppForegrounded() else seenFirstStart = true
                }
            }

            override fun onActivityStopped(activity: Activity) {
                if (started > 0) started--
            }

            override fun onActivityResumed(activity: Activity) {
                currentActivityRef = WeakReference(activity)
                resumes.tryEmit(Unit)
            }

            override fun onActivityPaused(activity: Activity) {
                if (currentActivityRef?.get() === activity) currentActivityRef = null
                pauses.tryEmit(Unit)
            }

            override fun onActivityCreated(activity: Activity, savedInstanceState: Bundle?) = Unit
            override fun onActivitySaveInstanceState(activity: Activity, outState: Bundle) = Unit
            override fun onActivityDestroyed(activity: Activity) = Unit
        })
    }

    /**
     * Creates an encrypted [Settings] instance backed by EncryptedSharedPreferences.
     * Use this when overriding the PayCraftStore Koin binding:
     *
     * ```kotlin
     * single<PayCraftStore> {
     *     PayCraftSettingsStore(PayCraftPlatform.encryptedSettings(context))
     * }
     * ```
     */
    fun encryptedSettings(context: android.content.Context): Settings {
        val masterKey = MasterKey.Builder(context)
            .setKeyScheme(MasterKey.KeyScheme.AES256_GCM)
            .build()
        val prefs = EncryptedSharedPreferences.create(
            context,
            "paycraft_secure_settings",
            masterKey,
            EncryptedSharedPreferences.PrefKeyEncryptionScheme.AES256_SIV,
            EncryptedSharedPreferences.PrefValueEncryptionScheme.AES256_GCM,
        )
        return SharedPreferencesSettings(prefs)
    }

    actual fun openUrl(url: String, onResult: (Boolean) -> Unit) {
        val context = appContext ?: run {
            logE("PayCraftPlatform") {
                "Android context not initialized. Call PayCraftPlatform.init(context) first."
            }
            onResult(false)
            return
        }
        val intent = Intent(Intent.ACTION_VIEW, Uri.parse(url)).apply {
            addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        }
        // No browser (or no handler for the scheme) throws here; that is the only refusal Android reports.
        val accepted = runCatching { context.startActivity(intent) }
            .onFailure { logE("PayCraftPlatform") { "no activity can open $url: ${it.message}" } }
            .isSuccess
        onResult(accepted)
    }
}

// ── Logging shim ─────────────────────────────────────────────────────────────
// Kermit was removed from PayCraft: it was a published transitive dependency doing nothing this
// SDK does not already do itself, and its version skewed against consumers (PayCraft 2.1.0 vs
// reels-downloader 2.0.8 crashed at launch on Logger$Companion.d$default; holding at the
// consumer's 2.0.5 broke this file with overload ambiguity). A dependency the SDK does not need
// cannot skew, so it is gone rather than pinned.
//
// These keep Kermit's exact call SHAPE — `logD(TAG) { "..." }` — so every existing trailing lambda
// is untouched and the message is still built lazily, only when logging is on.
private inline fun logD(tag: String, message: () -> String) = platformLog(PayCraftLogLevel.DEBUG, tag, message())

private inline fun logW(tag: String, message: () -> String) = platformLog(PayCraftLogLevel.WARN, tag, message())

private inline fun logE(tag: String, message: () -> String) = platformLog(PayCraftLogLevel.ERROR, tag, message())
