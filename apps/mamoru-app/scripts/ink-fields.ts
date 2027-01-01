// otto/mamoru#656: the ink's formulas are written once, as shaders (src/web/lib/sumi-ink.ts). Where a browser has no WebGL the
// same formulas run on the processor: this script compiles them to src/web/lib/sumi-fields.ts (WebAssembly, four pixels at a
// time) and sumi-fields-js.ts (plain JS, for a browser that has no WebAssembly either). Both read and write one memory.
//   bun apps/mamoru-app/scripts/ink-fields.ts            writes both files
// test/web/ink-fields.test.ts fails when a shader changed and they were not written again.
//
// It reads the part of GLSL the shaders use (floats, vectors, a mat2, loops with a fixed count, if) and keeps every value as a
// node of a graph, component by component. Equal nodes are one, so nothing is computed twice; a node is computed as seldom
// as what it depends on allows: once a frame, once a row, or once for good (`baked`: what of a pixel of the stroke never
// changes while the stroke stays where it is).
import { join } from 'node:path'
import { PASSES, SPARK } from '../src/web/lib/sumi-ink.ts'

type Type = 'float' | 'int' | 'bool' | 'vec2' | 'vec3' | 'vec4' | 'mat2' | 'mat3' | 'sampler2D' | 'void'
/** `v`: a constant, and only that: whatever has one is folded. `at`: which cell beside this one, or which number of a pair. */
type Node = { id: number; op: string; a: Node[]; v?: number; at?: number; name?: string; run?: Run }
/** A block that is not run for every pixel. A loop, with what it carries from turn to turn (`vars`, first the one that says who goes on): `a` is their first values and then their next ones. Or, with no `vars`, a block for some: `a` is the condition and then what comes out. */
type Run = { vars: Node[]; turns: number }
type Value = { t: Type; c: Node[]; s?: string }
type Tok = { k: 'num' | 'id' | 'op'; s: string }
type Fn = { type: Type; name: string; args: { t: Type; name: string }[]; body: Tok[] }

const part = (k: string): number => 'xyzwrgba'.indexOf(k) % 4
const SIZE: Record<string, number> = { float: 1, int: 1, bool: 1, vec2: 2, vec3: 3, vec4: 4, mat2: 4, mat3: 9 }
const TYPES = new Set(['float', 'int', 'bool', 'vec2', 'vec3', 'vec4', 'mat2', 'mat3', 'sampler2D', 'void'])

function lex(src: string): Tok[] {
  const out: Tok[] = []
  const re = /\s+|\/\/[^\n]*|((?:\d+\.\d*|\.\d+|\d+)(?:e[+-]?\d+)?)|([A-Za-z_]\w*)|(\+\+|<=|>=|==|&&|\|\||[+\-*/]=|[-+*/=<>?:;,.(){}[\]!])/gy
  while (re.lastIndex < src.length) {
    const at = re.lastIndex
    const m = re.exec(src)
    if (!m) throw new Error(`cannot read the shader at: ${src.slice(at, at + 40)}`)
    if (m[1]) out.push({ k: 'num', s: m[1] })
    else if (m[2]) out.push({ k: 'id', s: m[2] })
    else if (m[3]) out.push({ k: 'op', s: m[3] })
  }
  return out
}

class Graph {
  private readonly known = new Map<string, Node>()
  /** Single precision, as a graphics card works it out: the hash behind the noise depends on it. */
  single = false
  private n = 0
  make(op: string, a: Node[] = [], x: { v?: number; at?: number; name?: string } = {}): Node {
    const key = `${op}|${a.map((n) => n.id).join()}|${Object.is(x.v, -0) ? '-0' : (x.v ?? '')}|${x.at ?? ''}|${x.name ?? ''}`
    const had = this.known.get(key)
    if (had) return had
    const node: Node = { id: this.n++, op, a, ...x }
    this.known.set(key, node)
    return node
  }
  num = (v: number): Node => this.make('num', [], { v: v === 0 ? 0 : v })
  input = (name: string): Node => this.make('in', [], { name })
  bin(op: string, a: Node, b: Node): Node {
    if (this.single) [a, b] = [a, b].map((n) => (n.v === undefined ? n : this.num(Math.fround(n.v)))) as [Node, Node]
    const [x, y] = [a.v, b.v]
    if (x !== undefined && y !== undefined) return op === '<' || op === '>' ? this.bool(op === '<' ? x < y : x > y) : this.num({ '+': x + y, '-': x - y, '*': x * y, '/': x / y }[op]!)
    if (op === '+' && x === 0) return b
    if ((op === '+' || op === '-') && y === 0) return a
    if (op === '-' && x === 0) return this.make('neg', [b])
    if (op === '*' && (x === 0 || y === 0)) return this.num(0)
    if (op === '/' && x === 0) return this.num(0)
    if ((op === '*' || op === '/') && y === 1) return a
    if (op === '*' && x === 1) return b
    return this.make(this.single && op !== '<' && op !== '>' ? `${op}f` : op, op === '*' || op === '+' ? (a.id <= b.id ? [a, b] : [b, a]) : [a, b])
  }
  un(op: string, a: Node): Node {
    if (a.v !== undefined) {
      const v = a.v
      const f: Record<string, () => number> = { neg: () => -v, abs: () => Math.abs(v), floor: () => Math.floor(v), exp: () => Math.exp(v), log: () => Math.log(v), sqrt: () => Math.sqrt(v), sin: () => Math.sin(v), cos: () => Math.cos(v), sat: () => Math.min(1, Math.max(0, v)) }
      return this.num(f[op]!())
    }
    return this.make(op, [a])
  }
  /** Yes and no: not numbers, since four pixels' worth of them is a mask. */
  bool = (x: boolean): Node => this.make(x ? 'true' : 'false')
  both = (a: Node, b: Node): Node => (a.op === 'false' || b.op === 'true' ? a : b.op === 'false' || a.op === 'true' ? b : this.make('and', [a, b]))
  either = (a: Node, b: Node): Node => (a.op === 'true' || b.op === 'false' ? a : b.op === 'true' || a.op === 'false' ? b : this.make('or', [a, b]))
  not = (a: Node): Node => (a.op === 'true' || a.op === 'false' ? this.bool(a.op === 'false') : this.make('not', [a]))
  /** What a block leaves, one node each. */
  block(run: Run, a: Node[], outs: number): Node[] {
    const node: Node = { id: this.n++, op: 'run', a, run }
    return Array.from({ length: outs }, (_, k) => this.make('of', [node], { at: k }))
  }
  fresh = (): Node => this.make('in', [], { name: `$${this.n}` })
  sel(c: Node, a: Node, b: Node): Node {
    if (c.v !== undefined) return c.v ? a : b
    if (c.op === 'true' || c.op === 'false') return c.op === 'true' ? a : b
    return a === b ? a : this.make('sel', [c, a, b])
  }
  min = (a: Node, b: Node): Node => (a.v !== undefined && b.v !== undefined ? this.num(Math.min(a.v, b.v)) : this.make('min', [a, b]))
  max = (a: Node, b: Node): Node => (a.v !== undefined && b.v !== undefined ? this.num(Math.max(a.v, b.v)) : this.make('max', [a, b]))
}

/** The variable of a loop that says whether a pixel goes on. */
const ON = '$on'

/** One shader, read. `fixed`: uniforms known to be this number in the variant written; `aligned`: textures on the target's own grid. */
class Reader {
  readonly fns = new Map<string, Fn>()
  readonly uniforms = new Map<string, Type>()
  /** Functions kept as functions of the output, because many places call them. */
  readonly kept = new Map<string, { args: string[]; out: Node; f32: boolean }>()
  private t: Tok[] = []
  private i = 0
  private vars: Map<string, Value> = new Map()
  /** Uniforms and constants, which every function sees. */
  private globals: [string, Value][] = []
  private readonly consts: Tok[] = []
  /** Which pixels want the block being read. */
  private path: Node
  private ret: Value | null = null
  constructor(
    src: string,
    private readonly fixed: Record<string, number>,
    private readonly aligned: readonly string[],
    private readonly inline: ReadonlySet<string>,
    private g = new Graph(),
    /** An `if` with a block is skipped where no pixel of the four wants it. */
    private readonly blocks = false,
  ) {
    this.path = this.g.bool(true)
    this.t = lex(src)
    while (this.i < this.t.length) this.top()
  }
  private get s(): string {
    return this.t[this.i]?.s ?? ''
  }
  private take(s?: string): string {
    const x = this.t[this.i++]
    if (!x || (s !== undefined && x.s !== s)) throw new Error(`expected ${s}, read ${x?.s} near ${this.t.slice(Math.max(0, this.i - 6), this.i + 6).map((q) => q.s).join(' ')}`)
    return x.s
  }
  private ok(s: string): boolean {
    if (this.s !== s) return false
    this.i++
    return true
  }
  private top(): void {
    if (this.ok('uniform')) {
      const t = this.take() as Type
      do this.uniforms.set(this.take(), t)
      while (this.ok(','))
      return void this.take(';')
    }
    if (this.ok('const')) {
      do this.consts.push(this.t[this.i]!)
      while (this.take() !== ';')
      return
    }
    const type = this.take() as Type
    const name = this.take()
    this.take('(')
    const args: Fn['args'] = []
    while (!this.ok(')')) {
      args.push({ t: this.take() as Type, name: this.take() })
      this.ok(',')
    }
    const from = this.i
    let depth = 0
    do {
      const x = this.take()
      depth += x === '{' ? 1 : x === '}' ? -1 : 0
    } while (depth)
    this.fns.set(name, { type, name, args, body: this.t.slice(from, this.i) })
  }

  /** What `main` writes to `o`, component by component. */
  main(): Node[] {
    const vars = new Map<string, Value>()
    for (const [n, t] of this.uniforms) vars.set(n, t === 'sampler2D' ? { t, c: [], s: n } : { t, c: this.parts(n, t).map((p) => (p in this.fixed ? this.g.num(this.fixed[p]!) : this.g.input(p))) })
    vars.set('v', { t: 'vec2', c: [this.g.input('v_x'), this.g.input('v_y')] })
    vars.set('S', { t: 'vec2', c: [this.g.input('S_x'), this.g.input('S_y')] })
    for (const s of ['SV', 'SD']) vars.set(s, { t: 'float', c: [this.g.num(1)] })
    vars.set('span', { t: 'float', c: [this.g.num(1)] })
    vars.set('o', { t: 'vec4', c: [0, 0, 0, 0].map(this.g.num) })
    if (this.consts.length) this.run([{ k: 'op', s: '{' }, ...this.consts, { k: 'op', s: '}' }], vars)
    this.globals = [...vars]
    this.run(this.fns.get('main')!.body, vars)
    return vars.get('o')!.c
  }
  parts = (n: string, t: Type): string[] => (SIZE[t] === 1 ? [n] : t === 'mat3' ? Array.from({ length: 9 }, (_, k) => `${n}_${k}`) : ['x', 'y', 'z', 'w'].slice(0, SIZE[t]).map((k) => `${n}_${k}`))
  private run(body: Tok[], vars: Map<string, Value>): Value | null {
    const keep = { t: this.t, i: this.i, vars: this.vars, ret: this.ret }
    this.t = body
    this.i = 0
    this.vars = vars
    this.ret = null
    this.statement()
    const ret = this.ret
    Object.assign(this, keep)
    return ret
  }
  private set(name: string, v: Value): void {
    // In a loop that stops early, a pixel that is done keeps what it has.
    const on = name === ON ? undefined : this.vars.get(ON)
    const old = this.vars.get(name)
    this.vars.set(name, on && old ? { t: v.t, c: v.c.map((x, i) => this.g.sel(on.c[0]!, x, old.c[i]!)) } : v)
  }
  private statement(): void {
    if (this.ok('{')) {
      while (!this.ok('}')) this.statement()
      return
    }
    if (this.ok('if')) {
      this.take('(')
      const c = this.expr()
      this.take(')')
      const before = new Map(this.vars)
      const apart = this.blocks && this.s === '{' && !this.t.slice(this.i, this.end()).some((x) => x.s === 'break')
      const path = this.path
      this.path = this.g.both(path, c.c[0]!)
      this.statement()
      this.path = path
      const then = new Map(this.vars)
      this.vars.clear()
      const news: Node[] = []
      for (const [k, was] of before) {
        const now = then.get(k)!
        this.vars.set(k, was)
        if (now !== was) for (const [i, x] of now.c.entries()) if (x !== was.c[i]) news.push(x)
      }
      // Nothing to skip in what is a number already.
      const outs = apart ? this.g.block({ vars: [], turns: 1 }, [c.c[0]!, ...news], news.length) : news
      let k = 0
      for (const [name, was] of before) {
        const now = then.get(name)!
        if (now !== was) this.vars.set(name, { t: was.t, c: was.c.map((x, i) => (now.c[i] === x ? x : this.g.sel(c.c[0]!, outs[k++]!, x))) })
      }
      if (this.s === 'else') throw new Error('else is not read')
      return
    }
    if (this.ok('for')) {
      this.take('(')
      this.take('int')
      const k = this.take()
      this.take('=')
      const from = Number(this.take())
      this.take(';')
      this.take(k)
      this.take('<')
      const to = Number(this.take())
      this.take(';')
      this.take(k)
      this.take('++')
      this.take(')')
      const at = this.i
      if (this.t.slice(at, this.end()).some((x) => x.s === 'break')) return this.loop(to - from)
      for (let n = from; n < to; n++) {
        this.i = at
        this.set(k, { t: 'int', c: [this.g.num(n)] })
        this.statement()
      }
      return
    }
    if (this.ok('break')) {
      this.set(ON, { t: 'bool', c: [this.g.bool(false)] })
      return void this.take(';')
    }
    if (this.ok('return')) {
      this.ret = this.expr()
      return void this.take(';')
    }
    if (TYPES.has(this.s)) {
      const t = this.take() as Type
      do {
        const name = this.take()
        this.set(name, this.ok('=') ? this.cast(this.expr(), t) : { t, c: Array.from({ length: SIZE[t]! }, () => this.g.num(0)) })
      } while (this.ok(','))
      return void this.take(';')
    }
    const name = this.take()
    const old = this.vars.get(name)
    if (!old) throw new Error(`unknown name ${name}`)
    const sw = this.ok('.') ? [...this.take()].map((k) => part(k)) : null
    const op = this.take()
    const target: Value = sw ? { t: (['', 'float', 'vec2', 'vec3', 'vec4'] as const)[sw.length] as Type, c: sw.map((k) => old.c[k]!) } : old
    let v = this.expr()
    if (op !== '=') v = this.arith(op[0]!, target, v)
    v = this.cast(v, target.t)
    if (sw) {
      const c = old.c.slice()
      sw.forEach((k, i) => (c[k] = v.c[i]!))
      this.set(name, { t: old.t, c })
    } else this.set(name, v)
    this.take(';')
  }
  /** Where the statement that starts here ends. */
  private end(): number {
    let depth = 0
    for (let i = this.i; ; i++) {
      const x = this.t[i]!.s
      depth += x === '{' ? 1 : x === '}' ? -1 : 0
      if (!depth && (x === '}' || x === ';')) return i + 1
    }
  }
  /** A loop that may stop early: its block is read with its variables unknown, once to see which it changes and once for good. */
  private loop(turns: number): void {
    const at = this.i
    const before = new Map(this.vars)
    const read = (names: string[]): { vars: Value[]; next: Value[] } => {
      this.i = at
      this.vars.clear()
      for (const [k, v] of before) this.vars.set(k, v)
      const vars = names.map((k): Value => ({ t: k === ON ? 'bool' : before.get(k)!.t, c: (before.get(k)?.c ?? [null]).map(() => this.g.fresh()) }))
      names.forEach((k, i) => this.vars.set(k, vars[i]!))
      this.statement()
      return { vars, next: names.map((k) => this.vars.get(k)!) }
    }
    read([ON])
    const names = [ON, ...[...before].filter(([k, v]) => this.vars.get(k) !== v).map(([k]) => k)]
    const { vars, next } = read(names)
    const first = names.map((k) => before.get(k) ?? { t: 'bool' as Type, c: [this.path] })
    const flat = (v: Value[]) => v.flatMap((x) => x.c)
    const outs = this.g.block({ vars: flat(vars), turns }, [...flat(first), ...flat(next)], flat(vars).length)
    this.vars.clear()
    for (const [k, v] of before) this.vars.set(k, v)
    let k = 1
    names.slice(1).forEach((name, i) => this.vars.set(name, { t: first[i + 1]!.t, c: first[i + 1]!.c.map(() => outs[k++]!) }))
  }
  private cast(v: Value, t: Type): Value {
    if (SIZE[v.t] !== SIZE[t]) throw new Error(`a ${v.t} where a ${t} goes`)
    return { t, c: v.c }
  }

  private expr(): Value {
    const c = this.some()
    if (!this.ok('?')) return c
    const a = this.expr()
    this.take(':')
    const b = this.expr()
    return { t: a.t, c: a.c.map((x, i) => this.g.sel(c.c[0]!, x, b.c[i]!)) }
  }
  private some(): Value {
    let a = this.all()
    while (this.ok('||')) a = { t: 'bool', c: [this.g.either(a.c[0]!, this.all().c[0]!)] }
    return a
  }
  private all(): Value {
    let a = this.compare()
    while (this.ok('&&')) a = { t: 'bool', c: [this.g.both(a.c[0]!, this.compare().c[0]!)] }
    return a
  }
  private compare(): Value {
    const a = this.sum()
    if (this.s !== '<' && this.s !== '>') return a
    const op = this.take()
    return { t: 'bool', c: [this.g.bin(op, a.c[0]!, this.sum().c[0]!)] }
  }
  private sum(): Value {
    let a = this.product()
    while (this.s === '+' || this.s === '-') a = this.arith(this.take(), a, this.product())
    return a
  }
  private product(): Value {
    let a = this.unary()
    while (this.s === '*' || this.s === '/') a = this.arith(this.take(), a, this.unary())
    return a
  }
  private unary(): Value {
    if (this.ok('-')) {
      const a = this.unary()
      return { t: a.t, c: a.c.map((x) => this.g.un('neg', x)) }
    }
    if (this.ok('!')) return { t: 'bool', c: [this.g.not(this.unary().c[0]!)] }
    return this.postfix()
  }
  private arith(op: string, a: Value, b: Value): Value {
    const g = this.g
    if (a.t === 'mat2') {
      const [m, v] = [a.c, b.c]
      if (op !== '*' || b.t !== 'vec2') throw new Error('mat2 is only multiplied by a vec2')
      return { t: 'vec2', c: [0, 1].map((r) => g.bin('+', g.bin('*', m[r]!, v[0]!), g.bin('*', m[r + 2]!, v[1]!))) }
    }
    if (a.t === 'mat3' || b.t === 'mat3') {
      const [m, v] = a.t === 'mat3' ? [a.c, b.c] : [b.c, a.c]
      const at = (r: number, c: number) => (a.t === 'mat3' ? m[c * 3 + r]! : m[r * 3 + c]!)
      if (op !== '*' || v.length !== 3) throw new Error('mat3 is only multiplied by a vec3')
      return { t: 'vec3', c: [0, 1, 2].map((r) => [0, 1, 2].map((c) => g.bin('*', at(r, c), v[c]!)).reduce((x, y) => g.bin('+', x, y))) }
    }
    const n = Math.max(a.c.length, b.c.length)
    const at = (v: Value, i: number) => v.c[v.c.length === 1 ? 0 : i]!
    return { t: a.c.length >= b.c.length ? a.t : b.t, c: Array.from({ length: n }, (_, i) => g.bin(op, at(a, i), at(b, i))) }
  }
  private postfix(): Value {
    let v = this.primary()
    for (;;) {
      if (this.ok('.')) {
        const k = [...this.take()].map((q) => v.c[part(q)]!)
        v = { t: (['', 'float', 'vec2', 'vec3', 'vec4'] as const)[k.length] as Type, c: k }
      } else if (this.ok('[')) {
        const at = this.expr().c[0]!.v
        this.take(']')
        if (at === undefined) throw new Error('an index that is not known when compiling')
        v = { t: 'float', c: [v.c[at]!] }
      } else return v
    }
  }
  private primary(): Value {
    const x = this.t[this.i++]!
    if (x.k === 'num') return { t: /[.e]/.test(x.s) ? 'float' : 'int', c: [this.g.num(Number(x.s))] }
    if (x.s === '(') {
      const v = this.expr()
      this.take(')')
      return v
    }
    if (x.s === 'true' || x.s === 'false') return { t: 'bool', c: [this.g.bool(x.s === 'true')] }
    if (this.s !== '(') {
      const v = this.vars.get(x.s)
      if (!v) throw new Error(`unknown name ${x.s}`)
      return v
    }
    this.take('(')
    const args: Value[] = []
    while (!this.ok(')')) {
      args.push(this.expr())
      this.ok(',')
    }
    return this.call(x.s, args)
  }
  private call(f: string, args: Value[]): Value {
    const g = this.g
    const all = args.flatMap((a) => a.c)
    const wide = args.reduce((a, b) => (b.c.length > a.c.length ? b : a), args[0]!)
    const each = (fn: (...n: Node[]) => Node): Value => ({ t: wide.t === 'int' ? 'float' : wide.t, c: wide.c.map((_, i) => fn(...args.map((a) => a.c[a.c.length === 1 ? 0 : i]!))) })
    const one = (n: Node): Value => ({ t: 'float', c: [n] })
    const dot = (a: Value, b: Value) => a.c.map((x, i) => g.bin('*', x, b.c[i]!)).reduce((x, y) => g.bin('+', x, y))
    const sat = (x: Node) => g.un('sat', x)
    const lerp = (a: Node, b: Node, t: Node) => g.bin('+', a, g.bin('*', g.bin('-', b, a), t))
    switch (f) {
      case 'vec2':
      case 'vec3':
      case 'vec4':
      case 'mat2': {
        const n = SIZE[f]!
        return { t: f, c: all.length === 1 ? Array.from({ length: n }, () => all[0]!) : all.slice(0, n) }
      }
      case 'float':
        return one(all[0]!)
      case 'int':
        return { t: 'int', c: [g.un('floor', all[0]!)] }
      case 'abs':
      case 'floor':
      case 'exp':
      case 'sqrt':
      case 'sin':
      case 'cos':
        return each((x) => g.un(f, x))
      case 'fract':
        return each((x) => g.bin('-', x, g.un('floor', x)))
      case 'min':
        return each(g.min)
      case 'max':
        return each(g.max)
      case 'clamp':
        return each((x, a, b) => (a!.v === 0 && b!.v === 1 ? sat(x!) : g.min(g.max(x!, a!), b!)))
      case 'mix':
        return each(lerp)
      case 'step':
        return each((e, x) => g.sel(g.bin('<', x!, e!), g.num(0), g.num(1)))
      case 'smoothstep':
        return each((a, b, x) => {
          const w = g.bin('-', b!, a!)
          const t = sat(w.v !== undefined ? g.bin('*', g.bin('-', x!, a!), g.num(1 / w.v)) : g.bin('/', g.bin('-', x!, a!), w))
          return g.bin('*', g.bin('*', t, t), g.bin('-', g.num(3), g.bin('*', g.num(2), t)))
        })
      case 'dot':
        return one(dot(args[0]!, args[1]!))
      case 'length':
        return one(g.un('sqrt', dot(args[0]!, args[0]!)))
      case 'normalize': {
        const l = g.un('sqrt', dot(args[0]!, args[0]!))
        return { t: args[0]!.t, c: args[0]!.c.map((x) => g.bin('/', x, l)) }
      }
      case 'pow':
        return each((x, y) => g.un('exp', g.bin('*', y!, g.un('log', g.max(x!, g.num(1e-20))))))
      case 'cross': {
        const [a, b] = [args[0]!.c, args[1]!.c]
        return { t: 'vec3', c: [0, 1, 2].map((i) => g.bin('-', g.bin('*', a[(i + 1) % 3]!, b[(i + 2) % 3]!), g.bin('*', a[(i + 2) % 3]!, b[(i + 1) % 3]!))) }
      }
      case 'reflect': {
        const d = g.bin('*', g.num(2), dot(args[1]!, args[0]!))
        return { t: args[0]!.t, c: args[0]!.c.map((x, i) => g.bin('-', x, g.bin('*', d, args[1]!.c[i]!))) }
      }
      case 'texture': {
        // The seal's face, which is only cover: one number a cell.
        const [x] = this.read(args[0]!.s!, args[1]!.c).c
        return { t: 'vec4', c: [g.num(0), g.num(0), g.num(0), x!] }
      }
      case 'rd':
        return this.read(args[0]!.s!, args[1]!.c)
      case 'wr':
        return args[0]!
    }
    const fn = this.fns.get(f)
    if (!fn) throw new Error(`unknown function ${f}`)
    if (this.inline.has(f)) {
      const was = g.single
      g.single = was || f === 'h1' || f === 'h3'
      const v = this.run(fn.body, new Map([...this.globals, ...fn.args.map((a, i) => [a.name, args[i]!] as [string, Value])]))!
      g.single = was
      return v
    }
    if (!this.kept.has(f)) {
      // In a graph of its own, so it is written the same whichever shader asked for it first.
      const outer = this.g
      this.g = new Graph()
      const parts = fn.args.flatMap((a) => this.parts(a.name, a.t))
      this.kept.set(f, { args: parts, out: this.g.num(0), f32: f === 'h1' })
      const vars = new Map<string, Value>(fn.args.map((a) => [a.name, { t: a.t, c: this.parts(a.name, a.t).map((p) => this.g.input(`${f}:${p}`)) }]))
      this.kept.get(f)!.out = this.run(fn.body, vars)!.c[0]!
      this.g = outer
    }
    return one(g.make('call', all, { name: f }))
  }
  /** A texture: on the target's own grid a neighbour is the cell beside; elsewhere, between four cells. */
  private read(tex: string, [x, y]: Node[]): Value {
    const g = this.g
    const zero = g.num(0)
    const near = (n: Node, axis: 'x' | 'y'): number | null => {
      const v = g.input(`v_${axis}`)
      const e = g.input(`e_${axis}`)
      return n === v ? 0 : n === g.bin('+', v, e) ? 1 : n === g.bin('-', v, e) ? -1 : null
    }
    const [dx, dy] = [near(x!, 'x'), near(y!, 'y')]
    if (this.aligned.includes(tex) && dx !== null && dy !== null) return { t: 'vec4', c: [g.make('cell', [], { name: `${tex}.x`, at: dx + dy * 3 }), g.make('cell', [], { name: `${tex}.y`, at: dx + dy * 3 }), zero, zero] }
    const at = g.make('sample', [x!, y!], { name: tex })
    return { t: 'vec4', c: [g.make('got', [at], { at: 0 }), g.make('got', [at], { at: 1 }), zero, zero] }
  }
}

// ---- writing it ------------------------------------------------------------------------------------------------------

/** How a value is written: as JS text, or as WebAssembly bytes that leave it on the stack. */
interface Out<C> {
  num(v: number): C
  input(name: string, level: number): C
  local(id: number): C
  /** `m`: this cell, or the one beside it (dx + 3 dy), of a texture's first or second number. */
  cell(tex: string, comp: number, at: number): C
  op(op: string, a: C[]): C
  /** Statements: keep a value; read a texture between its cells into two locals. */
  keep(id: number, c: C): C
  sample(tex: string, x: C, y: C, ids: [number, number]): C
  /** A block run while `on` says so for some pixel, `turns` times at most, or once if it does at all; `next`: what its variables become. */
  run(turns: number, vars: { id: number; first: C; next: C }[], lines: C[], on: C): C
}

const EVERY = 3
/** Lays a graph out as statements, by how often each is computed: 0 once a call, 1 once a row, 3 every pixel. */
class Writer<C> {
  readonly lines: Record<number, C[]> = { 0: [], 1: [], 3: [] }
  locals = 0
  private readonly ids = new Map<Node, number>()
  private readonly uses = new Map<Node, number>()
  private readonly wants = new Map<Node, number>()
  private readonly blocks = new Map<Node, number[]>()
  constructor(
    private readonly out: Out<C>,
    private readonly outs: Node[],
    private readonly level: (n: Node) => number,
    private readonly slot?: (n: Node) => C | null,
  ) {
    const seen = new Set<Node>()
    const walk = (n: Node) => {
      if (seen.has(n)) return
      seen.add(n)
      for (const a of n.a) {
        this.uses.set(a, (this.uses.get(a) ?? 0) + 1)
        this.wants.set(a, Math.max(this.wants.get(a) ?? 0, level(n)))
        walk(a)
      }
    }
    for (const o of outs) {
      this.uses.set(o, (this.uses.get(o) ?? 0) + 1)
      this.wants.set(o, EVERY)
      walk(o)
    }
  }
  /** What a block leaves, in locals. What it shares with the rest, or works out the same every turn, goes before it. */
  private block(n: Node): void {
    const { vars, turns } = n.run!
    const roots = n.a.slice(vars.length || 1)
    const outer = new Set<Node>()
    const rest = (x: Node) => {
      if (outer.has(x)) return
      outer.add(x)
      for (const a of x === n ? n.a.slice(0, vars.length || 1) : x.a) rest(a)
    }
    this.outs.forEach(rest)
    const moves = new Map<Node, boolean>()
    const turn = (x: Node): boolean => {
      let m = moves.get(x)
      if (m === undefined) moves.set(x, (m = vars.includes(x) || x.a.map(turn).includes(true)))
      return m
    }
    const firsts = n.a.slice(0, vars.length || 1).map((x) => this.ref(x))
    const seen = new Set<Node>()
    const before = (x: Node) => {
      if (seen.has(x) || vars.includes(x)) return
      seen.add(x)
      if (outer.has(x) || (vars.length && !turn(x))) {
        if (x.op !== 'num' && x.op !== 'in' && !this.ids.has(x) && x.op !== 'run') this.hold(x, this.level(x), this.ref(x))
      } else x.a.forEach(before)
    }
    roots.forEach(before)
    const ids = (vars.length ? vars : roots).map((x) => {
      const id = this.locals++
      if (vars.length) this.ids.set(x, id)
      return id
    })
    const outside = this.lines[EVERY]!
    const lines: C[] = (this.lines[EVERY] = [])
    const next = roots.map((x) => this.ref(x))
    this.lines[EVERY] = outside
    outside.push(this.out.run(turns, ids.map((id, k) => ({ id, first: vars.length ? firsts[k]! : this.out.num(0), next: next[k]! })), lines, vars.length ? this.out.local(ids[0]!) : firsts[0]!))
    this.blocks.set(n, ids)
  }
  write(): C[] {
    return this.outs.map((o) => this.ref(o))
  }
  private hold(n: Node, level: number, c: C): C {
    const id = this.locals++
    this.ids.set(n, id)
    this.lines[level]!.push(this.out.keep(id, c))
    return this.out.local(id)
  }
  ref(n: Node): C {
    const had = this.ids.get(n)
    if (had !== undefined) return this.out.local(had)
    const kept = this.slot?.(n)
    if (kept) return (this.uses.get(n) ?? 0) > 1 ? this.hold(n, EVERY, kept) : kept
    if (n.op === 'num') return this.out.num(n.v!)
    const l = this.level(n)
    if (n.op === 'in') return this.out.input(n.name!, l)
    if (n.op === 'of') {
      if (!this.blocks.has(n.a[0]!)) this.block(n.a[0]!)
      return this.out.local(this.blocks.get(n.a[0]!)![n.at!]!)
    }
    if (n.op === 'got') {
      const at = n.a[0]!
      if (!this.ids.has(at)) {
        const [x, y] = [this.ref(at.a[0]!), this.ref(at.a[1]!)]
        const ids: [number, number] = [this.locals++, this.locals++]
        this.ids.set(at, ids[0])
        this.lines[EVERY]!.push(this.out.sample(at.name!, x, y, ids))
      }
      return this.out.local(this.ids.get(at)! + n.at!)
    }
    if (n.op === 'cell') {
      const [t, c] = n.name!.split('.')
      const v = this.out.cell(t!, c === 'y' ? 1 : 0, n.at!)
      return this.uses.get(n)! > 1 ? this.hold(n, EVERY, v) : v
    }
    const c = this.out.op(n.op, n.a.map((x) => this.ref(x)))
    return this.uses.get(n) === 1 && this.wants.get(n) === l ? c : this.hold(n, l, c)
  }
}

/** The numbers a pass is given, in the order they lie in memory. */
type Pass = { name: string; r: Reader; outs: Node[]; tex: string[]; layout: string[]; rgba: boolean }
const INLINE = new Set(['body', 'map', 'nor', 'shad', 'env', 'h3', 'n3', 'f3', 'sq', 'pick', 'smin', 'h1', 'vn', 'fbm', 'seg'])
const depth = (hit: (n: Node) => number) => {
  const memo = new Map<Node, number>()
  const of = (n: Node): number => {
    let l = memo.get(n)
    if (l === undefined) memo.set(n, (l = n.a.reduce((m, a) => Math.max(m, of(a)), hit(n))))
    return l
  }
  return of
}
const inputsOf = (outs: Node[]): string[] => {
  const seen = new Set<Node>()
  const names = new Set<string>()
  const walk = (n: Node) => {
    if (seen.has(n)) return
    seen.add(n)
    if (n.op === 'in') names.add(n.name!)
    n.a.forEach(walk)
  }
  outs.forEach(walk)
  return [...names].filter((n) => !/^([ve]_|\$)/.test(n)).sort()
}

function passes(): { grids: Pass[]; stroke: { slots: Node[]; bake: Pass; variants: Pass[]; bits: (n: Node) => number; at: Map<Node, number> }; seal: Pass } {
  const P = PASSES
  const grid = (name: string, src: string, aligned: string[], comps: number): Pass => {
    const r = new Reader(src, {}, aligned, INLINE)
    const outs = r.main().slice(0, comps)
    return { name, r, outs, tex: [...r.uniforms].filter(([, t]) => t === 'sampler2D').map(([n]) => n), layout: inputsOf(outs), rgba: comps === 4 }
  }
  const grids = [
    grid('curl', P.curl, ['V'], 1),
    grid('force', P.force, ['V', 'C'], 2),
    grid('div', P.div, ['V'], 1),
    grid('pres', P.pres, ['V', 'Q'], 1),
    grid('grad', P.grad, ['V', 'Q'], 2),
    grid('advVel', P.adv, ['V'], 2),
    grid('advDye', P.adv, [], 2),
    grid('emit', P.emit, ['Q'], 2),
    grid('smoke', P.smoke, ['Q'], 4),
    // One spark: a grid of its own pixels.
    grid('spark', 'uniform vec4 k;uniform float g;' + SPARK.dot.replaceAll('gl_PointCoord', 'v'), [], 4),
  ]
  // The stroke: what of a pixel depends only on where the stroke is gets baked once, the rest is a frame's. With no light on it
  // (most of the time) the light's terms are zero, and a variant leaves them out.
  const g = new Graph()
  const still = new Set(['B_x', 'B_y', 'B_z', 'B_w', 'T', 'N_x', 'N_y', 'S_x', 'S_y'])
  const memo = new Map<Node, number>()
  // 1: a pixel's, for good; 2: a frame's; 3: both.
  const bits = (n: Node): number => {
    let b = memo.get(n)
    if (b === undefined) memo.set(n, (b = n.a.reduce((m, a) => m | bits(a), n.op === 'in' ? (/^v_/.test(n.name!) ? 1 : still.has(n.name!) ? 0 : 2) : 0)))
    return b
  }
  const slots: Node[] = []
  const at = new Map<Node, number>()
  const variants = Object.entries({ strokeDark: { G: 0, P: 0, D: 0 }, strokeLit: {} } as Record<string, Record<string, number>>).map(([name, fixed]) => {
    const r = new Reader(P.ink, fixed, [], INLINE, g)
    const outs = r.main()
    const walk = (n: Node, seen: Set<Node>) => {
      if (seen.has(n)) return
      seen.add(n)
      if (bits(n) !== 1) return n.a.forEach((a) => walk(a, seen))
      if (!at.has(n)) at.set(n, slots.push(n) - 1)
    }
    const seen = new Set<Node>()
    outs.forEach((o) => walk(o, seen))
    const inner = [...seen].filter((n) => n.op === 'in' && bits(n) !== 1).map((n) => n.name!)
    return { name, r, outs, tex: [], layout: inner.sort(), rgba: true }
  })
  const r = new Reader(P.seal, {}, [], INLINE, new Graph(), true)
  const outs = r.main()
  const seal: Pass = { name: 'seal', r, outs, tex: ['Q'], layout: inputsOf(outs), rgba: true }
  return { grids, seal, stroke: { slots, at, bits, variants, bake: { name: 'strokeBake', r: new Reader(P.ink, {}, [], INLINE, g), outs: slots, tex: [], layout: inputsOf(slots), rgba: false } } }
}

// ---- as JS

const js: Out<string> = {
  num: (v) => {
    // A single precision number whole: cut short it is another one, and the hash another hash.
    const s = String(Math.fround(v) === v ? v : Number(v.toPrecision(9)))
    return v < 0 ? `(${s})` : s
  },
  input: (name) => name,
  local: (id) => `k${id}`,
  run: (turns, vars, lines, on) => [...vars.map((x) => `let k${x.id} = ${x.first}`), turns > 1 ? `for (let turn = 0; turn < ${turns} && ${on}; turn++) {` : `if (${on}) {`, pad(lines, 2), pad(vars.map((x) => `const n${x.id} = ${x.next}`), 2), pad(vars.map((x) => `k${x.id} = n${x.id}`), 2), '}'].join('\n'),
  cell: (tex, comp, at) => `m[${tex} + i${comp ? ' + z' : ''}${{ 0: '', 1: ' + 1', [-1]: ' - 1', 3: ' + s', [-3]: ' - s' }[at]}]`,
  op: (op, a) => {
    if (/^[-+*/]f$/.test(op)) return `f(${a[0]} ${op[0]} ${a[1]})`
    if (/^[-+*/<>]$/.test(op)) return `(${a[0]} ${op} ${a[1]})`
    if (op === 'true' || op === 'false') return op
    if (op === 'and' || op === 'or') return `(${a[0]} ${op === 'and' ? '&&' : '||'} ${a[1]})`
    if (op === 'not') return `(!${a[0]})`
    if (op === 'neg') return `(-${a[0]})`
    if (op === 'sel') return `(${a[0]} ? ${a[1]} : ${a[2]})`
    if (op === 'sat') return `Math.min(1, Math.max(0, ${a[0]}))`
    return `Math.${op}(${a.join(', ')})`
  },
  keep: (id, c) => `const k${id} = ${c}`,
  sample: (tex, x, y, [a, b]) => `between(m, ${tex}, W${tex}, H${tex}, ${x}, ${y})\nconst k${a} = got[0]\nconst k${b} = got[1]`,
}
const pad = (ls: string[], n: number) => ls.flatMap((l) => l.split('\n')).map((l) => ' '.repeat(n) + l).join('\n')
const take = (p: Pass) => p.layout.map((n, i) => `const ${n} = m[u${i ? ` + ${i}` : ''}]`)
const RGBA = (refs: string[]) => refs.map((x, k) => `m[q + ${k * 4}] = ${x}`)

export function fieldsJs(): string {
  const { grids, stroke, seal } = passes()
  const text = grids.map((p) => {
    const lv = depth((n) => (n.op === 'cell' || n.op === 'got' || n.name === 'v_x' ? EVERY : n.name === 'v_y' ? 1 : 0))
    const w = new Writer(js, p.outs, lv)
    const refs = w.write()
    const sizes = p.tex.flatMap((t) => [`W${t}: number`, `H${t}: number`])
    const body = p.rgba ? ['const q = o + (n >> 2) * 16 + (n & 3)', ...RGBA(refs)] : refs.map((x, k) => `m[o + i${k ? ' + z' : ''}] = ${x}`)
    return `export function ${p.name}(m: Float32Array, o: number, w: number, h: number, u: number, y0: number, y1: number${p.tex.length ? ', ' : ''}${[...p.tex.map((t) => `${t}: number`), ...sizes].join(', ')}): void {
  const s = w + 8
  const z = s * (h + 2)
  const e_x = 1 / w
  const e_y = 1 / h
${pad([...take(p), ...w.lines[0]!], 2)}
  for (let y = y0, n = y0 * w; y < y1; y++) {
    const v_y = (y + 0.5) * e_y
${pad(w.lines[1]!, 4)}
    for (let x = 0, i = (y + 1) * s + 4; x < w; x++, i++, n++) {
      const v_x = (x + 0.5) * e_x
${pad([...w.lines[3]!, ...body], 6)}
    }
  }
}`
  })
  const lv = depth((n) => (/^v_/.test(n.name ?? '') ? EVERY : 0))
  const baker = new Writer(js, stroke.slots, lv)
  const kept = baker.write()
  text.push(`export function strokeBake(m: Float32Array, b: number, at: number, n: number, u: number): void {
${pad([...take(stroke.bake), ...baker.lines[0]!], 2)}
  for (let i = 0; i < n; i++) {
    const j = b + (i >> 2) * ${stroke.slots.length * 4} + (i & 3)
    const v_x = m[at + (i >> 2) * 8 + (i & 3)]
    const v_y = m[at + (i >> 2) * 8 + 4 + (i & 3)]
${pad([...baker.lines[3]!, ...kept.map((x, k) => `m[j + ${k * 4}] = ${x}`)], 4)}
  }
}`)
  for (const p of stroke.variants) {
    const w = new Writer<string>(js, p.outs, (n) => (stroke.bits(n) === 3 || stroke.bits(n) === 1 ? EVERY : 0), (n) => (stroke.at.has(n) && stroke.bits(n) === 1 ? `m[j + ${stroke.at.get(n)! * 4}]` : null))
    const refs = w.write()
    text.push(`export function ${p.name}(m: Float32Array, o: number, b: number, n: number, u: number): void {
${pad([...take(p), ...w.lines[0]!], 2)}
  for (let i = 0; i < n; i++) {
    const j = b + (i >> 2) * ${stroke.slots.length * 4} + (i & 3)
    const q = o + (i >> 2) * 16 + (i & 3)
${pad([...w.lines[3]!, ...RGBA(refs)], 4)}
  }
}`)
  }
  {
    const w = new Writer(js, seal.outs, depth((n) => (/^[v$]/.test(n.name ?? '') || n.op === 'got' ? EVERY : 0)))
    const refs = w.write()
    text.push(`export function seal(m: Float32Array, o: number, b: number, n: number, u: number, Q: number, WQ: number, HQ: number): void {
${pad([...take(seal), ...w.lines[0]!], 2)}
  for (let i = 0; i < n; i++) {
    const v_x = m[b + (i >> 2) * 8 + (i & 3)]
    const v_y = m[b + (i >> 2) * 8 + (i & 3) + 4]
    const q = o + (i >> 2) * 16 + (i & 3)
${pad([...w.lines[3]!, ...RGBA(refs)], 4)}
  }
}`)
  }
  text.push(`export function pack(m: Float32Array, o: number, from: number, n: number, light: number): void {
  const d = new Uint32Array(m.buffer)
  const u8 = (x: number) => Math.min(1, Math.max(0, x)) * 255 + 0.5
  for (let i = 0; i < n; i += 4)
    for (let k = i; k < i + 4; k++) {
      const q = from + i * 4 + (k & 3)
      m4[k & 3] = m[q]
      m4[4 + (k & 3)] = m[q + 4]
      m4[8 + (k & 3)] = m[q + 8]
      m4[12 + (k & 3)] = m[q + 12]
      if ((k & 3) < 3) continue
      for (let j = 0; j < 4; j++) {
        const [r, g, b, a] = [m4[j], m4[4 + j], m4[8 + j], m4[12 + j]]
        const e = 1 / Math.max(a, ${LEAST})
        if (light) {
          const top = Math.max(r - a, g - a, b - a, 0)
          const t = 1 / Math.max(top, ${LEAST})
          d[light + i + j] = u8((r - a) * t) | (u8((g - a) * t) << 8) | (u8((b - a) * t) << 16) | (u8(top) << 24)
        }
        d[o + i + j] = u8(r * e) | (u8(g * e) << 8) | (u8(b * e) << 16) | (u8(a) << 24)
      }
    }
}`)
  return `// @ts-nocheck
${NOTE}
const f = Math.fround
const got = new Float64Array(2)
const m4 = new Float32Array(16)
/** A grid between its cells, as a texture with linear filtering gives it. */
function between(m: Float32Array, F: number, w: number, h: number, vx: number, vy: number): void {
  const x = Math.min(w - 1, Math.max(0, vx * w - 0.5))
  const y = Math.min(h - 1, Math.max(0, vy * h - 0.5))
  const i = x | 0
  const j = y | 0
  const a = x - i
  const b = y - j
  const s = w + 8
  const p = F + (j + 1) * s + i + 4
  const z = s * (h + 2)
  const k0 = (1 - a) * (1 - b)
  const k1 = a * (1 - b)
  const k2 = (1 - a) * b
  const k3 = a * b
  got[0] = m[p] * k0 + m[p + 1] * k1 + m[p + s] * k2 + m[p + s + 1] * k3
  got[1] = m[p + z] * k0 + m[p + z + 1] * k1 + m[p + z + s] * k2 + m[p + z + s + 1] * k3
}
${text.join('\n')}
`.replace(/\n\s*\n/g, '\n')
}

// ---- as WebAssembly

const leb = (n: number): number[] => {
  const out: number[] = []
  do {
    const b = n & 127
    n >>>= 7
    out.push(n ? b | 128 : b)
  } while (n)
  return out
}
const sleb = (n: number): number[] => {
  const out: number[] = []
  for (;;) {
    const b = n & 127
    n >>= 7
    if ((n === 0 && !(b & 64)) || (n === -1 && b & 64)) return [...out, b]
    out.push(b | 128)
  }
}
const f32 = (v: number) => [...new Uint8Array(new Float32Array([v]).buffer)]
const vec = (items: number[][]) => [...leb(items.length), ...items.flat()]
const section = (id: number, body: number[]) => [id, ...leb(body.length), ...body]
const [I32, V128] = [0x7f, 0x7b]
const v = (op: number) => [0xfd, ...leb(op)]
const get = (i: number) => [0x20, ...leb(i)]
const set = (i: number) => [0x21, ...leb(i)]
const i32 = (n: number) => [0x41, ...sleb(n)]
const splat = (x: number) => [0x43, ...f32(x), ...v(0x13)]
const [ADD, SUB, MUL, SHL] = [0x6a, 0x6b, 0x6c, 0x74]
const OPS: Record<string, number> = { '+': 0xe4, '-': 0xe5, '*': 0xe6, '/': 0xe7, '<': 0x43, '>': 0x44, min: 0xea, max: 0xeb, abs: 0xe0, neg: 0xe1, sqrt: 0xe3, floor: 0x68 }
const load = (offset: number) => [...v(0x00), 2, ...leb(offset)]
const store = (offset: number) => [...v(0x0b), 2, ...leb(offset)]

/** Less cover than this has no colour of its own. */
const LEAST = 0.001

/** One function of the module: `args` are whole numbers, `code` gets a way to ask for locals. */
class Func {
  private i32s = 0
  private v128s = 0
  readonly code: number[] = []
  constructor(readonly name: string, readonly args: string[]) {}
  /** Whole numbers first, then the vectors: their indices are settled at the end. */
  int = (): number => this.args.length + this.i32s++
  lane = (): number => 1000 + this.v128s++
  bytes(): number[] {
    const locals = vec([[...leb(this.i32s), I32], [...leb(this.v128s), V128]])
    const body = [...locals, ...this.code, 0x0b]
    return [...leb(body.length), ...body]
  }
  get base(): number {
    return this.args.length + this.i32s
  }
}

/** Writes four pixels at a time. The vector locals are numbered after the function's whole numbers, which are all asked for first. */
function wasm(fn: Func, at: { turn?: number; cell?: (tex: string, comp: number, at: number) => number[]; between?: (tex: string) => number[]; input: (name: string) => number[] }): Out<number[]> & { lane: (id: number) => number; pre: number[][] } {
  const ids = new Map<number, number>()
  const lane = (id: number) => {
    let l = ids.get(id)
    if (l === undefined) ids.set(id, (l = fn.base + fn.lane() - 1000))
    return l
  }
  const pre: number[][] = []
  const nums = new Map<number, number>()
  let extra = -1
  const tmp = () => lane(extra--)
  // A number is splat once, at the top.
  const num = (x: number) => {
    let l = nums.get(x)
    if (l === undefined) {
      nums.set(x, (l = tmp()))
      pre.push([...splat(x), ...set(l)])
    }
    return get(l)
  }
  const t = tmp()
  const poly = (c: number[]) => c.slice(1).reduce((b, k) => [...b, ...get(t), ...v(0xe6), ...num(k), ...v(0xe4)], num(c[0]!))
  return {
    lane,
    pre,
    num,
    input: at.input,
    local: (id) => get(lane(id)),
    cell: at.cell!,
    keep: (id, c) => [...c, ...set(lane(id))],
    run: (turns, vars, lines, on) => {
      const body = [...lines.flat(), ...vars.flatMap((x) => x.next), ...vars.toReversed().flatMap((x) => set(lane(x.id)))]
      if (turns === 1) return [...on, ...v(0x53), 0x04, 0x40, ...body, 0x0b]
      const n = at.turn!
      return [...vars.flatMap((x) => [...x.first, ...set(lane(x.id))]), ...i32(0), ...set(n), 0x02, 0x40, 0x03, 0x40, ...on, ...v(0x53), 0x45, 0x0d, 1, ...body, ...get(n), ...i32(1), ADD, 0x22, ...leb(n), ...i32(turns), 0x48, 0x0d, 0, 0x0b, 0x0b]
    },
    op: (op, a) => {
      const k = op.replace(/f$/, '')
      if (op === 'sel') return [...a[1]!, ...a[2]!, ...a[0]!, ...v(0x52)]
      if (op === 'sat') return [...a[0]!, ...num(0), ...v(0xeb), ...num(1), ...v(0xea)]
      if (op === 'exp') {
        // 2 to the whole part, by its exponent bits, times 2 to the rest by a polynomial.
        const w = tmp()
        return [...a[0]!, ...num(1.44269504), ...v(0xe6), ...num(-126), ...v(0xeb), ...num(126), ...v(0xea), 0x22, ...leb(t), ...get(t), ...v(0x68), 0x22, ...leb(w), ...v(0xe5), ...set(t), ...poly([0.00187757667, 0.00898934009, 0.0558263180, 0.240153617, 0.693153073, 0.999999994]), ...get(w), ...num(127), ...v(0xe4), ...v(0xf8), ...i32(23), ...v(0xab), ...v(0xe6)]
      }
      if (op === 'true' || op === 'false') return [...i32(op === 'true' ? -1 : 0), ...v(0x11)]
      if (op === 'and' || op === 'or') return [...a[0]!, ...a[1]!, ...v(op === 'and' ? 0x4e : 0x50)]
      if (op === 'not') return [...a[0]!, ...v(0x4d)]
      if (op === 'log') {
        // Its exponent, so that what is left is around 1; there, a series in (x - 1) / (x + 1).
        const [x, e] = [tmp(), tmp()]
        const [q, z] = [tmp(), tmp()]
        const m = [...get(x), ...get(e), ...i32(23), ...v(0xab), ...v(0xb1)]
        const code = [...a[0]!, 0x22, ...leb(x), ...i32(0x3f3504f3), ...v(0x11), ...v(0xb1), ...i32(23), ...v(0xac), ...set(e), ...m, ...set(x), ...get(x), ...num(1), ...v(0xe5), ...get(x), ...num(1), ...v(0xe4), ...v(0xe7), 0x22, ...leb(q), ...get(q), ...v(0xe6), ...set(z)]
        const series = [2 / 7, 2 / 5, 2 / 3, 2].reduce<number[]>((b, k, i) => (i ? [...b, ...get(z), ...v(0xe6), ...num(k), ...v(0xe4)] : num(k)), [])
        return [...code, ...series, ...get(q), ...v(0xe6), ...get(e), ...v(0xfa), ...num(Math.LN2), ...v(0xe6), ...v(0xe4)]
      }
      if (op === 'sin' || op === 'cos') {
        // Turns to -1/2..1/2, then a polynomial in the square.
        const w = tmp()
        return [...a[0]!, ...num(0.159154943), ...v(0xe6), ...(op === 'cos' ? [...num(0.25), ...v(0xe4)] : []), 0x22, ...leb(t), ...get(t), ...v(0x6a), ...v(0xe5), 0x22, ...leb(w), ...get(w), ...v(0xe6), ...set(t), ...poly([-12.268859941, 41.216241051, -76.581285, 81.59746095, -41.3416550314, 6.28318516]), ...get(w), ...v(0xe6)]
      }
      return [...a.flat(), ...v(OPS[k]!)]
    },
    sample: (tex, x, y, [a, b]) => [...at.between!(tex), ...x, ...y, 0x10, 0, ...set(lane(b)), ...set(lane(a))],
  }
}

function moduleBytes(): Uint8Array {
  const { grids, stroke, seal } = passes()
  const fns: Func[] = []
  const uniforms = (p: Pass, u: number, out: { lane: (id: number) => number }) => {
    const at = new Map(p.layout.map((n, i) => [n, 5000 + i] as const))
    return { input: (n: string) => get(out.lane(at.get(n)!)), code: p.layout.flatMap((_, i) => [...get(u), ...v(0x09), 2, ...leb(i * 4), ...set(out.lane(5000 + i))]) }
  }

  // between(F, w, h, x, y): both numbers of a grid between its cells, for four places.
  {
    const fn = new Func('between', ['F', 'w', 'h', 'x', 'y'])
    const [s, z, ...p] = [fn.int(), fn.int(), fn.int(), fn.int(), fn.int(), fn.int()]
    const l = Array.from({ length: 14 }, () => fn.base + fn.lane() - 1000)
    const [ix, iy, a, b, idx, ...c] = l as [number, number, number, number, number, ...number[]]
    const wide = (n: number) => [...get(n), 0xb2, ...v(0x13)]
    const place = (xy: number, n: number, to: number) => [...get(xy), ...wide(n), ...v(0xe6), ...splat(0.5), ...v(0xe5), ...splat(0), ...v(0xeb), ...wide(n), ...splat(1), ...v(0xe5), ...v(0xea), ...set(to)]
    fn.code.push(...get(1), ...i32(8), ADD, ...i32(2), SHL, ...set(s), ...get(s), ...get(2), ...i32(2), ADD, MUL, ...set(z))
    fn.code.push(...place(3, 1, ix), ...place(4, 2, iy))
    fn.code.push(...get(ix), ...get(ix), ...v(0x68), ...v(0xe5), ...set(a), ...get(iy), ...get(iy), ...v(0x68), ...v(0xe5), ...set(b))
    fn.code.push(...get(iy), ...v(0xf8), ...i32(1), ...v(0x11), ...v(0xae), ...get(s), ...v(0x11), ...v(0xb5), ...get(ix), ...v(0xf8), ...i32(4), ...v(0x11), ...v(0xae), ...i32(2), ...v(0xab), ...v(0xae), ...get(0), ...v(0x11), ...v(0xae), ...set(idx))
    p.forEach((q, k) => fn.code.push(...get(idx), ...v(0x1b), k, ...set(q)))
    // The four cells around, of the first number and then of the second.
    for (const [k, [below, right]] of ([[0, 0], [0, 1], [1, 0], [1, 1]] as const).entries())
      for (const comp of [0, 1]) {
        const addr = (q: number) => [...get(q), ...(below ? [...get(s), ADD] : []), ...(comp ? [...get(z), ADD] : [])]
        fn.code.push(...addr(p[0]!), ...v(0x5c), 2, right * 4)
        for (const n of [1, 2, 3]) fn.code.push(...set(c[8]!), ...addr(p[n]!), ...get(c[8]!), ...v(0x56), 2, right * 4, n)
        fn.code.push(...set(c[k * 2 + comp]!))
      }
    const lerp = (x: number, y: number, t: number) => [...get(x), ...get(y), ...get(x), ...v(0xe5), ...get(t), ...v(0xe6), ...v(0xe4)]
    for (const comp of [0, 1]) {
      fn.code.push(...lerp(c[comp]!, c[2 + comp]!, a), ...set(idx), ...lerp(c[4 + comp]!, c[6 + comp]!, a), ...set(ix))
      fn.code.push(...lerp(idx, ix, b))
    }
    fns.push(fn)
  }

  const rows = (y: number, x: number, w: number, y0: number, y1: number, row: number[], cell: number[]) => [...get(y0), ...set(y), 0x03, 0x40, ...row, ...i32(0), ...set(x), 0x03, 0x40, ...cell, ...get(x), ...i32(4), ADD, 0x22, ...leb(x), ...get(w), 0x48, 0x0d, 0, 0x0b, ...get(y), ...i32(1), ADD, 0x22, ...leb(y), ...get(y1), 0x48, 0x0d, 0, 0x0b]
  for (const p of grids) {
    const fn = new Func(p.name, ['o', 'w', 'h', 'u', 'y0', 'y1', ...p.tex, ...p.tex.flatMap((t) => [`W${t}`, `H${t}`])])
    const arg = (n: string) => fn.args.indexOf(n)
    const [o, w, h, u] = [0, 1, 2, 3]
    const [y, x, s, z, q] = [fn.int(), fn.int(), fn.int(), fn.int(), fn.int()]
    // For each texture, where this cell is, and its second number.
    const here = new Map(p.tex.map((t) => [t, [fn.int(), fn.int()] as const]))
    const to = [fn.int(), fn.int()]
    let uni: ReturnType<typeof uniforms>
    const near: Record<number, number[]> = { 0: [], 1: [], [-1]: [], 3: [...get(s), ADD], [-3]: [...get(s), SUB] }
    const out: ReturnType<typeof wasm> = wasm(fn, {
      input: (n) => (/^[ve]_/.test(n) ? get(out.lane({ v_x: 9000, v_y: 9001, e_x: 9002, e_y: 9003 }[n]!)) : uni.input(n)),
      // The cell on the left is read from four bytes before: an address cannot have a negative offset, so all start one cell early.
      cell: (t, comp, at) => [...get(here.get(t)![comp]!), ...near[at]!, ...load(at === 1 ? 8 : at === -1 ? 0 : 4)],
      between: (t) => [...get(arg(t)), ...get(arg(`W${t}`)), ...get(arg(`H${t}`))],
    })
    uni = uniforms(p, u, out)
    const lv = depth((n) => (n.op === 'cell' || n.op === 'got' || n.name === 'v_x' ? EVERY : n.name === 'v_y' ? 1 : 0))
    const wr = new Writer(out, p.outs, lv)
    const refs = wr.write()
    const inv = (n: number, to: number) => [...splat(1), ...get(n), 0xb2, ...v(0x13), ...v(0xe7), ...set(out.lane(to))]
    const half = out.num(0.5)
    const ramp = [...v(0x0c), ...[0, 1, 2, 3].flatMap((k) => f32(k + 0.5))]
    const start = (base: number, l: number, comp: number) => [...get(base), ...get(y), ...i32(1), ADD, ...get(s), MUL, ADD, ...i32(12), ADD, ...(comp ? [...get(z), ADD] : []), ...set(l)]
    const row = [...get(y), 0xb2, ...v(0x13), ...half, ...v(0xe4), ...get(out.lane(9003)), ...v(0xe6), ...set(out.lane(9001)), ...[...here].flatMap(([t, [a, b]]) => [...start(arg(t), a, 0), ...start(arg(t), b, 1)]), ...(p.rgba ? [] : p.outs.flatMap((_, k) => start(o, to[k]!, k))), ...wr.lines[1]!.flat()]
    const bump = [...here.values()].flat().concat(p.rgba ? [] : to).flatMap((l) => [...get(l), ...i32(16), ADD, ...set(l)])
    const cell = [...get(x), 0xb2, ...v(0x13), ...ramp, ...v(0xe4), ...get(out.lane(9002)), ...v(0xe6), ...set(out.lane(9000)), ...wr.lines[3]!.flat(), ...(p.rgba ? [...refs.flatMap((c, k) => [...get(q), ...c, ...store(k * 16)]), ...get(q), ...i32(64), ADD, ...set(q)] : refs.flatMap((c, k) => [...get(to[k]!), ...c, ...store(4)])), ...bump]
    const top = [...get(w), ...i32(8), ADD, ...i32(2), SHL, ...set(s), ...get(s), ...get(h), ...i32(2), ADD, MUL, ...set(z), ...get(o), ...get(w), ...get(4), MUL, ...i32(16), MUL, ADD, ...set(q), ...inv(w, 9002), ...inv(h, 9003), ...uni.code]
    fn.code.push(...out.pre.flat(), ...top, ...wr.lines[0]!.flat(), ...rows(y, x, w, 4, 5, row, cell))
    fns.push(fn)
  }

  // The stroke, over a list of pixels: strokeBake(b, at, n, u), then a frame of it: (o, b, n, u).
  const list = (name: string, args: [string, string], strides: [number, number], p: Pass, level: (n: Node) => number, slot?: (n: Node, from: number) => number[] | null) => {
    const fn = new Func(name, [...args, 'n', 'u', ...p.tex, ...p.tex.flatMap((t) => [`W${t}`, `H${t}`])])
    const arg = (n: string) => get(fn.args.indexOf(n))
    const [a, b, n, u] = [0, 1, 2, 3]
    const i = fn.int()
    let uni: ReturnType<typeof uniforms>
    const out: ReturnType<typeof wasm> = wasm(fn, { turn: fn.int(), between: (t) => [...arg(t), ...arg(`W${t}`), ...arg(`H${t}`)], input: (k) => (k === 'v_x' ? [...get(b), ...load(0)] : k === 'v_y' ? [...get(b), ...load(16)] : uni.input(k)) })
    uni = uniforms(p, u, out)
    const wr = new Writer(out, p.outs, level, slot && ((k) => slot(k, b)))
    const refs = wr.write()
    const step = (l: number, by: number) => [...get(l), ...i32(by * 16), ADD, ...set(l)]
    const cell = [...wr.lines[3]!.flat(), ...refs.flatMap((c, k) => [...get(a), ...c, ...store(k * 16)]), ...step(a, strides[0]), ...step(b, strides[1])]
    fn.code.push(...out.pre.flat(), ...uni.code, ...wr.lines[0]!.flat(), ...i32(0), ...set(i), 0x03, 0x40, ...cell, ...get(i), ...i32(4), ADD, 0x22, ...leb(i), ...get(n), 0x48, 0x0d, 0, 0x0b)
    fns.push(fn)
  }
  const K = stroke.slots.length
  list('strokeBake', ['b', 'at'], [K, 2], stroke.bake, depth((n) => (/^v_/.test(n.name ?? '') ? EVERY : 0)))
  for (const p of stroke.variants) list(p.name, ['o', 'b'], [4, K], p, (n) => (stroke.bits(n) & 1 ? EVERY : 0), (n, from) => (stroke.at.has(n) && stroke.bits(n) === 1 ? [...get(from), ...load(stroke.at.get(n)! * 16)] : null))

  list('seal', ['o', 'b'], [4, 2], seal, depth((n) => (/^[v$]/.test(n.name ?? '') || n.op === 'got' ? EVERY : 0)))

  // Colours times their cover, as the functions above leave them, to a canvas's pixels: pack(o, from, n, light). What is over full
  // cover is light, for a second canvas that adds; `light` 0: not wanted. It may write over what it reads.
  {
    const fn = new Func('pack', ['o', 'from', 'n', 'light'])
    const [o, from, n, light] = [0, 1, 2, 3]
    const i = fn.int()
    const [r, g, b, a, top] = [0, 1, 2, 3, 4].map(() => fn.base + fn.lane() - 1000) as [number, number, number, number, number]
    const u8 = (x: number[]) => [...x, ...splat(0), ...v(0xeb), ...splat(1), ...v(0xea), ...splat(255), ...v(0xe6), ...splat(0.5), ...v(0xe4), ...v(0xf9)]
    const byte = (x: number[], k: number) => [...u8(x), ...i32(k * 8), ...v(0xab), ...v(0x50)]
    const pixel = (to: number, colour: (c: number) => number[], cover: number[]) => [...get(to), ...u8(colour(r)), ...byte(colour(g), 1), ...byte(colour(b), 2), ...byte(cover, 3), ...store(0), ...get(to), ...i32(16), ADD, ...set(to)]
    const over = (x: number[], by: number) => [...x, ...get(by), ...splat(LEAST), ...v(0xeb), ...v(0xe7)]
    const past = (c: number) => [...get(c), ...get(a), ...v(0xe5)]
    fn.code.push(...i32(0), ...set(i), 0x03, 0x40, ...[r, g, b, a].flatMap((c, k) => [...get(from), ...load(k * 16), ...set(c)]))
    fn.code.push(...get(light), 0x04, 0x40, ...past(r), ...past(g), ...v(0xeb), ...past(b), ...v(0xeb), ...splat(0), ...v(0xeb), ...set(top), ...pixel(light, (c) => over(past(c), top), get(top)), 0x0b)
    fn.code.push(...pixel(o, (c) => over(get(c), a), get(a)), ...get(from), ...i32(64), ADD, ...set(from), ...get(i), ...i32(4), ADD, 0x22, ...leb(i), ...get(n), 0x48, 0x0d, 0, 0x0b)
    fns.push(fn)
  }

  const type = (f: Func, k: number) => [0x60, ...(k ? vec(f.args.map(() => [I32])) : [5, I32, I32, I32, V128, V128]), ...(k ? [0] : [2, V128, V128])]
  const text = (s: string) => [...leb(s.length), ...[...s].map((c) => c.charCodeAt(0))]
  return new Uint8Array([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0, ...section(1, vec(fns.map(type))), ...section(2, vec([[...text('m'), ...text('m'), 2, 0, 1]])), ...section(3, vec(fns.map((_, k) => leb(k)))), ...section(7, vec(fns.slice(1).map((f, k) => [...text(f.name), 0, ...leb(k + 1)]))), ...section(10, vec(fns.map((f) => f.bytes())))])
}

const NOTE = '// Written by scripts/ink-fields.ts from the shaders of sumi-ink.ts: change those and run it again, never this file.'
export function fieldsWasm(): string {
  const { grids, stroke, seal } = passes()
  const bytes = moduleBytes()
  const layout = Object.fromEntries([...grids, stroke.bake, ...stroke.variants, seal].map((p) => [p.name, p.layout.join(' ')]))
  return `${NOTE}
/** The numbers each function is given, in the order they lie in memory. */
export const LAYOUT = ${JSON.stringify(layout, null, 2).replace(/"(\w+)":/g, '$1:').replace(/"/g, "'").replace(/'\n\}/, "',\n}")} as const
/** How many numbers of a pixel of the stroke are kept once it is baked. */
export const BAKED = ${stroke.slots.length}
/** The module, ${bytes.length} bytes: the same functions as sumi-fields-js.ts, four pixels at a time. */
export const MODULE =
  '${Buffer.from(bytes).toString('base64')}'
`
}

const lib = join(import.meta.dir, '../src/web/lib')
export const FILES = { [join(lib, 'sumi-fields.ts')]: fieldsWasm, [join(lib, 'sumi-fields-js.ts')]: fieldsJs }
if (import.meta.main) for (const [file, make] of Object.entries(FILES)) await Bun.write(file, make())
