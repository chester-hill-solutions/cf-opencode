import type { ReactNode } from "react"
import type { BrandAccent } from "@aboiteau/ui"

export function Section({
  id,
  number,
  accent,
  title,
  description,
  children,
}: {
  id: string
  number: string
  accent: BrandAccent
  title: string
  description: string
  children: ReactNode
}) {
  return (
    <section
      className="settings-section"
      id={id}
      data-accent={accent}
      aria-labelledby={id + "-heading"}
    >
      <div className="section-heading">
        <span className="section-number" aria-hidden="true">
          {number}
        </span>
        <div>
          <h2 id={id + "-heading"}>{title}</h2>
          <p>{description}</p>
        </div>
      </div>
      {children}
    </section>
  )
}
