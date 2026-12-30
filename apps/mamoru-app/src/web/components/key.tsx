import type { ButtonHTMLAttributes } from 'react'
import '../key.css'

/**
 * otto/mamoru#634: the ink key (key.css). Its face moves; the button does not. `run`: it is at work, and stays
 * down. `hit`: more than its face takes the press, up to the nearest positioned box around it.
 */
export function Key({ className, type = 'button', run = false, hit = false, children, ...rest }: ButtonHTMLAttributes<HTMLButtonElement> & { run?: boolean; hit?: boolean }) {
  return (
    <button type={type} className={className ? `k ${className}` : 'k'} {...rest} {...(run ? { 'data-run': true } : {})}>
      <span className="k-f">
        {children}
        {run ? <i className="k-run" aria-hidden="true" /> : null}
      </span>
      {hit ? <i className="k-hit" aria-hidden="true" /> : null}
    </button>
  )
}
