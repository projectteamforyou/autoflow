package com.projectteamforyou.autoflow.triggers

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.hardware.input.InputManager
import android.media.AudioDeviceCallback
import android.media.AudioDeviceInfo
import android.media.AudioManager
import android.net.ConnectivityManager
import android.net.Network
import android.net.NetworkCapabilities
import android.net.NetworkRequest
import android.os.Handler
import android.os.Looper
import android.util.Log
import android.view.InputDevice
import androidx.core.content.ContextCompat

/**
 * Device-event triggers. Android 8+ no longer delivers most implicit broadcasts to manifest receivers, so these are
 * registered at runtime while the process lives (it lives while the accessibility service is enabled), and only while
 * at least one deviceEvent trigger exists. No extra permissions: Wi-Fi via NetworkCallback (ACCESS_NETWORK_STATE),
 * Bluetooth/wired headsets via AudioDeviceCallback (no Bluetooth permission), keyboards/mice/gamepads via
 * InputManager. bootCompleted comes from [BootReceiver].
 */
object DeviceEventMonitor {
    private const val TAG = "AutoFlowDeviceEvents"
    private val main = Handler(Looper.getMainLooper())
    @Volatile private var active = false
    private var power: BroadcastReceiver? = null
    private var net: ConnectivityManager.NetworkCallback? = null
    private var audio: AudioDeviceCallback? = null
    private var input: InputManager.InputDeviceListener? = null

    private val BT_TYPES = setOf(AudioDeviceInfo.TYPE_BLUETOOTH_A2DP, AudioDeviceInfo.TYPE_BLUETOOTH_SCO, 26 /* BLE_HEADSET */, 27 /* BLE_SPEAKER */)
    private val WIRED_TYPES = setOf(AudioDeviceInfo.TYPE_WIRED_HEADSET, AudioDeviceInfo.TYPE_WIRED_HEADPHONES, AudioDeviceInfo.TYPE_USB_HEADSET)

    @Synchronized
    fun reconcile(context: Context, needed: Boolean) {
        val app = context.applicationContext
        if (needed && !active) start(app) else if (!needed && active) stop(app)
    }

    /** Called from system callbacks: an exception here must never reach the system (it would kill the process). */
    private fun fire(context: Context, event: String) {
        try {
            TriggerEngine.onDeviceEvent(context, event)
        } catch (e: Exception) {
            Log.w(TAG, "$event not handled: ${e.javaClass.simpleName}: ${e.message}")
        }
    }

    /**
     * Registers each source on its own: one that the system refuses is logged and left out (and not unregistered
     * later), the others still work. Receivers deliver on the main thread and the audio/input callbacks use [main],
     * so this may run on any thread.
     */
    private fun start(context: Context) {
        val powerReceiver = object : BroadcastReceiver() {
            override fun onReceive(c: Context, i: Intent) {
                when (i.action) {
                    Intent.ACTION_POWER_CONNECTED -> fire(context, "charging")
                    Intent.ACTION_BATTERY_LOW -> fire(context, "batteryLow")
                }
            }
        }
        runCatching {
            ContextCompat.registerReceiver(
                context, powerReceiver, IntentFilter().apply { addAction(Intent.ACTION_POWER_CONNECTED); addAction(Intent.ACTION_BATTERY_LOW) },
                ContextCompat.RECEIVER_NOT_EXPORTED,
            )
            power = powerReceiver
        }.onFailure { Log.w(TAG, "power events unavailable: ${it.javaClass.simpleName}") }

        runCatching {
            val cm = context.getSystemService(ConnectivityManager::class.java)
            if (cm != null) {
                val cb = object : ConnectivityManager.NetworkCallback() {
                    // registerNetworkCallback reports every network that already matches right away: a Wi-Fi that was
                    // connected before the monitor started (the app opening, a process restart) is not a "wifiConnected".
                    private val up = HashSet<Network>().apply { addAll(connectedWifi(cm)) }
                    override fun onAvailable(network: Network) {
                        synchronized(up) { if (up.add(network) && up.size == 1) fire(context, "wifiConnected") }
                    }
                    override fun onLost(network: Network) {
                        synchronized(up) { if (up.remove(network) && up.isEmpty()) fire(context, "wifiDisconnected") }
                    }
                }
                cm.registerNetworkCallback(NetworkRequest.Builder().addTransportType(NetworkCapabilities.TRANSPORT_WIFI).build(), cb)
                net = cb
            }
        }.onFailure { Log.w(TAG, "Wi-Fi events unavailable: ${it.javaClass.simpleName}") }

        runCatching {
            val am = context.getSystemService(AudioManager::class.java)
            if (am != null) {
                val cb = object : AudioDeviceCallback() {
                    private var primed = false
                    /** Connected Bluetooth outputs by id. One headset is two of them (calls and music), a moment apart. */
                    private val bluetooth = HashMap<Int, String>()
                    private fun note(added: Array<out AudioDeviceInfo>): Boolean {
                        var fresh = false
                        for (d in added) if (d.isSink && d.type in BT_TYPES) {
                            val name = runCatching { d.productName?.toString() }.getOrNull().orEmpty() // a system callback: never throw
                            if (name !in bluetooth.values) fresh = true
                            bluetooth[d.id] = name
                        }
                        return fresh
                    }
                    override fun onAudioDevicesRemoved(removed: Array<out AudioDeviceInfo>) = removed.forEach { bluetooth.remove(it.id) }
                    override fun onAudioDevicesAdded(added: Array<out AudioDeviceInfo>) {
                        val headset = note(added)
                        // The first callback lists devices already connected at registration: not an event.
                        if (!primed) {
                            primed = true
                            return
                        }
                        if (headset) fire(context, "bluetoothConnected")
                        if (added.any { it.type in WIRED_TYPES }) fire(context, "headsetPlugged")
                    }
                }
                am.registerAudioDeviceCallback(cb, main)
                audio = cb
            }
        }.onFailure { Log.w(TAG, "audio device events unavailable: ${it.javaClass.simpleName}") }

        runCatching {
            val im = context.getSystemService(InputManager::class.java)
            if (im != null) {
                val l = object : InputManager.InputDeviceListener {
                    // A removed device can no longer be asked what it was, and Android also adds and removes virtual
                    // ones (a gesture service, an on-screen keyboard, a test tool): only known external devices count.
                    private val connected = HashSet<Int>()
                    init {
                        im.inputDeviceIds.forEach { id -> if (InputDevice.getDevice(id)?.let { countsAsDevice(it) } == true) connected.add(id) }
                    }
                    override fun onInputDeviceAdded(deviceId: Int) {
                        val d = InputDevice.getDevice(deviceId) ?: return
                        if (countsAsDevice(d) && connected.add(deviceId)) fire(context, "deviceConnected")
                    }
                    override fun onInputDeviceRemoved(deviceId: Int) {
                        if (connected.remove(deviceId)) fire(context, "deviceDisconnected")
                    }
                    override fun onInputDeviceChanged(deviceId: Int) = Unit
                }
                im.registerInputDeviceListener(l, main)
                input = l
            }
        }.onFailure { Log.w(TAG, "input device events unavailable: ${it.javaClass.simpleName}") }
        // Set after the attempts: what did register is unregistered by [stop]; a failed source stays off until the
        // next start.
        active = true
    }

    /** Wi-Fi networks connected now that match the callback's request (Wi-Fi, plus a default request's capabilities). */
    @Suppress("DEPRECATION") // allNetworks: the only way to list current networks without a callback (API 26+)
    private fun connectedWifi(cm: ConnectivityManager): List<Network> = runCatching {
        cm.allNetworks.filter { n ->
            val c = cm.getNetworkCapabilities(n) ?: return@filter false
            c.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) &&
                c.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET) &&
                c.hasCapability(NetworkCapabilities.NET_CAPABILITY_NOT_RESTRICTED) &&
                c.hasCapability(NetworkCapabilities.NET_CAPABILITY_TRUSTED) &&
                c.hasCapability(NetworkCapabilities.NET_CAPABILITY_NOT_VPN)
        }
    }.getOrDefault(emptyList())

    private fun countsAsDevice(d: InputDevice): Boolean = !d.isVirtual && (android.os.Build.VERSION.SDK_INT < 29 || d.isExternal)

    private fun stop(context: Context) {
        active = false
        power?.let { runCatching { context.unregisterReceiver(it) } }
        net?.let { cb -> runCatching { context.getSystemService(ConnectivityManager::class.java)?.unregisterNetworkCallback(cb) } }
        audio?.let { cb -> runCatching { context.getSystemService(AudioManager::class.java)?.unregisterAudioDeviceCallback(cb) } }
        input?.let { l -> runCatching { context.getSystemService(InputManager::class.java)?.unregisterInputDeviceListener(l) } }
        power = null; net = null; audio = null; input = null
    }
}
