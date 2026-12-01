import type {
  ComposerHostInput,
  ComposerHostResult,
  SubmissionBridgeResponse,
  SubmissionSource,
  SubmitMode,
} from './types.ts';

export const DEFAULT_COMPOSER_HOST_ENDPOINT = '/host/analyzeComposerDraft';

/**
 * Exact architectural seam between the official DSH `SubmitMachine` and `aiapp-core`:
 * - Official DSH `SubmitMachine` owns the submit phase, empty-check, and in-flight lock,
 *   and emits `{ type: 'default-sink', attempt, draft, mode }` when a submission is ready.
 * - `submission-bridge.ts` is the local `aiapp-core` bridge from that `default-sink` effect
 *   to `POST /host/analyzeComposerDraft` on the pinned `dsh-v0.2.2-rc.4` workerd host.
 */
export interface DispatchOfficialSubmissionParams {
  draft: string;
  mode: SubmitMode;
  source: SubmissionSource;
  attemptSeq: number;
  signal?: AbortSignal;
  endpoint?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function extractErrorMessage(parsed: unknown, fallback: string): string {
  if (isRecord(parsed)) {
    if (typeof parsed.error === 'string' && parsed.error.length > 0) {
      return parsed.error;
    }
    if (typeof parsed.message === 'string' && parsed.message.length > 0) {
      return parsed.message;
    }
  }
  return fallback;
}

export async function dispatchOfficialSubmission(
  params: DispatchOfficialSubmissionParams,
): Promise<SubmissionBridgeResponse> {
  const endpoint = params.endpoint ?? DEFAULT_COMPOSER_HOST_ENDPOINT;
  const payload: ComposerHostInput = {
    text: params.draft,
    submitMode: params.mode,
    submissionSource: params.source,
    attemptSeq: params.attemptSeq,
  };

  try {
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
      },
      body: JSON.stringify(payload),
      ...(params.signal !== undefined ? { signal: params.signal } : {}),
    });

    const rawText = await res.text();
    let parsed: unknown;
    let parseFailed = false;
    if (rawText.length > 0) {
      try {
        parsed = JSON.parse(rawText);
      } catch {
        parseFailed = true;
      }
    }

    if (!res.ok) {
      const fallback = rawText.trim().length > 0 ? rawText.trim() : `Host returned HTTP ${res.status}`;
      return {
        ok: false,
        error: extractErrorMessage(parsed, fallback),
        status: res.status,
      };
    }

    if (parseFailed || !isRecord(parsed)) {
      return {
        ok: false,
        error: 'Invalid JSON response from composer host',
        status: res.status,
      };
    }

    if (parsed.ok === false) {
      return {
        ok: false,
        error: extractErrorMessage(parsed, `Host returned HTTP ${res.status}`),
        status: typeof parsed.status === 'number' ? parsed.status : res.status,
      };
    }

    if (parsed.ok === true) {
      return parsed as unknown as ComposerHostResult;
    }

    return {
      ok: false,
      error: 'Unexpected response payload from composer host',
      status: res.status,
    };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}
