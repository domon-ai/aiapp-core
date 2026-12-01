import type { ReactNode } from 'react'

export interface HostObservable<T> {
  getSnapshot(): T
  subscribe(fn: () => void): () => void
}

export interface StandardSourceBinding {
  key: string | undefined
  hooks: Record<string, HostObservable<unknown>>
  keyedHooks: Record<string, unknown>
  props: Record<string, unknown>
}

export interface ScopeBindingProvider {
  current: HostObservable<StandardSourceBinding>
  bindingSource(key: string): HostObservable<StandardSourceBinding>
}

export interface SlotSpec {
  name: string
  scope?: string
}

export class SlotCore {
  installScope(scope: string, provider: ScopeBindingProvider): () => void
  register(spec: SlotSpec, render: (...args: unknown[]) => ReactNode): () => void
}
