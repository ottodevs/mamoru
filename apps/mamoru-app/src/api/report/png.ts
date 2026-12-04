// otto/mamoru#476: the app's own PNGs (the logo, the seal) as PDF images. A PNG's pixels are zlib data the PDF could
// take as is only without alpha; ours have alpha, so the samples are inflated, unfiltered, split into colour and alpha
// and deflated again. 8-bit, non-interlaced, RGB/RGBA/grey/grey+alpha only: what public/ holds. Anything else is null.
import { deflate, type PdfImage } from './pdf.ts'

async function inflate(data: Uint8Array): Promise<Uint8Array | null> {
  if (typeof DecompressionStream === 'undefined') return null
  const stream = new Blob([data as Uint8Array<ArrayBuffer>]).stream().pipeThrough(new DecompressionStream('deflate'))
  return new Uint8Array(await new Response(stream).arrayBuffer())
}

const CHANNELS: Record<number, number> = { 0: 1, 2: 3, 4: 2, 6: 4 }

/** The PNG as a PDF image, or null when it is not one this reader handles (the report then draws without it). */
export async function pngToPdfImage(png: Uint8Array): Promise<PdfImage | null> {
  const sig = [137, 80, 78, 71, 13, 10, 26, 10]
  if (png.length < 33 || sig.some((b, i) => png[i] !== b)) return null
  const view = new DataView(png.buffer, png.byteOffset, png.byteLength)
  let width = 0
  let height = 0
  let channels = 0
  const idat: Uint8Array[] = []
  for (let at = 8; at + 8 <= png.length; ) {
    const len = view.getUint32(at)
    const type = String.fromCharCode(...png.subarray(at + 4, at + 8))
    const body = png.subarray(at + 8, at + 8 + len)
    if (type === 'IHDR') {
      width = view.getUint32(at + 8)
      height = view.getUint32(at + 12)
      const [depth, colour, , , interlace] = [body[8], body[9], body[10], body[11], body[12]]
      if (depth !== 8 || interlace !== 0 || CHANNELS[colour!] === undefined) return null
      channels = CHANNELS[colour!]!
    } else if (type === 'IDAT') idat.push(body)
    else if (type === 'IEND') break
    at += 12 + len
  }
  if (!width || !height || !channels || !idat.length) return null
  const joined = new Uint8Array(idat.reduce((s, c) => s + c.length, 0))
  let o = 0
  for (const c of idat) {
    joined.set(c, o)
    o += c.length
  }
  const raw = await inflate(joined)
  const stride = width * channels
  if (!raw || raw.length < height * (stride + 1)) return null
  // Undo the per-row filters (PNG spec §9: None, Sub, Up, Average, Paeth).
  const px = new Uint8Array(height * stride)
  for (let y = 0; y < height; y++) {
    const f = raw[y * (stride + 1)]!
    const src = y * (stride + 1) + 1
    const row = y * stride
    for (let x = 0; x < stride; x++) {
      const a = x >= channels ? px[row + x - channels]! : 0
      const b = y ? px[row - stride + x]! : 0
      const c = x >= channels && y ? px[row - stride + x - channels]! : 0
      const v = raw[src + x]!
      let p = v
      if (f === 1) p = v + a
      else if (f === 2) p = v + b
      else if (f === 3) p = v + ((a + b) >> 1)
      else if (f === 4) {
        const q = a + b - c
        const pa = Math.abs(q - a)
        const pb = Math.abs(q - b)
        const pc = Math.abs(q - c)
        p = v + (pa <= pb && pa <= pc ? a : pb <= pc ? b : c)
      } else if (f !== 0) return null
      px[row + x] = p & 255
    }
  }
  const n = width * height
  const rgb = new Uint8Array(n * 3)
  const alpha = channels === 2 || channels === 4 ? new Uint8Array(n) : null
  for (let i = 0; i < n; i++) {
    const s = i * channels
    if (channels >= 3) {
      rgb[i * 3] = px[s]!
      rgb[i * 3 + 1] = px[s + 1]!
      rgb[i * 3 + 2] = px[s + 2]!
    } else rgb[i * 3] = rgb[i * 3 + 1] = rgb[i * 3 + 2] = px[s]!
    if (alpha) alpha[i] = px[s + channels - 1]!
  }
  const zr = await deflate(rgb)
  const za = alpha ? await deflate(alpha) : null
  if (!zr || (alpha && !za)) return null
  return { width, height, rgb: zr, ...(za ? { alpha: za } : {}) }
}
