/**
 * Shared helper for tracking startup phase milestones on `document.documentElement.dataset.phaseTimeline`.
 */
export function initPhaseTimeline(initial: readonly string[] = ['static-shell']): string[] {
  const el = document.documentElement;
  const existing = readPhaseTimeline();
  if (existing.length > 0) {
    return existing;
  }
  const next = [...initial];
  el.dataset.phaseTimeline = JSON.stringify(next);
  return next;
}

export function readPhaseTimeline(): string[] {
  const raw = document.documentElement.dataset.phaseTimeline;
  if (typeof raw !== 'string' || raw.length === 0) {
    return [];
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      return parsed.filter((item): item is string => typeof item === 'string');
    }
  } catch {
    // Ignore malformed dataset values.
  }
  return [];
}

export function appendPhaseTimeline(phase: string): string[] {
  const current = readPhaseTimeline();
  if (!current.includes(phase)) {
    current.push(phase);
  }
  document.documentElement.dataset.phaseTimeline = JSON.stringify(current);
  return current;
}
