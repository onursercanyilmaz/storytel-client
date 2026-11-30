package com.onursercanyilmaz.storyteltv

/**
 * Minimal, zero-dependency QR Code encoder (Byte mode, Error Correction Level L, Versions 1..6).
 * Sufficient for local Wi-Fi pairing URLs up to 134 UTF-8 bytes.
 */
object QrCode {

    // Total data codewords & EC codewords per block (1 block for V1..V6 Level L)
    private data class VersionSpec(
        val version: Int,
        val size: Int,
        val dataCodewords: Int,
        val ecCodewords: Int,
        val alignPos: IntArray
    )

    private val SPECS = listOf(
        VersionSpec(1, 21, 19, 7, intArrayOf()),
        VersionSpec(2, 25, 34, 10, intArrayOf(6, 18)),
        VersionSpec(3, 29, 55, 15, intArrayOf(6, 22)),
        VersionSpec(4, 33, 80, 20, intArrayOf(6, 26)),
        VersionSpec(5, 37, 108, 26, intArrayOf(6, 30)),
        VersionSpec(6, 41, 136, 18, intArrayOf(6, 34)) // V6-L uses 2 blocks of (68, 18)
    )

    private val GF_EXP = IntArray(512)
    private val GF_LOG = IntArray(256)

    init {
        var x = 1
        for (i in 0 until 255) {
            GF_EXP[i] = x
            GF_LOG[x] = i
            x = x shl 1
            if (x and 0x100 != 0) x = x xor 0x11d
        }
        for (i in 255 until 512) {
            GF_EXP[i] = GF_EXP[i - 255]
        }
    }

    private fun gfMul(a: Int, b: Int): Int {
        if (a == 0 || b == 0) return 0
        return GF_EXP[GF_LOG[a] + GF_LOG[b]]
    }

    private fun rsGenerator(degree: Int): IntArray {
        var poly = intArrayOf(1)
        for (i in 0 until degree) {
            val next = IntArray(poly.size + 1)
            val root = GF_EXP[i]
            for (j in poly.indices) {
                next[j] = next[j] xor poly[j]
                next[j + 1] = next[j + 1] xor gfMul(poly[j], root)
            }
            poly = next
        }
        return poly
    }

    private fun rsCompute(data: IntArray, ecLen: Int): IntArray {
        val gen = rsGenerator(ecLen)
        val rem = IntArray(ecLen)
        for (b in data) {
            val factor = b xor rem[0]
            System.arraycopy(rem, 1, rem, 0, ecLen - 1)
            rem[ecLen - 1] = 0
            for (j in 0 until ecLen) {
                rem[j] = rem[j] xor gfMul(gen[j + 1], factor)
            }
        }
        return rem
    }

    fun encodeSvg(text: String, modulePx: Int = 6): String {
        val bytes = text.toByteArray(Charsets.UTF_8)
        val spec = SPECS.firstOrNull { bytes.size + 2 <= it.dataCodewords }
            ?: throw IllegalArgumentException("QR payload too long: ${bytes.size}")

        // Encode Byte-mode bitstream: mode 0100 (4 bits) + len (8 bits) + payload + terminator + padding
        val bits = ArrayList<Int>(spec.dataCodewords * 8)
        fun pushBits(valInt: Int, count: Int) {
            for (i in count - 1 downTo 0) bits.add((valInt ushr i) and 1)
        }
        pushBits(0b0100, 4)
        pushBits(bytes.size, 8)
        for (b in bytes) pushBits(b.toInt() and 0xFF, 8)
        val maxBits = spec.dataCodewords * 8
        for (i in 0 until minOf(4, maxBits - bits.size)) bits.add(0)
        while (bits.size % 8 != 0) bits.add(0)
        var padByte = 0xEC
        while (bits.size < maxBits) {
            pushBits(padByte, 8)
            padByte = if (padByte == 0xEC) 0x11 else 0xEC
        }

        val dataCw = IntArray(spec.dataCodewords) { idx ->
            var v = 0
            for (b in 0 until 8) v = (v shl 1) or bits[idx * 8 + b]
            v
        }

        val allCodewords = if (spec.version < 6) {
            val ec = rsCompute(dataCw, spec.ecCodewords)
            dataCw + ec
        } else {
            // V6-L has 2 blocks of 68 data + 18 ec codewords interleaved
            val b1 = dataCw.copyOfRange(0, 68)
            val b2 = dataCw.copyOfRange(68, 136)
            val ec1 = rsCompute(b1, 18)
            val ec2 = rsCompute(b2, 18)
            val out = IntArray(136 + 36)
            var p = 0
            for (i in 0 until 68) { out[p++] = b1[i]; out[p++] = b2[i] }
            for (i in 0 until 18) { out[p++] = ec1[i]; out[p++] = ec2[i] }
            out
        }

        val streamBits = ArrayList<Int>(allCodewords.size * 8 + 7)
        for (cw in allCodewords) {
            for (i in 7 downTo 0) streamBits.add((cw ushr i) and 1)
        }
        repeat(7) { streamBits.add(0) }

        val n = spec.size
        val modules = Array(n) { BooleanArray(n) }
        val isFunc = Array(n) { BooleanArray(n) }

        fun setFunc(r: Int, c: Int, v: Boolean) {
            if (r in 0 until n && c in 0 until n) {
                modules[r][c] = v
                isFunc[r][c] = true
            }
        }

        fun drawFinder(row: Int, col: Int) {
            for (dy in -1..7) {
                for (dx in -1..7) {
                    val rr = row + dy
                    val cc = col + dx
                    if (rr !in 0 until n || cc !in 0 until n) continue
                    val dist = maxOf(kotlin.math.abs(dy - 3), kotlin.math.abs(dx - 3))
                    setFunc(rr, cc, dy in 0..6 && dx in 0..6 && dist != 2)
                }
            }
        }

        drawFinder(0, 0)
        drawFinder(0, n - 7)
        drawFinder(n - 7, 0)

        // Timing patterns
        for (i in 8 until n - 8) {
            setFunc(6, i, i % 2 == 0)
            setFunc(i, 6, i % 2 == 0)
        }

        // Alignment patterns
        for (ar in spec.alignPos) {
            for (ac in spec.alignPos) {
                if (isFunc[ar][ac]) continue
                for (dy in -2..2) {
                    for (dx in -2..2) {
                        val dist = maxOf(kotlin.math.abs(dy), kotlin.math.abs(dx))
                        setFunc(ar + dy, ac + dx, dist != 1)
                    }
                }
            }
        }

        // Reserve format info areas + dark module
        for (i in 0..8) {
            if (i != 6) {
                setFunc(8, i, false)
                setFunc(i, 8, false)
            }
        }
        for (i in n - 8 until n) {
            setFunc(8, i, false)
            setFunc(i, 8, false)
        }
        setFunc(n - 8, 8, true)

        // Place data bits in zig-zag columns
        var bitIdx = 0
        var upward = true
        var col = n - 1
        while (col >= 1) {
            if (col == 6) col--
            for (step in 0 until n) {
                val r = if (upward) n - 1 - step else step
                for (dc in 0..1) {
                    val c = col - dc
                    if (!isFunc[r][c]) {
                        modules[r][c] = if (bitIdx < streamBits.size) streamBits[bitIdx++] == 1 else false
                    }
                }
            }
            upward = !upward
            col -= 2
        }

        // Try masks 0..7 and pick lowest penalty
        fun applyMask(mask: Int): Array<BooleanArray> {
            val grid = Array(n) { r -> modules[r].clone() }
            for (r in 0 until n) {
                for (c in 0 until n) {
                    if (isFunc[r][c]) continue
                    val invert = when (mask) {
                        0 -> (r + c) % 2 == 0
                        1 -> r % 2 == 0
                        2 -> c % 3 == 0
                        3 -> (r + c) % 3 == 0
                        4 -> ((r / 2) + (c / 3)) % 2 == 0
                        5 -> ((r * c) % 2 + (r * c) % 3) == 0
                        6 -> (((r * c) % 2 + (r * c) % 3) % 2) == 0
                        else -> (((r + c) % 2 + (r * c) % 3) % 2) == 0
                    }
                    if (invert) grid[r][c] = !grid[r][c]
                }
            }
            // Write ISO/IEC 18004 format bits for EC Level L (01) + mask (0..7)
            val fmt = intArrayOf(0x77c4, 0x72f3, 0x7daa, 0x789d, 0x662f, 0x6318, 0x6c41, 0x6976)[mask]
            fun fmtBit(k: Int) = ((fmt ushr k) and 1) == 1
            for (i in 0..5) {
                grid[8][i] = fmtBit(14 - i)
                grid[5 - i][8] = fmtBit(5 - i)
            }
            grid[8][7] = fmtBit(8)
            grid[8][8] = fmtBit(7)
            grid[7][8] = fmtBit(6)
            for (i in 0..6) grid[n - 1 - i][8] = fmtBit(14 - i)
            for (i in 0..7) grid[8][n - 8 + i] = fmtBit(7 - i)
            return grid
        }

        fun penalty(grid: Array<BooleanArray>): Int {
            var score = 0
            for (r in 0 until n) {
                var runLen = 1
                for (c in 1 until n) {
                    if (grid[r][c] == grid[r][c - 1]) runLen++
                    else { if (runLen >= 5) score += 3 + (runLen - 5); runLen = 1 }
                }
                if (runLen >= 5) score += 3 + (runLen - 5)
            }
            for (c in 0 until n) {
                var runLen = 1
                for (r in 1 until n) {
                    if (grid[r][c] == grid[r - 1][c]) runLen++
                    else { if (runLen >= 5) score += 3 + (runLen - 5); runLen = 1 }
                }
                if (runLen >= 5) score += 3 + (runLen - 5)
            }
            for (r in 0 until n - 1) {
                for (c in 0 until n - 1) {
                    val v = grid[r][c]
                    if (grid[r][c + 1] == v && grid[r + 1][c] == v && grid[r + 1][c + 1] == v) score += 3
                }
            }
            return score
        }

        var bestGrid = applyMask(0)
        var bestScore = penalty(bestGrid)
        for (m in 1..7) {
            val g = applyMask(m)
            val s = penalty(g)
            if (s < bestScore) { bestScore = s; bestGrid = g }
        }

        val quiet = 3
        val total = (n + quiet * 2) * modulePx
        val sb = StringBuilder()
        sb.append("<svg xmlns=\"http://www.w3.org/2000/svg\" viewBox=\"0 0 $total $total\" width=\"$total\" height=\"$total\" shape-rendering=\"crispEdges\">")
        sb.append("<rect width=\"100%\" height=\"100%\" fill=\"#ffffff\" rx=\"12\"/>")
        sb.append("<path fill=\"#0a0a0a\" d=\"")
        for (r in 0 until n) {
            for (c in 0 until n) {
                if (bestGrid[r][c]) {
                    val x = (c + quiet) * modulePx
                    val y = (r + quiet) * modulePx
                    sb.append("M${x},${y}h${modulePx}v${modulePx}h-${modulePx}z")
                }
            }
        }
        sb.append("\"/></svg>")
        return sb.toString()
    }
}
