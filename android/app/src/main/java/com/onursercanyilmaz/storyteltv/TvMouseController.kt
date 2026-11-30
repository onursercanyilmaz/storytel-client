package com.onursercanyilmaz.storyteltv

import android.app.Activity
import android.content.Context
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.Paint
import android.graphics.Path
import android.graphics.RectF
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.view.InputDevice
import android.view.KeyEvent
import android.view.MotionEvent
import android.view.View
import android.webkit.WebView
import android.widget.Toast

/**
 * Virtual mouse cursor overlay for Android TV D-pad remotes.
 * Toggle via double-click OK, hold OK (~500ms), Menu key, Back (to exit), or JS bridge.
 */
class TvMouseController(
    private val activity: Activity,
    private val webView: WebView,
    private val superDispatchKey: (KeyEvent) -> Boolean
) {
    private val handler = Handler(Looper.getMainLooper())
    val overlayView = CursorOverlayView(activity)

    @Volatile
    var isEnabled: Boolean = false
        private set

    private var cursorX = -1f
    private var cursorY = -1f

    private var heldUp = false
    private var heldDown = false
    private var heldLeft = false
    private var heldRight = false
    private var moveStartedMs = 0L
    private var moveLoopRunning = false

    private var bypassOkIntercept = false
    private var okLongPressTriggered = false
    private var suppressOkUntilUp = false
    private var pendingSingleOkRunnable: Runnable? = null

    private val longPressTimeoutMs = 460L
    private val doubleClickWindowMs = 230L
    private val frameIntervalMs = 16L

    private val longPressOkRunnable = Runnable {
        okLongPressTriggered = true
        suppressOkUntilUp = true
        cancelPendingSingleOk()
        toggle()
    }

    private val moveTickRunnable = object : Runnable {
        override fun run() {
            if (!isEnabled || (!heldUp && !heldDown && !heldLeft && !heldRight)) {
                moveLoopRunning = false
                return
            }
            stepCursor()
            handler.postDelayed(this, frameIntervalMs)
        }
    }

    fun setEnabled(enable: Boolean, showToast: Boolean = true) {
        if (isEnabled == enable) return
        isEnabled = enable
        clearDirections()
        cancelPendingSingleOk()

        if (enable) {
            if (cursorX < 0f || cursorY < 0f) {
                cursorX = (overlayView.width.takeIf { it > 0 } ?: 1920) * 0.5f
                cursorY = (overlayView.height.takeIf { it > 0 } ?: 1080) * 0.5f
            }
            overlayView.showHintBriefly()
            overlayView.visibility = View.VISIBLE
            overlayView.invalidate()
            if (showToast) {
                Toast.makeText(activity, "Fare Modu Açık (Çift OK veya Geri: Kapat)", Toast.LENGTH_SHORT).show()
            }
        } else {
            overlayView.visibility = View.GONE
            if (showToast) {
                Toast.makeText(activity, "Fare Modu Kapalı", Toast.LENGTH_SHORT).show()
            }
        }
    }

    fun toggle() {
        setEnabled(!isEnabled)
    }

    fun handleBackIfActive(): Boolean {
        if (!isEnabled) return false
        setEnabled(false)
        return true
    }

    fun destroy() {
        clearDirections()
        cancelPendingSingleOk()
        handler.removeCallbacksAndMessages(null)
    }

    private fun clearDirections() {
        heldUp = false
        heldDown = false
        heldLeft = false
        heldRight = false
        moveLoopRunning = false
        handler.removeCallbacks(moveTickRunnable)
    }

    private fun cancelPendingSingleOk() {
        pendingSingleOkRunnable?.let { handler.removeCallbacks(it) }
        pendingSingleOkRunnable = null
    }

    private fun isOkKey(keyCode: Int): Boolean {
        return keyCode == KeyEvent.KEYCODE_DPAD_CENTER ||
            keyCode == KeyEvent.KEYCODE_ENTER ||
            keyCode == KeyEvent.KEYCODE_NUMPAD_ENTER
    }

    fun dispatchKeyEvent(event: KeyEvent): Boolean {
        if (bypassOkIntercept) return false

        val keyCode = event.keyCode
        val action = event.action

        // Dedicated toggle keys (Menu / Info)
        if (keyCode == KeyEvent.KEYCODE_MENU || keyCode == KeyEvent.KEYCODE_INFO) {
            if (action == KeyEvent.ACTION_DOWN && event.repeatCount == 0) {
                toggle()
            }
            return true
        }

        // Back exits mouse mode before navigating back
        if (keyCode == KeyEvent.KEYCODE_BACK && isEnabled) {
            if (action == KeyEvent.ACTION_UP) {
                setEnabled(false)
            }
            return true
        }

        // OK button: single click vs double click / long press to toggle Mouse Mode
        if (isOkKey(keyCode)) {
            if (action == KeyEvent.ACTION_DOWN) {
                if (event.repeatCount == 0) {
                    okLongPressTriggered = false
                    handler.removeCallbacks(longPressOkRunnable)
                    handler.postDelayed(longPressOkRunnable, longPressTimeoutMs)

                    if (pendingSingleOkRunnable != null) {
                        // Second quick OK press -> toggle Mouse Mode cleanly without stray click
                        cancelPendingSingleOk()
                        handler.removeCallbacks(longPressOkRunnable)
                        suppressOkUntilUp = true
                        toggle()
                        return true
                    }
                    suppressOkUntilUp = false
                }
                return true
            } else if (action == KeyEvent.ACTION_UP) {
                handler.removeCallbacks(longPressOkRunnable)
                if (suppressOkUntilUp || okLongPressTriggered) {
                    suppressOkUntilUp = false
                    okLongPressTriggered = false
                    return true
                }

                val capturedKeyCode = keyCode
                val runnable = Runnable {
                    pendingSingleOkRunnable = null
                    if (isEnabled) {
                        clickAtCursor()
                    } else {
                        forwardSingleOkClick(capturedKeyCode)
                    }
                }
                pendingSingleOkRunnable = runnable
                handler.postDelayed(runnable, doubleClickWindowMs)
                return true
            }
            return true
        }

        // When Mouse Mode is OFF, let normal D-pad navigation work untouched
        if (!isEnabled) return false

        // D-pad arrows move the cursor smoothly
        when (keyCode) {
            KeyEvent.KEYCODE_DPAD_UP,
            KeyEvent.KEYCODE_DPAD_DOWN,
            KeyEvent.KEYCODE_DPAD_LEFT,
            KeyEvent.KEYCODE_DPAD_RIGHT -> {
                val isDown = action == KeyEvent.ACTION_DOWN
                if (action == KeyEvent.ACTION_DOWN || action == KeyEvent.ACTION_UP) {
                    when (keyCode) {
                        KeyEvent.KEYCODE_DPAD_UP -> heldUp = isDown
                        KeyEvent.KEYCODE_DPAD_DOWN -> heldDown = isDown
                        KeyEvent.KEYCODE_DPAD_LEFT -> heldLeft = isDown
                        KeyEvent.KEYCODE_DPAD_RIGHT -> heldRight = isDown
                    }
                    if (isDown && !moveLoopRunning) {
                        moveStartedMs = SystemClock.uptimeMillis()
                        moveLoopRunning = true
                        stepCursor()
                        handler.postDelayed(moveTickRunnable, frameIntervalMs)
                    } else if (!heldUp && !heldDown && !heldLeft && !heldRight) {
                        moveLoopRunning = false
                        handler.removeCallbacks(moveTickRunnable)
                    }
                }
                return true
            }

            KeyEvent.KEYCODE_PAGE_UP,
            KeyEvent.KEYCODE_CHANNEL_UP -> {
                if (action == KeyEvent.ACTION_DOWN) dispatchWheelScroll(3.5f)
                return true
            }

            KeyEvent.KEYCODE_PAGE_DOWN,
            KeyEvent.KEYCODE_CHANNEL_DOWN -> {
                if (action == KeyEvent.ACTION_DOWN) dispatchWheelScroll(-3.5f)
                return true
            }
        }

        return false
    }

    private fun forwardSingleOkClick(keyCode: Int) {
        val now = SystemClock.uptimeMillis()
        bypassOkIntercept = true
        try {
            superDispatchKey(KeyEvent(now, now, KeyEvent.ACTION_DOWN, keyCode, 0))
            superDispatchKey(KeyEvent(now, now + 15, KeyEvent.ACTION_UP, keyCode, 0))
        } finally {
            bypassOkIntercept = false
        }
    }

    private fun stepCursor() {
        val w = (overlayView.width.takeIf { it > 0 } ?: webView.width.takeIf { it > 0 } ?: 1920).toFloat()
        val h = (overlayView.height.takeIf { it > 0 } ?: webView.height.takeIf { it > 0 } ?: 1080).toFloat()

        if (cursorX < 0f) cursorX = w * 0.5f
        if (cursorY < 0f) cursorY = h * 0.5f

        val heldMs = (SystemClock.uptimeMillis() - moveStartedMs).coerceAtLeast(0L)
        val t = (heldMs / 420f).coerceIn(0f, 1f)
        val speed = 8f + (26f * t * t)

        var dx = 0f
        var dy = 0f
        if (heldLeft) dx -= speed
        if (heldRight) dx += speed
        if (heldUp) dy -= speed
        if (heldDown) dy += speed
        if (dx != 0f && dy != 0f) {
            dx *= 0.7071f
            dy *= 0.7071f
        }

        cursorX = (cursorX + dx).coerceIn(4f, w - 4f)
        cursorY = (cursorY + dy).coerceIn(4f, h - 4f)

        // Edge auto-scroll so user can scroll pages & lists naturally in Mouse Mode
        if (heldUp && cursorY <= 24f) {
            dispatchWheelScroll(1.4f)
        } else if (heldDown && cursorY >= h - 24f) {
            dispatchWheelScroll(-1.4f)
        }

        overlayView.invalidate()
    }

    private fun clickAtCursor() {
        val w = webView.width.toFloat().coerceAtLeast(1f)
        val h = webView.height.toFloat().coerceAtLeast(1f)
        val x = cursorX.coerceIn(1f, w - 1f)
        val y = cursorY.coerceIn(1f, h - 1f)

        overlayView.triggerClickPulse()

        val downTime = SystemClock.uptimeMillis()
        val down = MotionEvent.obtain(downTime, downTime, MotionEvent.ACTION_DOWN, x, y, 0)
        val up = MotionEvent.obtain(downTime, downTime + 45, MotionEvent.ACTION_UP, x, y, 0)
        try {
            webView.dispatchTouchEvent(down)
            webView.dispatchTouchEvent(up)
        } finally {
            down.recycle()
            up.recycle()
        }
    }

    private fun dispatchWheelScroll(vScroll: Float) {
        val x = cursorX.coerceAtLeast(10f)
        val y = cursorY.coerceAtLeast(10f)
        val now = SystemClock.uptimeMillis()
        val props = arrayOf(
            MotionEvent.PointerProperties().apply {
                id = 0
                toolType = MotionEvent.TOOL_TYPE_MOUSE
            }
        )
        val coords = arrayOf(
            MotionEvent.PointerCoords().apply {
                this.x = x
                this.y = y
                setAxisValue(MotionEvent.AXIS_VSCROLL, vScroll)
            }
        )
        val ev = MotionEvent.obtain(
            now,
            now,
            MotionEvent.ACTION_SCROLL,
            1,
            props,
            coords,
            0,
            0,
            1f,
            1f,
            0,
            0,
            InputDevice.SOURCE_MOUSE,
            0
        )
        try {
            webView.dispatchGenericMotionEvent(ev)
        } finally {
            ev.recycle()
        }
    }

    inner class CursorOverlayView(context: Context) : View(context) {
        private val density = resources.displayMetrics.density
        private val arrowPath = Path()
        private val fillPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
            color = Color.WHITE
            style = Paint.Style.FILL
        }
        private val strokePaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
            color = Color.parseColor("#FF5500")
            style = Paint.Style.STROKE
            strokeWidth = 2.4f * density
            strokeJoin = Paint.Join.ROUND
        }
        private val shadowPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
            color = Color.argb(120, 0, 0, 0)
            style = Paint.Style.FILL
        }
        private val pulsePaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
            color = Color.parseColor("#FF5500")
            style = Paint.Style.STROKE
            strokeWidth = 2.5f * density
        }
        private val badgeBgPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
            color = Color.argb(200, 20, 18, 16)
            style = Paint.Style.FILL
        }
        private val badgeBorderPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
            color = Color.argb(160, 255, 85, 0)
            style = Paint.Style.STROKE
            strokeWidth = 1.2f * density
        }
        private val badgeTextPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
            color = Color.WHITE
            textSize = 11.5f * density
            textAlign = Paint.Align.CENTER
            isFakeBoldText = true
        }
        private val badgeRect = RectF()
        private var clickPulseUntilMs = 0L
        private var hintVisibleUntilMs = 0L

        init {
            visibility = GONE
            isClickable = false
            isFocusable = false
        }

        fun showHintBriefly() {
            hintVisibleUntilMs = SystemClock.uptimeMillis() + 3000L
            postInvalidateDelayed(3050L)
        }

        fun triggerClickPulse() {
            clickPulseUntilMs = SystemClock.uptimeMillis() + 260L
            invalidate()
        }

        override fun onDraw(canvas: Canvas) {
            super.onDraw(canvas)
            if (!isEnabled) return

            val x = if (cursorX >= 0f) cursorX else width * 0.5f
            val y = if (cursorY >= 0f) cursorY else height * 0.5f
            val now = SystemClock.uptimeMillis()

            // Top-center compact indicator pill (auto-hides after 3s so UI stays unobstructed)
            if (now < hintVisibleUntilMs) {
                val label = "Fare Modu  •  Çift OK / Geri: Kapat"
                val textW = badgeTextPaint.measureText(label)
                val padX = 14f * density
                val pillH = 26f * density
                val topY = 10f * density
                badgeRect.set(
                    width * 0.5f - textW * 0.5f - padX,
                    topY,
                    width * 0.5f + textW * 0.5f + padX,
                    topY + pillH
                )
                canvas.drawRoundRect(badgeRect, pillH * 0.5f, pillH * 0.5f, badgeBgPaint)
                canvas.drawRoundRect(badgeRect, pillH * 0.5f, pillH * 0.5f, badgeBorderPaint)
                val textY = topY + pillH * 0.5f - (badgeTextPaint.descent() + badgeTextPaint.ascent()) * 0.5f
                canvas.drawText(label, width * 0.5f, textY, badgeTextPaint)
            }

            // Click ripple
            if (now < clickPulseUntilMs) {
                val p = 1f - (clickPulseUntilMs - now) / 260f
                pulsePaint.alpha = ((1f - p) * 220).toInt().coerceIn(0, 220)
                canvas.drawCircle(x, y, (8f + 20f * p) * density, pulsePaint)
                postInvalidateOnAnimation()
            }

            // Crisp pointer arrow (tip at cursor x, y)
            val s = density
            arrowPath.reset()
            arrowPath.moveTo(x, y)
            arrowPath.lineTo(x, y + 21f * s)
            arrowPath.lineTo(x + 5.5f * s, y + 16.5f * s)
            arrowPath.lineTo(x + 9.5f * s, y + 25f * s)
            arrowPath.lineTo(x + 12.8f * s, y + 23.5f * s)
            arrowPath.lineTo(x + 8.8f * s, y + 15f * s)
            arrowPath.lineTo(x + 15.5f * s, y + 15f * s)
            arrowPath.close()

            canvas.save()
            canvas.translate(1.5f * s, 2f * s)
            canvas.drawPath(arrowPath, shadowPaint)
            canvas.restore()

            canvas.drawPath(arrowPath, fillPaint)
            canvas.drawPath(arrowPath, strokePaint)
        }
    }
}
