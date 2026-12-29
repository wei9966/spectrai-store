/**
 * Vision Grounding — OCR-based visual element locator for click fallback.
 *
 * Calls ocr-worker.ps1 in a separate STA process (same pattern as desktop-tools.ts),
 * parses `text|screenX|screenY|width|height` output, and matches by selector.text
 * (case-insensitive, whitespace-normalized). Uses `near` to disambiguate multiple hits.
 *
 * No new npm dependencies — pure Node.js + existing ocr-worker.ps1.
 */
import { existsSync } from 'fs'
import { join, dirname } from 'path'
import { fileURLToPath } from 'url'
import { tmpdir } from 'os'
import { spawn } from 'child_process'
import { readFile, unlink } from 'fs/promises'

const __filename = fileURLToPath(import.meta.url)
const __dirname = dirname(__filename)

/** Path to ocr-worker.ps1 (same constant pattern as desktop-tools.ts:39) */
const OCR_WORKER_PS1 = join(__dirname, '..', 'scripts', 'ocr-worker.ps1')

export interface VisionSelector {
  text?: string
  near?: { x: number; y: number }
  role?: string
}

export interface VisionLocation {
  x: number
  y: number
  confidence: number
  matchedText: string
}

interface OcrWord {
  text: string
  x: number   // center screen X
  y: number   // center screen Y
  w: number
  h: number
  lineIdx: number
}

const CJK_RE = /[\u3400-\u9fff\uf900-\ufaff]/

/**
 * Run ocr-worker.ps1 on the given screenshot and return parsed word list.
 * captureX/Y/W/H describe the screen region the screenshot covers (needed for coordinate mapping).
 */
async function runOcrWorker(
  imgPath: string,
  captureX: number,
  captureY: number,
  captureW: number,
  captureH: number,
  lang?: string,
): Promise<OcrWord[]> {
  const outFile = join(tmpdir(), `spectrai_vg_ocr_${Date.now()}_${Math.random().toString(36).slice(2)}.txt`)
  const workerPath = OCR_WORKER_PS1.replace(/\\\\/g, '\\')

  const args = [
    '-NoProfile', '-STA', '-ExecutionPolicy', 'Bypass',
    '-File', workerPath,
    '-ImgPath', imgPath,
    '-CaptureX', String(captureX),
    '-CaptureY', String(captureY),
    '-CaptureW', String(captureW),
    '-CaptureH', String(captureH),
    '-OutFile', outFile,
    ...(lang ? ['-Lang', lang] : []),
  ]

  await new Promise<void>((resolve, reject) => {
    const proc = spawn('powershell.exe', args, {
      stdio: ['ignore', 'ignore', 'pipe'],
      windowsHide: true,
    })
    let stderrBuf = ''
    proc.stderr.on('data', (d: Buffer) => { stderrBuf += d.toString() })
    proc.on('close', (code) => {
      if (code !== 0) {
        reject(new Error(`ocr-worker exited ${code}: ${stderrBuf.slice(0, 300)}`))
      } else {
        resolve()
      }
    })
    proc.on('error', reject)
    // Hard timeout: 10s (aligned with desktop-tools annotate WaitForExit 8000)
    setTimeout(() => { try { proc.kill() } catch { /* ignore */ }; reject(new Error('ocr-worker timeout')) }, 10000)
  })

  if (!existsSync(outFile)) {
    try { await unlink(`${outFile}.debug.txt`) } catch { /* ignore */ }
    return []
  }

  let raw = ''
  try {
    raw = await readFile(outFile, 'utf8')
  } finally {
    try { await unlink(outFile) } catch { /* ignore */ }
    try { await unlink(`${outFile}.debug.txt`) } catch { /* ignore */ }
  }

  const words: OcrWord[] = []
  let fallbackLine = 0
  for (const line of raw.replace(/^\uFEFF/, '').split('\n')) {
    const trimmed = line.trim()
    if (!trimmed) continue
    const parts = trimmed.split('|')
    if (parts.length < 5) continue
    const x = parseInt(parts[1], 10)
    const y = parseInt(parts[2], 10)
    const w = parseInt(parts[3], 10)
    const h = parseInt(parts[4], 10)
    const parsedLine = parts.length >= 6 ? parseInt(parts[5], 10) : NaN
    if (!Number.isFinite(x) || !Number.isFinite(y)) continue
    words.push({
      text: parts[0],
      x,
      y,
      w: Number.isFinite(w) ? Math.max(1, w) : 1,
      h: Number.isFinite(h) ? Math.max(1, h) : 1,
      lineIdx: Number.isFinite(parsedLine) ? parsedLine : fallbackLine++,
    })
  }
  return words
}

/** Normalize text for matching: lowercase + collapse whitespace */
function normalize(s: string): string {
  return s.toLowerCase().replace(/\s+/g, ' ').trim()
}

/** Compact normalization (remove all spaces) for CJK multi-word / mixed CJK+digit matching */
function compactNorm(s: string): string {
  return s.toLowerCase().replace(/\s+/g, '').trim()
}

/** Euclidean distance */
function dist(ax: number, ay: number, bx: number, by: number): number {
  return Math.sqrt((ax - bx) ** 2 + (ay - by) ** 2)
}

interface Candidate {
  x: number
  y: number
  matchedText: string
  confidence: number
}

function collectCandidates(words: OcrWord[], rawTarget: string): Candidate[] {
  const needle = normalize(rawTarget)
  const compactNeedle = compactNorm(rawTarget)
  if (!needle || !compactNeedle) return []

  const candidates: Candidate[] = []

  // 1. Word-level matching (preserves fast exact/substring matches for Latin & single-token labels)
  for (const word of words) {
    const wordNorm = normalize(word.text)
    if (wordNorm === needle) {
      candidates.push({ x: word.x, y: word.y, matchedText: word.text, confidence: 1.0 })
    } else if (needle.length >= 2 && wordNorm.includes(needle)) {
      candidates.push({ x: word.x, y: word.y, matchedText: word.text, confidence: 0.7 })
    } else if (needle.includes(wordNorm) && wordNorm.length >= 2) {
      candidates.push({ x: word.x, y: word.y, matchedText: word.text, confidence: 0.5 })
    }
  }

  // 2. Line-span matching: Windows WinRT zh-Hans OCR splits every CJK character into a 1-char OcrWord,
  //    so joining words within the same OCR line is essential for multi-char Chinese & CJK+ASCII phrases.
  const byLine = new Map<number, OcrWord[]>()
  for (const word of words) {
    const bucket = byLine.get(word.lineIdx)
    if (bucket) bucket.push(word)
    else byLine.set(word.lineIdx, [word])
  }

  for (const lineWords of byLine.values()) {
    if (lineWords.length < 2) continue
    const spans: Array<{ word: OcrWord; start: number; end: number }> = []
    let joined = ''
    for (const word of lineWords) {
      const token = compactNorm(word.text)
      if (!token) continue
      const start = joined.length
      joined += token
      spans.push({ word, start, end: joined.length })
    }
    if (!joined || spans.length === 0) continue

    let searchFrom = 0
    while (searchFrom <= joined.length - compactNeedle.length) {
      const idx = joined.indexOf(compactNeedle, searchFrom)
      if (idx < 0) break
      const matchEnd = idx + compactNeedle.length
      const matchedSpans = spans.filter((s) => s.end > idx && s.start < matchEnd)
      if (matchedSpans.length > 0) {
        let minL = Infinity
        let minT = Infinity
        let maxR = -Infinity
        let maxB = -Infinity
        for (const s of matchedSpans) {
          const halfW = s.word.w / 2
          const halfH = s.word.h / 2
          minL = Math.min(minL, s.word.x - halfW)
          maxR = Math.max(maxR, s.word.x + halfW)
          minT = Math.min(minT, s.word.y - halfH)
          maxB = Math.max(maxB, s.word.y + halfH)
        }
        const cx = Math.round((minL + maxR) / 2)
        const cy = Math.round((minT + maxB) / 2)
        const matchedText = matchedSpans.map((s) => s.word.text).join('')
        const exactLine = joined === compactNeedle
        candidates.push({
          x: cx,
          y: cy,
          matchedText,
          confidence: exactLine ? 1.0 : 0.9,
        })
      }
      searchFrom = idx + 1
    }
  }

  return candidates
}

/**
 * Locate a UI element by text using OCR on the given screenshot.
 *
 * @param selector  - text (required for text match), near (tie-breaking), role (ignored in v1 OCR)
 * @param screenshotPath - absolute path to screenshot PNG
 * @param captureRegion  - screen region the screenshot covers; REQUIRED for correct
 *                         OCR→screen coordinate mapping. Returns null if omitted.
 * @returns matched location with confidence, or null if no match
 */
export async function visionLocate(
  selector: VisionSelector,
  screenshotPath: string,
  captureRegion?: { x: number; y: number; w: number; h: number },
): Promise<VisionLocation | null> {
  if (!selector.text) return null
  if (!existsSync(screenshotPath)) return null
  // Without a real capture region we cannot map OCR coordinates back to the screen.
  if (!captureRegion) return null

  const region = captureRegion
  const needle = normalize(selector.text)
  if (!needle) return null

  const hasCjk = CJK_RE.test(selector.text)
  const langSequence: Array<string | undefined> = hasCjk ? ['zh-Hans-CN', undefined] : [undefined]

  let candidates: Candidate[] = []
  for (const lang of langSequence) {
    let words: OcrWord[]
    try {
      words = await runOcrWorker(screenshotPath, region.x, region.y, region.w, region.h, lang)
    } catch {
      continue
    }
    if (words.length === 0) continue
    candidates = collectCandidates(words, selector.text)
    if (candidates.length > 0) break
  }

  if (candidates.length === 0) return null

  // If multiple hits and near is provided, prefer high-confidence hits then pick the closest
  let best: Candidate
  if (candidates.length === 1) {
    best = candidates[0]
  } else if (selector.near) {
    const { x: nx, y: ny } = selector.near
    const maxConf = Math.max(...candidates.map((c) => c.confidence))
    const topPool = candidates.filter((c) => c.confidence >= maxConf - 0.15)
    best = topPool.reduce((a, b) =>
      dist(a.x, a.y, nx, ny) <= dist(b.x, b.y, nx, ny) ? a : b,
    )
  } else {
    // No near hint: prefer highest confidence, then first occurrence
    best = candidates.reduce((a, b) => (b.confidence > a.confidence ? b : a))
  }

  return {
    x: best.x,
    y: best.y,
    confidence: best.confidence,
    matchedText: best.matchedText,
  }
}
