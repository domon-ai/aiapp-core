import type { Context } from '@deepseek-ai/cordis';

import type { AnalyzeDraftInput, AnalyzeDraftResult } from './types.ts';

export const name = 'dsh-boot-handoff-host';

const PREVIEW_MAX_CHARS = 80;

function extractDraftText(input: unknown): string {
  if (typeof input === 'string') {
    return input;
  }
  if (typeof input === 'object' && input !== null) {
    const record = input as AnalyzeDraftInput;
    if (typeof record.text === 'string') {
      return record.text;
    }
    if (typeof record.draft === 'string') {
      return record.draft;
    }
  }
  return '';
}

function toHex(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  let hex = '';
  for (let i = 0; i < bytes.length; i++) {
    const b = bytes[i];
    if (b !== undefined) {
      hex += b.toString(16).padStart(2, '0');
    }
  }
  return hex;
}

export async function analyzeDraft(input: unknown): Promise<AnalyzeDraftResult> {
  const text = extractDraftText(input);
  const bytes = new TextEncoder().encode(text);
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  const sha256 = toHex(digest);

  const lines = text.length === 0 ? [] : text.split(/\r?\n/);
  const lineCount = lines.length;
  const nonEmptyLines = lines.filter((line) => line.trim().length > 0).length;
  const trimmed = text.trim();
  const wordCount = trimmed.length === 0 ? 0 : trimmed.split(/\s+/).length;
  const normalizedPreview = text.replace(/\s+/g, ' ').trim().slice(0, PREVIEW_MAX_CHARS);

  return {
    ok: true,
    hostMode: 'dsh-plugin',
    plugin: name,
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
