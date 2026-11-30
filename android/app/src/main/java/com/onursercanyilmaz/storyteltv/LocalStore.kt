package com.onursercanyilmaz.storyteltv

import android.content.Context
import android.util.Base64
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.security.MessageDigest
import java.security.SecureRandom
import java.text.SimpleDateFormat
import java.util.Calendar
import java.util.Date
import java.util.Locale
import java.util.TimeZone
import java.util.UUID
import javax.crypto.Cipher
import javax.crypto.spec.GCMParameterSpec
import javax.crypto.spec.SecretKeySpec
import kotlin.math.max
import kotlin.math.round

class LocalStore(context: Context) {

    val dataDir: File = File(context.filesDir, "storytel-data").apply { mkdirs() }
    val downloadsDir: File = File(dataDir, "downloads").apply { mkdirs() }
    val localBooksDir: File = File(dataDir, "local-books").apply { mkdirs() }
    private val sessionFile = File(dataDir, "session.enc")
    private val masterKeyFile = File(dataDir, ".master.key")
    private val profilesFile = File(dataDir, "profiles.json")
    private val lock = Any()

    companion object {
        const val MAX_PROFILES = 5
        private val AVATARS = listOf("🎧", "📚", "🚀", "🦉", "🦊", "🎨", "🌟", "🧸")
        private val COLORS = listOf("#FF5500", "#10B981", "#3B82F6", "#8B5CF6", "#EC4899", "#F59E0B")
    }

    private fun nowIso(): String {
        val df = SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ss.SSS'Z'", Locale.US)
        df.timeZone = TimeZone.getTimeZone("UTC")
        return df.format(Date())
    }

    private fun todayKey(): String {
        val df = SimpleDateFormat("yyyy-MM-dd", Locale.US)
        return df.format(Date())
    }

    private fun getOrCreateMasterKey(): ByteArray {
        if (masterKeyFile.exists()) {
            val hex = masterKeyFile.readText().trim()
            if (hex.length == 64) {
                return hex.chunked(2).map { it.toInt(16).toByte() }.toByteArray()
            }
        }
        val key = ByteArray(32)
        SecureRandom().nextBytes(key)
        masterKeyFile.writeText(key.joinToString("") { "%02x".format(it) })
        return key
    }

    private fun encryptJson(obj: JSONObject): String {
        val key = SecretKeySpec(getOrCreateMasterKey(), "AES")
        val iv = ByteArray(12)
        SecureRandom().nextBytes(iv)
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.ENCRYPT_MODE, key, GCMParameterSpec(128, iv))
        val plain = obj.toString().toByteArray(Charsets.UTF_8)
        val out = cipher.doFinal(plain)
        val ctLen = out.size - 16
        val ct = out.copyOfRange(0, ctLen)
        val tag = out.copyOfRange(ctLen, out.size)
        return JSONObject().apply {
            put("v", 1)
            put("iv", Base64.encodeToString(iv, Base64.NO_WRAP))
            put("tag", Base64.encodeToString(tag, Base64.NO_WRAP))
            put("ct", Base64.encodeToString(ct, Base64.NO_WRAP))
        }.toString()
    }

    private fun decryptJson(payload: String): JSONObject? {
        return try {
            val parsed = JSONObject(payload)
            if (parsed.optInt("v") != 1) return null
            val iv = Base64.decode(parsed.getString("iv"), Base64.DEFAULT)
            val tag = Base64.decode(parsed.getString("tag"), Base64.DEFAULT)
            val ct = Base64.decode(parsed.getString("ct"), Base64.DEFAULT)
            val combined = ByteArray(ct.size + tag.size)
            System.arraycopy(ct, 0, combined, 0, ct.size)
            System.arraycopy(tag, 0, combined, ct.size, tag.size)
            val key = SecretKeySpec(getOrCreateMasterKey(), "AES")
            val cipher = Cipher.getInstance("AES/GCM/NoPadding")
            cipher.init(Cipher.DECRYPT_MODE, key, GCMParameterSpec(128, iv))
            val plain = cipher.doFinal(combined)
            JSONObject(String(plain, Charsets.UTF_8))
        } catch (_: Exception) {
            null
        }
    }

    fun getSession(): JSONObject? = synchronized(lock) {
        if (!sessionFile.exists()) return null
        return decryptJson(sessionFile.readText())
    }

    fun saveSsoSession(
        email: String,
        storytelSession: String,
        firebaseRefreshToken: String,
        firebaseApiKey: String,
        cid: String
    ): JSONObject = synchronized(lock) {
        val sid = Base64.encodeToString(ByteArray(32).also { SecureRandom().nextBytes(it) }, Base64.URL_SAFE or Base64.NO_WRAP or Base64.NO_PADDING)
        val session = JSONObject().apply {
            put("sid", sid)
            put("authMode", "sso")
            put("email", email)
            put("createdAt", nowIso())
            put("sso", JSONObject().apply {
                put("storytelSession", storytelSession)
                put("firebaseRefreshToken", firebaseRefreshToken)
                put("firebaseApiKey", firebaseApiKey)
                put("email", email)
                put("cid", cid)
            })
        }
        sessionFile.writeText(encryptJson(session))
        return session
    }

    fun saveLegacySession(email: String, jwt: String, singleSignToken: String): JSONObject = synchronized(lock) {
        val sid = Base64.encodeToString(ByteArray(32).also { SecureRandom().nextBytes(it) }, Base64.URL_SAFE or Base64.NO_WRAP or Base64.NO_PADDING)
        val session = JSONObject().apply {
            put("sid", sid)
            put("authMode", "legacy")
            put("email", email)
            put("createdAt", nowIso())
            put("legacy", JSONObject().apply {
                put("email", email)
                put("jwt", jwt)
                put("singleSignToken", singleSignToken)
            })
        }
        sessionFile.writeText(encryptJson(session))
        return session
    }

    fun clearSession() = synchronized(lock) {
        if (sessionFile.exists()) sessionFile.delete()
    }

    // --- Profiles ---
    private fun hashPin(pin: String): String {
        val digest = MessageDigest.getInstance("SHA-256").digest("st_pin_salt_$pin".toByteArray(Charsets.UTF_8))
        return digest.joinToString("") { "%02x".format(it) }
    }

    fun getProfilesStore(): JSONObject = synchronized(lock) {
        if (profilesFile.exists()) {
            try {
                val parsed = JSONObject(profilesFile.readText())
                val arr = parsed.optJSONArray("profiles")
                if (arr != null && arr.length() > 0) return parsed
            } catch (_: Exception) {}
        }
        val mainId = "main"
        val kidId = "kid-${UUID.randomUUID().toString().take(6)}"
        val now = nowIso()
        val store = JSONObject().apply {
            put("activeProfileId", mainId)
            put("profiles", JSONArray().apply {
                put(JSONObject().apply {
                    put("id", mainId)
                    put("name", "Ana Profil")
                    put("avatar", "🎧")
                    put("color", "#FF5500")
                    put("isKid", false)
                    put("isMain", true)
                    put("createdAt", now)
                    put("preferences", JSONObject().apply {
                        put("theme", "dark")
                        put("lang", "tr")
                        put("playbackSpeed", 1.0)
                    })
                })
                put(JSONObject().apply {
                    put("id", kidId)
                    put("name", "Çocuk")
                    put("avatar", "🧸")
                    put("color", "#10B981")
                    put("isKid", true)
                    put("isMain", false)
                    put("createdAt", now)
                    put("preferences", JSONObject().apply {
                        put("theme", "dark")
                        put("lang", "tr")
                        put("playbackSpeed", 1.0)
                    })
                })
            })
        }
        profilesFile.writeText(store.toString(2))
        return store
    }

    private fun saveProfilesStore(store: JSONObject) {
        profilesFile.writeText(store.toString(2))
    }

    fun sanitizeProfile(p: JSONObject): JSONObject {
        val copy = JSONObject(p.toString())
        val hasPin = copy.optString("pinHash", "").isNotEmpty()
        copy.remove("pinHash")
        copy.put("hasPin", hasPin)
        return copy
    }

    fun getActiveProfile(): JSONObject = synchronized(lock) {
        val store = getProfilesStore()
        val activeId = store.optString("activeProfileId", "main")
        val arr = store.getJSONArray("profiles")
        for (i in 0 until arr.length()) {
            val p = arr.getJSONObject(i)
            if (p.optString("id") == activeId) return p
        }
        return arr.getJSONObject(0)
    }

    fun createProfile(name: String, avatar: String?, color: String?, isKid: Boolean): Pair<JSONObject?, String?> = synchronized(lock) {
        val store = getProfilesStore()
        val arr = store.getJSONArray("profiles")
        if (arr.length() >= MAX_PROFILES) return null to "En fazla $MAX_PROFILES profil oluşturabilirsiniz."
        val trimmed = name.trim()
        if (trimmed.isEmpty()) return null to "Profil adı boş olamaz."
        val profile = JSONObject().apply {
            put("id", "prof-${UUID.randomUUID().toString().take(8)}")
            put("name", trimmed)
            put("avatar", avatar?.takeIf { it.isNotEmpty() } ?: if (isKid) "🧸" else AVATARS[arr.length() % AVATARS.size])
            put("color", color?.takeIf { it.isNotEmpty() } ?: COLORS[arr.length() % COLORS.size])
            put("isKid", isKid)
            put("isMain", false)
            put("createdAt", nowIso())
            put("preferences", JSONObject().apply {
                put("theme", "dark")
                put("lang", "tr")
                put("playbackSpeed", 1.0)
            })
        }
        arr.put(profile)
        saveProfilesStore(store)
        return profile to null
    }

    fun updateProfile(id: String, body: JSONObject): Pair<JSONObject?, String?> = synchronized(lock) {
        val store = getProfilesStore()
        val arr = store.getJSONArray("profiles")
        for (i in 0 until arr.length()) {
            val p = arr.getJSONObject(i)
            if (p.optString("id") == id) {
                if (body.has("name")) p.put("name", body.getString("name").trim().ifEmpty { p.getString("name") })
                if (body.has("avatar")) p.put("avatar", body.getString("avatar"))
                if (body.has("color")) p.put("color", body.getString("color"))
                if (body.has("isKid") && !p.optBoolean("isMain")) p.put("isKid", body.getBoolean("isKid"))
                if (body.has("pin")) {
                    val pin = body.optString("pin", "").trim()
                    if (pin.isEmpty()) p.remove("pinHash") else p.put("pinHash", hashPin(pin))
                }
                if (body.has("dailyLimitMinutes")) {
                    if (body.isNull("dailyLimitMinutes")) p.remove("dailyLimitMinutes")
                    else p.put("dailyLimitMinutes", body.getInt("dailyLimitMinutes"))
                }
                if (body.has("preferences") && !body.isNull("preferences")) {
                    val existingPrefs = p.optJSONObject("preferences") ?: JSONObject()
                    val newPrefs = body.getJSONObject("preferences")
                    val keys = newPrefs.keys()
                    while (keys.hasNext()) {
                        val k = keys.next()
                        existingPrefs.put(k, newPrefs.get(k))
                    }
                    p.put("preferences", existingPrefs)
                }
                saveProfilesStore(store)
                return p to null
            }
        }
        return null to "Profil bulunamadı."
    }

    fun deleteProfile(id: String): Pair<Boolean, String?> = synchronized(lock) {
        val store = getProfilesStore()
        val arr = store.getJSONArray("profiles")
        val next = JSONArray()
        var found = false
        for (i in 0 until arr.length()) {
            val p = arr.getJSONObject(i)
            if (p.optString("id") == id) {
                if (p.optBoolean("isMain")) return false to "Ana profil silinemez."
                found = true
            } else {
                next.put(p)
            }
        }
        if (!found) return false to "Profil bulunamadı."
        store.put("profiles", next)
        if (store.optString("activeProfileId") == id) {
            store.put("activeProfileId", next.getJSONObject(0).getString("id"))
        }
        saveProfilesStore(store)
        return true to null
    }

    fun switchProfile(targetId: String, pin: String?): Triple<JSONObject?, Boolean, String?> = synchronized(lock) {
        val store = getProfilesStore()
        val current = getActiveProfile()
        val arr = store.getJSONArray("profiles")
        var target: JSONObject? = null
        for (i in 0 until arr.length()) {
            val p = arr.getJSONObject(i)
            if (p.optString("id") == targetId) {
                target = p
                break
            }
        }
        if (target == null) return Triple(null, false, "Profil bulunamadı")

        val needPinFromKid = current.optBoolean("isKid") && !target.optBoolean("isKid") && current.optString("pinHash", "").isNotEmpty()
        val targetPin = target.optString("pinHash", "")
        val needTargetPin = targetPin.isNotEmpty() && !current.optBoolean("isMain")

        if (needPinFromKid) {
            if (pin.isNullOrEmpty() || hashPin(pin) != current.optString("pinHash")) {
                return Triple(null, true, if (pin.isNullOrEmpty()) "Bu geçiş için ebeveyn/profil PIN'i gerekli" else "Hatalı PIN kodu")
            }
        } else if (needTargetPin && current.optString("id") != targetId) {
            if (pin.isNullOrEmpty() || hashPin(pin) != targetPin) {
                return Triple(null, true, if (pin.isNullOrEmpty()) "Bu geçiş için ebeveyn/profil PIN'i gerekli" else "Hatalı PIN kodu")
            }
        }

        store.put("activeProfileId", targetId)
        saveProfilesStore(store)
        return Triple(target, false, null)
    }

    private fun profileDir(): File {
        val active = getActiveProfile()
        return File(File(dataDir, "profiles"), active.getString("id")).apply { mkdirs() }
    }

    private fun readProfileJson(fileName: String, defaultObj: () -> JSONObject): JSONObject {
        val f = File(profileDir(), fileName)
        if (!f.exists()) return defaultObj()
        return try {
            JSONObject(f.readText())
        } catch (_: Exception) {
            defaultObj()
        }
    }

    private fun writeProfileJson(fileName: String, obj: JSONObject) {
        File(profileDir(), fileName).writeText(obj.toString(2))
    }

    // --- Library Meta (Favorites & Collections) ---
    fun getLibraryMeta(): JSONObject = synchronized(lock) {
        return readProfileJson("library-meta.json") {
            JSONObject().apply {
                put("favorites", JSONArray())
                put("collections", JSONArray())
            }
        }
    }

    fun toggleFavorite(bookId: String): JSONObject = synchronized(lock) {
        val meta = getLibraryMeta()
        val favs = meta.optJSONArray("favorites") ?: JSONArray()
        val next = JSONArray()
        var removed = false
        for (i in 0 until favs.length()) {
            val v = favs.getString(i)
            if (v == bookId) removed = true else next.put(v)
        }
        if (!removed) next.put(bookId)
        meta.put("favorites", next)
        writeProfileJson("library-meta.json", meta)
        return JSONObject().apply {
            put("isFavorite", !removed)
            put("favorites", next)
        }
    }

    fun createCollection(name: String, color: String?, icon: String?): JSONObject = synchronized(lock) {
        val meta = getLibraryMeta()
        val cols = meta.optJSONArray("collections") ?: JSONArray()
        val col = JSONObject().apply {
            put("id", "col_${System.currentTimeMillis()}_${UUID.randomUUID().toString().take(4)}")
            put("name", name.trim())
            put("color", color?.takeIf { it.isNotEmpty() } ?: "#FF5500")
            put("icon", icon?.takeIf { it.isNotEmpty() } ?: "folder")
            put("bookIds", JSONArray())
            put("createdAt", nowIso())
        }
        cols.put(col)
        meta.put("collections", cols)
        writeProfileJson("library-meta.json", meta)
        return col
    }

    fun updateCollection(id: String, body: JSONObject): JSONObject? = synchronized(lock) {
        val meta = getLibraryMeta()
        val cols = meta.optJSONArray("collections") ?: JSONArray()
        for (i in 0 until cols.length()) {
            val c = cols.getJSONObject(i)
            if (c.optString("id") == id) {
                if (body.has("name")) c.put("name", body.getString("name").trim())
                if (body.has("color")) c.put("color", body.getString("color"))
                if (body.has("icon")) c.put("icon", body.getString("icon"))
                val bookIds = c.optJSONArray("bookIds") ?: JSONArray()
                val set = linkedSetOf<String>().apply {
                    for (j in 0 until bookIds.length()) add(bookIds.getString(j))
                }
                if (body.has("addBookId")) set.add(body.getString("addBookId"))
                if (body.has("removeBookId")) set.remove(body.getString("removeBookId"))
                if (body.has("toggleBookId")) {
                    val bid = body.getString("toggleBookId")
                    if (!set.add(bid)) set.remove(bid)
                }
                c.put("bookIds", JSONArray(set.toList()))
                writeProfileJson("library-meta.json", meta)
                return c
            }
        }
        return null
    }

    fun deleteCollection(id: String): Boolean = synchronized(lock) {
        val meta = getLibraryMeta()
        val cols = meta.optJSONArray("collections") ?: JSONArray()
        val next = JSONArray()
        var found = false
        for (i in 0 until cols.length()) {
            val c = cols.getJSONObject(i)
            if (c.optString("id") == id) found = true else next.put(c)
        }
        if (!found) return false
        meta.put("collections", next)
        writeProfileJson("library-meta.json", meta)
        return true
    }

    // --- Playback Positions ---
    fun getAllPositions(): JSONObject = synchronized(lock) {
        return readProfileJson("playback-positions.json") { JSONObject() }
    }

    fun savePosition(bookId: String, positionMs: Long) = synchronized(lock) {
        val all = getAllPositions()
        all.put(bookId, JSONObject().apply {
            put("positionMs", max(0L, positionMs))
            put("updatedAt", nowIso())
        })
        writeProfileJson("playback-positions.json", all)
    }

    // --- Listening Stats & Streaks ---
    fun getStats(): JSONObject = synchronized(lock) {
        val s = readProfileJson("listening-stats.json") {
            JSONObject().apply {
                put("totalSeconds", 0)
                put("dailySeconds", JSONObject())
                put("recentBooks", JSONArray())
            }
        }
        if (!s.has("dailySeconds")) s.put("dailySeconds", JSONObject())
        if (!s.has("recentBooks")) s.put("recentBooks", JSONArray())
        return s
    }

    fun recordListeningProgress(seconds: Double, book: JSONObject?): JSONObject = synchronized(lock) {
        val stats = getStats()
        val addSec = max(0.0, seconds)
        stats.put("totalSeconds", stats.optDouble("totalSeconds", 0.0) + addSec)
        val daily = stats.getJSONObject("dailySeconds")
        val day = todayKey()
        daily.put(day, daily.optDouble(day, 0.0) + addSec)

        if (book != null && book.optString("id").isNotEmpty()) {
            val bid = book.getString("id")
            val recent = stats.getJSONArray("recentBooks")
            val next = JSONArray()
            next.put(JSONObject().apply {
                put("id", bid)
                put("title", book.optString("title", ""))
                put("authors", book.optString("authors", ""))
                put("coverUrl", book.optString("coverUrl", ""))
                put("lastPlayedAt", nowIso())
                put("positionMs", book.optLong("positionMs", 0L))
                put("durationMs", book.optLong("durationMs", 0L))
            })
            for (i in 0 until recent.length()) {
                val item = recent.getJSONObject(i)
                if (item.optString("id") != bid && next.length() < 12) next.put(item)
            }
            stats.put("recentBooks", next)
        }
        writeProfileJson("listening-stats.json", stats)
        return stats
    }

    fun updateGoals(dailyGoalMinutes: Int?, yearlyBookGoal: Int?): JSONObject = synchronized(lock) {
        val stats = getStats()
        if (dailyGoalMinutes != null) stats.put("dailyGoalMinutes", dailyGoalMinutes)
        if (yearlyBookGoal != null) stats.put("yearlyBookGoal", yearlyBookGoal)
        writeProfileJson("listening-stats.json", stats)
        return stats
    }

    fun computeStreaksAndBadges(stats: JSONObject, vocabCount: Int): JSONObject {
        val daily = stats.optJSONObject("dailySeconds") ?: JSONObject()
        val df = SimpleDateFormat("yyyy-MM-dd", Locale.US)
        val cal = Calendar.getInstance()
        var currentStreak = 0
        for (i in 0..365) {
            val d = df.format(cal.time)
            val sec = daily.optDouble(d, 0.0)
            if (sec >= 60.0) {
                currentStreak++
            } else if (i > 0) {
                break
            }
            cal.add(Calendar.DAY_OF_YEAR, -1)
        }
        val totalHours = stats.optDouble("totalSeconds", 0.0) / 3600.0
        val badges = JSONArray().apply {
            fun addBadge(id: String, titleTr: String, titleEn: String, icon: String, unlocked: Boolean) {
                put(JSONObject().apply {
                    put("id", id)
                    put("titleTr", titleTr)
                    put("titleEn", titleEn)
                    put("icon", icon)
                    put("unlocked", unlocked)
                })
            }
            addBadge("first_listen", "İlk Adım", "First Listen", "🎧", stats.optDouble("totalSeconds", 0.0) > 0)
            addBadge("streak_3", "3 Gün Seri", "3-Day Streak", "🔥", currentStreak >= 3)
            addBadge("streak_7", "Haftalık Seri", "7-Day Streak", "⚡", currentStreak >= 7)
            addBadge("hours_10", "10 Saat", "10 Hours", "⏱️", totalHours >= 10)
            addBadge("vocab_25", "25 Kelime", "25 Words", "📚", vocabCount >= 25)
        }
        return JSONObject().apply {
            put("currentStreak", currentStreak)
            put("longestStreak", currentStreak)
            put("badges", badges)
        }
    }

    // --- Vocabulary + SM-2 SRS ---
    fun getVocabulary(bookId: String? = null): JSONArray = synchronized(lock) {
        val obj = readProfileJson("vocabulary.json") { JSONObject().put("words", JSONArray()) }
        val words = obj.optJSONArray("words") ?: JSONArray()
        if (bookId.isNullOrEmpty()) return words
        val filtered = JSONArray()
        for (i in 0 until words.length()) {
            val w = words.getJSONObject(i)
            if (w.optString("bookId") == bookId) filtered.put(w)
        }
        return filtered
    }

    fun addVocabEntry(body: JSONObject): JSONObject = synchronized(lock) {
        val obj = readProfileJson("vocabulary.json") { JSONObject().put("words", JSONArray()) }
        val words = obj.optJSONArray("words") ?: JSONArray()
        val entry = JSONObject().apply {
            put("id", "voc_${System.currentTimeMillis()}_${UUID.randomUUID().toString().take(4)}")
            put("word", body.getString("word").trim())
            put("meaning", body.optString("meaning", "").trim())
            if (body.has("phonetic") && body.optString("phonetic").isNotEmpty()) put("phonetic", body.getString("phonetic"))
            if (body.has("context") && body.optString("context").isNotEmpty()) put("context", body.getString("context"))
            if (body.has("bookId") && body.optString("bookId").isNotEmpty()) put("bookId", body.getString("bookId"))
            if (body.has("bookTitle") && body.optString("bookTitle").isNotEmpty()) put("bookTitle", body.getString("bookTitle"))
            put("mastered", false)
            put("createdAt", nowIso())
        }
        val next = JSONArray().apply { put(entry) }
        for (i in 0 until words.length()) next.put(words.getJSONObject(i))
        obj.put("words", next)
        writeProfileJson("vocabulary.json", obj)
        return entry
    }

    fun updateVocabEntry(id: String, body: JSONObject): JSONObject? = synchronized(lock) {
        val obj = readProfileJson("vocabulary.json") { JSONObject().put("words", JSONArray()) }
        val words = obj.optJSONArray("words") ?: JSONArray()
        for (i in 0 until words.length()) {
            val w = words.getJSONObject(i)
            if (w.optString("id") == id) {
                if (body.has("word")) w.put("word", body.getString("word"))
                if (body.has("meaning")) w.put("meaning", body.getString("meaning"))
                if (body.has("context")) w.put("context", body.getString("context"))
                if (body.has("mastered")) w.put("mastered", body.getBoolean("mastered"))
                if (body.has("reviewQuality")) {
                    val q = body.getInt("reviewQuality")
                    val prevReps = w.optInt("srsReps", 0)
                    val prevInterval = w.optInt("srsInterval", 0)
                    var ease = w.optDouble("srsEase", 2.5)
                    val reps: Int
                    val interval: Int
                    if (q < 3) {
                        reps = 0
                        interval = 1
                    } else {
                        reps = prevReps + 1
                        interval = when (reps) {
                            1 -> 1
                            2 -> 6
                            else -> max(1, round(prevInterval * ease).toInt())
                        }
                    }
                    ease = max(1.3, ease + (0.1 - (5 - q) * (0.08 + (5 - q) * 0.02)))
                    val nextDate = Date(System.currentTimeMillis() + interval * 86400_000L)
                    val df = SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ss.SSS'Z'", Locale.US).apply {
                        timeZone = TimeZone.getTimeZone("UTC")
                    }
                    w.put("srsReps", reps)
                    w.put("srsInterval", interval)
                    w.put("srsEase", round(ease * 100.0) / 100.0)
                    w.put("nextReviewAt", df.format(nextDate))
                    if (q >= 5 && reps >= 2) w.put("mastered", true)
                }
                writeProfileJson("vocabulary.json", obj)
                return w
            }
        }
        return null
    }

    fun deleteVocabEntry(id: String): Boolean = synchronized(lock) {
        val obj = readProfileJson("vocabulary.json") { JSONObject().put("words", JSONArray()) }
        val words = obj.optJSONArray("words") ?: JSONArray()
        val next = JSONArray()
        var found = false
        for (i in 0 until words.length()) {
            val w = words.getJSONObject(i)
            if (w.optString("id") == id) found = true else next.put(w)
        }
        if (!found) return false
        obj.put("words", next)
        writeProfileJson("vocabulary.json", obj)
        return true
    }

    // --- Highlights ---
    fun getHighlights(bookId: String? = null): JSONArray = synchronized(lock) {
        val obj = readProfileJson("highlights.json") { JSONObject().put("highlights", JSONArray()) }
        val arr = obj.optJSONArray("highlights") ?: JSONArray()
        if (bookId.isNullOrEmpty()) return arr
        val filtered = JSONArray()
        for (i in 0 until arr.length()) {
            val h = arr.getJSONObject(i)
            if (h.optString("bookId") == bookId) filtered.put(h)
        }
        return filtered
    }

    fun addHighlight(body: JSONObject): JSONObject = synchronized(lock) {
        val obj = readProfileJson("highlights.json") { JSONObject().put("highlights", JSONArray()) }
        val arr = obj.optJSONArray("highlights") ?: JSONArray()
        val entry = JSONObject().apply {
            put("id", "hl_${System.currentTimeMillis()}_${UUID.randomUUID().toString().take(4)}")
            put("bookId", body.getString("bookId"))
            if (body.has("bookTitle")) put("bookTitle", body.optString("bookTitle"))
            put("chapterIndex", body.optInt("chapterIndex", 0))
            if (body.has("chapterTitle")) put("chapterTitle", body.optString("chapterTitle"))
            put("text", body.getString("text"))
            if (body.has("note") && body.optString("note").isNotEmpty()) put("note", body.getString("note"))
            put("color", body.optString("color", "yellow"))
            put("createdAt", nowIso())
        }
        val next = JSONArray().apply { put(entry) }
        for (i in 0 until arr.length()) next.put(arr.getJSONObject(i))
        obj.put("highlights", next)
        writeProfileJson("highlights.json", obj)
        return entry
    }

    fun deleteHighlight(id: String): Boolean = synchronized(lock) {
        val obj = readProfileJson("highlights.json") { JSONObject().put("highlights", JSONArray()) }
        val arr = obj.optJSONArray("highlights") ?: JSONArray()
        val next = JSONArray()
        var found = false
        for (i in 0 until arr.length()) {
            val h = arr.getJSONObject(i)
            if (h.optString("id") == id) found = true else next.put(h)
        }
        if (!found) return false
        obj.put("highlights", next)
        writeProfileJson("highlights.json", obj)
        return true
    }

    // --- Book Notes ---
    fun getBookNotes(bookId: String? = null): JSONArray = synchronized(lock) {
        val obj = readProfileJson("notes.json") { JSONObject().put("notes", JSONArray()) }
        val arr = obj.optJSONArray("notes") ?: JSONArray()
        if (bookId.isNullOrEmpty()) return arr
        val filtered = JSONArray()
        for (i in 0 until arr.length()) {
            val n = arr.getJSONObject(i)
            if (n.optString("bookId") == bookId) filtered.put(n)
        }
        return filtered
    }

    fun addBookNote(body: JSONObject): JSONObject = synchronized(lock) {
        val obj = readProfileJson("notes.json") { JSONObject().put("notes", JSONArray()) }
        val arr = obj.optJSONArray("notes") ?: JSONArray()
        val now = nowIso()
        val note = JSONObject().apply {
            put("id", "note_${System.currentTimeMillis()}_${UUID.randomUUID().toString().take(4)}")
            put("bookId", body.getString("bookId"))
            if (body.has("bookTitle")) put("bookTitle", body.optString("bookTitle"))
            put("content", body.getString("content"))
            if (body.has("positionSec")) put("positionSec", body.optDouble("positionSec", 0.0))
            if (body.has("chapterTitle")) put("chapterTitle", body.optString("chapterTitle"))
            put("createdAt", now)
            put("updatedAt", now)
        }
        val next = JSONArray().apply { put(note) }
        for (i in 0 until arr.length()) next.put(arr.getJSONObject(i))
        obj.put("notes", next)
        writeProfileJson("notes.json", obj)
        return note
    }

    fun updateBookNote(id: String, content: String): JSONObject? = synchronized(lock) {
        val obj = readProfileJson("notes.json") { JSONObject().put("notes", JSONArray()) }
        val arr = obj.optJSONArray("notes") ?: JSONArray()
        for (i in 0 until arr.length()) {
            val n = arr.getJSONObject(i)
            if (n.optString("id") == id) {
                n.put("content", content)
                n.put("updatedAt", nowIso())
                writeProfileJson("notes.json", obj)
                return n
            }
        }
        return null
    }

    fun deleteBookNote(id: String): Boolean = synchronized(lock) {
        val obj = readProfileJson("notes.json") { JSONObject().put("notes", JSONArray()) }
        val arr = obj.optJSONArray("notes") ?: JSONArray()
        val next = JSONArray()
        var found = false
        for (i in 0 until arr.length()) {
            val n = arr.getJSONObject(i)
            if (n.optString("id") == id) found = true else next.put(n)
        }
        if (!found) return false
        obj.put("notes", next)
        writeProfileJson("notes.json", obj)
        return true
    }

    // --- Downloads & Local Books ---
    private val dlMetaFile = File(dataDir, "downloads.json")
    private val localBooksMetaFile = File(dataDir, "local-books.json")

    fun findDownloadedFile(bookId: String): File? {
        if (!bookId.all { it.isDigit() }) return null
        val f = File(downloadsDir, "$bookId.mp3")
        return if (f.exists()) f else null
    }

    fun listDownloads(): JSONObject = synchronized(lock) {
        val meta = if (dlMetaFile.exists()) {
            try { JSONObject(dlMetaFile.readText()) } catch (_: Exception) { JSONObject() }
        } else JSONObject()
        val files = JSONArray()
        var totalBytes = 0L
        downloadsDir.listFiles()?.filter { it.extension == "mp3" }?.forEach { f ->
            val bid = f.nameWithoutExtension
            val bytes = f.length()
            totalBytes += bytes
            val entry = meta.optJSONObject(bid)
            files.put(JSONObject().apply {
                put("bookId", bid)
                put("title", entry?.optString("title")?.ifEmpty { "Kitap #$bid" } ?: "Kitap #$bid")
                put("fileName", f.name)
                put("filePath", f.absolutePath)
                put("bytes", bytes)
                put("downloadedAt", entry?.optString("downloadedAt") ?: nowIso())
            })
        }
        return JSONObject().apply {
            put("files", files)
            put("active", JSONArray())
            put("totalBytes", totalBytes)
            put("downloadsDir", downloadsDir.absolutePath)
        }
    }

    fun recordDownloadMeta(bookId: String, title: String) = synchronized(lock) {
        val meta = if (dlMetaFile.exists()) {
            try { JSONObject(dlMetaFile.readText()) } catch (_: Exception) { JSONObject() }
        } else JSONObject()
        meta.put(bookId, JSONObject().apply {
            put("title", title)
            put("downloadedAt", nowIso())
        })
        dlMetaFile.writeText(meta.toString(2))
    }

    fun deleteDownload(bookId: String): Boolean = synchronized(lock) {
        val f = findDownloadedFile(bookId) ?: return false
        return f.delete()
    }

    fun listLocalBooks(): JSONArray = synchronized(lock) {
        if (!localBooksMetaFile.exists()) return JSONArray()
        return try { JSONArray(localBooksMetaFile.readText()) } catch (_: Exception) { JSONArray() }
    }

    fun saveLocalBook(fileName: String, title: String, authors: String, bytes: ByteArray): JSONObject = synchronized(lock) {
        val id = "local_${System.currentTimeMillis()}_${UUID.randomUUID().toString().take(4)}"
        val ext = fileName.substringAfterLast('.', "mp3").lowercase()
        val dest = File(localBooksDir, "$id.$ext")
        dest.writeBytes(bytes)
        val entry = JSONObject().apply {
            put("id", id)
            put("title", title.ifBlank { fileName.substringBeforeLast('.') })
            put("authors", authors.ifBlank { "Yerel Dosya" })
            put("fileName", fileName)
            put("bytes", bytes.size)
            put("createdAt", nowIso())
        }
        val arr = listLocalBooks()
        arr.put(entry)
        localBooksMetaFile.writeText(arr.toString(2))
        return entry
    }

    fun findLocalBookFile(id: String): File? {
        if (!id.matches(Regex("^[a-zA-Z0-9_-]{1,64}$"))) return null
        return localBooksDir.listFiles()?.firstOrNull { it.nameWithoutExtension == id }
    }

    fun deleteLocalBook(id: String): Boolean = synchronized(lock) {
        findLocalBookFile(id)?.delete()
        val arr = listLocalBooks()
        val next = JSONArray()
        var found = false
        for (i in 0 until arr.length()) {
            val item = arr.getJSONObject(i)
            if (item.optString("id") == id) found = true else next.put(item)
        }
        if (found) localBooksMetaFile.writeText(next.toString(2))
        return found
    }

    // --- Backup Export & Import ---
    fun exportBackup(): JSONObject = synchronized(lock) {
        val store = getProfilesStore()
        val profileData = JSONObject()
        val arr = store.getJSONArray("profiles")
        val fnames = listOf("library-meta.json", "listening-stats.json", "vocabulary.json", "highlights.json", "playback-positions.json", "notes.json")
        for (i in 0 until arr.length()) {
            val pid = arr.getJSONObject(i).getString("id")
            val dir = File(File(dataDir, "profiles"), pid)
            val pObj = JSONObject()
            for (fn in fnames) {
                val f = File(dir, fn)
                if (f.exists()) {
                    try { pObj.put(fn, JSONObject(f.readText())) } catch (_: Exception) {}
                }
            }
            profileData.put(pid, pObj)
        }
        return JSONObject().apply {
            put("version", 1)
            put("exportedAt", nowIso())
            put("profilesStore", store)
            put("profileData", profileData)
        }
    }

    fun importBackup(body: JSONObject): Boolean = synchronized(lock) {
        val store = body.optJSONObject("profilesStore") ?: return false
        val profileData = body.optJSONObject("profileData") ?: return false
        if (!store.has("profiles")) return false
        saveProfilesStore(store)
        val allowed = setOf("library-meta.json", "listening-stats.json", "vocabulary.json", "highlights.json", "playback-positions.json", "notes.json")
        val keys = profileData.keys()
        while (keys.hasNext()) {
            val pid = keys.next()
            if (!pid.matches(Regex("^[a-zA-Z0-9_-]{1,32}$"))) continue
            val dir = File(File(dataDir, "profiles"), pid).apply { mkdirs() }
            val files = profileData.optJSONObject(pid) ?: continue
            val fKeys = files.keys()
            while (fKeys.hasNext()) {
                val fn = fKeys.next()
                if (fn in allowed) {
                    File(dir, fn).writeText(files.getJSONObject(fn).toString(2))
                }
            }
        }
        return true
    }
}
