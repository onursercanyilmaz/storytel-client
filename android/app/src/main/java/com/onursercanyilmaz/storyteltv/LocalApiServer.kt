package com.onursercanyilmaz.storyteltv

import android.content.Context
import android.content.res.AssetManager
import org.json.JSONArray
import org.json.JSONObject
import android.util.Base64
import java.io.BufferedInputStream
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.InputStream
import java.io.OutputStream
import java.io.RandomAccessFile
import java.net.HttpURLConnection
import java.net.Inet4Address
import java.net.InetAddress
import java.net.NetworkInterface
import java.net.ServerSocket
import java.net.Socket
import java.net.URL
import java.net.URLDecoder
import java.security.MessageDigest
import java.security.SecureRandom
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

    private val pairLock = Any()
    private var pairServerSocket: ServerSocket? = null
    @Volatile
    private var pairRunning = false
    @Volatile
    private var pairToken: String = ""
    @Volatile
    private var pairState: String = "idle"
    @Volatile
    private var pairUrl: String = ""
    @Volatile
    private var pairQrSvg: String = ""
    @Volatile
    private var pairEmail: String = ""
    @Volatile
    private var pairAuthMode: String = ""
    @Volatile
    private var pairExpiresAtMs: Long = 0L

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
        stopPairingServer("cancelled")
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
            } catch (e: Throwable) {
                errorJson(out, e.message ?: "Bellek / sunucu hatası.", 500)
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

            path == "/api/auth/tv-pair/start" && method == "POST" -> {
                json(out, startPairingServer())
            }

            path == "/api/auth/tv-pair/status" -> {
                if (pairState == "waiting" && System.currentTimeMillis() > pairExpiresAtMs) {
                    stopPairingServer("expired")
                }
                json(out, JSONObject().apply {
                    put("state", pairState)
                    put("pairUrl", pairUrl)
                    put("qrSvg", pairQrSvg)
                    if (pairEmail.isNotEmpty()) put("email", pairEmail)
                    if (pairAuthMode.isNotEmpty()) put("authMode", pairAuthMode)
                    put("expiresInSec", maxOf(0L, (pairExpiresAtMs - System.currentTimeMillis()) / 1000L))
                })
            }

            path == "/api/auth/tv-pair/cancel" && method == "POST" -> {
                stopPairingServer("cancelled")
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
                val safeId = id.replace(Regex("[^a-zA-Z0-9_-]"), "_")
                val ebookDir = File(context.cacheDir, "epubs").apply { mkdirs() }
                val cachedJsonFile = File(ebookDir, "$safeId.parsed.json")
                if (cachedJsonFile.exists() && System.currentTimeMillis() - cachedJsonFile.lastModified() < 24 * 3600_000L) {
                    val b = cachedJsonFile.readBytes()
                    android.util.Log.i("StorytelEpub", "cache-hit id=$id bytes=${b.size}")
                    writeResponse(out, 200, "application/json; charset=utf-8", b)
                    return
                }
                val t0 = System.currentTimeMillis()
                android.util.Log.i("StorytelEpub", "start id=$id")
                val dlUrl = StorytelApiClient.getEbookDownloadUrl(s, id, ebookId)
                val t1 = System.currentTimeMillis()
                android.util.Log.i("StorytelEpub", "url id=$id ms=${t1 - t0}")
                val tmpFile = File(ebookDir, "$safeId-${System.nanoTime()}.epub.tmp")
                try {
                    val (status, ct) = StorytelApiClient.downloadToFile(dlUrl, tmpFile, timeoutMs = 45000)
                    val t2 = System.currentTimeMillis()
                    android.util.Log.i("StorytelEpub", "dl id=$id status=$status bytes=${tmpFile.length()} ms=${t2 - t1}")
                    if (status !in 200..299) {
                        errorJson(out, "E-kitap indirilemedi (HTTP $status).", status); return
                    }
                    if (ct.contains("text/html", ignoreCase = true)) {
                        errorJson(out, "Bu eserin Storytel üzerinde indirilebilir e-kitap (EPUB) sürümü bulunmuyor.", 404); return
                    }
                    val parsed = EpubParser.parseEpubFile(tmpFile)
                    val t3 = System.currentTimeMillis()
                    android.util.Log.i("StorytelEpub", "parsed id=$id chapters=${parsed.optJSONArray("chapters")?.length()} ms=${t3 - t2}")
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
                    val jsonBytes = parsed.toString().toByteArray(Charsets.UTF_8)
                    val t4 = System.currentTimeMillis()
                    android.util.Log.i("StorytelEpub", "serialized id=$id jsonBytes=${jsonBytes.size} ms=${t4 - t3}")
                    try { cachedJsonFile.writeBytes(jsonBytes) } catch (_: Exception) {}
                    writeResponse(out, 200, "application/json; charset=utf-8", jsonBytes)
                } finally {
                    try { tmpFile.delete() } catch (_: Exception) {}
                }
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
                    val outFile = File(store.downloadsDir, "$id.mp3")
                    val (status, _) = StorytelApiClient.downloadToFile(audioUrl, outFile, timeoutMs = 300000)
                    if (status !in 200..299) {
                        try { outFile.delete() } catch (_: Exception) {}
                        errorJson(out, "İndirme başarısız.", status); return
                    }
                    store.recordDownloadMeta(id, title)
                    json(out, JSONObject().put("started", true).put("downloaded", true).put("bytes", outFile.length()))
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

    private fun startPairingServer(): JSONObject = synchronized(pairLock) {
        stopPairingServerLocked("idle")

        val tokenBytes = ByteArray(18).also { SecureRandom().nextBytes(it) }
        val token = Base64.encodeToString(tokenBytes, Base64.URL_SAFE or Base64.NO_WRAP or Base64.NO_PADDING)
        val ss = ServerSocket(0, 20, InetAddress.getByName("0.0.0.0"))
        val lanIp = getLocalLanIpv4()
        val pPort = ss.localPort
        val url = "http://$lanIp:$pPort/?t=$token"
        val svg = QrCode.encodeSvg(url, modulePx = 6)

        pairToken = token
        pairUrl = url
        pairQrSvg = svg
        pairState = "waiting"
        pairEmail = ""
        pairAuthMode = ""
        pairExpiresAtMs = System.currentTimeMillis() + 10 * 60_000L
        pairServerSocket = ss
        pairRunning = true

        thread(isDaemon = true, name = "storytel-tv-pair-http") {
            while (pairRunning) {
                if (System.currentTimeMillis() > pairExpiresAtMs) {
                    stopPairingServer("expired")
                    break
                }
                try {
                    ss.soTimeout = 5000
                    val client = ss.accept()
                    pool.execute { handlePairClient(client) }
                } catch (_: java.net.SocketTimeoutException) {
                    continue
                } catch (_: Exception) {
                    if (!pairRunning) break
                }
            }
        }

        return JSONObject().apply {
            put("state", pairState)
            put("pairUrl", pairUrl)
            put("qrSvg", pairQrSvg)
            put("expiresInSec", 600)
        }
    }

    private fun stopPairingServer(newState: String? = null) = synchronized(pairLock) {
        stopPairingServerLocked(newState)
    }

    private fun stopPairingServerLocked(newState: String?) {
        pairRunning = false
        try { pairServerSocket?.close() } catch (_: Exception) {}
        pairServerSocket = null
        if (newState != null) pairState = newState
    }

    private fun getLocalLanIpv4(): String {
        val candidates = mutableListOf<String>()
        try {
            val ifaces = NetworkInterface.getNetworkInterfaces() ?: return "127.0.0.1"
            while (ifaces.hasMoreElements()) {
                val iface = ifaces.nextElement()
                if (!iface.isUp || iface.isLoopback || iface.isVirtual) continue
                val addrs = iface.inetAddresses
                while (addrs.hasMoreElements()) {
                    val addr = addrs.nextElement()
                    if (addr is Inet4Address && !addr.isLoopbackAddress) {
                        val ip = addr.hostAddress ?: continue
                        if (!ip.startsWith("169.254.")) candidates.add(ip)
                    }
                }
            }
        } catch (_: Exception) {}
        return candidates.firstOrNull { it.startsWith("192.168.") }
            ?: candidates.firstOrNull { it.startsWith("10.") }
            ?: candidates.firstOrNull {
                val parts = it.split('.').mapNotNull { p -> p.toIntOrNull() }
                parts.size == 4 && parts[0] == 172 && parts[1] in 16..31
            }
            ?: candidates.firstOrNull()
            ?: "127.0.0.1"
    }

    private fun isValidPairToken(provided: String?): Boolean {
        if (provided.isNullOrEmpty() || pairToken.isEmpty() || !pairRunning) return false
        if (System.currentTimeMillis() > pairExpiresAtMs) {
            stopPairingServer("expired")
            return false
        }
        return MessageDigest.isEqual(
            provided.toByteArray(Charsets.UTF_8),
            pairToken.toByteArray(Charsets.UTF_8)
        )
    }

    private fun handlePairClient(socket: Socket) {
        socket.use { sock ->
            sock.soTimeout = 15000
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
            val reqBody = if (contentLen > 0) readExact(input, minOf(contentLen, 256 * 1024)) else ByteArray(0)

            if (!isValidPairToken(query["t"])) {
                errorJson(out, "Geçersiz veya süresi dolmuş eşleştirme bağlantısı.", 403)
                return
            }

            try {
                when {
                    (rawPath == "/" || rawPath == "/pair") && method == "GET" -> {
                        val html = buildPairHtml(query["t"] ?: "")
                        writeResponse(out, 200, "text/html; charset=utf-8", html.toByteArray(Charsets.UTF_8))
                    }

                    rawPath == "/pair/login" && method == "POST" -> {
                        val b = parseJsonBody(reqBody)
                        val email = b.optString("email", "").trim()
                        val password = b.optString("password", "")
                        if (!email.contains("@") || password.isEmpty()) {
                            errorJson(out, "Geçerli bir e-posta ve şifre girin.", 400)
                            return
                        }
                        val (jwt, sst) = StorytelApiClient.loginWithEmailPassword(email, password)
                        store.saveLegacySession(email, jwt, sst)
                        synchronized(pairLock) {
                            pairEmail = email
                            pairAuthMode = "legacy"
                            stopPairingServerLocked("success")
                        }
                        json(out, JSONObject().put("ok", true).put("email", email).put("authMode", "legacy"))
                    }

                    rawPath == "/pair/session" && method == "POST" -> {
                        val b = parseJsonBody(reqBody)
                        val authMode = b.optString("authMode", "").trim()
                        val topEmail = b.optString("email", "").trim()
                        when (authMode) {
                            "sso" -> {
                                val sso = b.optJSONObject("sso") ?: run {
                                    errorJson(out, "SSO oturum bilgisi eksik.", 400)
                                    return
                                }
                                val storytelSession = sso.optString("storytelSession", "").trim()
                                val refreshToken = sso.optString("firebaseRefreshToken", "").trim()
                                val apiKey = sso.optString("firebaseApiKey", "").trim()
                                val cid = sso.optString("cid", "").trim()
                                val email = sso.optString("email", topEmail).trim()
                                if (storytelSession.isEmpty() && refreshToken.isEmpty()) {
                                    errorJson(out, "Geçersiz SSO oturumu.", 400)
                                    return
                                }
                                val candidate = JSONObject().apply {
                                    put("authMode", "sso")
                                    put("email", email)
                                    put("sso", JSONObject().apply {
                                        put("storytelSession", storytelSession)
                                        put("firebaseRefreshToken", refreshToken)
                                        put("firebaseApiKey", apiKey)
                                        put("email", email)
                                        put("cid", cid)
                                    })
                                }
                                StorytelApiClient.getBookshelf(candidate)
                                store.saveSsoSession(email, storytelSession, refreshToken, apiKey, cid)
                                synchronized(pairLock) {
                                    pairEmail = email
                                    pairAuthMode = "sso"
                                    stopPairingServerLocked("success")
                                }
                                json(out, JSONObject().put("ok", true).put("email", email).put("authMode", "sso"))
                            }

                            "legacy" -> {
                                val legacy = b.optJSONObject("legacy") ?: run {
                                    errorJson(out, "Oturum bilgisi eksik.", 400)
                                    return
                                }
                                val email = legacy.optString("email", topEmail).trim()
                                val jwt = legacy.optString("jwt", "").trim()
                                val sst = legacy.optString("singleSignToken", "").trim()
                                if (jwt.isEmpty() && sst.isEmpty()) {
                                    errorJson(out, "Geçersiz oturum jetonu.", 400)
                                    return
                                }
                                val candidate = JSONObject().apply {
                                    put("authMode", "legacy")
                                    put("email", email)
                                    put("legacy", JSONObject().apply {
                                        put("email", email)
                                        put("jwt", jwt)
                                        put("singleSignToken", sst)
                                    })
                                }
                                StorytelApiClient.getBookshelf(candidate)
                                store.saveLegacySession(email, jwt, sst)
                                synchronized(pairLock) {
                                    pairEmail = email
                                    pairAuthMode = "legacy"
                                    stopPairingServerLocked("success")
                                }
                                json(out, JSONObject().put("ok", true).put("email", email).put("authMode", "legacy"))
                            }

                            else -> errorJson(out, "Desteklenmeyen authMode.", 400)
                        }
                    }

                    else -> errorJson(out, "Bulunamadı.", 404)
                }
            } catch (e: StorytelUnauthorizedException) {
                errorJson(out, e.message ?: "Storytel oturumu doğrulanamadı.", 401)
            } catch (e: StorytelHttpException) {
                errorJson(out, e.message ?: "Storytel hatası.", e.statusCode)
            } catch (e: Exception) {
                errorJson(out, e.message ?: "Eşleştirme hatası.", 500)
            }
        }
    }

    private fun buildPairHtml(token: String): String {
        val safeToken = token.replace("\"", "").replace("<", "").replace(">", "")
        return """<!doctype html>
<html lang="tr">
<head>
<meta charset="utf-8"/>
<meta name="viewport" content="width=device-width,initial-scale=1"/>
<title>Storytel TV Giriş</title>
<style>
  body{margin:0;background:#141210;color:#FAF7F2;font-family:-apple-system,BlinkMacSystemFont,Segoe UI,Roboto,sans-serif;display:flex;min-height:100vh;align-items:center;justify-content:center;padding:20px;box-sizing:border-box}
  .card{width:100%;max-width:420px;background:#1F1B18;border:1px solid rgba(255,255,255,.1);border-radius:24px;padding:28px;box-shadow:0 20px 60px rgba(0,0,0,.5)}
  .badge{display:inline-flex;align-items:center;gap:8px;font-weight:700;color:#FF5A1F;font-size:15px;margin-bottom:12px}
  h1{font-size:22px;margin:0 0 8px}
  p{font-size:14px;color:#B8AFA6;line-height:1.5;margin:0 0 18px}
  label{display:block;font-size:12px;color:#B8AFA6;margin-bottom:6px;font-weight:600}
  input{width:100%;box-sizing:border-box;padding:12px 14px;border-radius:14px;border:1px solid rgba(255,255,255,.15);background:#141210;color:#FAF7F2;font-size:15px;margin-bottom:14px;outline:none}
  input:focus{border-color:#FF5A1F}
  button{width:100%;padding:13px;border-radius:999px;border:0;background:#FF5A1F;color:#fff;font-size:15px;font-weight:700;cursor:pointer}
  button:disabled{opacity:.55}
  .msg{margin-top:14px;padding:12px;border-radius:14px;font-size:13px;display:none}
  .err{background:rgba(239,68,68,.14);border:1px solid rgba(239,68,68,.4);color:#FCA5A5}
  .ok{background:rgba(16,185,129,.14);border:1px solid rgba(16,185,129,.4);color:#6EE7B7}
  .note{margin-top:20px;padding-top:16px;border-top:1px solid rgba(255,255,255,.08);font-size:12px;color:#9C9288;line-height:1.5}
</style>
</head>
<body>
  <div class="card">
    <div class="badge">Storytel Android TV</div>
    <h1>TV'ye Giriş Yap</h1>
    <p>E-posta ve şifrenizle telefonunuzdan giriş yapın; oturum doğrudan aynı Wi-Fi üzerindeki TV'nize aktarılır.</p>
    <form id="f">
      <label for="email">Storytel E-posta</label>
      <input id="email" type="email" autocomplete="email" required placeholder="ornek@mail.com"/>
      <label for="pw">Şifre</label>
      <input id="pw" type="password" autocomplete="current-password" required placeholder="••••••••"/>
      <button id="btn" type="submit">TV'de Oturum Aç</button>
    </form>
    <div id="err" class="msg err"></div>
    <div id="ok" class="msg ok"></div>
    <div class="note">
      <strong>Google ile giriş yapanlar:</strong> Bilgisayardaki <em>storytel-client</em> uygulamasında Profil menüsünden <strong>"TV'ye Bağla (QR / Wi-Fi)"</strong> seçeneğine bu sayfanın adresini yapıştırarak Google SSO oturumunuzu şifre girmeden TV'ye aktarabilirsiniz.
    </div>
  </div>
<script>
const token = "$safeToken";
const f = document.getElementById("f");
const btn = document.getElementById("btn");
const err = document.getElementById("err");
const ok = document.getElementById("ok");
f.addEventListener("submit", async (e) => {
  e.preventDefault();
  err.style.display = "none";
  ok.style.display = "none";
  btn.disabled = true;
  btn.textContent = "Bağlanıyor...";
  try {
    const res = await fetch("/pair/login?t=" + encodeURIComponent(token), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        email: document.getElementById("email").value.trim(),
        password: document.getElementById("pw").value
      })
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || "Giriş başarısız.");
    ok.textContent = "TV bağlandı! (" + (data.email || "") + ") TV ekranınız birkaç saniye içinde kütüphanenizi açacaktır.";
    ok.style.display = "block";
    f.style.display = "none";
  } catch (ex) {
    err.textContent = ex.message || "Hata oluştu.";
    err.style.display = "block";
    btn.disabled = false;
    btn.textContent = "TV'de Oturum Aç";
  }
});
</script>
</body>
</html>"""
    }
}
