import type { ButtonHTMLAttributes } from 'react'
import '../key.css'

/** otto/mamoru#634: the ink key (key.css). Its face moves; the button does not. */
export function Key({ className, type = 'button', children, ...rest }: ButtonHTMLAttributes<HTMLButtonElement>) {
  return (
    <button type={type} className={className ? `k ${className}` : 'k'} {...rest}>
      <span className="k-f">{children}</span>
    </button>
  )
}
