import type { KeyboardEvent, PointerEvent } from "react"

export type DialProps = {
  label: string
  options: readonly string[]
  value: number
  onChange(index: number): void
  disabled?: boolean
}

const sweep = 252
const position = (index: number, last: number) => (index / last - 0.5) * sweep
const clamp = (value: number, last: number) => Math.min(last, Math.max(0, value))

function keyboardIndex(key: string, value: number, last: number) {
  switch (key) {
    case "Home": return 0
    case "End": return last
    case "ArrowLeft":
    case "ArrowDown": return value - 1
    case "ArrowRight":
    case "ArrowUp": return value + 1
    default: return undefined
  }
}

function pointerIndex(event: PointerEvent<HTMLDivElement>, last: number) {
  const { left, top, width, height } = event.currentTarget.getBoundingClientRect()
  const x = event.clientX - left - width / 2
  const y = event.clientY - top - height / 2
  // Ignore the hub and the gap below the knob so dragging past a stop never wraps.
  if (Math.hypot(x, y) < width * 0.06) return
  const angle = Math.atan2(x, -y) * 180 / Math.PI
  if (Math.abs(angle) > sweep / 2 + 16) return
  return Math.round((angle / sweep + 0.5) * last)
}

function Scale({ options, value }: Pick<DialProps, "options" | "value">) {
  const last = Math.max(1, options.length - 1)
  return (
    <svg className="abo-dial-scale" aria-hidden="true" viewBox="0 0 100 100" fill="none">
      <g transform={`rotate(${-90 - sweep / 2} 50 50)`} strokeWidth="3">
        <circle cx="50" cy="50" r="39" pathLength="360" stroke="var(--border)" strokeDasharray={`${sweep} 360`} />
        <circle cx="50" cy="50" r="39" pathLength="360" stroke="var(--primary)" strokeDasharray={`${sweep * value / last} 360`} />
      </g>
      {options.map((option, index) => (
        <g key={option} transform={`rotate(${position(index, last)} 50 50)`}>
          {index === value
            ? <circle cx="50" cy="5" r="3" fill="var(--primary)" />
            : <path d="M50 3V9" stroke="currentColor" strokeWidth="1.5" />}
        </g>
      ))}
    </svg>
  )
}

/** A controlled rotary selector for two to eight short, ordered labels. */
export function Dial({ label, options, value, onChange, disabled }: DialProps) {
  const last = Math.max(1, options.length - 1)
  const inactive = disabled || options.length < 2
  function choose(index: number | undefined) {
    if (inactive || index === undefined) return
    const next = clamp(index, last)
    if (next !== value) onChange(next)
  }
  function press(event: PointerEvent<HTMLDivElement>) {
    if (inactive || !event.isPrimary || event.button !== 0) return
    event.currentTarget.focus({ preventScroll: true })
    event.currentTarget.setPointerCapture(event.pointerId)
    const stop = event.target instanceof HTMLElement ? event.target.dataset.stop : undefined
    choose(stop === undefined ? pointerIndex(event, last) : Number(stop))
  }
  function keyDown(event: KeyboardEvent<HTMLDivElement>) {
    const next = keyboardIndex(event.key, value, last)
    if (next === undefined || inactive) return
    event.preventDefault()
    choose(next)
  }
  return (
    <div data-slot="dial">
      <span className="abo-dial-label">{label}</span>
      <div role="slider" className="abo-dial-face" tabIndex={inactive ? -1 : 0} aria-label={label}
        aria-valuemin={0} aria-valuemax={Math.max(0, options.length - 1)}
        aria-valuenow={value} aria-valuetext={options[value]} aria-disabled={inactive}
        onKeyDown={keyDown} onPointerDown={press}
        onPointerMove={event => {
          if (event.currentTarget.hasPointerCapture(event.pointerId)) choose(pointerIndex(event, last))
        }}>
        <Scale value={value} options={options} />
        <span className="abo-dial-knob" aria-hidden="true" style={{ transform: `rotate(${position(value, last)}deg)` }} />
        {options.map((option, index) => {
          const radians = position(index, last) * Math.PI / 180
          return <span key={option} data-stop={index} data-selected={index === value} aria-hidden="true"
            style={{ left: (50 + 37 * Math.sin(radians)) + "%", top: (50 - 39 * Math.cos(radians)) + "%" }}>
            {option}
          </span>
        })}
        <strong className="abo-dial-value" aria-hidden="true">{options[value]}</strong>
      </div>
    </div>
  )
}
