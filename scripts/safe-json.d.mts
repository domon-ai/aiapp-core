export const SAFE_JSON_MAX_DEPTH: number;
export class UnsafeJsonError extends Error {
  constructor(reason: 'forbidden-key' | 'too-deep');
}
export class ResponseTooLargeError extends Error {
  readonly limitBytes: number;
  constructor(limitBytes: number);
}
export const parseSafeJson: (text: string) => unknown;
export const readBoundedResponseBytes: (
  source: { readonly body: ReadableStream<Uint8Array> | null },
  limitBytes: number,
) => Promise<Uint8Array>;
export const readBoundedResponseText: (
  source: { readonly body: ReadableStream<Uint8Array> | null },
  limitBytes: number,
) => Promise<string>;
export const discardResponseBody: (response: { readonly body: ReadableStream<Uint8Array> | null }) => Promise<void>;
export const parseDecimalInt: (raw: unknown) => number;
