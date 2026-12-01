import type { Context } from '@deepseek-ai/cordis';

import type {
  ComposerHostInput,
  ComposerHostResult,
  SubmissionSource,
  SubmitMode,
} from './types.ts';

export const name = 'dsh-official-composer-host';

const PREVIEW_MAX_CHARS = 80;
const CJK_UNIFIED_REGEX = /[\u4E00-\u9FFF]/g;

function extractDraftText(input: unknown): string {
  if (typeof input === 'string') {
    return input;
  }
  if (typeof input === 'object' && input !== null) {
    const record = input as Partial<ComposerHostInput> & { draft?: unknown };
    if (typeof record.text === 'string') {
      return record.text;
    }
    if (typeof record.draft === 'string') {
      return record.draft;
    }
  }
  return '';
}

function extractSubmitMode(input: unknown): SubmitMode {
  if (typeof input === 'object' && input !== null) {
    const record = input as Partial<ComposerHostInput> & { mode?: unknown };
    if (record.submitMode === 'steer' || record.mode === 'steer') {
      return 'steer';
    }
  }
  return 'queue';
}

function extractSubmissionSource(input: unknown): SubmissionSource {
  if (typeof input === 'object' && input !== null) {
    const record = input as Partial<ComposerHostInput> & { source?: unknown };
    if (record.submissionSource === 'enter' || record.source === 'enter') {
      return 'enter';
    }
  }
  return 'click';
}

function extractAttemptSeq(input: unknown): number {
  if (typeof input === 'object' && input !== null) {
    const record = input as Partial<ComposerHostInput>;
    if (typeof record.attemptSeq === 'number' && Number.isFinite(record.attemptSeq)) {
      return record.attemptSeq;
    }
  }
  return 0;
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

export async function analyzeComposerDraft(input: unknown): Promise<ComposerHostResult> {
  const text = extractDraftText(input);
  const submitMode = extractSubmitMode(input);
  const submissionSource = extractSubmissionSource(input);
  const attemptSeq = extractAttemptSeq(input);

  const bytes = new TextEncoder().encode(text);
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  const sha256 = toHex(digest);

  const lines = text.length === 0 ? [] : text.split(/\r?\n/);
  const lineCount = lines.length;
  const nonEmptyLines = lines.filter((line) => line.trim().length > 0).length;
  const charCount = Array.from(text).length;
  const cjkMatches = text.match(CJK_UNIFIED_REGEX);
  const cjkCount = cjkMatches === null ? 0 : cjkMatches.length;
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
    charCount,
    cjkCount,
    wordCount,
    normalizedPreview,
    submitMode,
    submissionSource,
    attemptSeq,
  };
}

export function apply(ctx: Context): void {
  ctx.provide('aiappHost', {
    services: {
      analyzeComposerDraft,
    },
  });
}
