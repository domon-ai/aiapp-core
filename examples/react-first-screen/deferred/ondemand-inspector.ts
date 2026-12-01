import {
  mountDeferredModule,
  resolveDraftText,
  type DeferredActivationContext,
  type DeferredActivationResult,
  type DeferredModuleSpec,
} from './types.js';

export interface DraftByteStats {
  utf8Bytes: number;
  charCount: number;
  utf16Units: number;
}

/**
 * Computes real UTF-8 byte length via TextEncoder and Unicode code-point count locally.
 */
export function inspectDraftBytes(text: string): DraftByteStats {
  const utf8Bytes = new TextEncoder().encode(text).byteLength;
  const charCount = Array.from(text).length;
  return {
    utf8Bytes,
    charCount,
    utf16Units: text.length,
  };
}

export const deferredModule: DeferredModuleSpec = {
  id: 'ondemand-inspector',
  mode: 'on-demand',
  description: 'Computes real UTF-8 byte length (TextEncoder) and character count on explicit user demand.',
  activate(ctx?: DeferredActivationContext): DeferredActivationResult {
    const text = resolveDraftText(ctx);
    const stats = inspectDraftBytes(text);
    const summary = `Inspector: ${stats.utf8Bytes} UTF-8 bytes, ${stats.charCount} chars (${stats.utf16Units} UTF-16 units)`;

    if (ctx?.container) {
      ctx.container.textContent = summary;
    }

    return { summary };
  },
};

export function mount(ctx?: DeferredActivationContext): (() => void) | undefined {
  return mountDeferredModule(deferredModule, ctx);
}
