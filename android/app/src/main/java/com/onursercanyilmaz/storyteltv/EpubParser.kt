package com.onursercanyilmaz.storyteltv

import org.json.JSONArray
import org.json.JSONObject
import java.io.ByteArrayInputStream
import java.io.File
import java.net.URLDecoder
import java.nio.charset.StandardCharsets
import java.util.zip.ZipFile
import java.util.zip.ZipInputStream

object EpubParser {

    private val ALLOWED_TAGS = setOf(
        "p", "h1", "h2", "h3", "h4", "h5", "h6",
        "blockquote", "pre", "code", "em", "i", "strong", "b", "u", "s", "del", "ins",
        "mark", "small", "sub", "sup", "br", "hr",
        "ul", "ol", "li", "dl", "dt", "dd",
        "span", "div", "section", "article", "aside", "header", "footer",
        "figure", "figcaption", "img",
        "table", "thead", "tbody", "tfoot", "tr", "th", "td", "caption",
        "a", "ruby", "rt", "rp"
    )

    private val VOID_TAGS = setOf("br", "hr", "img")
    private val GLOBAL_ALLOWED_ATTRS = setOf("id", "class", "lang", "dir", "title")
    private val DROP_CONTENT_TAGS = listOf(
        "script", "style", "noscript", "iframe", "frame", "frameset",
        "object", "embed", "applet", "svg", "math", "form", "template", "head", "title"
    )

    private val DROP_PAIRED_RES = DROP_CONTENT_TAGS.map { bad ->
        Regex("<$bad\\b[^>]*>.*?</$bad\\s*>", setOf(RegexOption.IGNORE_CASE, RegexOption.DOT_MATCHES_ALL))
    }
    private val DROP_UNCLOSED_RES = DROP_CONTENT_TAGS.map { bad ->
        Regex("<$bad\\b[^>]*>.*$", setOf(RegexOption.IGNORE_CASE, RegexOption.DOT_MATCHES_ALL))
    }

    private val BODY_RE = Regex("<body[^>]*>(.*?)</body>", setOf(RegexOption.IGNORE_CASE, RegexOption.DOT_MATCHES_ALL))
    private val COMMENT_RE = Regex("<!--.*?-->", RegexOption.DOT_MATCHES_ALL)
    private val TAG_RE = Regex("<(/?)([a-zA-Z][a-zA-Z0-9:-]*)((?:\"[^\"]*\"|'[^']*'|[^<>\"']+)*+)\\s*/?>")
    private val ATTR_RE = Regex("([a-zA-Z_:][a-zA-Z0-9_.:-]*)(?:\\s*=\\s*(?:\"([^\"]*)\"|'([^']*)'|([^\\s\"'=<>`]+)))?")
    private val HEADING_RE = Regex("<h[1-3][^>]*>(.*?)</h[1-3]>", setOf(RegexOption.IGNORE_CASE, RegexOption.DOT_MATCHES_ALL))
    private val ANY_TAG_RE = Regex("<[^>]+>")
    private val WS_RE = Regex("\\s+")
    private val CONTROL_WS_RE = Regex("[\\u0000-\\u0020\\u007f]+")
    private val RASTER_DATA_URI_RE = Regex("^data:image/(?:png|jpe?g|gif|webp|avif);base64,[a-z0-9+/=]+$", RegexOption.IGNORE_CASE)
    private val HEX_ENTITY_RE = Regex("&#x([0-9a-f]+);?", RegexOption.IGNORE_CASE)
    private val DEC_ENTITY_RE = Regex("&#([0-9]+);?")
    private val CONTAINER_PATH_RE = Regex("full-path=[\"']([^\"']+)[\"']", RegexOption.IGNORE_CASE)
    private val DC_TITLE_RE = Regex("<dc:title[^>]*>(.*?)</dc:title>", setOf(RegexOption.IGNORE_CASE, RegexOption.DOT_MATCHES_ALL))
    private val ITEM_RE = Regex("<item\\s+([^>]+?)/?>", RegexOption.IGNORE_CASE)
    private val ITEM_ID_RE = Regex("id=[\"']([^\"']+)[\"']", RegexOption.IGNORE_CASE)
    private val ITEM_HREF_RE = Regex("href=[\"']([^\"']+)[\"']", RegexOption.IGNORE_CASE)
    private val ITEMREF_RE = Regex("<itemref\\s+([^>]+?)/?>", RegexOption.IGNORE_CASE)
    private val ITEMREF_IDREF_RE = Regex("idref=[\"']([^\"']+)[\"']", RegexOption.IGNORE_CASE)

    private fun decodeBasicEntities(value: String): String {
        var out = HEX_ENTITY_RE.replace(value) { m ->
            val cp = m.groupValues[1].toIntOrNull(16)
            if (cp != null && cp in 1..0x10FFFF) String(Character.toChars(cp)) else ""
        }
        out = DEC_ENTITY_RE.replace(out) { m ->
            val cp = m.groupValues[1].toIntOrNull(10)
            if (cp != null && cp in 1..0x10FFFF) String(Character.toChars(cp)) else ""
        }
        return out
            .replace("&colon;", ":", ignoreCase = true)
            .replace("&tab;", "\t", ignoreCase = true)
            .replace("&newline;", "\n", ignoreCase = true)
    }

    private fun escapeAttr(value: String): String {
        return value
            .replace("&", "&amp;")
            .replace("\"", "&quot;")
            .replace("<", "&lt;")
            .replace(">", "&gt;")
    }

    private fun isSafeHref(raw: String): Boolean {
        val norm = CONTROL_WS_RE.replace(decodeBasicEntities(raw), "").trim()
        if (norm.isEmpty()) return false
        if (norm.startsWith("#")) return true
        return norm.startsWith("https://", ignoreCase = true) ||
            norm.startsWith("http://", ignoreCase = true) ||
            norm.startsWith("mailto:", ignoreCase = true)
    }

    private fun isSafeImgSrc(raw: String): Boolean {
        val norm = CONTROL_WS_RE.replace(decodeBasicEntities(raw), "").trim()
        return RASTER_DATA_URI_RE.matches(norm)
    }

    fun sanitizeChapterHtml(rawHtml: String): String {
        val bodyMatch = BODY_RE.find(rawHtml)
        var html = bodyMatch?.groupValues?.get(1) ?: rawHtml
        html = COMMENT_RE.replace(html, "")

        for (i in DROP_PAIRED_RES.indices) {
            html = DROP_PAIRED_RES[i].replace(html, "")
            html = DROP_UNCLOSED_RES[i].replace(html, "")
        }

        html = TAG_RE.replace(html) { m ->
            val isClosing = m.groupValues[1] == "/"
            val tag = m.groupValues[2].lowercase()
            val rawAttrs = m.groupValues[3]

            if (tag !in ALLOWED_TAGS) return@replace ""
            if (isClosing) return@replace if (tag in VOID_TAGS) "" else "</$tag>"

            val safeAttrs = mutableListOf<String>()
            for (am in ATTR_RE.findAll(rawAttrs)) {
                val attrName = am.groupValues[1].lowercase()
                val attrVal = am.groupValues[2].ifEmpty {
                    am.groupValues[3].ifEmpty { am.groupValues[4] }
                }
                if (attrName.startsWith("on") || attrName == "style") continue

                when {
                    attrName in GLOBAL_ALLOWED_ATTRS -> {
                        safeAttrs.add("$attrName=\"${escapeAttr(attrVal)}\"")
                    }
                    tag == "a" && attrName == "href" -> {
                        if (isSafeHref(attrVal)) {
                            val trimmed = attrVal.trim()
                            safeAttrs.add("href=\"${escapeAttr(trimmed)}\"")
                            if (!trimmed.startsWith("#")) {
                                safeAttrs.add("target=\"_blank\"")
                                safeAttrs.add("rel=\"noopener noreferrer\"")
                            }
                        }
                    }
                    tag == "img" && attrName == "alt" -> {
                        safeAttrs.add("alt=\"${escapeAttr(attrVal)}\"")
                    }
                    tag == "img" && attrName == "src" -> {
                        if (isSafeImgSrc(attrVal)) {
                            safeAttrs.add("src=\"${escapeAttr(attrVal.trim())}\"")
                        }
                    }
                    (tag == "td" || tag == "th") && (attrName == "colspan" || attrName == "rowspan") -> {
                        val num = attrVal.toIntOrNull()
                        if (num != null && num in 1..50) {
                            safeAttrs.add("$attrName=\"$num\"")
                        }
                    }
                }
            }

            if (tag == "img" && safeAttrs.none { it.startsWith("src=") }) {
                return@replace ""
            }

            val attrStr = if (safeAttrs.isNotEmpty()) " " + safeAttrs.joinToString(" ") else ""
            if (tag in VOID_TAGS) "<$tag$attrStr />" else "<$tag$attrStr>"
        }

        return html.trim()
    }

    private fun stripHtmlTags(html: String): String {
        return ANY_TAG_RE.replace(html, " ").replace(WS_RE, " ").trim()
    }

    private fun extractFirstHeading(html: String, fallback: String): String {
        val m = HEADING_RE.find(html)
        if (m != null) {
            val text = stripHtmlTags(m.groupValues[1])
            if (text.isNotEmpty() && text.length <= 120) return text
        }
        return fallback
    }

    private fun isTextOrMetadataEntry(name: String): Boolean {
        val low = name.lowercase()
        return low == "meta-inf/encryption.xml" ||
            low == "meta-inf/container.xml" ||
            low.endsWith(".opf") ||
            low.endsWith(".xhtml") ||
            low.endsWith(".html") ||
            low.endsWith(".htm") ||
            low.endsWith(".xml")
    }

    fun parseEpubFile(file: File): JSONObject {
        ZipFile(file).use { zf ->
            val names = mutableListOf<String>()
            val lookup = hashMapOf<String, java.util.zip.ZipEntry>()
            val entries = zf.entries()
            while (entries.hasMoreElements()) {
                val entry = entries.nextElement()
                if (!entry.isDirectory) {
                    val clean = entry.name.replace('\\', '/')
                    if (isTextOrMetadataEntry(clean)) {
                        names.add(clean)
                        lookup[clean] = entry
                    }
                }
            }
            return parseEpubCore(file.length(), names) { name ->
                val e = lookup[name] ?: return@parseEpubCore null
                zf.getInputStream(e).use { it.readBytes() }
            }
        }
    }

    fun parseEpubBytes(bytes: ByteArray): JSONObject {
        val files = linkedMapOf<String, ByteArray>()
        ZipInputStream(ByteArrayInputStream(bytes)).use { zis ->
            while (true) {
                val entry = zis.nextEntry ?: break
                if (!entry.isDirectory) {
                    val name = entry.name.replace('\\', '/')
                    if (isTextOrMetadataEntry(name)) {
                        files[name] = zis.readBytes()
                    }
                }
                zis.closeEntry()
            }
        }
        return parseEpubCore(bytes.size.toLong(), files.keys) { name -> files[name] }
    }

    private fun parseEpubCore(
        totalFileBytes: Long,
        entryNames: Iterable<String>,
        readEntry: (String) -> ByteArray?
    ): JSONObject {
        val encXml = readEntry("META-INF/encryption.xml")?.toString(StandardCharsets.UTF_8) ?: ""
        if (encXml.isNotEmpty() &&
            encXml.contains("EncryptedData", ignoreCase = true) &&
            !encXml.contains("http://www.idpf.org/2008/embedding", ignoreCase = true)
        ) {
            return JSONObject().apply {
                put("title", "")
                put("chapters", JSONArray())
                put("totalChars", 0)
                put("drmProtected", true)
            }
        }

        val containerXml = readEntry("META-INF/container.xml")?.toString(StandardCharsets.UTF_8) ?: ""
        val rootMatch = CONTAINER_PATH_RE.find(containerXml)
        val opfPath = rootMatch?.groupValues?.get(1)
            ?: entryNames.firstOrNull { it.endsWith(".opf") }
            ?: throw IllegalArgumentException("EPUB içerik haritası (OPF) bulunamadı.")

        val opfBytes = readEntry(opfPath)
            ?: throw IllegalArgumentException("EPUB içerik haritası (OPF) okunamadı.")

        val opfDir = opfPath.substringBeforeLast('/', "")
        val opfXml = opfBytes.toString(StandardCharsets.UTF_8)

        val titleMatch = DC_TITLE_RE.find(opfXml)
        val bookTitle = if (titleMatch != null) stripHtmlTags(titleMatch.groupValues[1]) else ""

        val manifest = linkedMapOf<String, String>()
        for (m in ITEM_RE.findAll(opfXml)) {
            val attrs = m.groupValues[1]
            val id = ITEM_ID_RE.find(attrs)?.groupValues?.get(1)
            val href = ITEM_HREF_RE.find(attrs)?.groupValues?.get(1)
            if (!id.isNullOrEmpty() && !href.isNullOrEmpty()) {
                val decoded = try {
                    URLDecoder.decode(href, "UTF-8")
                } catch (_: Exception) {
                    href
                }
                manifest[id] = decoded
            }
        }

        val spineIds = mutableListOf<String>()
        for (m in ITEMREF_RE.findAll(opfXml)) {
            val idref = ITEMREF_IDREF_RE.find(m.groupValues[1])?.groupValues?.get(1)
            if (!idref.isNullOrEmpty()) spineIds.add(idref)
        }

        val chapters = JSONArray()
        var totalChars = 0

        for (idref in spineIds) {
            val href = manifest[idref] ?: continue
            val resolved = if (opfDir.isNotEmpty() && opfDir != ".") "$opfDir/$href" else href
            val rawBuf = readEntry(resolved) ?: readEntry(href) ?: continue
            val cleanHtml = sanitizeChapterHtml(rawBuf.toString(StandardCharsets.UTF_8))
            val plain = stripHtmlTags(cleanHtml)
            if (plain.length < 5) continue

            val idx = chapters.length()
            val title = extractFirstHeading(cleanHtml, "Bölüm ${idx + 1}")
            totalChars += plain.length
            chapters.put(JSONObject().apply {
                put("index", idx)
                put("title", title)
                put("html", cleanHtml)
                put("charCount", plain.length)
            })
        }

        return JSONObject().apply {
            put("title", bookTitle)
            put("chapters", chapters)
            put("totalChars", totalChars)
            put("fileBytes", totalFileBytes)
        }
    }
}
