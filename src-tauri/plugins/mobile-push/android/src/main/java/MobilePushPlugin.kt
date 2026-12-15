package jp.takos.mobile.push

import android.Manifest
import android.app.Activity
import android.app.Application
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.webkit.WebView
import androidx.activity.ComponentActivity
import androidx.activity.result.ActivityResultLauncher
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AppCompatActivity
import androidx.core.app.NotificationManagerCompat
import androidx.core.content.ContextCompat
import app.tauri.annotation.Command
import app.tauri.annotation.InvokeArg
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
import app.tauri.plugin.JSObject
import app.tauri.plugin.Plugin
import com.google.firebase.FirebaseApp
import com.google.firebase.installations.FirebaseInstallations
import com.google.firebase.messaging.FirebaseMessaging
import java.lang.ref.WeakReference
import java.util.concurrent.atomic.AtomicBoolean

private const val TAP_HANDLED_EXTRA = "jp.takos.mobile.push.TAP_HANDLED"
private const val MAX_INSTALLATION_ID_LENGTH = 4096
private const val REGISTRATION_REQUEST_TIMEOUT_MILLIS = 20_000L

@InvokeArg
class PushEventRequest {
    var event: String = ""
}

@TauriPlugin
class MobilePushPlugin(activity: Activity) : Plugin(activity) {
    private val hostActivityClass = activity.javaClass
    private val application: Application = activity.application
    private val applicationContext = activity.applicationContext
    private val lifecycleRegistered = AtomicBoolean(false)
    private val mainHandler = Handler(Looper.getMainLooper())
    private val permissionLock = Any()

    @Volatile
    private var currentActivityRef: WeakReference<Activity> = WeakReference(activity)
    private var permissionLauncherActivityRef: WeakReference<ComponentActivity>? = null
    private var permissionLauncher: ActivityResultLauncher<String>? = null
    private val pendingPermissionInvokes = mutableListOf<Invoke>()
    private var permissionRequestInFlight = false

    private val activityLifecycleCallbacks =
        object : Application.ActivityLifecycleCallbacks {
            override fun onActivityCreated(
                next: Activity,
                savedInstanceState: Bundle?,
            ) {
                // Do not re-attach in onActivityCreated: if Tauri replaces the
                // plugin instance during the new Activity's onCreate, the
                // replacement's load() will retire this instance before
                // onActivityStarted/onActivityResumed runs.
                if (MobilePushRuntime.isRetired(this@MobilePushPlugin)) {
                    retirePermissionLauncher(null, cancelPending = true)
                    unregisterLifecycleCallbacks()
                }
            }

            override fun onActivityStarted(next: Activity) {
                adoptLiveActivityIfRetained(next)
            }

            override fun onActivityResumed(next: Activity) {
                adoptLiveActivityIfRetained(next)
            }

            override fun onActivityPaused(next: Activity) {}

            override fun onActivityStopped(next: Activity) {}

            override fun onActivitySaveInstanceState(
                next: Activity,
                outState: Bundle,
            ) {}

            override fun onActivityDestroyed(destroyed: Activity) {
                handleDestroyedActivity(destroyed)
            }
        }

    private fun ensureLifecycleRegistered() {
        if (lifecycleRegistered.compareAndSet(false, true)) {
            application.registerActivityLifecycleCallbacks(activityLifecycleCallbacks)
        }
    }

    private fun unregisterLifecycleCallbacks() {
        if (lifecycleRegistered.compareAndSet(true, false)) {
            application.unregisterActivityLifecycleCallbacks(activityLifecycleCallbacks)
        }
    }

    private fun liveActivity(): Activity? =
        currentActivityRef.get()?.takeUnless { it.isDestroyed || it.isFinishing }

    private fun handleDestroyedActivity(destroyed: Activity) {
        if (MobilePushRuntime.isRetired(this)) {
            retirePermissionLauncher(destroyed, cancelPending = true)
            unregisterLifecycleCallbacks()
            return
        }
        val isCurrent = currentActivityRef.get() === destroyed
        if (!isCurrent) return
        val finalTeardown = destroyed.isFinishing && !destroyed.isChangingConfigurations
        retirePermissionLauncher(
            destroyed,
            cancelPending = true,
        )
        currentActivityRef = WeakReference(null)
        MobilePushRuntime.detach(this, finalTeardown = finalTeardown)
        if (finalTeardown) {
            unregisterLifecycleCallbacks()
        }
    }

    private fun adoptLiveActivityIfRetained(next: Activity) {
        if (MobilePushRuntime.isRetired(this)) {
            retirePermissionLauncher(null, cancelPending = true)
            unregisterLifecycleCallbacks()
            return
        }
        if (next.javaClass != hostActivityClass) return
        val replacedActivity = next !== currentActivityRef.get()
        currentActivityRef = WeakReference(next)
        bindPermissionLauncher(next)
        MobilePushRuntime.attach(
            this,
            resetListeners = replacedActivity,
        )
        handleNotificationTap(next.intent)
    }

    private fun bindPermissionLauncher(target: Activity) {
        val componentActivity = target as? ComponentActivity ?: return
        val cancelledInvokes = synchronized(permissionLock) {
            if (
                permissionLauncherActivityRef?.get() === componentActivity &&
                permissionLauncher != null
            ) {
                return
            }
            permissionLauncher?.unregister()
            permissionLauncher = null
            permissionLauncherActivityRef = null
            val abandoned =
                if (permissionRequestInFlight) {
                    permissionRequestInFlight = false
                    val copy = pendingPermissionInvokes.toList()
                    pendingPermissionInvokes.clear()
                    copy
                } else {
                    emptyList()
                }
            if (!componentActivity.isDestroyed && !componentActivity.isFinishing) {
                val key =
                    "jp.takos.mobile.push.POST_NOTIFICATIONS.${System.identityHashCode(this)}.${System.identityHashCode(componentActivity)}"
                permissionLauncherActivityRef = WeakReference(componentActivity)
                permissionLauncher =
                    componentActivity.activityResultRegistry.register(
                        key,
                        ActivityResultContracts.RequestPermission(),
                    ) { granted: Boolean ->
                        onNotificationPermissionResult(granted)
                    }
            }
            abandoned
        }
        for (pending in cancelledInvokes) {
            pending.reject("Notification permission request was interrupted.")
        }
    }

    private fun retirePermissionLauncher(
        destroyed: Activity?,
        cancelPending: Boolean,
    ) {
        val cancelledInvokes = synchronized(permissionLock) {
            val bound = permissionLauncherActivityRef?.get()
            if (destroyed == null || bound == null || bound === destroyed) {
                permissionLauncher?.unregister()
                permissionLauncher = null
                permissionLauncherActivityRef = null
            }
            if (cancelPending && permissionRequestInFlight) {
                permissionRequestInFlight = false
                val copy = pendingPermissionInvokes.toList()
                pendingPermissionInvokes.clear()
                copy
            } else {
                emptyList()
            }
        }
        for (pending in cancelledInvokes) {
            pending.reject("Notification permission request was interrupted.")
        }
    }

    private fun onNotificationPermissionResult(granted: Boolean) {
        val invokes = synchronized(permissionLock) {
            permissionRequestInFlight = false
            val copy = pendingPermissionInvokes.toList()
            pendingPermissionInvokes.clear()
            copy
        }
        for (pending in invokes) {
            resolvePermission(pending, granted)
        }
    }

    private fun onNotificationPermissionLaunchFailed() {
        val invokes = synchronized(permissionLock) {
            permissionRequestInFlight = false
            val copy = pendingPermissionInvokes.toList()
            pendingPermissionInvokes.clear()
            copy
        }
        for (pending in invokes) {
            pending.reject("Notification permission request could not be launched.")
        }
    }

    override fun load(webView: WebView) {
        super.load(webView)
        val target = (webView.context as? Activity) ?: currentActivityRef.get()
        if (target != null) {
            currentActivityRef = WeakReference(target)
            ensureLifecycleRegistered()
            bindPermissionLauncher(target)
        }
        MobilePushRuntime.attach(this, resetListeners = true)
        handleNotificationTap(target?.intent)
    }

    override fun onNewIntent(intent: Intent) {
        if (MobilePushRuntime.isRetired(this)) return
        if (liveActivity() != null) {
            MobilePushRuntime.attach(this)
        }
        handleNotificationTap(intent)
    }

    override fun onRestart(activity: AppCompatActivity) {
        if (MobilePushRuntime.isRetired(this)) return
        currentActivityRef = WeakReference(activity)
        ensureLifecycleRegistered()
        bindPermissionLauncher(activity)
        MobilePushRuntime.attach(this)
        handleNotificationTap(activity.intent)
    }

    override fun onResume() {
        if (MobilePushRuntime.isRetired(this)) return
        val live = liveActivity() ?: return
        bindPermissionLauncher(live)
        MobilePushRuntime.attach(this)
        handleNotificationTap(live.intent)
    }

    override fun onDestroy(activity: AppCompatActivity) {
        handleDestroyedActivity(activity)
    }

    @Command
    fun requestPermission(invoke: Invoke) {
        MobilePushRuntime.runOnMainThread {
            val liveActivity = liveActivity()
            if (liveActivity == null) {
                invoke.reject("Activity is unavailable for notification permission request.")
                return@runOnMainThread
            }
            if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) {
                val enabled =
                    NotificationManagerCompat.from(liveActivity).areNotificationsEnabled()
                resolvePermission(invoke, enabled)
                return@runOnMainThread
            }
            val alreadyGranted =
                ContextCompat.checkSelfPermission(
                    liveActivity,
                    Manifest.permission.POST_NOTIFICATIONS,
                ) == PackageManager.PERMISSION_GRANTED
            if (alreadyGranted) {
                val enabled =
                    NotificationManagerCompat.from(liveActivity).areNotificationsEnabled()
                resolvePermission(invoke, enabled)
                return@runOnMainThread
            }
            bindPermissionLauncher(liveActivity)
            val launcher = synchronized(permissionLock) {
                if (permissionLauncherActivityRef?.get() !== liveActivity) null
                else permissionLauncher
            }
            if (launcher == null) {
                invoke.reject("Notification permission launcher is unavailable.")
                return@runOnMainThread
            }
            val shouldLaunch = synchronized(permissionLock) {
                pendingPermissionInvokes.add(invoke)
                if (permissionRequestInFlight) {
                    false
                } else {
                    permissionRequestInFlight = true
                    true
                }
            }
            if (shouldLaunch) {
                try {
                    launcher.launch(Manifest.permission.POST_NOTIFICATIONS)
                } catch (_: IllegalStateException) {
                    onNotificationPermissionLaunchFailed()
                }
            }
        }
    }

    @Command
    fun getToken(invoke: Invoke) {
        MobilePushRuntime.runOnMainThread {
            if (!isFirebaseInitialized()) {
                invoke.reject("FCM is not configured for this build.")
                return@runOnMainThread
            }
            val generation = MobilePushRuntime.beginRegistration()
            val registrationTask =
                try {
                    FirebaseMessaging.getInstance().register()
                } catch (_: IllegalStateException) {
                    MobilePushRuntime.disableRegistrationIfCurrent(generation)
                    invoke.reject("FCM is not configured for this build.")
                    return@runOnMainThread
                }
            val completed = AtomicBoolean(false)
            val timeout = Runnable {
                if (completed.compareAndSet(false, true)) {
                    invoke.reject("FCM registration request timed out.")
                }
            }
            mainHandler.postDelayed(timeout, REGISTRATION_REQUEST_TIMEOUT_MILLIS)
            registrationTask.addOnCompleteListener { registration ->
                if (!MobilePushRuntime.isRegistrationCurrent(generation)) {
                    settleCancelledRegistration(invoke, completed, mainHandler, timeout)
                    ensureUnregisteredWhenInactive()
                    return@addOnCompleteListener
                }
                if (!registration.isSuccessful) {
                    disableFailedRegistration(generation, unregisterOnDevice = false)
                    settleUnavailableRegistration(invoke, completed, mainHandler, timeout)
                    return@addOnCompleteListener
                }
                val installationTask =
                    try {
                        if (!isFirebaseInitialized()) {
                            null
                        } else {
                            FirebaseInstallations.getInstance().id
                        }
                    } catch (_: IllegalStateException) {
                        null
                    }
                if (installationTask == null) {
                    disableFailedRegistration(generation, unregisterOnDevice = true)
                    settleUnavailableRegistration(invoke, completed, mainHandler, timeout)
                    return@addOnCompleteListener
                }
                installationTask.addOnCompleteListener { installation ->
                    if (!MobilePushRuntime.isRegistrationCurrent(generation)) {
                        settleCancelledRegistration(invoke, completed, mainHandler, timeout)
                        ensureUnregisteredWhenInactive()
                        return@addOnCompleteListener
                    }
                    if (!installation.isSuccessful) {
                        disableFailedRegistration(generation, unregisterOnDevice = true)
                        settleUnavailableRegistration(invoke, completed, mainHandler, timeout)
                        return@addOnCompleteListener
                    }
                    val installationId = installation.result?.trim()
                    if (
                        installationId.isNullOrEmpty() ||
                        installationId.length > MAX_INSTALLATION_ID_LENGTH ||
                        installationId.any { it.isWhitespace() || it.code < 0x20 || it.code == 0x7f }
                    ) {
                        disableFailedRegistration(generation, unregisterOnDevice = true)
                        settleUnavailableRegistration(invoke, completed, mainHandler, timeout)
                        return@addOnCompleteListener
                    }
                    val payload = registrationPayload(installationId)
                    if (completed.compareAndSet(false, true)) {
                        mainHandler.removeCallbacks(timeout)
                        invoke.resolve(payload)
                    } else {
                        MobilePushRuntime.publish(EVENT_TOKEN_REFRESH, payload)
                    }
                }
            }
        }
    }

    @Command
    fun unregister(invoke: Invoke) {
        MobilePushRuntime.runOnMainThread {
            val generation = MobilePushRuntime.disableRegistration()
            if (!isFirebaseInitialized()) {
                invoke.resolve()
                return@runOnMainThread
            }
            val unregisterTask =
                try {
                    FirebaseMessaging.getInstance().unregister()
                } catch (_: IllegalStateException) {
                    invoke.resolve()
                    return@runOnMainThread
                }
            val completed = AtomicBoolean(false)
            val timeout = Runnable {
                if (completed.compareAndSet(false, true)) {
                    invoke.reject("FCM unregistration request timed out.")
                }
            }
            mainHandler.postDelayed(timeout, REGISTRATION_REQUEST_TIMEOUT_MILLIS)
            unregisterTask.addOnCompleteListener { task ->
                if (completed.compareAndSet(false, true)) {
                    mainHandler.removeCallbacks(timeout)
                    if (task.isSuccessful) invoke.resolve()
                    else invoke.reject("FCM unregistration failed.")
                }
                if (MobilePushRuntime.shouldRestoreAfterUnregister(generation)) {
                    if (isFirebaseInitialized()) {
                        try {
                            FirebaseMessaging.getInstance().register()
                        } catch (_: IllegalStateException) {
                            // Ignore when FirebaseApp is unavailable.
                        }
                    }
                }
            }
        }
    }

    @Command
    fun activateEvent(invoke: Invoke) {
        val event = validatedEvent(invoke) ?: return
        MobilePushRuntime.activate(event, this) { activated ->
            if (activated) invoke.resolve()
            else invoke.reject("Mobile push plugin is not attached.")
        }
    }

    @Command
    fun deactivateEvent(invoke: Invoke) {
        val event = validatedEvent(invoke) ?: return
        MobilePushRuntime.deactivate(event, this) {
            invoke.resolve()
        }
    }

    internal fun emit(event: String, payload: JSObject) {
        trigger(event, payload)
    }

    private fun resolvePermission(invoke: Invoke, granted: Boolean) {
        invoke.resolve(JSObject().apply { put("granted", granted) })
    }

    private fun settleCancelledRegistration(
        invoke: Invoke,
        completed: AtomicBoolean,
        handler: Handler,
        timeout: Runnable,
    ) {
        if (!completed.compareAndSet(false, true)) return
        handler.removeCallbacks(timeout)
        invoke.reject("FCM registration was cancelled.")
    }

    private fun settleUnavailableRegistration(
        invoke: Invoke,
        completed: AtomicBoolean,
        handler: Handler,
        timeout: Runnable,
    ) {
        if (!completed.compareAndSet(false, true)) return
        handler.removeCallbacks(timeout)
        invoke.reject("FCM installation registration is unavailable.")
    }

    private fun isFirebaseInitialized(): Boolean =
        FirebaseApp.getApps(applicationContext).isNotEmpty()

    private fun disableFailedRegistration(
        generation: Long,
        unregisterOnDevice: Boolean,
    ) {
        if (!MobilePushRuntime.disableRegistrationIfCurrent(generation)) return
        if (unregisterOnDevice) {
            ensureUnregisteredWhenInactive()
        }
    }

    private fun ensureUnregisteredWhenInactive() {
        if (!MobilePushRuntime.acceptsRegistrationEvents()) {
            val inactiveGeneration = MobilePushRuntime.currentRegistrationGeneration()
            if (!isFirebaseInitialized()) return
            try {
                FirebaseMessaging.getInstance().unregister()
                    .addOnCompleteListener {
                        if (MobilePushRuntime.shouldRestoreAfterUnregister(inactiveGeneration)) {
                            if (isFirebaseInitialized()) {
                                try {
                                    FirebaseMessaging.getInstance().register()
                                } catch (_: IllegalStateException) {
                                    // Ignore when FirebaseApp is unavailable.
                                }
                            }
                        }
                    }
            } catch (_: IllegalStateException) {
                // Ignore when FirebaseApp is unavailable.
            }
        }
    }

    private fun validatedEvent(invoke: Invoke): String? {
        val event = invoke.parseArgs(PushEventRequest::class.java).event
        if (
            event != EVENT_NOTIFICATION_RECEIVED &&
            event != EVENT_NOTIFICATION_TAPPED &&
            event != EVENT_TOKEN_REFRESH
        ) {
            invoke.reject("Unsupported mobile push event.")
            return null
        }
        return event
    }

    private fun handleNotificationTap(intent: Intent?) {
        val current = intent ?: return
        if (current.getBooleanExtra(TAP_HANDLED_EXTRA, false)) return
        val extras = current.extras ?: return
        val isFirebaseNotification =
            extras.containsKey("google.message_id") ||
                extras.containsKey("gcm.message_id") ||
                extras.containsKey("google.c.a.e")
        if (!isFirebaseNotification) return
        current.putExtra(TAP_HANDLED_EXTRA, true)
        MobilePushRuntime.publish(
            EVENT_NOTIFICATION_TAPPED,
            notificationPayload(
                title = firstStringExtra(current, "gcm.n.title", "gcm.notification.title"),
                body = firstStringExtra(current, "gcm.n.body", "gcm.notification.body"),
                data = customData(extras.keySet().associateWith { extras.get(it) }),
                badge = firstIntExtra(current, "gcm.n.notification_count"),
                sound = firstStringExtra(current, "gcm.n.sound2", "gcm.n.sound"),
            ),
        )
    }
}

internal fun registrationPayload(installationId: String): JSObject =
    JSObject().apply {
        // The cross-provider bridge calls this opaque value `token`; for FCM
        // 25.1+ it is a Firebase Installation ID and is sent as message.fid.
        put("token", installationId)
        put("provider", "fcm")
        put("environment", "production")
    }

internal fun notificationPayload(
    title: String?,
    body: String?,
    data: JSObject,
    badge: Int?,
    sound: String?,
): JSObject =
    JSObject().apply {
        if (!title.isNullOrBlank()) put("title", title)
        if (!body.isNullOrBlank()) put("body", body)
        put("data", data)
        if (badge != null && badge >= 0) put("badge", badge)
        if (!sound.isNullOrBlank()) put("sound", sound)
    }

internal fun customData(values: Map<String, Any?>): JSObject =
    JSObject().apply {
        for ((key, value) in values) {
            if (isFirebaseInternalKey(key)) continue
            when (value) {
                is String, is Boolean, is Int, is Long, is Double, is Float -> put(key, value)
            }
        }
    }

private fun isFirebaseInternalKey(key: String): Boolean =
    key.startsWith("google.") ||
        key.startsWith("gcm.") ||
        key == "from" ||
        key == "collapse_key" ||
        key == "message_type" ||
        key == TAP_HANDLED_EXTRA

private fun firstStringExtra(intent: Intent, vararg keys: String): String? {
    for (key in keys) {
        val value = intent.extras?.get(key)
        if (value is String && value.isNotBlank()) return value
    }
    return null
}

private fun firstIntExtra(intent: Intent, vararg keys: String): Int? {
    for (key in keys) {
        val value = intent.extras?.get(key)
        when (value) {
            is Int -> return value
            is Number -> return value.toInt()
            is String -> value.toIntOrNull()?.let { return it }
        }
    }
    return null
}
