package com.onursercanyilmaz.storyteltv

import android.annotation.SuppressLint
import android.content.Intent
import android.graphics.Color
import android.media.session.MediaSession
import android.media.session.PlaybackState
import android.net.Uri
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.view.KeyEvent
import android.view.ViewGroup
import android.view.WindowManager
import android.webkit.JavascriptInterface
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.FrameLayout
import android.widget.Toast
import androidx.activity.OnBackPressedCallback
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AppCompatActivity
import org.json.JSONObject

object AppRuntime {
    var store: LocalStore? = null
    var apiServer: LocalApiServer? = null
}

class MainActivity : AppCompatActivity() {

    private lateinit var webView: WebView
    private lateinit var mediaSession: MediaSession
    private var mouseController: TvMouseController? = null
    private val uiHandler = Handler(Looper.getMainLooper())
    private var fileUploadCallback: ValueCallback<Array<Uri>>? = null
    private var lastBackExitPromptMs = 0L

    private val fileChooserLauncher = registerForActivityResult(
        ActivityResultContracts.StartActivityForResult()
    ) { result ->
        val uris = if (result.resultCode == RESULT_OK) {
            val data = result.data
            when {
                data?.clipData != null -> Array(data.clipData!!.itemCount) { idx -> data.clipData!!.getItemAt(idx).uri }
                data?.data != null -> arrayOf(data.data!!)
                else -> null
            }
        } else null
        fileUploadCallback?.onReceiveValue(uris)
        fileUploadCallback = null
    }

    inner class AndroidTvJsBridge {
        @JavascriptInterface
        fun isAndroidTv(): Boolean = true

        @JavascriptInterface
        fun startSsoLogin() {
            AppRuntime.apiServer?.let { srv ->
                srv.ssoState = "waiting_login"
                srv.ssoMessage = "Google / Storytel giriş penceresi açılıyor..."
                srv.ssoError = ""
            }
            uiHandler.post {
                startActivity(Intent(this@MainActivity, SsoLoginActivity::class.java))
            }
        }

        @JavascriptInterface
        fun toggleMouseMode() {
            uiHandler.post {
                mouseController?.toggle()
            }
        }

        @JavascriptInterface
        fun sendPlayerState(isPlaying: Boolean, title: String) {
            uiHandler.post {
                if (isPlaying) {
                    window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
                } else {
                    window.clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
                }
                val state = PlaybackState.Builder()
                    .setActions(
                        PlaybackState.ACTION_PLAY or
                            PlaybackState.ACTION_PAUSE or
                            PlaybackState.ACTION_PLAY_PAUSE or
                            PlaybackState.ACTION_FAST_FORWARD or
                            PlaybackState.ACTION_REWIND
                    )
                    .setState(
                        if (isPlaying) PlaybackState.STATE_PLAYING else PlaybackState.STATE_PAUSED,
                        PlaybackState.PLAYBACK_POSITION_UNKNOWN,
                        1.0f
                    )
                    .build()
                mediaSession.setPlaybackState(state)
            }
        }

        @JavascriptInterface
        fun onBackHandled(handled: Boolean) {
            uiHandler.post {
                if (handled) return@post
                if (webView.canGoBack()) {
                    webView.goBack()
                    return@post
                }
                val now = System.currentTimeMillis()
                if (now - lastBackExitPromptMs < 2200L) {
                    finish()
                } else {
                    lastBackExitPromptMs = now
                    Toast.makeText(this@MainActivity, "Çıkmak için tekrar Geri'ye basın", Toast.LENGTH_SHORT).show()
                }
            }
        }
    }

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)

        if (AppRuntime.store == null) {
            AppRuntime.store = LocalStore(applicationContext)
        }
        if (AppRuntime.apiServer == null) {
            val srv = LocalApiServer(
                applicationContext,
                AppRuntime.store!!,
                onStartSso = {
                    uiHandler.post {
                        startActivity(Intent(this@MainActivity, SsoLoginActivity::class.java))
                    }
                }
            )
            srv.start()
            AppRuntime.apiServer = srv
        }

        setupMediaSession()

        webView = WebView(this).apply {
            setBackgroundColor(Color.parseColor("#0A0A0A"))
            isFocusable = true
            isFocusableInTouchMode = true
            settings.apply {
                javaScriptEnabled = true
                domStorageEnabled = true
                databaseEnabled = true
                mediaPlaybackRequiresUserGesture = false
                allowFileAccess = true
                useWideViewPort = true
                loadWithOverviewMode = true
                mixedContentMode = WebSettings.MIXED_CONTENT_COMPATIBILITY_MODE
                userAgentString = "${userAgentString} StorytelAndroidTV/1.1.5"
            }

            addJavascriptInterface(AndroidTvJsBridge(), "_storytelNativeTv")

            webChromeClient = object : WebChromeClient() {
                override fun onShowFileChooser(
                    webView: WebView?,
                    filePathCallback: ValueCallback<Array<Uri>>?,
                    fileChooserParams: FileChooserParams?
                ): Boolean {
                    fileUploadCallback?.onReceiveValue(null)
                    fileUploadCallback = filePathCallback
                    return try {
                        val intent = fileChooserParams?.createIntent() ?: Intent(Intent.ACTION_GET_CONTENT).apply {
                            type = "*/*"
                            addCategory(Intent.CATEGORY_OPENABLE)
                        }
                        fileChooserLauncher.launch(intent)
                        true
                    } catch (_: Exception) {
                        fileUploadCallback = null
                        false
                    }
                }
            }

            webViewClient = object : WebViewClient() {
                override fun shouldOverrideUrlLoading(view: WebView?, request: WebResourceRequest?): Boolean {
                    val uri = request?.url ?: return false
                    if (uri.host == "127.0.0.1" || uri.host == "localhost") return false
                    return try {
                        startActivity(Intent(Intent.ACTION_VIEW, uri))
                        true
                    } catch (_: Exception) {
                        false
                    }
                }

                override fun onPageFinished(view: WebView?, url: String?) {
                    super.onPageFinished(view, url)
                    // Expose clean window.storytelAndroidTv bridge object
                    view?.evaluateJavascript(
                        """
                        window.storytelAndroidTv = {
                          isAndroidTv: true,
                          startSsoLogin: () => window._storytelNativeTv.startSsoLogin(),
                          toggleMouseMode: () => window._storytelNativeTv.toggleMouseMode(),
                          sendPlayerState: (p, t) => window._storytelNativeTv.sendPlayerState(Boolean(p), String(t || '')),
                          onBackHandled: (h) => window._storytelNativeTv.onBackHandled(Boolean(h))
                        };
                        document.documentElement.classList.add('tv-mode');
                        document.body.classList.add('tv-mode');
                        """.trimIndent(),
                        null
                    )
                }
            }
        }

        val controller = TvMouseController(this, webView) { ev ->
            super.dispatchKeyEvent(ev)
        }
        mouseController = controller

        val rootContainer = FrameLayout(this).apply {
            layoutParams = ViewGroup.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT)
            addView(webView, FrameLayout.LayoutParams(FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.MATCH_PARENT))
            addView(controller.overlayView, FrameLayout.LayoutParams(FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.MATCH_PARENT))
        }
        setContentView(rootContainer)

        onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() {
                if (mouseController?.handleBackIfActive() == true) return
                webView.evaluateJavascript("window.dispatchEvent(new CustomEvent('storytel-tv-back'));", null)
            }
        })

        val port = AppRuntime.apiServer?.port ?: 38421
        webView.loadUrl("http://127.0.0.1:$port/")
        webView.requestFocus()
    }

    private fun setupMediaSession() {
        mediaSession = MediaSession(this, "StorytelClientTV").apply {
            setCallback(object : MediaSession.Callback() {
                override fun onPlay() = dispatchTvMediaCommand("toggle-play")
                override fun onPause() = dispatchTvMediaCommand("toggle-play")
                override fun onFastForward() = dispatchTvMediaCommand("skip-forward")
                override fun onRewind() = dispatchTvMediaCommand("skip-back")
                override fun onSkipToNext() = dispatchTvMediaCommand("skip-forward")
                override fun onSkipToPrevious() = dispatchTvMediaCommand("skip-back")
            })
            isActive = true
        }
    }

    private fun dispatchTvMediaCommand(cmd: String) {
        uiHandler.post {
            val safe = JSONObject.quote(cmd)
            webView.evaluateJavascript(
                "window.dispatchEvent(new CustomEvent('storytel-tv-command', { detail: $safe }));",
                null
            )
        }
    }

    override fun dispatchKeyEvent(event: KeyEvent): Boolean {
        if (event.action == KeyEvent.ACTION_DOWN) {
            when (event.keyCode) {
                KeyEvent.KEYCODE_MEDIA_PLAY_PAUSE,
                KeyEvent.KEYCODE_MEDIA_PLAY,
                KeyEvent.KEYCODE_MEDIA_PAUSE -> {
                    dispatchTvMediaCommand("toggle-play")
                    return true
                }
                KeyEvent.KEYCODE_MEDIA_FAST_FORWARD,
                KeyEvent.KEYCODE_MEDIA_SKIP_FORWARD,
                KeyEvent.KEYCODE_MEDIA_NEXT -> {
                    dispatchTvMediaCommand("skip-forward")
                    return true
                }
                KeyEvent.KEYCODE_MEDIA_REWIND,
                KeyEvent.KEYCODE_MEDIA_SKIP_BACKWARD,
                KeyEvent.KEYCODE_MEDIA_PREVIOUS -> {
                    dispatchTvMediaCommand("skip-back")
                    return true
                }
            }
        }
        if (mouseController?.dispatchKeyEvent(event) == true) {
            return true
        }
        return super.dispatchKeyEvent(event)
    }

    override fun onDestroy() {
        mouseController?.destroy()
        mediaSession.release()
        super.onDestroy()
    }
}
