package com.onursercanyilmaz.storyteltv

import android.content.Context
import android.content.res.AssetManager
import org.json.JSONArray
import org.json.JSONObject
import java.io.BufferedInputStream
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.InputStream
import java.io.OutputStream
import java.io.RandomAccessFile
import java.net.HttpURLConnection
import java.net.InetAddress
import java.net.ServerSocket
import java.net.Socket
import java.net.URL
import java.net.URLDecoder
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.Executors
import kotlin.concurrent.thread

class LocalApiServer(
    private val context: Context,
    private val store: LocalStore,
    private val onStartSso: (() -> Unit)? = null
) {
    private var serverSocket: ServerSocket? = null
    @Volatile
    private var running = false
    private val pool = Executors.newCachedThreadPool()
    private val deviceId = UUID.randomUUID().toString().uppercase()

    private val streamUrlCache = ConcurrentHashMap<String, Pair<String, Long>>()
    private val ebookCache = ConcurrentHashMap<String, Pair<JSONObject, Long>>()
    private val recCache = ConcurrentHashMap<String, Pair<JSONObject, Long>>()

    @Volatile
    var ssoState: String = "idle"
    @Volatile
    var ssoMessage: String = ""
    @Volatile
    var ssoEmail: String = ""
    @Volatile
    var ssoError: String = ""

    var port: Int = 38421
        private set

    fun start(): Int {
        val ss = try {
            ServerSocket(38421, 50, InetAddress.getByName("127.0.0.1"))
        } catch (_: Exception) {
            ServerSocket(0, 50, InetAddress.getByName("127.0.0.1"))
        }
        serverSocket = ss
        port = ss.localPort
        running = true
        thread(isDaemon = true, name = "storytel-local-http") {
            while (running) {
                try {
                    val client = ss.accept()
                    pool.execute { handleClient(client) }
                } catch (_: Exception) {
                    if (!running) break
                }
            }
        }
        return port
    }

    fun stop() {
        running = false
        try { serverSocket?.close() } catch (_: Exception) {}
        pool.shutdownNow()
    }

    private fun readLine(input: InputStream): String? {
        val baos = ByteArrayOutputStream()
        var prev = -1
        while (true) {
            val b = input.read()
            if (b == -1) return if (baos.size() == 0) null else baos.toString("ISO_8859_1")
            if (b == '\n'.code) {
                val bytes = baos.toByteArray()
                val len = if (prev == '\r'.code && bytes.isNotEmpty()) bytes.size - 1 else bytes.size
                return String(bytes, 0, len, Charsets.ISO_8859_1)
            }
            baos.write(b)
            prev = b
        }
    }

    private fun readExact(input: InputStream, len: Int): ByteArray {
        val buf = ByteArray(len)
        var off = 0
        while (off < len) {
            val n = input.read(buf, off, len - off)
            if (n <= 0) break
            off += n
        }
        return if (off == len) buf else buf.copyOf(off)
    }

    private fun parseQuery(rawQuery: String?): Map<String, String> {
        if (rawQuery.isNullOrEmpty()) return emptyMap()
        val map = linkedMapOf<String, String>()
        for (pair in rawQuery.split('&')) {
            val idx = pair.indexOf('=')
            val k = if (idx >= 0) pair.substring(0, idx) else pair
            val v = if (idx >= 0) pair.substring(idx + 1) else ""
            try {
                map[URLDecoder.decode(k, "UTF-8")] = URLDecoder.decode(v, "UTF-8")
            } catch (_: Exception) {
                map[k] = v
            }
        }
        return map
    }

    private fun writeResponse(
        out: OutputStream,
        status: Int,
        contentType: String,
        body: ByteArray,
        extraHeaders: Map<String, String> = emptyMap()
    ) {
        val statusText = when (status) {
            200 -> "OK"
            201 -> "Created"
            206 -> "Partial Content"
            400 -> "Bad Request"
            401 -> "Unauthorized"
            403 -> "Forbidden"
            404 -> "Not Found"
            413 -> "Payload Too Large"
            416 -> "Range Not Satisfiable"
            422 -> "Unprocessable Entity"
            502 -> "Bad Gateway"
            else -> "Internal Server Error"
        }
        val sb = StringBuilder()
        sb.append("HTTP/1.1 $status $statusText\r\n")
        sb.append("Content-Type: $contentType\r\n")
        sb.append("Content-Length: ${body.size}\r\n")
        sb.append("Connection: close\r\n")
        sb.append("Cache-Control: no-store\r\n")
        for ((k, v) in extraHeaders) {
            sb.append("$k: $v\r\n")
        }
        sb.append("\r\n")
        out.write(sb.toString().toByteArray(Charsets.ISO_8859_1))
        if (body.isNotEmpty()) out.write(body)
        out.flush()
    }

    private fun json(out: OutputStream, obj: Any, status: Int = 200) {
        writeResponse(out, status, "application/json; charset=utf-8", obj.toString().toByteArray(Charsets.UTF_8))
    }

    private fun errorJson(out: OutputStream, msg: String, status: Int) {
        json(out, JSONObject().put("error", msg), status)
    }

    private fun handleClient(socket: Socket) {
        socket.use { sock ->
            sock.soTimeout = 30000
            val input = BufferedInputStream(sock.getInputStream())
            val out = sock.getOutputStream()

            val reqLine = readLine(input) ?: return
            val parts = reqLine.split(' ')
            if (parts.size < 2) return
            val method = parts[0].uppercase()
            val fullTarget = parts[1]
            val qIdx = fullTarget.indexOf('?')
            val rawPath = if (qIdx >= 0) fullTarget.substring(0, qIdx) else fullTarget
            val query = parseQuery(if (qIdx >= 0) fullTarget.substring(qIdx + 1) else null)

            val headers = linkedMapOf<String, String>()
            while (true) {
                val line = readLine(input) ?: break
                if (line.isEmpty()) break
                val colon = line.indexOf(':')
                if (colon > 0) {
                    headers[line.substring(0, colon).trim().lowercase()] = line.substring(colon + 1).trim()
                }
            }

            val contentLen = headers["content-length"]?.toIntOrNull() ?: 0
            val reqBody = if (contentLen > 0) readExact(input, minOf(contentLen, 60 * 1024 * 1024)) else ByteArray(0)

            try {
                if (rawPath.startsWith("/api/")) {
                    routeApi(method, rawPath, query, headers, reqBody, out)
                } else {
                    serveStaticAsset(rawPath, out)
                }
            } catch (e: StorytelUnauthorizedException) {
                errorJson(out, e.message ?: "Oturum süresi doldu.", 401)
            } catch (e: StorytelHttpException) {
                errorJson(out, e.message ?: "Storytel hatası.", e.statusCode)
            } catch (e: Exception) {
                errorJson(out, e.message ?: "Sunucu hatası.", 500)
            }
        }
    }

    private fun parseJsonBody(reqBody: ByteArray): JSONObject {
        if (reqBody.isEmpty()) return JSONObject()
        return JSONObject(String(reqBody, Charsets.UTF_8))
    }

    private fun requireSession(out: OutputStream): JSONObject? {
        val s = store.getSession()
        if (s == null) {
            errorJson(out, "Oturum açılmadı.", 401)
            return null
        }
        return s
    }

    private fun routeApi(
        method: String,
        path: String,
        query: Map<String, String>,
        headers: Map<String, String>,
        reqBody: ByteArray,
        out: OutputStream
    ) {
        when {
            path == "/api/app/version" -> {
                json(out, JSONObject().apply {
                    put("currentVersion", "1.1.5")
                    put("latestVersion", JSONObject.NULL)
                    put("updateAvailable", false)
                    put("npmCommand", "Android TV")
                    put("releaseUrl", "https://github.com/onursercanyilmaz/storytel-client/releases/latest")
                })
            }

            path == "/api/auth/me" -> {
                val s = store.getSession()
                if (s == null) {
                    json(out, JSONObject().put("authenticated", false))
                } else {
                    json(out, JSONObject().apply {
                        put("authenticated", true)
                        put("email", s.optString("email", ""))
                        put("authMode", s.optString("authMode", "sso"))
                    })
                }
            }

            path == "/api/auth/login" && method == "POST" -> {
                val body = parseJsonBody(reqBody)
                val email = body.optString("email", "").trim()
                val password = body.optString("password", "")
                if (!email.contains("@") || password.isEmpty()) {
                    errorJson(out, "Geçerli bir e-posta ve şifre girin.", 400)
                    return
                }
                val (jwt, sst) = StorytelApiClient.loginWithEmailPassword(email, password)
                val s = store.saveLegacySession(email, jwt, sst)
                json(out, JSONObject().apply {
                    put("success", true)
                    put("email", s.optString("email"))
                    put("authMode", "legacy")
                })
            }

            path == "/api/auth/logout" && method == "POST" -> {
                store.clearSession()
                streamUrlCache.clear()
                ebookCache.clear()
                recCache.clear()
                json(out, JSONObject().put("success", true))
            }

            path == "/api/auth/sso/start" && method == "POST" -> {
                ssoState = "waiting_login"
                ssoMessage = "Google / Storytel giriş penceresi açılıyor..."
                ssoError = ""
                onStartSso?.invoke()
                json(out, JSONObject().apply {
                    put("state", ssoState)
                    put("message", ssoMessage)
                })
            }

            path == "/api/auth/sso/status" -> {
                json(out, JSONObject().apply {
                    put("state", ssoState)
                    put("message", ssoMessage)
                    if (ssoEmail.isNotEmpty()) put("email", ssoEmail)
                    if (ssoError.isNotEmpty()) put("error", ssoError)
                })
            }

            path == "/api/auth/sso/cancel" && method == "POST" -> {
                ssoState = "cancelled"
                ssoMessage = ""
                json(out, JSONObject().put("state", "cancelled"))
            }

            path == "/api/profiles" && method == "GET" -> {
                if (requireSession(out) == null) return
                val st = store.getProfilesStore()
                val profiles = st.getJSONArray("profiles")
                val sanitized = JSONArray()
                for (i in 0 until profiles.length()) sanitized.put(store.sanitizeProfile(profiles.getJSONObject(i)))
                json(out, JSONObject().apply {
                    put("profiles", sanitized)
                    put("activeProfile", store.sanitizeProfile(store.getActiveProfile()))
                    put("activeProfileId", st.getString("activeProfileId"))
                    put("maxProfiles", LocalStore.MAX_PROFILES)
                })
            }

            path == "/api/profiles" && method == "POST" -> {
                if (requireSession(out) == null) return
                val b = parseJsonBody(reqBody)
                val (prof, err) = store.createProfile(b.optString("name", ""), b.optString("avatar", ""), b.optString("color", ""), b.optBoolean("isKid", false))
                if (err != null) { errorJson(out, err, 400); return }
                val st = store.getProfilesStore()
                val arr = st.getJSONArray("profiles")
                val sanitized = JSONArray().apply { for (i in 0 until arr.length()) put(store.sanitizeProfile(arr.getJSONObject(i))) }
                json(out, JSONObject().apply {
                    put("ok", true)
                    if (prof != null) put("profile", store.sanitizeProfile(prof))
                    put("profiles", sanitized)
                    put("activeProfile", store.sanitizeProfile(store.getActiveProfile()))
                })
            }

            path == "/api/profiles" && method == "PUT" -> {
                if (requireSession(out) == null) return
                val b = parseJsonBody(reqBody)
                val id = b.optString("id", "")
                val (prof, err) = store.updateProfile(id, b)
                if (err != null) { errorJson(out, err, 400); return }
                val st = store.getProfilesStore()
                val arr = st.getJSONArray("profiles")
                val sanitized = JSONArray().apply { for (i in 0 until arr.length()) put(store.sanitizeProfile(arr.getJSONObject(i))) }
                json(out, JSONObject().apply {
                    put("ok", true)
                    if (prof != null) put("profile", store.sanitizeProfile(prof))
                    put("profiles", sanitized)
                    put("activeProfile", store.sanitizeProfile(store.getActiveProfile()))
                })
            }

            path == "/api/profiles" && method == "DELETE" -> {
                if (requireSession(out) == null) return
                val id = query["id"] ?: ""
                val (ok, err) = store.deleteProfile(id)
                if (!ok) { errorJson(out, err ?: "Silinemedi", 400); return }
                val st = store.getProfilesStore()
                val arr = st.getJSONArray("profiles")
                val sanitized = JSONArray().apply { for (i in 0 until arr.length()) put(store.sanitizeProfile(arr.getJSONObject(i))) }
                json(out, JSONObject().apply {
                    put("ok", true)
                    put("profiles", sanitized)
                    put("activeProfile", store.sanitizeProfile(store.getActiveProfile()))
                })
            }

            path == "/api/profiles/switch" && method == "POST" -> {
                if (requireSession(out) == null) return
                val b = parseJsonBody(reqBody)
                val (target, pinReq, err) = store.switchProfile(b.optString("profileId", ""), b.optString("pin", "").ifEmpty { null })
                if (target == null) {
                    json(out, JSONObject().apply {
                        put("error", err ?: "Geçiş yapılamadı")
                        if (pinReq) put("pinRequired", true)
                    }, if (pinReq) 403 else 404)
                    return
                }
                val st = store.getProfilesStore()
                val arr = st.getJSONArray("profiles")
                val sanitized = JSONArray().apply { for (i in 0 until arr.length()) put(store.sanitizeProfile(arr.getJSONObject(i))) }
                json(out, JSONObject().apply {
                    put("ok", true)
                    put("activeProfile", store.sanitizeProfile(target))
                    put("profiles", sanitized)
                })
            }

            path == "/api/bookshelf" -> {
                val s = requireSession(out) ?: return
                val activeProfile = store.getActiveProfile()
                val isMain = activeProfile.optBoolean("isMain", true)
                val books = StorytelApiClient.getBookshelf(s)
                val meta = store.getLibraryMeta()
                val favs = meta.optJSONArray("favorites") ?: JSONArray()
                val favSet = hashSetOf<String>().apply { for (i in 0 until favs.length()) add(favs.getString(i)) }
                val cols = meta.optJSONArray("collections") ?: JSONArray()
                val positions = store.getAllPositions()
                val dlList = store.listDownloads().optJSONArray("files") ?: JSONArray()
                val dlMap = hashMapOf<String, Long>().apply {
                    for (i in 0 until dlList.length()) {
                        val f = dlList.getJSONObject(i)
                        put(f.getString("bookId"), f.getLong("bytes"))
                    }
                }

                val enriched = JSONArray()
                for (book in books) {
                    val bid = book.getString("id")
                    val posObj = positions.optJSONObject(bid)
                    val posMs = if (isMain) (posObj?.optLong("positionMs") ?: book.getLong("positionMs")) else (posObj?.optLong("positionMs") ?: 0L)
                    val durMs = book.getLong("durationMs")
                    val progress = if (durMs > 0) ((posMs.toDouble() / durMs) * 100.0).toInt().coerceIn(0, 100) else if (isMain) book.getInt("progress") else 0
                    val status = if (isMain) {
                        when {
                            progress >= 99 -> "consumed"
                            posObj != null && posMs > 0 -> "consuming"
                            else -> book.getString("status")
                        }
                    } else {
                        when {
                            progress >= 99 -> "consumed"
                            posMs > 0 -> "consuming"
                            else -> "will_consume"
                        }
                    }
                    val colIds = JSONArray()
                    for (i in 0 until cols.length()) {
                        val c = cols.getJSONObject(i)
                        val cBooks = c.optJSONArray("bookIds") ?: continue
                        for (j in 0 until cBooks.length()) {
                            if (cBooks.getString(j) == bid) { colIds.put(c.getString("id")); break }
                        }
                    }
                    book.put("positionMs", posMs)
                    book.put("progress", progress)
                    book.put("status", status)
                    book.put("isFavorite", bid in favSet)
                    book.put("collectionIds", colIds)
                    book.put("isDownloaded", dlMap.containsKey(bid))
                    if (dlMap.containsKey(bid)) book.put("downloadedBytes", dlMap[bid])
                    enriched.put(book)
                }
                json(out, JSONObject().apply {
                    put("books", enriched)
                    put("collections", cols)
                    put("favorites", favs)
                })
            }

            path == "/api/bookshelf/add" && method == "POST" -> {
                val s = requireSession(out) ?: return
                val id = parseJsonBody(reqBody).optString("consumableId", "")
                if (id.isEmpty()) { errorJson(out, "Geçersiz kitap ID.", 400); return }
                val ok = StorytelApiClient.addToBookshelf(s, id)
                if (!ok) { errorJson(out, "Storytel kitabı kitaplığa eklemeyi onaylamadı.", 502); return }
                json(out, JSONObject().put("success", true))
            }

            path == "/api/bookshelf/remove" && method == "POST" -> {
                val s = requireSession(out) ?: return
                val id = parseJsonBody(reqBody).optString("consumableId", "")
                if (id.isEmpty()) { errorJson(out, "Geçersiz kitap ID.", 400); return }
                val ok = StorytelApiClient.removeFromBookshelf(s, id)
                if (!ok) { errorJson(out, "Storytel kitabı kitaplıktan çıkarmayı onaylamadı.", 502); return }
                json(out, JSONObject().put("success", true))
            }

            path.startsWith("/api/books/") -> {
                val s = requireSession(out) ?: return
                val id = URLDecoder.decode(path.removePrefix("/api/books/"), "UTF-8")
                val details = try { StorytelApiClient.getBookDetails(s, id) } catch (_: Exception) { JSONObject() }
                val chapters = try { StorytelApiClient.getChapters(s, id) } catch (_: Exception) { JSONArray() }
                val bookmarks = try { StorytelApiClient.getBookmarks(s, id) } catch (_: Exception) { JSONArray() }
                val posMs = StorytelApiClient.getPositionalBookmark(s, id)

                val formats = details.optJSONArray("formats") ?: JSONArray()
                var abook: JSONObject? = null
                var ebook: JSONObject? = null
                for (i in 0 until formats.length()) {
                    val f = formats.optJSONObject(i) ?: continue
                    if (f.optString("type") == "abook" && abook == null) abook = f
                    if (f.optString("type") == "ebook" && ebook == null) ebook = f
                }
                val durMs = abook?.optLong("durationInMilliseconds", 0L)?.takeIf { it > 0 } ?: details.optLong("duration", 0L)
                val dlFile = store.findDownloadedFile(id)
                val authorsArr = details.optJSONArray("authors")
                val narratorsArr = details.optJSONArray("narrators")
                fun names(a: JSONArray?): String {
                    if (a == null) return ""
                    return (0 until a.length()).mapNotNull { a.optJSONObject(it)?.optString("name")?.takeIf { n -> n.isNotEmpty() } }.joinToString(", ")
                }
                val cover = abook?.optJSONObject("cover")?.optString("url", "")?.ifEmpty { null }
                    ?: ebook?.optJSONObject("cover")?.optString("url", "")?.ifEmpty { null }
                    ?: details.optJSONObject("cover")?.optString("url", "") ?: ""
                val absCover = if (cover.isEmpty() || cover.startsWith("http")) cover else "https://www.storytel.com/${cover.trimStart('/')}"

                json(out, JSONObject().apply {
                    put("id", id)
                    put("abookId", abook?.optString("id") ?: JSONObject.NULL)
                    put("ebookId", ebook?.optString("id") ?: JSONObject.NULL)
                    put("hasAbook", abook != null)
                    put("hasEbook", ebook != null)
                    put("audioBytes", dlFile?.length() ?: if (durMs > 0) (durMs / 1000L) * 8500L else JSONObject.NULL)
                    put("ebookBytes", JSONObject.NULL)
                    put("title", details.optString("title", ""))
                    put("authors", names(authorsArr))
                    put("narrators", names(narratorsArr))
                    put("coverUrl", absCover)
                    put("category", details.optJSONObject("category")?.optString("name", "") ?: "")
                    put("language", details.optJSONObject("language")?.optString("isoValue", "") ?: "")
                    put("languageName", details.optJSONObject("language")?.optString("localizedName", "") ?: "")
                    put("description", details.optString("description", ""))
                    put("durationMs", durMs)
                    put("positionMs", posMs)
                    put("chapters", chapters)
                    put("bookmarks", bookmarks)
                    put("isDownloaded", dlFile != null)
                    if (dlFile != null) put("downloadedBytes", dlFile.length())
                })
            }

            path.startsWith("/api/stream/") -> {
                val s = requireSession(out) ?: return
                val id = URLDecoder.decode(path.removePrefix("/api/stream/"), "UTF-8")
                val abookId = query["abookId"]
                val range = headers["range"]
                val localFile = store.findDownloadedFile(id)
                if (localFile != null && localFile.exists()) {
                    serveFileWithRange(localFile, "audio/mpeg", range, out)
                    return
                }
                val signedUrl = resolveStreamUrl(id) { StorytelApiClient.getAudioStreamUrl(s, id, abookId) }
                proxyAudioRange(signedUrl, range, out) {
                    resolveStreamUrl(id, force = true) { StorytelApiClient.getAudioStreamUrl(s, id, abookId) }
                }
            }

            path == "/api/ebook/parse" && method == "POST" -> {
                if (requireSession(out) == null) return
                val ct = headers["content-type"] ?: ""
                val fileBytes = extractMultipartFileBytes(ct, reqBody)
                if (fileBytes == null) {
                    errorJson(out, "Lütfen bir .epub dosyası seçin.", 400)
                    return
                }
                val parsed = EpubParser.parseEpubBytes(fileBytes)
                if (parsed.optBoolean("drmProtected", false)) {
                    errorJson(out, "Bu .epub dosyası DRM korumalıdır.", 422); return
                }
                if ((parsed.optJSONArray("chapters")?.length() ?: 0) == 0) {
                    errorJson(out, "EPUB içinde okunabilir bölüm bulunamadı.", 422); return
                }
                json(out, parsed)
            }

            path.startsWith("/api/ebook/") && path.endsWith("/download") -> {
                val s = requireSession(out) ?: return
                val id = URLDecoder.decode(path.removePrefix("/api/ebook/").removeSuffix("/download"), "UTF-8")
                val ebookId = query["ebookId"]
                val dlUrl = StorytelApiClient.getEbookDownloadUrl(s, id, ebookId)
                val res = StorytelApiClient.rawRequest(dlUrl, timeoutMs = 30000)
                if (res.status !in 200..299) { errorJson(out, "EPUB indirilemedi.", res.status); return }
                writeResponse(
                    out,
                    200,
                    "application/epub+zip",
                    res.body,
                    mapOf("Content-Disposition" to "attachment; filename=\"storytel-$id.epub\"")
                )
            }

            path.startsWith("/api/ebook/") -> {
                val s = requireSession(out) ?: return
                val id = URLDecoder.decode(path.removePrefix("/api/ebook/"), "UTF-8")
                val ebookId = query["ebookId"]
                val cached = ebookCache[id]
                if (cached != null && System.currentTimeMillis() - cached.second < 30 * 60_000L) {
                    json(out, cached.first)
                    return
                }
                val dlUrl = StorytelApiClient.getEbookDownloadUrl(s, id, ebookId)
                val res = StorytelApiClient.rawRequest(dlUrl, timeoutMs = 30000)
                if (res.status !in 200..299) {
                    errorJson(out, "E-kitap indirilemedi (HTTP ${res.status}).", res.status); return
                }
                if ((res.header("content-type") ?: "").contains("text/html")) {
                    errorJson(out, "Bu eserin Storytel üzerinde indirilebilir e-kitap (EPUB) sürümü bulunmuyor.", 404); return
                }
                val parsed = EpubParser.parseEpubBytes(res.body)
                if (parsed.optBoolean("drmProtected", false)) {
                    json(out, JSONObject().apply {
                        put("drmProtected", true)
                        put("error", "Bu e-kitap DRM korumalı olduğu için doğrudan açılamıyor.")
                    }, 422)
                    return
                }
                if ((parsed.optJSONArray("chapters")?.length() ?: 0) == 0) {
                    errorJson(out, "E-kitap içinde okunabilir bölüm bulunamadı.", 422); return
                }
                ebookCache[id] = parsed to System.currentTimeMillis()
                json(out, parsed)
            }

            path == "/api/bookmarks/position" && (method == "PUT" || method == "POST") -> {
                val s = requireSession(out) ?: return
                val b = parseJsonBody(reqBody)
                val cid = b.optString("consumableId", "")
                val posMs = b.optLong("positionMs", 0L)
                if (cid.isEmpty()) { errorJson(out, "Geçersiz pozisyon verisi.", 400); return }
                if (store.getActiveProfile().optBoolean("isMain", true)) {
                    StorytelApiClient.updatePositionalBookmark(s, cid, posMs, deviceId)
                }
                store.savePosition(cid, posMs)
                json(out, JSONObject().put("ok", true))
            }

            path.startsWith("/api/bookmarks/") -> {
                val s = requireSession(out) ?: return
                val rest = path.removePrefix("/api/bookmarks/").split('/')
                val consumableId = URLDecoder.decode(rest[0], "UTF-8")
                if (rest.size == 1) {
                    if (method == "GET") {
                        json(out, JSONObject().put("bookmarks", StorytelApiClient.getBookmarks(s, consumableId)))
                    } else if (method == "POST") {
                        val b = parseJsonBody(reqBody)
                        StorytelApiClient.createBookmark(s, consumableId, b.optLong("positionMs", 0L), b.optString("note", ""))
                        json(out, JSONObject().put("ok", true).put("bookmarks", StorytelApiClient.getBookmarks(s, consumableId)))
                    }
                } else {
                    val bmId = URLDecoder.decode(rest[1], "UTF-8")
                    if (method == "PUT") {
                        val b = parseJsonBody(reqBody)
                        StorytelApiClient.updateBookmark(s, bmId, consumableId, b.optLong("positionMs", 0L), b.optString("note", ""))
                        json(out, JSONObject().put("ok", true))
                    } else if (method == "DELETE") {
                        StorytelApiClient.deleteBookmark(s, bmId)
                        json(out, JSONObject().put("ok", true))
                    }
                }
            }

            path == "/api/search" -> {
                val s = requireSession(out) ?: return
                val q = query["q"]?.trim() ?: ""
                if (q.isEmpty()) { json(out, JSONObject().put("results", JSONArray())); return }
                json(out, JSONObject().put("results", JSONArray(StorytelApiClient.searchCatalog(s, q))))
            }

            path == "/api/recommendations" -> {
                val s = requireSession(out) ?: return
                val force = query["refresh"] == "true"
                val cached = recCache["default"]
                if (!force && cached != null && System.currentTimeMillis() - cached.second < 15 * 60_000L) {
                    json(out, cached.first); return
                }
                val shelf = try { StorytelApiClient.getBookshelf(s) } catch (_: Exception) { emptyList() }
                val shelfIds = shelf.map { it.getString("id") }.toHashSet()
                val authors = linkedMapOf<String, Pair<Int, String>>()
                val cats = linkedMapOf<String, Int>()
                for (b in shelf) {
                    val st = b.optString("status")
                    val boost = if (st == "consuming") 3 else 1
                    b.optString("authors").split(',').map { it.trim() }.filter { it.isNotEmpty() }.forEach { a ->
                        val cur = authors[a]
                        authors[a] = ((cur?.first ?: 0) + boost) to b.optString("title")
                    }
                    val cat = b.optString("category").trim()
                    if (cat.isNotEmpty()) cats[cat] = (cats[cat] ?: 0) + boost
                }
                val topAuthors = authors.entries.sortedByDescending { it.value.first }.take(4)
                val topCats = cats.entries.sortedByDescending { it.value }.take(3)
                val chips = JSONArray().apply {
                    topAuthors.forEach { (a, _) -> put(JSONObject().put("label", a).put("query", a).put("type", "author")) }
                    topCats.forEach { (c, _) -> put(JSONObject().put("label", c).put("query", c).put("type", "category")) }
                    if (length() < 3) {
                        listOf("Polisiye", "Klasikler", "Bilim Kurgu").forEach {
                            put(JSONObject().put("label", it).put("query", it).put("type", "category"))
                        }
                    }
                }
                val recs = JSONArray()
                val seen = hashSetOf<String>()
                val targets = mutableListOf<Pair<String, String>>()
                topAuthors.take(2).forEach { (a, info) -> targets.add(a to "Kitaplığındaki \"${info.second}\" yazarı $a'dan") }
                topCats.take(2).forEach { (c, _) -> targets.add(c to "İlgilendiğin \"$c\" türünden öneriler") }
                if (targets.isEmpty()) targets.add("Klasikler" to "Popüler kitap önerileri")

                for ((q, reason) in targets) {
                    val found = try { StorytelApiClient.searchCatalog(s, q) } catch (_: Exception) { emptyList() }
                    for (item in found.take(6)) {
                        val id = item.getString("id")
                        if (id in shelfIds || !seen.add(id)) continue
                        item.put("recommendationReason", reason)
                        recs.put(item)
                        if (recs.length() >= 18) break
                    }
                    if (recs.length() >= 18) break
                }
                val payload = JSONObject().put("recommendations", recs).put("chips", chips)
                recCache["default"] = payload to System.currentTimeMillis()
                json(out, payload)
            }

            path == "/api/favorites" && method == "POST" -> {
                if (requireSession(out) == null) return
                val bid = parseJsonBody(reqBody).optString("bookId", "")
                if (bid.isEmpty()) { errorJson(out, "Geçersiz kitap ID.", 400); return }
                json(out, store.toggleFavorite(bid))
            }

            path == "/api/collections" && method == "GET" -> {
                if (requireSession(out) == null) return
                val meta = store.getLibraryMeta()
                json(out, JSONObject().put("collections", meta.getJSONArray("collections")).put("favorites", meta.getJSONArray("favorites")))
            }

            path == "/api/collections" && method == "POST" -> {
                if (requireSession(out) == null) return
                val b = parseJsonBody(reqBody)
                val name = b.optString("name", "").trim()
                if (name.isEmpty()) { errorJson(out, "Grup adı gereklidir.", 400); return }
                json(out, JSONObject().put("collection", store.createCollection(name, b.optString("color"), b.optString("icon"))), 201)
            }

            path.startsWith("/api/collections/") -> {
                if (requireSession(out) == null) return
                val id = URLDecoder.decode(path.removePrefix("/api/collections/"), "UTF-8")
                if (method == "PATCH") {
                    val updated = store.updateCollection(id, parseJsonBody(reqBody))
                    if (updated == null) { errorJson(out, "Grup bulunamadı.", 404); return }
                    json(out, JSONObject().put("collection", updated))
                } else if (method == "DELETE") {
                    if (!store.deleteCollection(id)) { errorJson(out, "Grup bulunamadı.", 404); return }
                    json(out, JSONObject().put("deleted", true))
                }
            }

            path == "/api/vocabulary/lookup" -> {
                if (requireSession(out) == null) return
                val w = query["word"]?.trim() ?: ""
                if (w.isEmpty() || w.length > 1800) { errorJson(out, "Geçersiz metin.", 400); return }
                val from = query["from"] ?: query["src"] ?: ""
                val to = query["to"] ?: query["tgt"] ?: ""
                json(out, StorytelApiClient.lookupVocabulary(w, from, to))
            }

            path == "/api/vocabulary" && method == "GET" -> {
                if (requireSession(out) == null) return
                val words = store.getVocabulary(query["bookId"])
                json(out, JSONObject().put("words", words).put("total", words.length()))
            }

            path == "/api/vocabulary" && method == "POST" -> {
                if (requireSession(out) == null) return
                val b = parseJsonBody(reqBody)
                if (b.optString("word", "").trim().isEmpty()) { errorJson(out, "Kelime boş olamaz.", 400); return }
                json(out, JSONObject().put("entry", store.addVocabEntry(b)), 201)
            }

            path.startsWith("/api/vocabulary/") -> {
                if (requireSession(out) == null) return
                val id = URLDecoder.decode(path.removePrefix("/api/vocabulary/"), "UTF-8")
                if (method == "PATCH") {
                    val entry = store.updateVocabEntry(id, parseJsonBody(reqBody))
                    if (entry == null) { errorJson(out, "Kelime bulunamadı.", 404); return }
                    json(out, JSONObject().put("entry", entry))
                } else if (method == "DELETE") {
                    if (!store.deleteVocabEntry(id)) { errorJson(out, "Kelime bulunamadı.", 404); return }
                    json(out, JSONObject().put("deleted", true))
                }
            }

            path == "/api/highlights" && method == "GET" -> {
                if (requireSession(out) == null) return
                json(out, JSONObject().put("highlights", store.getHighlights(query["bookId"])))
            }

            path == "/api/highlights" && method == "POST" -> {
                if (requireSession(out) == null) return
                json(out, JSONObject().put("entry", store.addHighlight(parseJsonBody(reqBody))), 201)
            }

            path == "/api/highlights" && method == "DELETE" -> {
                if (requireSession(out) == null) return
                val id = query["id"] ?: ""
                if (!store.deleteHighlight(id)) { errorJson(out, "Vurgu bulunamadı.", 404); return }
                json(out, JSONObject().put("deleted", true))
            }

            path == "/api/notes" && method == "GET" -> {
                if (requireSession(out) == null) return
                json(out, JSONObject().put("notes", store.getBookNotes(query["bookId"])))
            }

            path == "/api/notes" && method == "POST" -> {
                if (requireSession(out) == null) return
                json(out, JSONObject().put("note", store.addBookNote(parseJsonBody(reqBody))), 201)
            }

            path == "/api/notes" && method == "PATCH" -> {
                if (requireSession(out) == null) return
                val b = parseJsonBody(reqBody)
                val note = store.updateBookNote(b.optString("id", ""), b.optString("content", ""))
                if (note == null) { errorJson(out, "Not bulunamadı.", 404); return }
                json(out, JSONObject().put("note", note))
            }

            path == "/api/notes" && method == "DELETE" -> {
                if (requireSession(out) == null) return
                val id = query["id"] ?: ""
                if (!store.deleteBookNote(id)) { errorJson(out, "Not bulunamadı.", 404); return }
                json(out, JSONObject().put("deleted", true))
            }

            path == "/api/stats" && method == "GET" -> {
                if (requireSession(out) == null) return
                val stats = store.getStats()
                val vocabCount = store.getVocabulary().length()
                stats.put("streaksAndBadges", store.computeStreaksAndBadges(stats, vocabCount))
                json(out, stats)
            }

            path == "/api/stats" && method == "POST" -> {
                if (requireSession(out) == null) return
                val b = parseJsonBody(reqBody)
                json(out, store.recordListeningProgress(b.optDouble("seconds", 0.0), b.optJSONObject("book")))
            }

            path == "/api/stats" && method == "PATCH" -> {
                if (requireSession(out) == null) return
                val b = parseJsonBody(reqBody)
                val d = if (b.has("dailyGoalMinutes")) b.getInt("dailyGoalMinutes") else null
                val y = if (b.has("yearlyBookGoal")) b.getInt("yearlyBookGoal") else null
                val stats = store.updateGoals(d, y)
                val vocabCount = store.getVocabulary().length()
                stats.put("streaksAndBadges", store.computeStreaksAndBadges(stats, vocabCount))
                json(out, stats)
            }

            path == "/api/downloads" -> {
                if (requireSession(out) == null) return
                json(out, store.listDownloads())
            }

            path.startsWith("/api/downloads/") && path.endsWith("/file") -> {
                if (requireSession(out) == null) return
                val id = path.removePrefix("/api/downloads/").removeSuffix("/file")
                val f = store.findDownloadedFile(id) ?: run { errorJson(out, "Dosya bulunamadı.", 404); return }
                serveFileWithRange(f, "audio/mpeg", headers["range"], out)
            }

            path.startsWith("/api/downloads/") -> {
                val s = requireSession(out) ?: return
                val id = path.removePrefix("/api/downloads/")
                if (method == "GET") {
                    val f = store.findDownloadedFile(id)
                    json(out, JSONObject().apply {
                        put("bookId", id)
                        put("downloaded", f != null)
                        if (f != null) put("bytes", f.length())
                    })
                } else if (method == "POST") {
                    val b = parseJsonBody(reqBody)
                    val title = b.optString("title", "Kitap #$id")
                    val abookId = b.optString("abookId", "").ifEmpty { null }
                    val audioUrl = StorytelApiClient.getAudioStreamUrl(s, id, abookId)
                    val res = StorytelApiClient.rawRequest(audioUrl, timeoutMs = 120000)
                    if (res.status !in 200..299) { errorJson(out, "İndirme başarısız.", res.status); return }
                    File(store.downloadsDir, "$id.mp3").writeBytes(res.body)
                    store.recordDownloadMeta(id, title)
                    json(out, JSONObject().put("started", true).put("downloaded", true).put("bytes", res.body.size))
                } else if (method == "DELETE") {
                    store.deleteDownload(id)
                    json(out, JSONObject().put("deleted", true))
                }
            }

            path == "/api/local-books" && method == "GET" -> {
                if (requireSession(out) == null) return
                json(out, JSONObject().put("books", store.listLocalBooks()))
            }

            path == "/api/local-books" && method == "POST" -> {
                if (requireSession(out) == null) return
                val ct = headers["content-type"] ?: ""
                val part = extractMultipartPart(ct, reqBody, "file")
                if (part == null) { errorJson(out, "Ses dosyası gerekli.", 400); return }
                val entry = store.saveLocalBook(part.first, "", "", part.second)
                json(out, JSONObject().put("entry", entry), 201)
            }

            path == "/api/local-books" && method == "DELETE" -> {
                if (requireSession(out) == null) return
                val id = query["id"] ?: ""
                if (!store.deleteLocalBook(id)) { errorJson(out, "Kitap bulunamadı.", 404); return }
                json(out, JSONObject().put("deleted", true))
            }

            path.startsWith("/api/local-books/") && path.endsWith("/stream") -> {
                if (requireSession(out) == null) return
                val id = path.removePrefix("/api/local-books/").removeSuffix("/stream")
                val f = store.findLocalBookFile(id) ?: run { errorJson(out, "Dosya bulunamadı.", 404); return }
                val mime = if (f.extension == "m4b" || f.extension == "m4a") "audio/mp4" else "audio/mpeg"
                serveFileWithRange(f, mime, headers["range"], out)
            }

            path == "/api/backup" && method == "GET" -> {
                if (requireSession(out) == null) return
                json(out, store.exportBackup())
            }

            path == "/api/backup" && method == "POST" -> {
                if (requireSession(out) == null) return
                if (!store.importBackup(parseJsonBody(reqBody))) { errorJson(out, "Geçersiz yedek dosyası.", 400); return }
                json(out, JSONObject().put("ok", true))
            }

            else -> errorJson(out, "Bulunamadı: $path", 404)
        }
    }

    private fun resolveStreamUrl(id: String, force: Boolean = false, fetcher: () -> String): String {
        val now = System.currentTimeMillis()
        if (!force) {
            val cached = streamUrlCache[id]
            if (cached != null && cached.second > now) return cached.first
        }
        val url = fetcher()
        streamUrlCache[id] = url to (now + 10 * 60_000L)
        return url
    }

    private fun proxyAudioRange(
        signedUrl: String,
        rangeHeader: String?,
        out: OutputStream,
        refreshUrl: () -> String
    ) {
        val chunkBytes = 2L * 1024L * 1024L
        var boundedRange: String? = null
        if (!rangeHeader.isNullOrEmpty()) {
            val m = Regex("bytes=(\\d+)-(\\d*)", RegexOption.IGNORE_CASE).find(rangeHeader)
            if (m != null) {
                val start = m.groupValues[1].toLongOrNull() ?: 0L
                val endPart = m.groupValues[2]
                val end = if (endPart.isEmpty()) start + chunkBytes - 1 else minOf(endPart.toLong(), start + chunkBytes * 2 - 1)
                boundedRange = "bytes=$start-$end"
            } else {
                boundedRange = rangeHeader
            }
        }

        fun openUpstream(targetUrl: String): HttpURLConnection {
            val conn = (URL(targetUrl).openConnection() as HttpURLConnection).apply {
                connectTimeout = 20000
                readTimeout = 30000
                instanceFollowRedirects = true
                if (boundedRange != null) setRequestProperty("Range", boundedRange)
            }
            return conn
        }

        var conn = openUpstream(signedUrl)
        if (conn.responseCode == 401 || conn.responseCode == 403) {
            conn.disconnect()
            conn = openUpstream(refreshUrl())
        }
        val code = conn.responseCode
        val contentType = conn.getHeaderField("Content-Type") ?: "audio/mpeg"
        val contentRange = conn.getHeaderField("Content-Range")
        val contentLen = conn.getHeaderField("Content-Length")
        val acceptRanges = conn.getHeaderField("Accept-Ranges") ?: "bytes"

        val sb = StringBuilder()
        sb.append("HTTP/1.1 $code ${if (code == 206) "Partial Content" else "OK"}\r\n")
        sb.append("Content-Type: $contentType\r\n")
        if (contentRange != null) sb.append("Content-Range: $contentRange\r\n")
        if (contentLen != null) sb.append("Content-Length: $contentLen\r\n")
        sb.append("Accept-Ranges: $acceptRanges\r\n")
        sb.append("Connection: close\r\n\r\n")
        out.write(sb.toString().toByteArray(Charsets.ISO_8859_1))

        val stream = if (code in 200..399) conn.inputStream else conn.errorStream
        stream?.use { it.copyTo(out, 16384) }
        out.flush()
        conn.disconnect()
    }

    private fun serveFileWithRange(file: File, mime: String, rangeHeader: String?, out: OutputStream) {
        val total = file.length()
        val maxChunk = 2L * 1024L * 1024L
        if (!rangeHeader.isNullOrEmpty()) {
            val m = Regex("bytes=(\\d*)-(\\d*)").find(rangeHeader)
            val start = m?.groupValues?.get(1)?.toLongOrNull() ?: 0L
            val reqEnd = m?.groupValues?.get(2)?.toLongOrNull() ?: (total - 1)
            val end = minOf(reqEnd, start + maxChunk - 1, total - 1)
            if (start >= total || start > end) {
                writeResponse(out, 416, mime, ByteArray(0), mapOf("Content-Range" to "bytes */$total"))
                return
            }
            val len = (end - start + 1).toInt()
            val buf = ByteArray(len)
            RandomAccessFile(file, "r").use { raf ->
                raf.seek(start)
                raf.readFully(buf)
            }
            writeResponse(
                out,
                206,
                mime,
                buf,
                mapOf("Content-Range" to "bytes $start-$end/$total", "Accept-Ranges" to "bytes")
            )
            return
        }
        val bytes = file.readBytes()
        writeResponse(out, 200, mime, bytes, mapOf("Accept-Ranges" to "bytes"))
    }

    private fun extractMultipartFileBytes(contentType: String, body: ByteArray): ByteArray? {
        return extractMultipartPart(contentType, body, "file")?.second
    }

    private fun extractMultipartPart(contentType: String, body: ByteArray, fieldName: String): Pair<String, ByteArray>? {
        val bMatch = Regex("boundary=([^;\\s]+)").find(contentType) ?: return null
        val boundary = "--" + bMatch.groupValues[1].trim('"')
        val raw = String(body, Charsets.ISO_8859_1)
        val sections = raw.split(boundary)
        for (sec in sections) {
            if (!sec.contains("name=\"$fieldName\"")) continue
            val headerEnd = sec.indexOf("\r\n\r\n")
            if (headerEnd < 0) continue
            val hdr = sec.substring(0, headerEnd)
            val fn = Regex("filename=\"([^\"]*)\"").find(hdr)?.groupValues?.get(1) ?: "upload.bin"
            val contentStart = headerEnd + 4
            var contentEnd = sec.length
            if (sec.endsWith("\r\n")) contentEnd -= 2
            if (contentEnd <= contentStart) continue
            val slice = sec.substring(contentStart, contentEnd).toByteArray(Charsets.ISO_8859_1)
            return fn to slice
        }
        return null
    }

    private fun serveStaticAsset(rawPath: String, out: OutputStream) {
        val cleanPath = rawPath.trimStart('/').ifEmpty { "index.html" }
        val safePath = cleanPath.replace("..", "")
        val am: AssetManager = context.assets
        val isFileAsset = safePath.startsWith("_next/") || safePath.substringAfterLast('/', "").contains('.')
        val candidates = if (isFileAsset) {
            listOf("web/$safePath")
        } else {
            listOf("web/$safePath", "web/${safePath.trimEnd('/')}/index.html", "web/index.html")
        }
        var chosen: String? = null
        var bytes: ByteArray? = null

        for (cand in candidates) {
            try {
                am.open(cand).use {
                    bytes = it.readBytes()
                    chosen = cand
                }
                break
            } catch (_: Exception) {}
        }

        if (bytes == null || chosen == null) {
            writeResponse(out, 404, "text/plain; charset=utf-8", "Not Found".toByteArray())
            return
        }

        val mime = when {
            chosen!!.endsWith(".html") -> "text/html; charset=utf-8"
            chosen!!.endsWith(".js") -> "application/javascript; charset=utf-8"
            chosen!!.endsWith(".css") -> "text/css; charset=utf-8"
            chosen!!.endsWith(".json") -> "application/json; charset=utf-8"
            chosen!!.endsWith(".svg") -> "image/svg+xml"
            chosen!!.endsWith(".png") -> "image/png"
            chosen!!.endsWith(".ico") -> "image/x-icon"
            chosen!!.endsWith(".woff2") -> "font/woff2"
            chosen!!.endsWith(".woff") -> "font/woff"
            else -> "application/octet-stream"
        }
        writeResponse(out, 200, mime, bytes!!)
    }
}
