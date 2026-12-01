import type { Context, ReactNode } from 'react'

export interface QuoteSummary {
  readonly source?: string
  readonly title?: string
  readonly subtitle?: string
}

export const HoverCardGroupContext: Context<{
  isWarm: () => boolean
  enter: (overCard: boolean) => void
  leave: () => void
  containsCard: (target: EventTarget | null) => boolean
  shown: (owner: symbol, dismiss: () => void, element: HTMLElement) => void
  release: (owner: symbol) => void
} | null>

export function HoverCardGroup(props: {
  children: ReactNode
  className?: string | undefined
  as?: 'div' | 'span'
}): ReactNode
