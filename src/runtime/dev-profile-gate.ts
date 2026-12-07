/**
 * Runtime zero-leak door: dispatching a dev-only artifact outside a dev
 * environment is hard-refused with a named verdict carrying the pinned
 * `dev-only-artifact-outside-dev` code and the 403 forbidden class.
 *
 * The verdict style mirrors the legacy-page host-interface gate; the accept/
 * refuse decision itself is delegated to the shared `judgeDevOnlyAdmission`
 * judgment in the contracts layer — the same function the build-time release
 * assembly gate uses — so both zero-leak doors stay byte-consistent.
 */
import {
  DEV_ONLY_REFUSAL_CODE,
  DEV_ONLY_REFUSAL_HTTP_STATUS,
  judgeDevOnlyAdmission,
} from '../contracts/dev-profile.js';

export type DevOnlyDispatchGateVerdict =
  | { readonly gate: 'allow' }
  | {
      readonly gate: 'refuse';
      readonly code: typeof DEV_ONLY_REFUSAL_CODE;
      readonly httpStatus: typeof DEV_ONLY_REFUSAL_HTTP_STATUS;
      readonly detail: string;
    };

export function evaluateDevOnlyDispatchGate(input: unknown): DevOnlyDispatchGateVerdict {
  const judgment = judgeDevOnlyAdmission(input);
  if (judgment.verdict === 'admit') {
    return { gate: 'allow' };
  }
  return {
    gate: 'refuse',
    code: judgment.code,
    httpStatus: judgment.httpStatus,
    detail: judgment.detail,
  };
}
