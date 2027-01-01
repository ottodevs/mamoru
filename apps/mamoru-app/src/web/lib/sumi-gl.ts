// otto/mamoru#616, #656: the ink on a graphics context, raw WebGL, in a chunk of its own. It takes what the browser gives: WebGL 2
// or 1; the fluid's grids in half floats, in floats or, where neither can be drawn to, in 8-bit pixels with two of them for a
// number. Throws InkOff with one word for the reason when nothing of that is there.
import { flow, InkOff, inkUniforms, isSmoky, makeGrids, PASSES, reach, SPAN, SPARK, sealed, sealUniforms, sparks, type Grid, type Grids, type Painter, type PassName, type Place, type Scene, type Uniforms, smokeDusk } from './sumi-ink.ts'

type GL = WebGL2RenderingContext | WebGLRenderingContext
type Tex = Grid & { t: WebGLTexture; f: WebGLFramebuffer }
type Prog = { p: WebGLProgram; u: Record<string, [WebGLUniformLocation, string]> }
type Format = { inner: number; type: number; packed: boolean }

/** The names a shader's text gives to its numbers, with their types: a browser may hide its own list of them. */
const uniformsOf = (src: string) => [...src.matchAll(/uniform\s+(\w+)\s+([^;]+);/g)].flatMap(([, type, names]) => names!.split(',').map((n) => [n.trim(), type!] as const))

const vertex = (two: boolean, body: string, gives: string) => `${two ? '#version 300 es\n#define IN in\n#define OUT out' : '#define IN attribute\n#define OUT varying'}\nIN vec4 a;IN vec4 b;${gives.replace(/^|;(?=.)/g, (m) => `${m}OUT `)}${body}`
const fragment = (two: boolean, takes: string, packed: boolean) => `${two ? '#version 300 es\n#define IN in' : '#define IN varying'}
precision highp float;precision highp sampler2D;${takes.replace(/^|;(?=.)/g, (m) => `${m}IN `)}
${two ? 'out vec4 o;' : '#define o gl_FragColor\n#define texture texture2D'}
uniform vec2 S;
const float SV=${SPAN.speed.toFixed(1)},SD=${SPAN.smoke.toFixed(1)};
${
  packed
    ? `// Two numbers of 16 bits in one pixel, high part and low: halfway between two pixels they still read as the number halfway.
vec4 rd(sampler2D s,vec2 c,float k){vec4 t=texture(s,c);return vec4((t.xz+t.yw/255.-128./255.)*k,0.,1.);}
vec4 wr(vec4 x,float k){vec2 y=clamp(x.xy/k+128./255.,0.,.9999)*255.+.001,l=fract(y);return vec4((y-l)/255.,floor(l*255.)/255.).xzyw;}`
    : '#define rd(s,c,k) texture(s,c)\n#define wr(x,k) (x)'
}
`
/** What an empty grid holds: zero, however it is written. */
const EMPTY = [128 / 255, 0, 128 / 255, 0] as const

class GlPainter implements Painter {
  readonly kind: 'webgl2' | 'webgl'
  readonly nodes: readonly HTMLCanvasElement[]
  readonly first = Promise.resolve()
  private readonly canvas: HTMLCanvasElement
  private readonly gl: GL
  private readonly two: boolean
  private format!: Format
  private P!: Record<PassName | 'spark', Prog>
  private quad!: WebGLBuffer
  private dots!: WebGLBuffer
  private faceTex!: WebGLTexture
  private drawFace: ((w: number) => HTMLCanvasElement) | null = null
  private fb: Grids<Tex> | null = null
  private p: Place | null = null
  private left = false
  private readonly lost = (e: Event) => {
    e.preventDefault()
    // Whoever draws next is asked for now: it may take a moment, and there is nothing on this canvas.
    if (!this.left) this.gone()
    this.left = true
  }
  private readonly back = () => {
    try {
      this.build()
      this.fb = null
      if (this.p) this.size(this.p)
      if (this.drawFace) this.face(this.drawFace)
      this.redraw()
    } catch {
      // The other painter is on its way.
    }
  }

  /** `gone`: the context was lost, another painter is needed; `redraw`: it came back before that, with nothing on it. */
  constructor(kind: 'webgl2' | 'webgl', private readonly gone: () => void, private readonly redraw: () => void) {
    this.kind = kind
    this.two = kind === 'webgl2'
    this.canvas = document.createElement('canvas')
    this.nodes = [this.canvas]
    const gl = this.canvas.getContext(kind, { alpha: true, premultipliedAlpha: true, antialias: false, powerPreference: 'low-power' }) as GL | null
    if (!gl) throw new InkOff(`no-${kind}`)
    this.gl = gl
    try {
      this.build()
      // Lost meanwhile: every call was let through and nothing is there.
      if (gl.isContextLost()) throw new InkOff('lost')
    } catch (e) {
      this.drop()
      throw e
    }
    this.canvas.addEventListener('webglcontextlost', this.lost)
    this.canvas.addEventListener('webglcontextrestored', this.back)
  }

  /** Whether the smoke's grids are in 8-bit pixels. */
  get packed(): boolean {
    return this.format.packed
  }

  destroy(): void {
    this.canvas.removeEventListener('webglcontextlost', this.lost)
    this.canvas.removeEventListener('webglcontextrestored', this.back)
    this.drop()
  }
  /** Gives the graphics context back with all it holds: a browser keeps few of them, and frees them late. The canvas is spent. */
  private drop(): void {
    this.gl.getExtension('WEBGL_lose_context')?.loseContext()
  }

  private prog(vs: string, fs: string): Prog {
    const gl = this.gl
    const p = gl.createProgram()
    if (!p) throw new InkOff('lost')
    for (const [t, s] of [[gl.VERTEX_SHADER, vs], [gl.FRAGMENT_SHADER, fs]] as const) {
      const h = gl.createShader(t)
      if (!h) throw new InkOff('lost')
      gl.shaderSource(h, s)
      gl.compileShader(h)
      gl.attachShader(p, h)
      // Only a plain no is one: a browser that hides its answers says null.
      if (gl.getShaderParameter(h, gl.COMPILE_STATUS) === false) throw new InkOff('shader', { cause: gl.getShaderInfoLog(h) })
    }
    gl.bindAttribLocation(p, 0, 'a')
    gl.bindAttribLocation(p, 1, 'b')
    gl.linkProgram(p)
    if (gl.getProgramParameter(p, gl.LINK_STATUS) === false) throw new InkOff('shader', { cause: gl.getProgramInfoLog(p) })
    const u: Prog['u'] = {}
    for (const [name, type] of uniformsOf(vs + fs)) {
      const l = gl.getUniformLocation(p, name)
      if (l) u[name] = [l, type]
    }
    // No shader here has none of them: they are hidden, and there is no other way to set one.
    if (!Object.keys(u).length && !gl.isContextLost()) throw new InkOff('no-uniforms')
    return { p, u }
  }

  private build(): void {
    const gl = this.gl
    this.format = this.pick()
    const f = (s: string) => this.prog(vertex(this.two, 'void main(){v=a.xy*.5+.5;gl_Position=vec4(a.xy,0.,1.);}', 'vec2 v;'), fragment(this.two, 'vec2 v;', this.format.packed) + s)
    this.P = { ...(Object.fromEntries(Object.entries(PASSES).map(([k, s]) => [k, f(s)])) as Record<PassName, Prog>), spark: this.prog(vertex(this.two, SPARK.at, 'vec4 k;float g;'), fragment(this.two, 'vec4 k;float g;', false) + SPARK.dot) }
    this.quad = gl.createBuffer()!
    gl.bindBuffer(gl.ARRAY_BUFFER, this.quad)
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW)
    this.dots = gl.createBuffer()!
    gl.enableVertexAttribArray(0)
    this.faceTex = gl.createTexture()!
  }

  /** What a grid is kept in: the finest this context can draw to and read between two pixels. It is tried, not asked. */
  private pick(): Format {
    const gl = this.gl
    const tries: (Format | null)[] = []
    if ('RGBA16F' in gl) {
      if (!gl.getExtension('EXT_color_buffer_float')) gl.getExtension('EXT_color_buffer_half_float')
      tries.push({ inner: gl.RGBA16F, type: gl.HALF_FLOAT, packed: false })
    } else {
      const half = gl.getExtension('OES_texture_half_float')
      gl.getExtension('EXT_color_buffer_half_float')
      if (half && gl.getExtension('OES_texture_half_float_linear')) tries.push({ inner: gl.RGBA, type: half.HALF_FLOAT_OES, packed: false })
      gl.getExtension('WEBGL_color_buffer_float')
      if (gl.getExtension('OES_texture_float') && gl.getExtension('OES_texture_float_linear')) tries.push({ inner: gl.RGBA, type: gl.FLOAT, packed: false })
    }
    for (const f of tries) {
      if (!f) continue
      while (gl.getError() && !gl.isContextLost());
      const t = this.tex(4, 4, f)
      const ok = gl.checkFramebufferStatus(gl.FRAMEBUFFER) === gl.FRAMEBUFFER_COMPLETE && !gl.getError()
      this.free(t)
      if (ok) return f
    }
    return { inner: gl.RGBA, type: gl.UNSIGNED_BYTE, packed: true }
  }

  private smooth(min: number): void {
    const gl = this.gl
    for (const [k, v] of [[gl.TEXTURE_MIN_FILTER, min], [gl.TEXTURE_MAG_FILTER, gl.LINEAR], [gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE], [gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE]] as const) gl.texParameteri(gl.TEXTURE_2D, k, v)
  }
  private tex(w: number, h: number, format = this.format): Tex {
    const gl = this.gl
    const t = gl.createTexture()!
    const f = gl.createFramebuffer()!
    gl.activeTexture(gl.TEXTURE0)
    gl.bindTexture(gl.TEXTURE_2D, t)
    gl.texImage2D(gl.TEXTURE_2D, 0, format.inner, w, h, 0, gl.RGBA, format.type, null)
    this.smooth(gl.LINEAR)
    gl.bindFramebuffer(gl.FRAMEBUFFER, f)
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, t, 0)
    return { t, f, w, h }
  }
  private free(x: Tex): void {
    this.gl.deleteTexture(x.t)
    this.gl.deleteFramebuffer(x.f)
  }

  size(p: Place): void {
    this.p = p
    this.canvas.width = Math.round(p.W * p.R)
    this.canvas.height = Math.round(p.H * p.R)
    if (this.fb) for (const f of Object.values(this.fb).flat()) this.free(f)
    this.fb = makeGrids(p, (w, h) => this.tex(w, h))
    this.forget()
  }
  forget(): void {
    const gl = this.gl
    if (!this.fb) return
    for (const x of Object.values(this.fb).flat()) {
      gl.bindFramebuffer(gl.FRAMEBUFFER, x.f)
      gl.clearColor(...(this.format.packed ? EMPTY : ([0, 0, 0, 0] as const)))
      gl.clear(gl.COLOR_BUFFER_BIT)
    }
  }
  face(draw: (w: number) => HTMLCanvasElement): void {
    this.drawFace = draw
    const gl = this.gl
    let c = draw(416)
    if (!this.two) {
      // WebGL 1 makes no smaller copies of a picture whose sides are not powers of two.
      const s = document.createElement('canvas')
      s.width = s.height = 512
      s.getContext('2d')!.drawImage(c, 0, 0, 512, 512)
      c = s
    }
    gl.activeTexture(gl.TEXTURE0)
    gl.bindTexture(gl.TEXTURE_2D, this.faceTex)
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, c)
    gl.generateMipmap(gl.TEXTURE_2D)
    this.smooth(gl.LINEAR_MIPMAP_LINEAR)
  }

  private pass(pr: Prog, to: Tex | null, U: Uniforms<Tex | WebGLTexture>, over = false): void {
    const gl = this.gl
    const { W, H } = this.p!
    gl.useProgram(pr.p)
    gl.bindFramebuffer(gl.FRAMEBUFFER, to ? to.f : null)
    gl.viewport(0, 0, to ? to.w : this.canvas.width, to ? to.h : this.canvas.height)
    if (over) {
      gl.enable(gl.BLEND)
      gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA)
    } else gl.disable(gl.BLEND)
    let unit = 0
    for (const [k, v] of Object.entries({ ...U, ...(to ? { e: [1 / to.w, 1 / to.h] } : {}), S: [W, H] } as Uniforms<Tex | WebGLTexture>)) {
      const s = pr.u[k]
      if (!s) continue
      const [l, t] = s
      if (t === 'float') gl.uniform1f(l, v as number)
      else if (t === 'vec2') gl.uniform2fv(l, v as number[])
      else if (t === 'vec3') gl.uniform3fv(l, v as number[])
      else if (t === 'vec4') gl.uniform4fv(l, v as number[])
      else if (t === 'mat3') gl.uniformMatrix3fv(l, false, v as number[])
      else {
        gl.activeTexture(gl.TEXTURE0 + unit)
        gl.bindTexture(gl.TEXTURE_2D, (v as Tex).t ?? (v as WebGLTexture))
        gl.uniform1i(l, unit++)
      }
    }
  }
  private tri(): void {
    const gl = this.gl
    gl.bindBuffer(gl.ARRAY_BUFFER, this.quad)
    gl.disableVertexAttribArray(1)
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0)
    gl.drawArrays(gl.TRIANGLES, 0, 3)
  }

  draw(s: Scene, owed: number): boolean {
    const dt = Math.min(owed, 1 / 24)
    const gl = this.gl
    const f = this.fb
    if (!f || !this.p || gl.isContextLost()) return false
    const smoky = isSmoky(s)
    if (smoky)
      for (const [k, to, u] of flow(s, f, dt)) {
        this.pass(this.P[k], to, u)
        this.tri()
      }
    gl.bindFramebuffer(gl.FRAMEBUFFER, null)
    gl.viewport(0, 0, this.canvas.width, this.canvas.height)
    gl.clearColor(0, 0, 0, 0)
    gl.clear(gl.COLOR_BUFFER_BIT)
    const cut = (x: number, y: number, w: number, h: number) => {
      gl.enable(gl.SCISSOR_TEST)
      gl.scissor(Math.max(0, Math.floor(x * s.R)), Math.max(0, Math.floor((s.H - y - h) * s.R)), Math.ceil(w * s.R), Math.ceil(h * s.R))
    }
    const [x0, y0, x1, y1] = s.B
    const m = reach(s)
    cut(x0 - m, y1 - s.T - m, x1 - x0 + 2 * m, y0 - y1 + 2 * s.T + 2 * m)
    this.pass(this.P.ink, null, inkUniforms(s), true)
    this.tri()
    gl.disable(gl.SCISSOR_TEST)
    if (smoky) {
      this.pass(this.P.smoke, null, { Q: f.dye[0], e: [1 / f.dye[0].w, 1 / f.dye[0].h], D: smokeDusk(s) }, true)
      this.tri()
    }
    if (s.dots.length) {
      const a = sparks(s)
      this.pass(this.P.spark, null, { R: s.R }, true)
      gl.bindBuffer(gl.ARRAY_BUFFER, this.dots)
      gl.bufferData(gl.ARRAY_BUFFER, a, gl.DYNAMIC_DRAW)
      gl.enableVertexAttribArray(1)
      gl.vertexAttribPointer(0, 4, gl.FLOAT, false, 32, 0)
      gl.vertexAttribPointer(1, 4, gl.FLOAT, false, 32, 16)
      gl.drawArrays(gl.POINTS, 0, a.length / 8)
    }
    if (sealed(s)) {
      const w = s.M[2]
      cut(s.M[0] - w * 2.4, s.M[1] - w * 4.2, w * 4.6, w * 7.2)
      this.pass(this.P.seal, null, { ...sealUniforms(s), Q: this.faceTex }, true)
      this.tri()
      gl.disable(gl.SCISSOR_TEST)
    }
    return true
  }
}

/** The best graphics context there is. `why` gets a word for each thing that was not. */
export function glPainter(why: string[], gone: () => void, redraw: () => void): Painter {
  for (const kind of ['webgl2', 'webgl'] as const)
    try {
      const p = new GlPainter(kind, gone, redraw)
      if (p.packed) why.push('no-float')
      return p
    } catch (e) {
      why.push(e instanceof InkOff ? e.message : 'failed')
    }
  throw new InkOff(why.at(-1))
}
