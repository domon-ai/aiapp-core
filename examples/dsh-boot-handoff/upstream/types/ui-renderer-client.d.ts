import type { Context } from '@deepseek-ai/cordis'
import type {
  HostObservable,
  ScopeBindingProvider,
  SlotCore,
  SlotSpec,
  StandardSourceBinding,
} from '@deepseek-ai/dsh-client-ui-slots'

export type {
  HostObservable,
  ScopeBindingProvider,
  SlotSpec,
  StandardSourceBinding,
}

export class SlotRegistry extends SlotCore {}

export function apply(ctx: Context): void

declare module '@deepseek-ai/cordis' {
  interface Context {
    slots: SlotRegistry
    uiRenderer: {
      mount(rootEl: HTMLElement): () => void
    }
  }
}
