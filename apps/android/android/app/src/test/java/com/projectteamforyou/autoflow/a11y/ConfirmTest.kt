package com.projectteamforyou.autoflow.a11y

import android.view.View
import android.view.ViewGroup
import android.view.WindowManager
import android.widget.Button
import com.projectteamforyou.autoflow.R
import com.projectteamforyou.autoflow.support.connectService
import com.projectteamforyou.autoflow.support.idleUntil
import com.projectteamforyou.autoflow.support.newProcess
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.cancel
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode
import org.robolectric.shadow.api.Shadow
import org.robolectric.shadows.ShadowWindowManagerImpl

/** A question covers the whole screen: its buttons must be there however long the text and whatever the font size. */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
class ConfirmTest {
    private fun check(len: Int, scale: Float) {
        newProcess()
        RuntimeEnvironment.setFontScale(scale)
        val service = connectService().get()
        val msg = "The order total is higher than usual. Do you want to continue with it? ".repeat(20).take(len)
        val scope = CoroutineScope(Dispatchers.Default)
        scope.async { service.overlays.confirm(msg) }
        fun windows() = Shadow.extract<ShadowWindowManagerImpl>(service.getSystemService(WindowManager::class.java)).views
        fun button(v: View): Button? = if (v is Button && v.text == service.getString(R.string.confirm_yes)) v else (v as? ViewGroup)?.let { g -> (0 until g.childCount).firstNotNullOfOrNull { button(g.getChildAt(it)) } }
        assertTrue(idleUntil { windows().any { button(it) != null } })
        val w = windows().first { button(it) != null }
        val dm = service.resources.displayMetrics
        w.measure(View.MeasureSpec.makeMeasureSpec(dm.widthPixels, View.MeasureSpec.EXACTLY), View.MeasureSpec.makeMeasureSpec(dm.heightPixels, View.MeasureSpec.EXACTLY))
        w.layout(0, 0, dm.widthPixels, dm.heightPixels)
        val b = button(w)!!
        val r = android.graphics.Rect()
        assertTrue("Yes is on screen (font $scale, $len characters)", b.getGlobalVisibleRect(r) && r.height() >= (40 * dm.density).toInt() && r.height() == b.height)
        scope.cancel()
    }
    @Test @Config(sdk = [36], qualifiers = "w411dp-h891dp-xhdpi")
    fun portrait() { for (s in listOf(1f, 1.3f, 2f)) for (l in listOf(100, 500, 4500)) check(l, s) }
    @Test @Config(sdk = [36], qualifiers = "w891dp-h411dp-land-xhdpi")
    fun landscape() { for (s in listOf(1f, 1.3f, 2f)) for (l in listOf(100, 500, 4500)) check(l, s) }
}
