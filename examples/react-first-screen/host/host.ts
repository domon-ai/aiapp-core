// Host contribution of the react-first-screen plugin (DSH minimal kernel path).
// Registers `aiappHost` via Cordis `ctx.provide`; does NOT export legacy `default.services`.

import type { Context } from '@deepseek-ai/cordis';

export const name = 'react-first-screen-dsh-host';

export interface AnalyzeDraftInput {
  text?: unknown;
}

export interface AnalyzeDraftResult {
  ok: true;
  hostMode: 'dsh-plugin';
  utf8Bytes: number;
  sha256: string;
  lineCount: number;
  nonEmptyLines: number;
  wordCount: number;
  normalizedPreview: string;
}

function toHex(buffer: ArrayBuffer): string {
  return Array.from(new Uint8Array(buffer), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

export async function analyzeDraft(input: unknown): Promise<AnalyzeDraftResult> {
  const rawText = (input as AnalyzeDraftInput | null | undefined)?.text;
  const text = typeof rawText === 'string' ? rawText : '';

  const bytes = new TextEncoder().encode(text);
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  const sha256 = `sha256:${toHex(digest)}`;

  const lines = text.length === 0 ? [] : text.split(/\r?\n/);
  const lineCount = lines.length;
  const nonEmptyLines = lines.filter((line) => line.trim().length > 0).length;

  const normalized = text.replace(/\s+/g, ' ').trim();
  const wordCount = normalized.length === 0 ? 0 : normalized.split(' ').length;
  const normalizedPreview = Array.from(normalized).slice(0, 64).join('');

  return {
    ok: true,
    hostMode: 'dsh-plugin',
    utf8Bytes: bytes.byteLength,
    sha256,
    lineCount,
    nonEmptyLines,
    wordCount,
    normalizedPreview,
  };
}

export function apply(ctx: Context): void {
  ctx.provide('aiappHost', {
    services: {
      analyzeDraft,
    },
  });
}
