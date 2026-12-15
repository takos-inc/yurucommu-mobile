package jp.takos.mobile.push

import android.os.Handler
import android.os.Looper
import app.tauri.plugin.JSObject
import java.lang.ref.WeakReference
import java.util.Collections
import java.util.WeakHashMap

internal const val EVENT_NOTIFICATION_RECEIVED = "notification-received"
internal const val EVENT_NOTIFICATION_TAPPED = "notification-tapped"
internal const val EVENT_TOKEN_REFRESH = "token-refresh"

private const val MAX_PENDING_EVENTS = 32
private val ALL_PUSH_EVENTS = setOf(
    EVENT_NOTIFICATION_RECEIVED,
    EVENT_NOTIFICATION_TAPPED,
    EVENT_TOKEN_REFRESH,
)

internal object MobilePushRuntime {
    private val mainHandler = Handler(Looper.getMainLooper())

    // Track listener activation per MobilePushPlugin instance so both retained
    // and replaced plugins queue launch notification taps across Activity
    // recreation until the WebView activates its listener, while preserving
    // explicit sign-out suppression until a new session calls activate().
    private val pluginActivatedEvents =
        WeakHashMap<MobilePushPlugin, MutableSet<String>>()
    private val retiredPlugins: MutableSet<MobilePushPlugin> =
        Collections.newSetFromMap(WeakHashMap())
    private val suppressedEvents = mutableSetOf<String>()
    private val pendingEvents = mutableMapOf<String, ArrayDeque<JSObject>>()
    private var plugin: MobilePushPlugin? = null
    private var lastAttachedPlugin: WeakReference<MobilePushPlugin>? = null
    private var registrationEnabled = false
    private var registrationGeneration = 0L

    internal fun runOnMainThread(action: () -> Unit) {
        if (Looper.myLooper() == Looper.getMainLooper()) {
            action()
        } else {
            mainHandler.post(action)
        }
    }

    @Synchronized
    fun beginRegistration(): Long {
        // Every registration attempt gets a distinct generation so a late
        // failure from a timed-out attempt cannot disable a newer registration.
        registrationGeneration += 1
        registrationEnabled = true
        return registrationGeneration
    }

    @Synchronized
    fun disableRegistration(suppressSessionEvents: Boolean = true): Long {
        registrationEnabled = false
        registrationGeneration += 1
        if (suppressSessionEvents) {
            pendingEvents.clear()
            pluginActivatedEvents.values.forEach { it.clear() }
            suppressedEvents.addAll(ALL_PUSH_EVENTS)
        } else {
            pendingEvents.remove(EVENT_TOKEN_REFRESH)
        }
        return registrationGeneration
    }

    @Synchronized
    fun disableRegistrationIfCurrent(generation: Long): Boolean {
        if (!registrationEnabled || registrationGeneration != generation) {
            return false
        }
        registrationEnabled = false
        registrationGeneration += 1
        pendingEvents.remove(EVENT_TOKEN_REFRESH)
        return true
    }

    @Synchronized
    fun currentRegistrationGeneration(): Long = registrationGeneration

    @Synchronized
    fun isRegistrationCurrent(generation: Long): Boolean =
        registrationEnabled && registrationGeneration == generation

    @Synchronized
    fun acceptsRegistrationEvents(): Boolean = registrationEnabled

    @Synchronized
    fun shouldRestoreAfterUnregister(generation: Long): Boolean =
        registrationEnabled && registrationGeneration != generation

    @Synchronized
    fun isRetired(candidate: MobilePushPlugin): Boolean =
        candidate in retiredPlugins

    @Synchronized
    fun attach(next: MobilePushPlugin, resetListeners: Boolean = false) {
        if (next in retiredPlugins) return
        val previous = plugin ?: lastAttachedPlugin?.get()
        if (previous != null && previous !== next) {
            retiredPlugins.add(previous)
            pluginActivatedEvents.remove(previous)
        }
        lastAttachedPlugin = WeakReference(next)
        if (plugin === next) {
            if (resetListeners) {
                pluginActivatedEvents[next] = mutableSetOf()
            }
            return
        }
        plugin = next
        pluginActivatedEvents[next] = mutableSetOf()
    }

    @Synchronized
    fun detach(current: MobilePushPlugin, finalTeardown: Boolean = false) {
        // Preserve pendingEvents across Activity recreation so launch
        // notification taps survive until the replacement WebView activates.
        pluginActivatedEvents.remove(current)
        if (plugin === current) plugin = null
        if (finalTeardown) {
            retiredPlugins.add(current)
            if (lastAttachedPlugin?.get() === current) {
                lastAttachedPlugin = null
            }
        }
    }

    fun publish(event: String, payload: JSObject) {
        // Marshal target selection together with emit/queue onto the main
        // looper so publish() cannot race Activity detach or replacement.
        runOnMainThread {
            val target = synchronized(this) {
                if (event in suppressedEvents) {
                    null
                } else {
                    val current = plugin
                    val activatedEvents = current?.let { pluginActivatedEvents[it] }
                    if (activatedEvents != null && event in activatedEvents) {
                        current
                    } else {
                        enqueue(event, payload)
                        null
                    }
                }
            }
            target?.emit(event, payload)
        }
    }

    fun activate(
        event: String,
        current: MobilePushPlugin,
        onComplete: ((Boolean) -> Unit)? = null,
    ) {
        runOnMainThread {
            var activated = false
            val pending = synchronized(this) {
                // Only the currently attached plugin instance may activate
                // events or drain pending notifications; detached or
                // superseded plugins must never be resurrected.
                if (plugin !== current) {
                    return@synchronized emptyList<JSObject>()
                }
                activated = true
                suppressedEvents.remove(event)
                val activatedEvents =
                    pluginActivatedEvents.getOrPut(current) { mutableSetOf() }
                activatedEvents.add(event)
                pendingEvents.remove(event)?.toList().orEmpty()
            }
            if (activated) {
                for (payload in pending) current.emit(event, payload)
            }
            onComplete?.invoke(activated)
        }
    }

    fun deactivate(
        event: String,
        current: MobilePushPlugin,
        onComplete: (() -> Unit)? = null,
    ) {
        runOnMainThread {
            deactivateLocked(event, current)
            onComplete?.invoke()
        }
    }

    @Synchronized
    private fun deactivateLocked(event: String, current: MobilePushPlugin) {
        // Ignore teardown calls from a detached or previously replaced plugin
        // instance so they cannot suppress or discard events queued for the
        // replacement Activity.
        if (plugin !== current) return
        // Suppress this event across detach and Activity recreation until a
        // subsequent session explicitly activates it again.
        pluginActivatedEvents[current]?.remove(event)
        suppressedEvents.add(event)
        pendingEvents.remove(event)
    }

    @Synchronized
    private fun enqueue(event: String, payload: JSObject) {
        val queue = pendingEvents.getOrPut(event) { ArrayDeque() }
        if (event == EVENT_TOKEN_REFRESH) queue.clear()
        while (queue.size >= MAX_PENDING_EVENTS) queue.removeFirst()
        queue.addLast(payload)
    }
}
