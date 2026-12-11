export class DuplicateJsonObjectKeyError extends SyntaxError {
  readonly key: string;
  constructor(key: string);
}

export function parseJsonRejectingDuplicateKeys(text: string): unknown;
