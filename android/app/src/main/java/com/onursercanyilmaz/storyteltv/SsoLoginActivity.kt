package com.onursercanyilmaz.storyteltv

import android.annotation.SuppressLint
import android.graphics.Color
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.util.Base64
import android.view.Gravity
import android.view.KeyEvent
import android.view.ViewGroup
import android.webkit.CookieManager
import android.webkit.JavascriptInterface
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.Button
import android.widget.FrameLayout
import android.widget.LinearLayout
import android.widget.TextView
import androidx.appcompat.app.AppCompatActivity
import org.json.JSONObject

class SsoLoginActivity : AppCompatActivity() {

    private lateinit var webView: WebView
    private lateinit var statusView: TextView
    private var mouseController: TvMouseController? = null
    private val handler = Handler(Looper.getMainLooper())
    private val captureLock = Any()
    @Volatile
    private var captured = false
    private val pollIntervalMs = 1500L

    private inner class SsoCaptureBridge {
        @JavascriptInterface
        fun onCapture(rawJson: String) {
            handleCapturedPayload(rawJson)
        }
    }

    private val captureScript = """
        (async function() {
          try {
            const dbs = indexedDB.databases ? await indexedDB.databases() : [{ name: 'firebaseLocalStorageDb' }];
            const fbDbNames = dbs.map(d => d && d.name).filter(Boolean);
            if (!fbDbNames.includes('firebaseLocalStorageDb')) fbDbNames.unshift('firebaseLocalStorageDb');
            let fbUser = null;
            for (const fbName of fbDbNames) {
              if (!fbName.toLowerCase().includes('firebase')) continue;
              fbUser = await new Promise((resolve) => {
                try {
                  const req = indexedDB.open(fbName);
                  req.onerror = () => resolve(null);
                  req.onsuccess = () => {
                    const db = req.result;
                    if (!db.objectStoreNames.contains('firebaseLocalStorage')) {
                      try { db.close(); } catch (_) {}
                      resolve(null);
                      return;
                    }
                    const tx = db.transaction('firebaseLocalStorage', 'readonly');
                    const store = tx.objectStore('firebaseLocalStorage');
                    const all = store.getAll();
                    all.onerror = () => { try { db.close(); } catch (_) {} resolve(null); };
                    all.onsuccess = () => {
                      const arr = all.result || [];
                      const entry = arr.find(x => x && x.value && x.value.stsTokenManager) || arr[0];
                      try { db.close(); } catch (_) {}
                      resolve(entry ? { fbaseKey: entry.fbase_key || '', value: entry.value || null } : null);
                    };
                  };
                } catch (_) { resolve(null); }
              });
              if (fbUser && fbUser.value && fbUser.value.stsTokenManager) break;
            }
            if (!fbUser || !fbUser.value || !fbUser.value.stsTokenManager) {
              for (let i = 0; i < localStorage.length; i++) {
                const k = localStorage.key(i) || '';
                if (k.startsWith('firebase:authUser:')) {
                  try {
                    const parsed = JSON.parse(localStorage.getItem(k) || 'null');
                    if (parsed && parsed.stsTokenManager) {
                      fbUser = { fbaseKey: k, value: parsed };
                      break;
                    }
                  } catch (_) {}
                }
              }
            }
            if (window.__stSsoBridge && window.__stSsoBridge.onCapture) {
              window.__stSsoBridge.onCapture(JSON.stringify({ url: location.href, fbEntry: fbUser || null }));
            }
          } catch (e) {
            if (window.__stSsoBridge && window.__stSsoBridge.onCapture) {
              window.__stSsoBridge.onCapture(JSON.stringify({ url: location.href, fbUser: null }));
            }
          }
        })();
    """.trimIndent()

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)

        AppRuntime.apiServer?.let { srv ->
            srv.ssoState = "waiting_login"
            srv.ssoMessage = "Google / Storytel giriş penceresi açık..."
            srv.ssoError = ""
        }

        val root = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setBackgroundColor(Color.parseColor("#0A0A0A"))
            layoutParams = ViewGroup.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT)
        }

        val topBar = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            setBackgroundColor(Color.parseColor("#141414"))
            setPadding(36, 20, 36, 20)
        }

        statusView = TextView(this).apply {
            text = "Storytel / Google ile giriş yapın — giriş tamamlanınca otomatik algılanır"
            setTextColor(Color.parseColor("#F5F5F5"))
            textSize = 15f
            layoutParams = LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f)
        }

        val cancelBtn = Button(this).apply {
            text = "İptal / Geri"
            setTextColor(Color.WHITE)
            setBackgroundColor(Color.parseColor("#FF5500"))
            setPadding(28, 12, 28, 12)
            setOnClickListener {
                AppRuntime.apiServer?.ssoState = "cancelled"
                finish()
            }
        }

        topBar.addView(statusView)
        topBar.addView(cancelBtn)

        val webContainer = FrameLayout(this).apply {
            layoutParams = LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, 0, 1f)
        }

        webView = WebView(this).apply {
            isFocusable = true
            isFocusableInTouchMode = true
            settings.apply {
                javaScriptEnabled = true
                domStorageEnabled = true
                databaseEnabled = true
                useWideViewPort = true
                loadWithOverviewMode = true
                javaScriptCanOpenWindowsAutomatically = true
                // Use Chrome Linux/Android user-agent so Google Sign-In allows WebView login cleanly
                userAgentString = "Mozilla/5.0 (Linux; Android 14; TV) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
                mixedContentMode = WebSettings.MIXED_CONTENT_COMPATIBILITY_MODE
            }
            val cm = CookieManager.getInstance()
            cm.setAcceptCookie(true)
            cm.setAcceptThirdPartyCookies(this, true)
            addJavascriptInterface(SsoCaptureBridge(), "__stSsoBridge")

            webChromeClient = WebChromeClient()
            webViewClient = object : WebViewClient() {
                override fun shouldOverrideUrlLoading(view: WebView?, request: WebResourceRequest?): Boolean {
                    return false
                }

                override fun onPageFinished(view: WebView?, url: String?) {
                    super.onPageFinished(view, url)
                    checkCapturedSession()
                }
            }
        }

        val controller = TvMouseController(this, webView) { ev ->
            super.dispatchKeyEvent(ev)
        }
        mouseController = controller

        webContainer.addView(webView)
        webContainer.addView(controller.overlayView, FrameLayout.LayoutParams(FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.MATCH_PARENT))
        root.addView(topBar)
        root.addView(webContainer)
        setContentView(root)

        webView.loadUrl("https://www.storytel.com/tr/login")
        webView.requestFocus()
        schedulePoll()
    }

    private fun schedulePoll() {
        handler.postDelayed(object : Runnable {
            override fun run() {
                if (captured || isFinishing || isDestroyed) return
                checkCapturedSession()
                handler.postDelayed(this, pollIntervalMs)
            }
        }, pollIntervalMs)
    }

    private fun decodeJwtCidEmail(jwt: String): Pair<String, String> {
        return try {
            val parts = jwt.split(".")
            if (parts.size < 2) return "" to ""
            val payload = JSONObject(String(Base64.decode(parts[1], Base64.URL_SAFE or Base64.NO_WRAP or Base64.NO_PADDING), Charsets.UTF_8))
            val email = payload.optString("email", "")
            val cid = payload.optString("cid", "")
            email to cid
        } catch (_: Exception) {
            "" to ""
        }
    }

    @Volatile
    private var navigatedToWww = false

    private fun readStorytelSessionCookie(): String {
        val cm = CookieManager.getInstance()
        try { cm.flush() } catch (_: Exception) {}
        val urls = listOf("https://www.storytel.com", "https://storytel.com", "https://api.storytel.com")
        val cookieNames = listOf("storytel_session", "storytel.session")
        for (u in urls) {
            val rawCookies = cm.getCookie(u) ?: continue
            for (part in rawCookies.split(';')) {
                val trimmed = part.trim()
                val eq = trimmed.indexOf('=')
                if (eq <= 0) continue
                val name = trimmed.substring(0, eq).trim()
                val value = trimmed.substring(eq + 1).trim()
                if (name in cookieNames && value.isNotEmpty()) {
                    return value
                }
            }
        }
        return ""
    }

    private fun checkCapturedSession() {
        if (captured) return
        val currentUrl = webView.url ?: ""
        if (!currentUrl.contains("storytel.com")) return
        webView.evaluateJavascript(captureScript, null)
    }

    private fun handleCapturedPayload(rawJson: String) {
        if (captured) return
        val storytelSession = readStorytelSessionCookie()
        if (storytelSession.isEmpty()) return

        try {
            val data = JSONObject(rawJson)
            val url = data.optString("url", "")
            val fbEntry = data.optJSONObject("fbEntry")
            val fbaseKey = fbEntry?.optString("fbaseKey", "") ?: ""
            val fbUser = fbEntry?.optJSONObject("value")

            var apiKey = fbUser?.optString("apiKey", "") ?: ""
            if (apiKey.isEmpty() && fbaseKey.startsWith("firebase:authUser:")) {
                apiKey = fbaseKey.removePrefix("firebase:authUser:").substringBefore(":")
            }
            val refreshToken = fbUser?.optJSONObject("stsTokenManager")?.optString("refreshToken", "") ?: ""
            val fbEmail = fbUser?.optString("email", "") ?: ""

            if (apiKey.isNotEmpty() && refreshToken.isNotEmpty()) {
                synchronized(captureLock) {
                    if (captured) return
                    captured = true
                }
                val (jwtEmail, jwtCid) = decodeJwtCidEmail(storytelSession)
                val email = fbEmail.ifEmpty { jwtEmail }
                AppRuntime.store?.saveSsoSession(email, storytelSession, refreshToken, apiKey, jwtCid)
                AppRuntime.apiServer?.let { srv ->
                    srv.ssoEmail = email
                    srv.ssoMessage = "Giriş başarılı!"
                    srv.ssoState = "success"
                }
                runOnUiThread {
                    statusView.text = "Giriş başarılı! Yönlendiriliyor..."
                    finish()
                }
            } else if (!navigatedToWww && !url.contains("://www.storytel.com") && !url.contains("/login")) {
                navigatedToWww = true
                runOnUiThread {
                    webView.loadUrl("https://www.storytel.com/tr")
                }
            }
        } catch (_: Exception) {
        }
    }

    override fun dispatchKeyEvent(event: KeyEvent): Boolean {
        if (mouseController?.dispatchKeyEvent(event) == true) {
            return true
        }
        return super.dispatchKeyEvent(event)
    }

    override fun onKeyDown(keyCode: Int, event: KeyEvent?): Boolean {
        if (keyCode == KeyEvent.KEYCODE_BACK && webView.canGoBack()) {
            webView.goBack()
            return true
        }
        return super.onKeyDown(keyCode, event)
    }

    override fun onDestroy() {
        mouseController?.destroy()
        handler.removeCallbacksAndMessages(null)
        if (!captured && AppRuntime.apiServer?.ssoState == "waiting_login") {
            AppRuntime.apiServer?.ssoState = "cancelled"
        }
        super.onDestroy()
    }
}
