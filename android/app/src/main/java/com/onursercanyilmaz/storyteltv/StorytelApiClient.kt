package com.onursercanyilmaz.storyteltv

import android.util.Base64
import org.json.JSONArray
import org.json.JSONObject
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.FileOutputStream
import java.net.HttpURLConnection
import java.net.URL
import java.net.URLEncoder
import java.util.concurrent.ConcurrentHashMap
import javax.crypto.Cipher
import javax.crypto.spec.IvParameterSpec
import javax.crypto.spec.SecretKeySpec

class StorytelUnauthorizedException(
    message: String = "Storytel oturumu sona erdi. Lütfen tekrar giriş yapın."
) : RuntimeException(message)

class StorytelHttpException(val statusCode: Int, message: String) : RuntimeException(message)

object StorytelApiClient {

    private const val STORYTEL_LEGACY_KEY = "VQZBJ6TD8M9WBUWT"
    private const val STORYTEL_LEGACY_IV = "joiwef08u23j341a"
    private const val FIREBASE_TOKEN_URL = "https://securetoken.googleapis.com/v1/token"
    private const val USER_AGENT = "Storytel/25.38.0 (iOS 26.0; iPhone16,2) Release/924.1"

    private data class CachedToken(val token: String, val expiresAtSec: Long)
    private val firebaseTokenCache = ConcurrentHashMap<String, CachedToken>()
    private val refreshLock = Any()

    data class HttpResult(val status: Int, val headers: Map<String, List<String>>, val body: ByteArray) {
        fun text(): String = String(body, Charsets.UTF_8)
        fun header(name: String): String? {
            return headers.entries.firstOrNull { it.key.equals(name, ignoreCase = true) }?.value?.firstOrNull()
        }
    }

    fun encryptLegacyPassword(password: String): String {
        val cipher = Cipher.getInstance("AES/CBC/PKCS5Padding")
        val keySpec = SecretKeySpec(STORYTEL_LEGACY_KEY.toByteArray(Charsets.UTF_8), "AES")
        val ivSpec = IvParameterSpec(STORYTEL_LEGACY_IV.toByteArray(Charsets.UTF_8))
        cipher.init(Cipher.ENCRYPT_MODE, keySpec, ivSpec)
        val encrypted = cipher.doFinal(password.toByteArray(Charsets.UTF_8))
        return encrypted.joinToString("") { "%02X".format(it) }
    }

    fun rawRequest(
        urlStr: String,
        method: String = "GET",
        headers: Map<String, String> = emptyMap(),
        body: ByteArray? = null,
        followRedirects: Boolean = true,
        timeoutMs: Int = 25000
    ): HttpResult {
        val conn = (URL(urlStr).openConnection() as HttpURLConnection).apply {
            requestMethod = method
            instanceFollowRedirects = followRedirects
            connectTimeout = timeoutMs
            readTimeout = timeoutMs
            for ((k, v) in headers) {
                setRequestProperty(k, v)
            }
            if (body != null) {
                doOutput = true
                outputStream.use { it.write(body) }
            }
        }
        val status = conn.responseCode
        val stream = try {
            if (status in 200..399) conn.inputStream else conn.errorStream
        } catch (_: Exception) {
            null
        }
        val bytes = stream?.use { it.readBytes() } ?: ByteArray(0)
        val respHeaders = conn.headerFields.filterKeys { it != null }
        conn.disconnect()
        return HttpResult(status, respHeaders, bytes)
    }

    /**
     * Streams a large binary download (EPUB, MP3) directly to disk with an 8KB buffer
     * to avoid large contiguous ByteArray allocations on constrained TV heaps.
     */
    fun downloadToFile(
        urlStr: String,
        destFile: File,
        timeoutMs: Int = 35000
    ): Pair<Int, String> {
        val conn = (URL(urlStr).openConnection() as HttpURLConnection).apply {
            requestMethod = "GET"
            instanceFollowRedirects = true
            connectTimeout = timeoutMs
            readTimeout = timeoutMs
        }
        return try {
            val status = conn.responseCode
            val contentType = conn.getHeaderField("Content-Type") ?: ""
            if (status in 200..299) {
                destFile.parentFile?.mkdirs()
                conn.inputStream.use { input ->
                    FileOutputStream(destFile).use { output ->
                        val buf = ByteArray(16384)
                        while (true) {
                            val n = input.read(buf)
                            if (n <= 0) break
                            output.write(buf, 0, n)
                        }
                    }
                }
            }
            status to contentType
        } finally {
            conn.disconnect()
        }
    }

    fun loginWithEmailPassword(email: String, password: String): Pair<String, String> {
        val enc = encryptLegacyPassword(password.trim())
        val q = "m=1&uid=${URLEncoder.encode(email.trim(), "UTF-8")}&pwd=${URLEncoder.encode(enc, "UTF-8")}&version=25.38.0"
        val res = rawRequest(
            "https://www.storytel.com/api/login.action?$q",
            headers = mapOf("x-storytel-terminal" to "ios", "user-agent" to USER_AGENT),
            followRedirects = false
        )
        if (res.status == 401 || res.status == 403) {
            throw StorytelUnauthorizedException("E-posta veya şifre hatalı.")
        }
        if (res.status !in 200..299) {
            throw StorytelHttpException(res.status, "Storytel giriş hatası (HTTP ${res.status})")
        }
        val json = JSONObject(res.text())
        val acc = json.optJSONObject("accountInfo")
        val jwt = acc?.optString("jwt", "") ?: ""
        val sst = acc?.optString("singleSignToken", "") ?: ""
        if (jwt.isEmpty() || sst.isEmpty()) {
            throw StorytelUnauthorizedException("Giriş bilgileri doğrulanamadı.")
        }
        return jwt to sst
    }

    private fun getBearerToken(session: JSONObject, forceRefresh: Boolean = false): String {
        val mode = session.optString("authMode")
        if (mode == "legacy") {
            val jwt = session.optJSONObject("legacy")?.optString("jwt", "") ?: ""
            if (jwt.isEmpty()) throw StorytelUnauthorizedException()
            return jwt
        }
        val sso = session.optJSONObject("sso") ?: throw StorytelUnauthorizedException()
        val apiKey = sso.optString("firebaseApiKey", "")
        val refreshToken = sso.optString("firebaseRefreshToken", "")
        if (apiKey.isEmpty() || refreshToken.isEmpty()) throw StorytelUnauthorizedException()

        val cacheKey = "$apiKey:$refreshToken"
        val nowSec = System.currentTimeMillis() / 1000L
        if (!forceRefresh) {
            val cached = firebaseTokenCache[cacheKey]
            if (cached != null && cached.expiresAtSec - 60 > nowSec) return cached.token
        } else {
            firebaseTokenCache.remove(cacheKey)
        }

        synchronized(refreshLock) {
            if (!forceRefresh) {
                val cached = firebaseTokenCache[cacheKey]
                if (cached != null && cached.expiresAtSec - 60 > nowSec) return cached.token
            }
            val form = "grant_type=refresh_token&refresh_token=${URLEncoder.encode(refreshToken, "UTF-8")}"
            val res = rawRequest(
                "$FIREBASE_TOKEN_URL?key=${URLEncoder.encode(apiKey, "UTF-8")}",
                method = "POST",
                headers = mapOf(
                    "Content-Type" to "application/x-www-form-urlencoded",
                    "Referer" to "https://www.storytel.com/",
                    "Origin" to "https://www.storytel.com"
                ),
                body = form.toByteArray(Charsets.UTF_8)
            )
            if (res.status == 400 || res.status == 401 || res.status == 403) {
                throw StorytelUnauthorizedException("Google/Firebase oturumu geçersiz. Lütfen tekrar giriş yapın.")
            }
            if (res.status !in 200..299) {
                throw StorytelHttpException(res.status, "Firebase token yenileme hatası (HTTP ${res.status})")
            }
            val data = JSONObject(res.text())
            val token = data.optString("id_token", "").ifEmpty { data.optString("access_token", "") }
            if (token.isEmpty()) throw StorytelUnauthorizedException("Firebase ID token alınamadı.")
            val exp = data.optString("expires_in", "3600").toLongOrNull() ?: 3600L
            firebaseTokenCache[cacheKey] = CachedToken(token, System.currentTimeMillis() / 1000L + exp)
            return token
        }
    }

    private fun getLegacyToken(session: JSONObject): String {
        return if (session.optString("authMode") == "sso") {
            session.optJSONObject("sso")?.optString("storytelSession", "") ?: ""
        } else {
            session.optJSONObject("legacy")?.optString("singleSignToken", "") ?: ""
        }
    }

    fun apiFetch(
        session: JSONObject,
        url: String,
        method: String = "GET",
        extraHeaders: Map<String, String> = emptyMap(),
        body: ByteArray? = null,
        allowRedirect: Boolean = false
    ): HttpResult {
        val sep = if (url.contains("?")) "&" else "?"
        val fullUrl = if (url.contains("version=")) url else "$url${sep}version=25.38.0"

        fun perform(force: Boolean): HttpResult {
            val bearer = getBearerToken(session, force)
            val hdrs = linkedMapOf(
                "x-storytel-terminal" to "ios",
                "user-agent" to USER_AGENT,
                "Authorization" to "Bearer $bearer",
                "Accept" to "*/*"
            )
            hdrs.putAll(extraHeaders)
            return rawRequest(fullUrl, method, hdrs, body, allowRedirect)
        }

        var res = perform(false)
        if (res.status == 401 && session.optString("authMode") == "sso") {
            res = perform(true)
        }
        if (res.status == 401) throw StorytelUnauthorizedException()
        return res
    }

    private fun countryFromJwt(token: String?): String? {
        if (token.isNullOrEmpty()) return null
        val parts = token.split(".")
        if (parts.size < 2) return null
        return try {
            val payload = JSONObject(String(Base64.decode(parts[1], Base64.URL_SAFE or Base64.NO_WRAP or Base64.NO_PADDING), Charsets.UTF_8))
            val store = payload.optString("store", "")
            if (store.isNotEmpty()) {
                val code = store.substringAfterLast("-").trim().lowercase()
                if (code.matches(Regex("^[a-z]{2}$"))) return code
            }
            for (k in listOf("country", "countryCode")) {
                val c = payload.optString(k, "").trim().lowercase()
                if (c.matches(Regex("^[a-z]{2}$"))) return c
            }
            null
        } catch (_: Exception) {
            null
        }
    }

    fun getMarketCountryCode(session: JSONObject): String {
        val candidates = listOf(
            try { getBearerToken(session) } catch (_: Exception) { null },
            session.optJSONObject("sso")?.optString("storytelSession"),
            session.optJSONObject("legacy")?.optString("jwt")
        )
        for (c in candidates) {
            val code = countryFromJwt(c)
            if (code != null) return code
        }
        return "tr"
    }

    private fun normalizeCoverUrl(url: String?): String {
        if (url.isNullOrEmpty()) return ""
        if (url.startsWith("http://", ignoreCase = true) || url.startsWith("https://", ignoreCase = true)) return url
        return "https://www.storytel.com" + (if (url.startsWith("/")) url else "/$url")
    }

    private fun extractLanguage(model: JSONObject?, raw: JSONObject? = null): Pair<String, String> {
        val formats = model?.optJSONArray("formats") ?: raw?.optJSONArray("formats")
        var formatLang: Any? = null
        if (formats != null) {
            for (i in 0 until formats.length()) {
                val f = formats.optJSONObject(i)
                if (f != null && f.has("language") && !f.isNull("language")) {
                    formatLang = f.get("language")
                    break
                }
            }
        }
        val langObj: Any? = model?.opt("language")?.takeIf { it != JSONObject.NULL }
            ?: model?.optJSONArray("languages")?.opt(0)
            ?: formatLang
            ?: raw?.opt("language")?.takeIf { it != JSONObject.NULL }
            ?: raw?.optJSONObject("book")?.opt("language")?.takeIf { it != JSONObject.NULL }

        return when (langObj) {
            is String -> {
                val code = langObj.lowercase().trim()
                code to code.uppercase()
            }
            is JSONObject -> {
                val code = langObj.optString("isoValue", "")
                    .ifEmpty { langObj.optString("iso", "") }
                    .ifEmpty { langObj.optString("code", "") }
                    .ifEmpty { langObj.optString("id", "") }
                    .lowercase().trim()
                val name = langObj.optString("localizedName", "")
                    .ifEmpty { langObj.optString("name", "") }
                    .ifEmpty { langObj.optString("title", "") }
                    .ifEmpty { code.uppercase() }
                code to name
            }
            else -> "" to ""
        }
    }

    private fun joinNames(arr: JSONArray?): String {
        if (arr == null) return ""
        val list = mutableListOf<String>()
        for (i in 0 until arr.length()) {
            val item = arr.opt(i)
            val name = when (item) {
                is JSONObject -> item.optString("name", "")
                is String -> item
                else -> ""
            }
            if (name.isNotEmpty()) list.add(name)
        }
        return list.joinToString(", ")
    }

    private fun fetchBookshelfSnapshot(session: JSONObject): JSONObject {
        val res = apiFetch(
            session,
            "https://api.storytel.net/libraries/bookshelf",
            method = "POST",
            extraHeaders = mapOf("content-type" to "application/x-www-form-urlencoded"),
            body = ByteArray(0)
        )
        if (res.status !in 200..299) throw StorytelHttpException(res.status, "Kitaplık alınamadı (HTTP ${res.status})")
        return JSONObject(res.text())
    }

    fun getBookshelf(session: JSONObject): List<JSONObject> {
        val data = fetchBookshelfSnapshot(session)
        val items = data.optJSONObject("items") ?: return emptyList()
        val stateMap = mapOf(
            "WILL_CONSUME" to "will_consume",
            "TO_READ" to "will_consume",
            "CONSUMING" to "consuming",
            "READING" to "consuming",
            "CONSUMED" to "consumed",
            "FINISHED" to "consumed",
            "COMPLETED" to "consumed"
        )
        val list = mutableListOf<JSONObject>()
        val keys = items.keys()
        while (keys.hasNext()) {
            val k = keys.next()
            val entry = items.optJSONObject(k) ?: continue
            val model = entry.optJSONObject("model") ?: continue
            val id = model.optString("id", "")
            if (id.isEmpty()) continue

            val formats = model.optJSONArray("formats") ?: JSONArray()
            var abook: JSONObject? = null
            var ebook: JSONObject? = null
            for (i in 0 until formats.length()) {
                val f = formats.optJSONObject(i) ?: continue
                if (f.optString("type") == "abook" && abook == null) abook = f
                if (f.optString("type") == "ebook" && ebook == null) ebook = f
            }

            val durationMs = abook?.optLong("durationInMilliseconds", 0L) ?: 0L
            val positionObj = abook?.optJSONObject("position")
            val positionMs = positionObj?.optLong("position", 0L) ?: 0L
            val progress = if (durationMs > 0) ((positionMs.toDouble() / durationMs) * 100.0).toInt().coerceIn(0, 100) else 0
            val normState = model.optString("state", "").uppercase()
            var status = stateMap[normState] ?: if (positionMs > 0) "consuming" else "will_consume"
            if (progress >= 99 && status == "consuming") status = "consumed"

            val (lang, langName) = extractLanguage(model)
            val coverUrl = normalizeCoverUrl(
                abook?.optJSONObject("cover")?.optString("url", "")?.ifEmpty { null }
                    ?: ebook?.optJSONObject("cover")?.optString("url", "")?.ifEmpty { null }
                    ?: model.optJSONObject("cover")?.optString("url", "")
            )

            list.add(JSONObject().apply {
                put("id", id)
                put("abookId", if (abook != null && abook.has("id")) abook.optString("id") else JSONObject.NULL)
                put("ebookId", if (ebook != null && ebook.has("id")) ebook.optString("id") else JSONObject.NULL)
                put("title", model.optString("title", "İsimsiz Kitap"))
                put("authors", joinNames(model.optJSONArray("authors")))
                put("narrators", joinNames(model.optJSONArray("narrators")))
                put("coverUrl", coverUrl)
                put("category", model.optJSONObject("category")?.optString("name", "") ?: "")
                put("language", lang)
                put("languageName", langName)
                put("status", status)
                put("durationMs", durationMs)
                put("positionMs", positionMs)
                put("progress", progress)
                put("stateUpdateTime", model.optString("stateUpdateTime", ""))
                put("positionUpdatedTime", positionObj?.optString("updatedTime", "") ?: "")
                put("hasEbook", ebook != null)
            })
        }

        list.sortByDescending { b ->
            b.optString("positionUpdatedTime", "").ifEmpty { b.optString("stateUpdateTime", "") }
        }
        return list
    }

    fun getBookDetails(session: JSONObject, consumableId: String): JSONObject {
        val encId = URLEncoder.encode(consumableId, "UTF-8")
        val res = apiFetch(session, "https://api.storytel.net/book-details/consumables/$encId?kidsMode=false&configVariant=default")
        if (res.status !in 200..299) throw StorytelHttpException(res.status, "Kitap detayı alınamadı (HTTP ${res.status})")
        return JSONObject(res.text())
    }

    fun getChapters(session: JSONObject, consumableId: String): JSONArray {
        val encId = URLEncoder.encode(consumableId, "UTF-8")
        val urls = listOf(
            "https://api.storytel.net/playback-metadata/consumables/$encId",
            "https://api.storytel.net/playback-metadata/v2/consumables/$encId",
            "https://api.storytel.net/consumables/$encId/chapters"
        )
        for (url in urls) {
            try {
                val res = apiFetch(session, url)
                if (res.status !in 200..299) continue
                val data = JSONObject(res.text())
                var raw = data.optJSONArray("chapters") ?: data.optJSONArray("tracks") ?: data.optJSONObject("abook")?.optJSONArray("chapters")
                if (raw == null) {
                    val fmts = data.optJSONArray("formats")
                    if (fmts != null) {
                        for (i in 0 until fmts.length()) {
                            val f = fmts.optJSONObject(i)
                            if (f?.optString("type") == "abook") {
                                raw = f.optJSONArray("chapters")
                                break
                            }
                        }
                    }
                }
                if (raw != null && raw.length() > 0) {
                    val out = JSONArray()
                    var cursorMs = 0L
                    for (i in 0 until raw.length()) {
                        val ch = raw.optJSONObject(i) ?: continue
                        val dur = ch.optLong("durationInMilliseconds", ch.optLong("durationMs", ch.optLong("duration", 0L)))
                        val start = when {
                            ch.has("startInMilliseconds") -> ch.optLong("startInMilliseconds", cursorMs)
                            ch.has("startMs") -> ch.optLong("startMs", cursorMs)
                            ch.has("position") -> ch.optLong("position", cursorMs)
                            else -> cursorMs
                        }
                        cursorMs = start + dur
                        out.put(JSONObject().apply {
                            put("index", i)
                            put("title", ch.optString("title", "").ifEmpty { ch.optString("name", "Bölüm ${i + 1}") })
                            put("startMs", start)
                            put("durationMs", dur)
                        })
                    }
                    return out
                }
            } catch (e: StorytelUnauthorizedException) {
                throw e
            } catch (_: Exception) {}
        }
        return JSONArray()
    }

    fun getAudioStreamUrl(session: JSONObject, consumableId: String, abookId: String? = null): String {
        val encId = URLEncoder.encode(consumableId, "UTF-8")
        val res = apiFetch(session, "https://api.storytel.net/assets/v2/consumables/$encId/abook", allowRedirect = false)
        val loc = res.header("location")
        if (!loc.isNullOrEmpty()) return loc

        val legacyToken = getLegacyToken(session)
        val progId = abookId?.takeIf { it.isNotEmpty() } ?: consumableId
        if (legacyToken.isNotEmpty()) {
            val lRes = rawRequest(
                "https://www.storytel.com/mp3streamRangeReq?startposition=0&programId=${URLEncoder.encode(progId, "UTF-8")}&token=${URLEncoder.encode(legacyToken, "UTF-8")}",
                headers = mapOf("x-storytel-terminal" to "ios", "user-agent" to USER_AGENT),
                followRedirects = false
            )
            val lLoc = lRes.header("location")
            if (!lLoc.isNullOrEmpty()) return lLoc
        }
        throw StorytelHttpException(res.status, "Ses akışı adresi alınamadı (HTTP ${res.status}).")
    }

    fun getEbookDownloadUrl(session: JSONObject, consumableId: String, ebookId: String? = null): String {
        val encId = URLEncoder.encode(consumableId, "UTF-8")
        val res = apiFetch(session, "https://api.storytel.net/assets/v2/consumables/$encId/ebook", allowRedirect = false)
        val rawLoc = res.header("location")
        if (!rawLoc.isNullOrEmpty()) {
            val abs = if (rawLoc.startsWith("/")) "https://www.storytel.com$rawLoc" else rawLoc
            if (!abs.contains("/tr/ebook?") && !abs.contains("/ebook?")) return abs
        }
        if (res.status in 200..299) {
            try {
                val j = JSONObject(res.text())
                val u = j.optString("url", "").ifEmpty { j.optString("downloadUrl", "") }
                if (u.isNotEmpty()) return u
            } catch (_: Exception) {}
        }
        val legacyToken = getLegacyToken(session)
        val targetId = ebookId?.takeIf { it.isNotEmpty() } ?: consumableId
        if (legacyToken.isNotEmpty()) {
            try {
                val lRes = rawRequest(
                    "https://www.storytel.com/api/getEbook.action?ebookId=${URLEncoder.encode(targetId, "UTF-8")}&token=${URLEncoder.encode(legacyToken, "UTF-8")}",
                    headers = mapOf("x-storytel-terminal" to "ios", "user-agent" to USER_AGENT),
                    followRedirects = false
                )
                val lLoc = lRes.header("location")
                if (!lLoc.isNullOrEmpty()) {
                    val abs = if (lLoc.startsWith("/")) "https://www.storytel.com$lLoc" else lLoc
                    if (!abs.contains("/tr/ebook?") && !abs.contains("/ebook?")) return abs
                }
            } catch (_: Exception) {}
        }
        val msg = when (res.status) {
            404 -> "Bu eserin Storytel üzerinde e-kitap sürümü bulunmuyor."
            403 -> "Bu e-kitaba erişim için aktif Storytel aboneliği gereklidir."
            else -> "E-kitap dosyası alınamadı (HTTP ${res.status})."
        }
        throw StorytelHttpException(res.status, msg)
    }

    fun getPositionalBookmark(session: JSONObject, consumableId: String): Long {
        return try {
            val encId = URLEncoder.encode(consumableId, "UTF-8")
            val res = apiFetch(session, "https://api.storytel.net/bookmarks/positional?kidsMode=false&orderBy=updated&orderDirection=desc&consumableIds=$encId")
            if (res.status !in 200..299) return 0L
            val arr = JSONObject(res.text()).optJSONArray("bookmarks") ?: return 0L
            arr.optJSONObject(0)?.optLong("position", 0L) ?: 0L
        } catch (_: Exception) {
            0L
        }
    }

    fun updatePositionalBookmark(session: JSONObject, consumableId: String, positionMs: Long, deviceId: String) {
        val body = JSONObject().apply {
            put("deviceId", deviceId)
            put("action", "player_paused")
            put("secondsSinceCreated", 0)
            put("position", maxOf(0L, positionMs))
            put("type", "abook")
            put("kidsMode", false)
            put("consumableId", consumableId)
        }
        val res = apiFetch(
            session,
            "https://api.storytel.net/bookmarks/positional",
            method = "POST",
            extraHeaders = mapOf("content-type" to "application/json"),
            body = body.toString().toByteArray(Charsets.UTF_8)
        )
        if (res.status !in 200..299) throw StorytelHttpException(res.status, "Pozisyon kaydedilemedi (HTTP ${res.status})")
    }

    fun getBookmarks(session: JSONObject, consumableId: String): JSONArray {
        return try {
            val encId = URLEncoder.encode(consumableId, "UTF-8")
            val res = apiFetch(
                session,
                "https://api.storytel.net/bookmarks/manual?type=abook&consumableId=$encId",
                extraHeaders = mapOf("Accept" to "application/vnd.storytel.bookmark+json;v=2.0")
            )
            if (res.status !in 200..299) return JSONArray()
            val list = JSONObject(res.text()).optJSONArray("bookmarks") ?: return JSONArray()
            val out = JSONArray()
            for (i in 0 until list.length()) {
                val b = list.optJSONObject(i) ?: continue
                out.put(JSONObject().apply {
                    put("id", b.optString("id"))
                    put("positionMs", b.optLong("position", 0L))
                    put("note", b.optString("note", ""))
                    put("createdAt", b.optString("createdTime", "").ifEmpty { b.optString("updatedTime", "") })
                })
            }
            out
        } catch (_: Exception) {
            JSONArray()
        }
    }

    fun createBookmark(session: JSONObject, consumableId: String, positionMs: Long, note: String) {
        val body = JSONObject().apply {
            put("consumableId", consumableId)
            put("position", maxOf(0L, positionMs))
            put("note", note)
            put("type", "abook")
        }
        val res = apiFetch(
            session,
            "https://api.storytel.net/bookmarks/manual",
            method = "POST",
            extraHeaders = mapOf("content-type" to "application/json", "Accept" to "application/vnd.storytel.bookmark+json;v=2.0"),
            body = body.toString().toByteArray(Charsets.UTF_8)
        )
        if (res.status !in 200..299) throw StorytelHttpException(res.status, "Yer imi eklenemedi (HTTP ${res.status})")
    }

    fun updateBookmark(session: JSONObject, bookmarkId: String, consumableId: String, positionMs: Long, note: String) {
        val encId = URLEncoder.encode(bookmarkId, "UTF-8")
        val body = JSONObject().apply {
            put("id", bookmarkId)
            put("consumableId", consumableId)
            put("position", maxOf(0L, positionMs))
            put("note", note)
            put("type", "abook")
        }
        val res = apiFetch(
            session,
            "https://api.storytel.net/bookmarks/manual/$encId?id=$encId",
            method = "PUT",
            extraHeaders = mapOf("content-type" to "application/json", "Accept" to "application/vnd.storytel.bookmark+json;v=2.0"),
            body = body.toString().toByteArray(Charsets.UTF_8)
        )
        if (res.status !in 200..299) throw StorytelHttpException(res.status, "Yer imi güncellenemedi (HTTP ${res.status})")
    }

    fun deleteBookmark(session: JSONObject, bookmarkId: String) {
        val encId = URLEncoder.encode(bookmarkId, "UTF-8")
        val res = apiFetch(
            session,
            "https://api.storytel.net/bookmarks/manual/$encId?id=$encId",
            method = "DELETE",
            extraHeaders = mapOf("Accept" to "application/vnd.storytel.bookmark+json;v=2.0")
        )
        if (res.status !in 200..299) throw StorytelHttpException(res.status, "Yer imi silinemedi (HTTP ${res.status})")
    }

    fun addToBookshelf(session: JSONObject, consumableId: String): Boolean {
        val snapshot = fetchBookshelfSnapshot(session)
        val items = snapshot.optJSONObject("items")
        if (items != null && items.has(consumableId)) return true
        val model = JSONObject().apply {
            put("id", consumableId)
            put("state", "WILL_CONSUME")
            put("stateUpdateTime", "2026-01-01T00:00:00.000Z")
            put("deepLink", "storytel://book-details-page/book-details/consumables/$consumableId")
            put("resultType", "book")
            put("kidsBook", false)
            try {
                val det = getBookDetails(session, consumableId)
                put("title", det.optString("title", ""))
                put("shareUrl", det.optString("shareUrl", ""))
                put("kidsBook", det.optBoolean("kidsBook", false))
                if (det.has("authors")) put("authors", det.get("authors"))
                if (det.has("narrators")) put("narrators", det.get("narrators"))
                if (det.has("formats")) put("formats", det.get("formats"))
                if (det.has("category")) put("category", det.get("category"))
                if (det.has("language")) put("language", det.get("language"))
            } catch (_: Exception) {}
        }
        val payload = JSONObject().apply {
            if (snapshot.has("resourceVersion")) put("resourceVersion", snapshot.get("resourceVersion"))
            put("items", JSONObject().put(consumableId, JSONObject().put("action", "SET").put("model", model)))
        }
        val res = apiFetch(
            session,
            "https://api.storytel.net/libraries/bookshelf",
            method = "POST",
            extraHeaders = mapOf("content-type" to "application/json"),
            body = payload.toString().toByteArray(Charsets.UTF_8)
        )
        return res.status in 200..299
    }

    fun removeFromBookshelf(session: JSONObject, consumableId: String): Boolean {
        val snapshot = fetchBookshelfSnapshot(session)
        for (action in listOf("DELETE", "REMOVE", "UNSET")) {
            try {
                val payload = JSONObject().apply {
                    if (snapshot.has("resourceVersion")) put("resourceVersion", snapshot.get("resourceVersion"))
                    put("items", JSONObject().put(consumableId, JSONObject().put("action", action)))
                }
                val res = apiFetch(
                    session,
                    "https://api.storytel.net/libraries/bookshelf",
                    method = "POST",
                    extraHeaders = mapOf("content-type" to "application/json"),
                    body = payload.toString().toByteArray(Charsets.UTF_8)
                )
                if (res.status in 200..299) {
                    val verify = fetchBookshelfSnapshot(session)
                    val items = verify.optJSONObject("items")
                    if (items == null || !items.has(consumableId)) return true
                }
            } catch (e: StorytelUnauthorizedException) {
                throw e
            } catch (_: Exception) {}
        }
        return false
    }

    fun searchCatalog(session: JSONObject, query: String): List<JSONObject> {
        val trimmed = query.trim()
        if (trimmed.isEmpty()) return emptyList()
        val encQ = URLEncoder.encode(trimmed, "UTF-8")
        val results = mutableListOf<JSONObject>()
        val seen = hashSetOf<String>()

        val endpoints = listOf(
            "https://api.storytel.net/search/v2?query=$encQ&configVariant=default",
            "https://api.storytel.net/search/page?query=$encQ&kidsMode=false",
            "https://api.storytel.net/search?query=$encQ&kidsMode=false"
        )
        for (url in endpoints) {
            try {
                val res = apiFetch(session, url)
                if (res.status !in 200..299) continue
                val data = JSONObject(res.text())
                val rawItems = data.optJSONArray("items") ?: data.optJSONArray("results") ?: continue
                for (i in 0 until rawItems.length()) {
                    val raw = rawItems.optJSONObject(i) ?: continue
                    val model = raw.optJSONObject("model") ?: raw.optJSONObject("item") ?: raw.optJSONObject("book") ?: raw
                    val id = model.optString("id", "").ifEmpty { model.optString("consumableId", "") }
                        .ifEmpty { raw.optString("id", "") }.ifEmpty { raw.optString("consumableId", "") }
                    val title = model.optString("title", "").ifEmpty { model.optString("name", "") }
                        .ifEmpty { raw.optString("title", "") }.ifEmpty { raw.optString("name", "") }
                    if (id.isEmpty() || title.isEmpty() || !seen.add(id)) continue

                    val formats = model.optJSONArray("formats") ?: JSONArray()
                    var abook: JSONObject? = null
                    var ebook: JSONObject? = null
                    for (j in 0 until formats.length()) {
                        val f = formats.optJSONObject(j) ?: continue
                        if (f.optString("type") == "abook" && abook == null) abook = f
                        if (f.optString("type") == "ebook" && ebook == null) ebook = f
                    }
                    if (abook == null && ebook == null) continue

                    val (lang, langName) = extractLanguage(model, raw)
                    results.add(JSONObject().apply {
                        put("id", id)
                        put("title", title)
                        put("authors", joinNames(model.optJSONArray("authors")))
                        put("narrators", joinNames(model.optJSONArray("narrators")))
                        put("coverUrl", normalizeCoverUrl(
                            abook?.optJSONObject("cover")?.optString("url", "")?.ifEmpty { null }
                                ?: ebook?.optJSONObject("cover")?.optString("url", "")?.ifEmpty { null }
                                ?: model.optJSONObject("cover")?.optString("url", "")
                        ))
                        put("category", model.optJSONObject("category")?.optString("name", "")?.ifEmpty {
                            model.optJSONObject("category")?.optString("title", "") ?: ""
                        } ?: "")
                        put("durationMs", abook?.optLong("durationInMilliseconds", 0L) ?: 0L)
                        put("description", model.optString("description", ""))
                        put("hasAbook", abook != null)
                        put("hasEbook", ebook != null)
                        put("language", lang)
                        put("languageName", langName)
                    })
                }
                if (results.isNotEmpty()) return results
            } catch (e: StorytelUnauthorizedException) {
                throw e
            } catch (_: Exception) {}
        }

        // Country-scoped web search fallback
        val country = getMarketCountryCode(session)
        val base = if (country == "dk") "https://mofibo.com/dk/da" else "https://www.storytel.com/$country/$country"
        try {
            val res = rawRequest(
                "$base/api/search.action?q=$encQ",
                headers = mapOf("x-storytel-terminal" to "ios", "user-agent" to USER_AGENT, "Accept" to "application/json"),
                followRedirects = false
            )
            if (res.status in 200..299) {
                val books = JSONObject(res.text()).optJSONArray("books") ?: JSONArray()
                for (i in 0 until books.length()) {
                    val item = books.optJSONObject(i) ?: continue
                    val book = item.optJSONObject("book") ?: JSONObject()
                    val abook = item.optJSONObject("abook")
                    val ebook = item.optJSONObject("ebook")
                    val hasAbook = abook != null && (abook.has("id") || item.has("abook"))
                    val hasEbook = ebook != null && (ebook.has("id") || item.has("ebook"))
                    if (!hasAbook && !hasEbook) continue
                    val id = book.optString("consumableId", "").ifEmpty { book.optString("id", "") }
                        .ifEmpty { abook?.optString("id", "") ?: "" }.ifEmpty { item.optString("id", "") }
                    val title = book.optString("name", "").ifEmpty { book.optString("title", "") }
                    if (id.isEmpty() || title.isEmpty() || !seen.add(id)) continue
                    val (lang, langName) = extractLanguage(book, item)
                    val durMs = abook?.optLong("length", 0L)?.takeIf { it > 0 }
                        ?: (abook?.optLong("time", 0L)?.div(1000L) ?: 0L)
                    results.add(JSONObject().apply {
                        put("id", id)
                        put("title", title)
                        put("authors", book.optString("authorsAsString", "").ifEmpty { joinNames(book.optJSONArray("authors")) })
                        put("narrators", abook?.optString("narratorAsString", "")?.ifEmpty { joinNames(abook.optJSONArray("narrators")) } ?: "")
                        put("coverUrl", normalizeCoverUrl(book.optString("largeCover", "").ifEmpty { book.optString("cover", "") }.ifEmpty { book.optString("smallCover", "") }))
                        put("category", book.optJSONObject("category")?.optString("title", "") ?: "")
                        put("durationMs", durMs)
                        put("description", abook?.optString("description", "")?.ifEmpty { ebook?.optString("description", "") ?: "" } ?: "")
                        put("hasAbook", hasAbook)
                        put("hasEbook", hasEbook)
                        put("language", lang)
                        put("languageName", langName)
                    })
                }
            }
        } catch (_: Exception) {}

        return results
    }

    fun lookupVocabulary(word: String, rawFrom: String, rawTo: String): JSONObject {
        fun normLang(code: String): String {
            val c = code.lowercase().trim().take(3)
            return when (c) {
                "tur", "tr" -> "tr"
                "eng", "en" -> "en"
                "ger", "deu", "de" -> "de"
                "fre", "fra", "fr" -> "fr"
                "spa", "es" -> "es"
                "ita", "it" -> "it"
                "rus", "ru" -> "ru"
                "swe", "sve", "sv" -> "sv"
                "nld", "dut", "nl" -> "nl"
                "por", "pt" -> "pt"
                else -> c.take(2)
            }
        }
        val hasTr = Regex("[çğıöşüİĞŞÇÖÜ]").containsMatchIn(word)
        val sl = normLang(rawFrom).ifEmpty { if (hasTr) "tr" else "en" }
        var tl = normLang(rawTo).ifEmpty { if (sl == "tr") "en" else "tr" }
        if (sl == tl) tl = if (sl == "tr") "en" else "tr"

        val encWord = URLEncoder.encode(word, "UTF-8")
        var primary = ""
        val alts = linkedSetOf<String>()
        var phonetic = ""
        var dictDefinition = ""

        try {
            val gRes = rawRequest("https://translate.googleapis.com/translate_a/single?client=gtx&sl=$sl&tl=$tl&dt=t&dt=bd&dt=rm&q=$encWord", timeoutMs = 6000)
            if (gRes.status in 200..299) {
                val arr = JSONArray(gRes.text())
                val transArr = arr.optJSONArray(0)
                if (transArr != null) {
                    val sb = StringBuilder()
                    for (i in 0 until transArr.length()) {
                        sb.append(transArr.optJSONArray(i)?.optString(0, "") ?: "")
                    }
                    primary = sb.toString().trim()
                }
                val dictArr = arr.optJSONArray(1)
                if (dictArr != null) {
                    for (i in 0 until dictArr.length()) {
                        val terms = dictArr.optJSONArray(i)?.optJSONArray(1) ?: continue
                        for (j in 0 until minOf(4, terms.length())) {
                            val term = terms.optString(j, "").trim()
                            if (term.isNotEmpty() && !term.equals(primary, ignoreCase = true)) alts.add(term)
                        }
                    }
                }
            }
        } catch (_: Exception) {}

        if ((sl == "en" || tl == "en") && !word.contains(' ')) {
            try {
                val dRes = rawRequest("https://api.dictionaryapi.dev/api/v2/entries/en/$encWord", timeoutMs = 5000)
                if (dRes.status in 200..299) {
                    val dArr = JSONArray(dRes.text())
                    val first = dArr.optJSONObject(0)
                    phonetic = first?.optString("phonetic", "") ?: ""
                    if (phonetic.isEmpty()) {
                        val phs = first?.optJSONArray("phonetics")
                        if (phs != null) {
                            for (i in 0 until phs.length()) {
                                val t = phs.optJSONObject(i)?.optString("text", "") ?: ""
                                if (t.isNotEmpty()) { phonetic = t; break }
                            }
                        }
                    }
                    dictDefinition = first?.optJSONArray("meanings")
                        ?.optJSONObject(0)?.optJSONArray("definitions")
                        ?.optJSONObject(0)?.optString("definition", "")?.trim() ?: ""
                }
            } catch (_: Exception) {}
        }

        if (primary.isEmpty()) {
            try {
                val mRes = rawRequest("https://api.mymemory.translated.net/get?q=$encWord&langpair=$sl|$tl", timeoutMs = 5000)
                if (mRes.status in 200..299) {
                    val mm = JSONObject(mRes.text()).optJSONObject("responseData")?.optString("translatedText", "")?.trim() ?: ""
                    if (mm.isNotEmpty() && !mm.equals(word, ignoreCase = true)) primary = mm
                }
            } catch (_: Exception) {}
        }
        if (primary.isEmpty()) primary = word
        val meaning = if (dictDefinition.isNotEmpty() && !primary.equals(dictDefinition, ignoreCase = true)) {
            "$primary — $dictDefinition"
        } else {
            primary.ifEmpty { dictDefinition }
        }

        return JSONObject().apply {
            put("word", word)
            put("from", sl)
            put("to", tl)
            put("translation", primary)
            put("definition", dictDefinition)
            put("meaning", meaning)
            put("alternatives", JSONArray(alts.take(6)))
            put("phonetic", phonetic)
        }
    }
}
