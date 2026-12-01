export interface ShellDraftHandoff {
  text: string;
  selectionStart: number;
  selectionEnd: number;
  wasFocused: boolean;
  capturedAtMs: number;
  waitedForCompositionEnd: boolean;
}

/**
 * Capture the static shell textarea value, selection range, focus state,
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
  const wasFocused = typeof document !== 'undefined' && document.activeElement === textarea;

  return {
    text,
    selectionStart,
    selectionEnd,
    wasFocused,
    capturedAtMs: Date.now(),
    waitedForCompositionEnd,
  };
}
