export type ShellSelectionDirection = 'forward' | 'backward' | 'none';

export interface ShellDraftHandoff {
  text: string;
  selectionStart: number;
  selectionEnd: number;
  selectionDirection?: ShellSelectionDirection;
  wasFocused: boolean;
  capturedAtMs: number;
  waitedForCompositionEnd: boolean;
}

function normalizeSelectionDirection(
  raw: string | null | undefined,
): ShellSelectionDirection {
  if (raw === 'forward' || raw === 'backward' || raw === 'none') {
    return raw;
  }
  return 'none';
}

/**
 * Capture the static shell textarea value, selection range + direction, focus state,
 * and composition-deferral flag right before mounting the official composer.
 */
export function captureShellDraft(
  textarea: HTMLTextAreaElement,
  waitedForCompositionEnd = false,
): ShellDraftHandoff {
  const text = textarea.value;
  const selectionStart =
    typeof textarea.selectionStart === 'number' ? textarea.selectionStart : text.length;
  const selectionEnd =
    typeof textarea.selectionEnd === 'number' ? textarea.selectionEnd : text.length;
  const selectionDirection = normalizeSelectionDirection(textarea.selectionDirection);
  const wasFocused = typeof document !== 'undefined' && document.activeElement === textarea;

  return {
    text,
    selectionStart,
    selectionEnd,
    selectionDirection,
    wasFocused,
    capturedAtMs: Date.now(),
    waitedForCompositionEnd,
  };
}
