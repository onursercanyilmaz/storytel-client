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
    private val handler = Handler(Looper.getMainLooper())
    private var captured = false
    private val pollIntervalMs = 1500L

    private val captureScript = """
        (async function() {
          try {
            const dbs = indexedDB.databases ? await indexedDB.databases() : [{ name: 'firebaseLocalStorageDb' }];
            const fbName = (dbs.find(d => (d.name || '').includes('firebase')) || { name: 'firebaseLocalStorageDb' }).name;
            const fbUser = await new Promise((resolve) => {
              const req = indexedDB.open(fbName);
              req.onerror = () => resolve(null);
              req.onsuccess = () => {
                const db = req.result;
                if (!db.objectStoreNames.contains('firebaseLocalStorage')) {
                  resolve(null);
                  return;
                }
                const tx = db.transaction('firebaseLocalStorage', 'readonly');
                const store = tx.objectStore('firebaseLocalStorage');
                const all = store.getAll();
                all.onerror = () => resolve(null);
                all.onsuccess = () => {
                  const arr = all.result || [];
                  const entry = arr.find(x => x && x.value && x.value.stsTokenManager) || arr[0];
                  resolve(entry ? entry.value : null);
                };
              };
            });
            return JSON.stringify({
              url: location.href,
              fbUser: fbUser || null
            });
          } catch (e) {
            return JSON.stringify({ url: location.href, fbUser: null });
          }
        })();
    """.trimIndent()

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)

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

        webContainer.addView(webView)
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

    private fun checkCapturedSession() {
        if (captured) return
        val currentUrl = webView.url ?: ""
        if (!currentUrl.contains("storytel.com")) return

        val rawCookies = CookieManager.getInstance().getCookie("https://www.storytel.com") ?: ""
        val storytelSession = rawCookies.split(';')
            .map { it.trim() }
            .firstOrNull { it.startsWith("storytel.session=") }
            ?.substringAfter("storytel.session=")
            ?.trim()
            ?: ""

        webView.evaluateJavascript(captureScript) { raw ->
            if (captured || raw == null || raw == "null") return@evaluateJavascript
            try {
                // evaluateJavascript returns a JSON-encoded string
                val unwrapped = JSONObject("{\"v\":$raw}").getString("v")
                val data = JSONObject(unwrapped)
                val fbUser = data.optJSONObject("fbUser")
                val apiKey = fbUser?.optString("apiKey", "") ?: ""
                val refreshToken = fbUser?.optJSONObject("stsTokenManager")?.optString("refreshToken", "") ?: ""
                val fbEmail = fbUser?.optString("email", "") ?: ""

                if (apiKey.isNotEmpty() && refreshToken.isNotEmpty() && storytelSession.isNotEmpty()) {
                    captured = true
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
                }
            } catch (_: Exception) {
            }
        }
    }

    override fun onKeyDown(keyCode: Int, event: KeyEvent?): Boolean {
        if (keyCode == KeyEvent.KEYCODE_BACK && webView.canGoBack()) {
            webView.goBack()
            return true
        }
        return super.onKeyDown(keyCode, event)
    }

    override fun onDestroy() {
        handler.removeCallbacksAndMessages(null)
        if (!captured && AppRuntime.apiServer?.ssoState == "waiting_login") {
            AppRuntime.apiServer?.ssoState = "cancelled"
        }
        super.onDestroy()
    }
}
