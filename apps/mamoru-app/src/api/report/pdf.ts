// otto/mamoru#476: a small PDF writer for the account report, no dependency. Enough for one page of text, lines,
// rectangles, polylines and images: the six standard fonts the report uses (never embedded, so the file stays small and
// every viewer has them), WinAnsi text, and content streams deflated when the runtime has CompressionStream (Workers and
// Bun do). Coordinates are in points from the TOP-left corner, as a layout thinks; the writer flips them for PDF.
import { WIDTHS, WINANSI_EXTRA } from './pdf-fonts.ts'

export type FontName = 'Helvetica' | 'Helvetica-Bold' | 'Times-Roman' | 'Times-Bold' | 'Courier' | 'Courier-Bold'
const FONTS: readonly FontName[] = ['Helvetica', 'Helvetica-Bold', 'Times-Roman', 'Times-Bold', 'Courier', 'Courier-Bold']
const FONT_KEY = (f: FontName) => `F${FONTS.indexOf(f) + 1}`

/** A colour as '#rrggbb'. */
export type Color = string

/** Characters the standard fonts lack, written as the nearest they have (the report's copy avoids them anyway). */
const SUBSTITUTE: Record<string, string> = { '−': '–', '→': '->', '←': '<-', '↔': '<->', '≈': '~', ' ': ' ', ' ': ' ', ' ': ' ', '…': '...' }

/** The string as WinAnsi bytes; a character the encoding lacks becomes '?'. */
export function winAnsi(s: string): number[] {
  const out: number[] = []
  for (const ch of s) {
    const sub = SUBSTITUTE[ch]
    if (sub !== undefined) {
      out.push(...winAnsi(sub))
      continue
    }
    const cp = ch.codePointAt(0)!
    if ((cp >= 32 && cp <= 126) || (cp >= 160 && cp <= 255)) out.push(cp)
    else if (WINANSI_EXTRA[cp] !== undefined) out.push(WINANSI_EXTRA[cp]!)
    else if (cp === 10 || cp === 9) out.push(32)
    else out.push(63)
  }
  return out
}

/** Width of `s` in points at `size`. */
export function textWidth(s: string, font: FontName, size: number): number {
  const w = WIDTHS[font]!
  let n = 0
  for (const b of winAnsi(s)) n += w[b - 32] ?? 0
  return (n * size) / 1000
}

/** `s` broken into lines no wider than `max` at `size`, on spaces (a word longer than a line stays whole). */
export function wrap(s: string, font: FontName, size: number, max: number): string[] {
  const lines: string[] = []
  for (const para of s.split('\n')) {
    let line = ''
    for (const word of para.split(/ +/)) {
      const next = line ? `${line} ${word}` : word
      if (line && textWidth(next, font, size) > max) {
        lines.push(line)
        line = word
      } else line = next
    }
    lines.push(line)
  }
  return lines
}

const n = (v: number) => (Math.round(v * 100) / 100).toString()
function rgb(c: Color): string {
  const m = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(c)
  if (!m) throw new Error(`bad colour ${c}`)
  return [m[1], m[2], m[3]].map((h) => n(parseInt(h!, 16) / 255)).join(' ')
}
function pdfString(bytes: number[]): string {
  let s = '('
  for (const b of bytes) {
    if (b === 40 || b === 41 || b === 92) s += `\\${String.fromCharCode(b)}`
    else if (b < 32 || b > 126) s += `\\${b.toString(8).padStart(3, '0')}`
    else s += String.fromCharCode(b)
  }
  return `${s})`
}

export type TextOpts = { font?: FontName; size?: number; color?: Color; align?: 'left' | 'right' | 'center'; /** Letter spacing, points. */ spacing?: number }
export type ShapeOpts = { fill?: Color; stroke?: Color; width?: number; dash?: readonly number[]; opacity?: number }

/** One page's drawing operations. y grows downwards from the top edge. */
export class PdfPage {
  readonly ops: string[] = []
  readonly images = new Set<string>()
  readonly alphas = new Set<number>()
  constructor(
    readonly width: number,
    readonly height: number,
  ) {}

  private y(v: number) {
    return this.height - v
  }

  private paint(o: ShapeOpts, path: string) {
    const parts = ['q']
    if (o.opacity !== undefined && o.opacity < 1) {
      const a = Math.round(o.opacity * 100)
      this.alphas.add(a)
      parts.push(`/GA${a} gs`)
    }
    if (o.fill) parts.push(`${rgb(o.fill)} rg`)
    if (o.stroke) parts.push(`${rgb(o.stroke)} RG ${n(o.width ?? 1)} w`)
    if (o.dash?.length) parts.push(`[${o.dash.map(n).join(' ')}] 0 d`)
    parts.push(path, o.fill && o.stroke ? 'B' : o.fill ? 'f' : 'S', 'Q')
    this.ops.push(parts.join(' '))
  }

  /** Text with its baseline at y. Returns the width drawn. */
  text(x: number, y: number, s: string, o: TextOpts = {}): number {
    const font = o.font ?? 'Times-Roman'
    const size = o.size ?? 10
    const bytes = winAnsi(s)
    const w = textWidth(s, font, size) + (o.spacing ?? 0) * Math.max(0, bytes.length - 1)
    const left = o.align === 'right' ? x - w : o.align === 'center' ? x - w / 2 : x
    // Character spacing is text state, which outlives ET: set on every run so one spaced label does not widen the rest.
    const tc = `${n(o.spacing ?? 0)} Tc `
    this.ops.push(`BT ${rgb(o.color ?? '#0f0f0e')} rg /${FONT_KEY(font)} ${n(size)} Tf ${tc}${n(left)} ${n(this.y(y))} Td ${pdfString(bytes)} Tj ET`)
    return w
  }

  /** Wrapped text from y (first baseline); returns the y after the last line. */
  paragraph(x: number, y: number, s: string, max: number, o: TextOpts & { leading?: number } = {}): number {
    const size = o.size ?? 10
    const lead = o.leading ?? size * 1.3
    for (const line of wrap(s, o.font ?? 'Times-Roman', size, max)) {
      this.text(x, y, line, o)
      y += lead
    }
    return y
  }

  rect(x: number, y: number, w: number, h: number, o: ShapeOpts & { radius?: number }): void {
    const r = Math.min(o.radius ?? 0, w / 2, h / 2)
    if (!r) return this.paint(o, `${n(x)} ${n(this.y(y + h))} ${n(w)} ${n(h)} re`)
    // A rounded rectangle from four Bézier corners (k: the usual circle approximation).
    const k = r * 0.5523
    const [l, t, rr, b] = [x, this.y(y), x + w, this.y(y + h)]
    this.paint(
      o,
      [
        `${n(l + r)} ${n(t)} m`,
        `${n(rr - r)} ${n(t)} l`,
        `${n(rr - r + k)} ${n(t)} ${n(rr)} ${n(t - r + k)} ${n(rr)} ${n(t - r)} c`,
        `${n(rr)} ${n(b + r)} l`,
        `${n(rr)} ${n(b + r - k)} ${n(rr - r + k)} ${n(b)} ${n(rr - r)} ${n(b)} c`,
        `${n(l + r)} ${n(b)} l`,
        `${n(l + r - k)} ${n(b)} ${n(l)} ${n(b + r - k)} ${n(l)} ${n(b + r)} c`,
        `${n(l)} ${n(t - r)} l`,
        `${n(l)} ${n(t - r + k)} ${n(l + r - k)} ${n(t)} ${n(l + r)} ${n(t)} c h`,
      ].join(' '),
    )
  }

  line(x1: number, y1: number, x2: number, y2: number, o: ShapeOpts): void {
    this.paint({ ...o, fill: undefined }, `${n(x1)} ${n(this.y(y1))} m ${n(x2)} ${n(this.y(y2))} l`)
  }

  /** An open polyline (stroke) or, with `fill` and `close`, a filled polygon. */
  polyline(points: readonly (readonly [number, number])[], o: ShapeOpts & { close?: boolean }): void {
    if (points.length < 2) return
    const d = points.map(([x, y], i) => `${n(x)} ${n(this.y(y))} ${i ? 'l' : 'm'}`).join(' ')
    this.paint(o, o.close ? `${d} h` : d)
  }

  circle(cx: number, cy: number, r: number, o: ShapeOpts): void {
    const k = r * 0.5523
    const y = this.y(cy)
    this.paint(
      o,
      `${n(cx + r)} ${n(y)} m ${n(cx + r)} ${n(y + k)} ${n(cx + k)} ${n(y + r)} ${n(cx)} ${n(y + r)} c ${n(cx - k)} ${n(y + r)} ${n(cx - r)} ${n(y + k)} ${n(cx - r)} ${n(y)} c ${n(cx - r)} ${n(y - k)} ${n(cx - k)} ${n(y - r)} ${n(cx)} ${n(y - r)} c ${n(cx + k)} ${n(y - r)} ${n(cx + r)} ${n(y - k)} ${n(cx + r)} ${n(y)} c h`,
    )
  }

  /** An image added to the document with `addImage`, drawn into the box. */
  image(name: string, x: number, y: number, w: number, h: number): void {
    this.images.add(name)
    this.ops.push(`q ${n(w)} 0 0 ${n(h)} ${n(x)} ${n(this.y(y + h))} cm /${name} Do Q`)
  }
}

/** An image ready for a PDF: 8-bit RGB samples and optional 8-bit alpha, each zlib-deflated. */
export type PdfImage = { width: number; height: number; rgb: Uint8Array; alpha?: Uint8Array }

const enc = new TextEncoder()

/** zlib deflate (the PDF FlateDecode format), or null where the runtime has no CompressionStream. */
export async function deflate(data: Uint8Array): Promise<Uint8Array | null> {
  if (typeof CompressionStream === 'undefined') return null
  const stream = new Blob([data as Uint8Array<ArrayBuffer>]).stream().pipeThrough(new CompressionStream('deflate'))
  return new Uint8Array(await new Response(stream).arrayBuffer())
}

export class PdfDoc {
  private readonly pages: PdfPage[] = []
  private readonly imgs = new Map<string, PdfImage>()
  constructor(private readonly info: { title: string; created: Date }) {}

  addPage(width = 595.28, height = 841.89): PdfPage {
    const p = new PdfPage(width, height)
    this.pages.push(p)
    return p
  }

  addImage(name: string, img: PdfImage): void {
    if (!/^Im\w+$/.test(name)) throw new Error('image names are Im…')
    this.imgs.set(name, img)
  }

  async save(): Promise<Uint8Array> {
    const objs: (Uint8Array | string)[] = [] // index i is object i + 1
    const add = (o: Uint8Array | string) => objs.push(o)
    const stream = (dict: string, data: Uint8Array) => {
      const head = enc.encode(`<< ${dict} /Length ${data.length} >>\nstream\n`)
      const tail = enc.encode('\nendstream')
      const out = new Uint8Array(head.length + data.length + tail.length)
      out.set(head, 0)
      out.set(data, head.length)
      out.set(tail, head.length + data.length)
      return out
    }
    add('<< /Type /Catalog /Pages 2 0 R >>')
    add('') // pages, filled below
    const fontIds = FONTS.map((f) => (add(`<< /Type /Font /Subtype /Type1 /BaseFont /${f} /Encoding /WinAnsiEncoding >>`), objs.length))
    const imageIds = new Map<string, number>()
    for (const [name, img] of this.imgs) {
      let smask = ''
      if (img.alpha) {
        add(stream(`/Type /XObject /Subtype /Image /Width ${img.width} /Height ${img.height} /ColorSpace /DeviceGray /BitsPerComponent 8 /Filter /FlateDecode`, img.alpha))
        smask = ` /SMask ${objs.length} 0 R`
      }
      add(stream(`/Type /XObject /Subtype /Image /Width ${img.width} /Height ${img.height} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /FlateDecode${smask}`, img.rgb))
      imageIds.set(name, objs.length)
    }
    const fontRes = FONTS.map((f, i) => `/${FONT_KEY(f)} ${fontIds[i]} 0 R`).join(' ')
    const kids: number[] = []
    for (const p of this.pages) {
      const raw = enc.encode(p.ops.join('\n'))
      const z = await deflate(raw)
      add(z ? stream('/Filter /FlateDecode', z) : stream('', raw))
      const contents = objs.length
      const xo = [...p.images].filter((i) => imageIds.has(i)).map((i) => `/${i} ${imageIds.get(i)} 0 R`).join(' ')
      const gs = [...p.alphas].map((a) => `/GA${a} << /Type /ExtGState /ca ${n(a / 100)} /CA ${n(a / 100)} >>`).join(' ')
      add(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${n(p.width)} ${n(p.height)}] /Contents ${contents} 0 R /Resources << /Font << ${fontRes} >>${xo ? ` /XObject << ${xo} >>` : ''}${gs ? ` /ExtGState << ${gs} >>` : ''} >> >>`)
      kids.push(objs.length)
    }
    objs[1] = `<< /Type /Pages /Kids [${kids.map((k) => `${k} 0 R`).join(' ')}] /Count ${kids.length} >>`
    const d = this.info.created.toISOString().replace(/[-:T]/g, '').slice(0, 14)
    add(`<< /Title ${pdfString(winAnsi(this.info.title))} /Producer (Mamoru) /CreationDate (D:${d}Z) >>`)
    const infoId = objs.length

    // The header's comment is four high bytes, as the spec suggests, so tools treat the file as binary.
    const chunks: Uint8Array[] = [new Uint8Array([...enc.encode('%PDF-1.4\n%'), 0xe2, 0xe3, 0xcf, 0xd3, 10])]
    let offset = chunks[0]!.length
    const offsets: number[] = []
    objs.forEach((o, i) => {
      offsets.push(offset)
      const head = enc.encode(`${i + 1} 0 obj\n`)
      const body = typeof o === 'string' ? enc.encode(o) : o
      const tail = enc.encode('\nendobj\n')
      chunks.push(head, body, tail)
      offset += head.length + body.length + tail.length
    })
    const xref = [`xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`, ...offsets.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`)].join('')
    chunks.push(enc.encode(`${xref}trailer\n<< /Size ${objs.length + 1} /Root 1 0 R /Info ${infoId} 0 R >>\nstartxref\n${offset}\n%%EOF\n`))
    const total = chunks.reduce((s, c) => s + c.length, 0)
    const out = new Uint8Array(total)
    let at = 0
    for (const c of chunks) {
      out.set(c, at)
      at += c.length
    }
    return out
  }
}
