export type SubmitMode = 'queue' | 'steer';

export type SubmissionSource = 'click' | 'enter';

export interface ComposerHostInput {
  text: string;
  submitMode: SubmitMode;
  submissionSource: SubmissionSource;
  attemptSeq: number;
}

export interface ComposerHostResult {
  ok: true;
  hostMode: 'dsh-plugin';
  plugin: 'dsh-official-composer-host';
  utf8Bytes: number;
  sha256: string;
  lineCount: number;
  nonEmptyLines: number;
  charCount: number;
  cjkCount: number;
  wordCount: number;
  normalizedPreview: string;
  submitMode: SubmitMode;
  submissionSource: SubmissionSource;
  attemptSeq: number;
}

export interface ComposerHostError {
  ok: false;
  error: string;
  status?: number;
}

export type SubmissionBridgeResponse = ComposerHostResult | ComposerHostError;
