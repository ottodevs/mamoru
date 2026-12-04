import { Component, type ReactNode } from 'react'

// otto/mamoru#544: the page furniture of the kitchen sink (a framed specimen, a section, a row of states, an error tile).

/** One component or pattern: its name, where it lives, and what it looks like. */
export function Spec({ name, file, note, children, wide = false }: { name: string; file: string; note?: string; children: ReactNode; wide?: boolean }) {
  return (
    <figure className={`m-0 grid content-start gap-3 border border-wash bg-paper/60 p-4 ${wide ? 'col-span-full' : ''}`} data-kitchen-spec={name}>
      <figcaption className="grid gap-0.5">
        <b className="font-mono text-[0.8rem] tracking-[0.04em]">{name}</b>
        <span className="font-mono text-[0.72rem] text-muted">{file}</span>
        {note ? <span className="text-[0.85rem] text-muted">{note}</span> : null}
      </figcaption>
      <Boundary name={name}>{children}</Boundary>
    </figure>
  )
}

export function Section({ id, title, note, children }: { id: string; title: string; note?: string; children: ReactNode }) {
  return (
    <section id={id} className="mt-12 scroll-mt-4" data-kitchen-section={id}>
      <h2 className="m-0 border-b border-ink pb-2 text-[1.5rem] font-normal">{title}</h2>
      {note ? <p className="mt-2 mb-0 max-w-[60rem] text-[0.95rem] text-muted">{note}</p> : null}
      <div className="mt-5 grid grid-cols-[repeat(auto-fill,minmax(min(100%,22rem),1fr))] gap-4">{children}</div>
    </section>
  )
}

/** A row of labelled states of one control. */
export function States({ rows }: { rows: [label: string, node: ReactNode][] }) {
  return (
    <div className="grid gap-2">
      {rows.map(([label, node]) => (
        <div key={label} className="flex flex-wrap items-center gap-3">
          <span className="w-24 shrink-0 font-mono text-[0.72rem] text-muted">{label}</span>
          {node}
        </div>
      ))}
    </div>
  )
}

class Boundary extends Component<{ name: string; children: ReactNode }, { error: Error | null }> {
  override state = { error: null as Error | null }
  static getDerivedStateFromError(error: Error) {
    return { error }
  }
  override render() {
    if (this.state.error)
      return (
        <p className="m-0 border border-alert p-3 font-mono text-[0.78rem] text-alert" role="alert" data-kitchen-error={this.props.name}>
          {this.props.name} did not render: {this.state.error.message}
        </p>
      )
    return this.props.children
  }
}

