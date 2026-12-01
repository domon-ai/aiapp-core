import {
  mountDeferredModule,
  resolveDraftText,
  type DeferredActivationContext,
  type DeferredActivationResult,
  type DeferredModuleSpec,
} from './types.js';

export interface DraftOutlineStats {
  lineCount: number;
  nonEmptyLines: number;
  headingCount: number;
  headings: string[];
}

const HEADING_PATTERN = /^\s{0,3}#{1,6}\s+(.+?)\s*$/;

/**
 * Parses a draft string locally into line, non-empty line, and Markdown heading counts.
 */
export function parseDraftOutline(text: string): DraftOutlineStats {
  const lines = text.length === 0 ? [] : text.split(/\r?\n/);
  let nonEmptyLines = 0;
  const headings: string[] = [];

  for (const line of lines) {
    if (line.trim().length > 0) {
      nonEmptyLines += 1;
    }
    const match = HEADING_PATTERN.exec(line);
    const title = match?.[1];
    if (title) {
      headings.push(title);
    }
  }

  return {
    lineCount: lines.length,
    nonEmptyLines,
    headingCount: headings.length,
    headings,
  };
}

export const deferredModule: DeferredModuleSpec = {
  id: 'auto-outline',
  mode: 'auto',
  description: 'Parses draft line count, non-empty lines, and Markdown headings locally without host calls.',
  activate(ctx?: DeferredActivationContext): DeferredActivationResult {
    const text = resolveDraftText(ctx);
    const stats = parseDraftOutline(text);
    const headingPreview =
      stats.headings.length > 0 ? ` [${stats.headings.slice(0, 3).join(' | ')}]` : '';
    const summary = `Outline: ${stats.lineCount} lines, ${stats.nonEmptyLines} non-empty, ${stats.headingCount} headings${headingPreview}`;

    if (ctx?.container) {
      ctx.container.textContent = summary;
    }

    return { summary };
  },
};

export function mount(ctx?: DeferredActivationContext): (() => void) | undefined {
  return mountDeferredModule(deferredModule, ctx);
}
