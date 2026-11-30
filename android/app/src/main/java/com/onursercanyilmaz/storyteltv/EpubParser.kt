package com.onursercanyilmaz.storyteltv

import org.json.JSONArray
import org.json.JSONObject
import java.io.ByteArrayInputStream
import java.net.URLDecoder
import java.nio.charset.StandardCharsets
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

    private val BODY_RE = Regex("<body[^>]*>([\\s\\S]*?)</body>", RegexOption.IGNORE_CASE)
    private val COMMENT_RE = Regex("<!--[\\s\\S]*?-->")
    private val TAG_RE = Regex("<(/?)([a-zA-Z][a-zA-Z0-9:-]*)((?:\\s+(?:\"[^\"]*\"|'[^']*'|[^>\"'])*)?)\\s*/?>")
    private val ATTR_RE = Regex("([a-zA-Z_:][a-zA-Z0-9_.:-]*)(?:\\s*=\\s*(?:\"([^\"]*)\"|'([^']*)'|([^\\s\"'=<>`]+)))?")
    private val HEADING_RE = Regex("<h[1-3][^>]*>([\\s\\S]*?)</h[1-3]>", RegexOption.IGNORE_CASE)
    private val ANY_TAG_RE = Regex("<[^>]+>")
    private val WS_RE = Regex("\\s+")
    private val RASTER_DATA_URI_RE = Regex("^data:image/(?:png|jpe?g|gif|webp|avif);base64,[a-z0-9+/=]+$", RegexOption.IGNORE_CASE)
    private val HEX_ENTITY_RE = Regex("&#x([0-9a-f]+);?", RegexOption.IGNORE_CASE)
    private val DEC_ENTITY_RE = Regex("&#([0-9]+);?")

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
        val norm = decodeBasicEntities(raw).replace(Regex("[\\u0000-\\u0020\\u007f]+"), "").trim()
        if (norm.isEmpty()) return false
        if (norm.startsWith("#")) return true
        return norm.startsWith("https://", ignoreCase = true) ||
            norm.startsWith("http://", ignoreCase = true) ||
            norm.startsWith("mailto:", ignoreCase = true)
    }

    private fun isSafeImgSrc(raw: String): Boolean {
        val norm = decodeBasicEntities(raw).replace(Regex("[\\u0000-\\u0020\\u007f]+"), "").trim()
        return RASTER_DATA_URI_RE.matches(norm)
    }

    fun sanitizeChapterHtml(rawHtml: String): String {
        val bodyMatch = BODY_RE.find(rawHtml)
        var html = bodyMatch?.groupValues?.get(1) ?: rawHtml
        html = COMMENT_RE.replace(html, "")

        for (bad in DROP_CONTENT_TAGS) {
            val paired = Regex("<$bad\\b[^>]*>[\\s\\S]*?</$bad\\s*>", RegexOption.IGNORE_CASE)
            val unclosed = Regex("<$bad\\b[^>]*>[\\s\\S]*$", RegexOption.IGNORE_CASE)
            html = paired.replace(html, "")
            html = unclosed.replace(html, "")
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

    fun parseEpubBytes(bytes: ByteArray): JSONObject {
        val files = linkedMapOf<String, ByteArray>()
        ZipInputStream(ByteArrayInputStream(bytes)).use { zis ->
            while (true) {
                val entry = zis.nextEntry ?: break
                if (!entry.isDirectory) {
                    val name = entry.name.replace('\\', '/')
                    files[name] = zis.readBytes()
                }
                zis.closeEntry()
            }
        }

        val encXml = files["META-INF/encryption.xml"]?.toString(StandardCharsets.UTF_8) ?: ""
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

        val containerXml = files["META-INF/container.xml"]?.toString(StandardCharsets.UTF_8) ?: ""
        val rootMatch = Regex("full-path=[\"']([^\"']+)[\"']", RegexOption.IGNORE_CASE).find(containerXml)
        val opfPath = rootMatch?.groupValues?.get(1)
            ?: files.keys.firstOrNull { it.endsWith(".opf") }
            ?: throw IllegalArgumentException("EPUB içerik haritası (OPF) bulunamadı.")

        val opfBytes = files[opfPath]
            ?: throw IllegalArgumentException("EPUB içerik haritası (OPF) okunamadı.")

        val opfDir = opfPath.substringBeforeLast('/', "")
        val opfXml = opfBytes.toString(StandardCharsets.UTF_8)

        val titleMatch = Regex("<dc:title[^>]*>([\\s\\S]*?)</dc:title>", RegexOption.IGNORE_CASE).find(opfXml)
        val bookTitle = if (titleMatch != null) stripHtmlTags(titleMatch.groupValues[1]) else ""

        val manifest = linkedMapOf<String, String>()
        val itemRe = Regex("<item\\s+([^>]+?)/?>", RegexOption.IGNORE_CASE)
        for (m in itemRe.findAll(opfXml)) {
            val attrs = m.groupValues[1]
            val id = Regex("id=[\"']([^\"']+)[\"']", RegexOption.IGNORE_CASE).find(attrs)?.groupValues?.get(1)
            val href = Regex("href=[\"']([^\"']+)[\"']", RegexOption.IGNORE_CASE).find(attrs)?.groupValues?.get(1)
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
        val itemrefRe = Regex("<itemref\\s+([^>]+?)/?>", RegexOption.IGNORE_CASE)
        for (m in itemrefRe.findAll(opfXml)) {
            val idref = Regex("idref=[\"']([^\"']+)[\"']", RegexOption.IGNORE_CASE).find(m.groupValues[1])?.groupValues?.get(1)
            if (!idref.isNullOrEmpty()) spineIds.add(idref)
        }

        val chapters = JSONArray()
        var totalChars = 0

        for (idref in spineIds) {
            val href = manifest[idref] ?: continue
            val resolved = if (opfDir.isNotEmpty() && opfDir != ".") "$opfDir/$href" else href
            val rawBuf = files[resolved] ?: files[href] ?: continue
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
            put("fileBytes", bytes.size)
        }
    }
}
