import {
  mountDeferredModule,
  type DeferredActivationContext,
  type DeferredActivationResult,
  type DeferredModuleSpec,
} from './types.js';

function triggerFirstAction(ctx?: DeferredActivationContext): void {
  if (ctx?.onTriggerFirstAction) {
    ctx.onTriggerFirstAction();
    return;
  }
  const doc = ctx?.targetDocument ?? (typeof document !== 'undefined' ? document : null);
  const button = doc?.getElementById('react-first-action-btn') as HTMLButtonElement | null;
  if (button && !button.disabled) {
    button.click();
  }
}

export const deferredModule: DeferredModuleSpec = {
  id: 'auto-shortcuts',
  mode: 'auto',
  description: 'Registers Ctrl+Enter / Meta+Enter shortcut to trigger the first workspace action.',
  activate(ctx?: DeferredActivationContext): DeferredActivationResult {
    const target: EventTarget | null =
      ctx?.targetWindow ??
      ctx?.container ??
      (typeof window !== 'undefined' ? window : null);

    if (!target) {
      return {
        summary: 'Shortcuts skipped: no DOM EventTarget available',
      };
    }

    const onKeyDown = (event: Event): void => {
      const keyboardEvent = event as KeyboardEvent;
      if ((keyboardEvent.ctrlKey || keyboardEvent.metaKey) && keyboardEvent.key === 'Enter') {
        keyboardEvent.preventDefault();
        triggerFirstAction(ctx);
      }
    };

    target.addEventListener('keydown', onKeyDown);

    const summary = 'Shortcuts ready: Ctrl+Enter / Meta+Enter -> Analyze Draft';
    if (ctx?.container) {
      ctx.container.textContent = summary;
    }

    return {
      summary,
      cleanup: () => {
        target.removeEventListener('keydown', onKeyDown);
      },
    };
  },
};

export function mount(ctx?: DeferredActivationContext): (() => void) | undefined {
  return mountDeferredModule(deferredModule, ctx);
}
