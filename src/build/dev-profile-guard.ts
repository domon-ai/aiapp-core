/**
 * Build-time zero-leak door: production release assembly refuses dev-only
 * artifacts fail-closed, by name.
 *
 * Pinned semantics (SPEC P40 Face B): a dev-only artifact NEVER enters a
 * production release assembly. The gate REJECTS the assembly outright with a
 * named `DevArtifactProductionLeakError` instead of silently stripping the
 * dev-only plans — a silent strip would drop a plugin's declared dev surface
 * without evidence and hide authoring mistakes (no silent repair). In the
 * `dev` environment the gate is a pass-through that carries dev-only plans.
 *
 * The accept/refuse decision itself is NOT made here: this door delegates to
 * the shared `judgeDevOnlyAdmission` judgment in the contracts layer — the
 * same function the runtime dispatch gate uses — so the build-time and
 * runtime doors cannot drift apart.
 */
import {
  DEV_ONLY_REFUSAL_CODE,
  judgeDevOnlyAdmission,
  parseDevProfile,
  parseReleaseEnvironment,
  type DevProfile,
} from '../contracts/dev-profile.js';
import { ContractError } from '../contracts/errors.js';
import { expectArray, expectKnownFields, expectNonEmptyString, expectObject } from '../contracts/validate.js';

export interface AssemblyArtifactPlan {
  readonly exportName: string;
  readonly artifactRole: string;
  /** Presence of a parsed devProfile marks dev-only artifact provenance. */
  readonly devProfile?: DevProfile;
}

const ASSEMBLY_PLAN_FIELDS = ['exportName', 'artifactRole', 'devProfile'] as const;

/** Named fail-closed refusal for a dev-only artifact proposed to a production release assembly. */
export class DevArtifactProductionLeakError extends ContractError {
  readonly code = DEV_ONLY_REFUSAL_CODE;
  readonly offendingExports: readonly string[];

  constructor(message: string, offendingExports: readonly string[] = []) {
    super(message);
    this.name = 'DevArtifactProductionLeakError';
    this.offendingExports = offendingExports;
  }
}

function parseAssemblyArtifactPlan(input: unknown, where: string): AssemblyArtifactPlan {
  const obj = expectObject(input, where);
  expectKnownFields(obj, where, [...ASSEMBLY_PLAN_FIELDS]);
  const missing = ASSEMBLY_PLAN_FIELDS.filter(
    (key) => key !== 'devProfile' && !Object.hasOwn(obj, key),
  );
  if (missing.length > 0) {
    throw new ContractError(
      `${where}: ${missing.map((key) => `missing field ${JSON.stringify(key)}`).join(', ')} ` +
        `(required fields: exportName, artifactRole; optional fields: devProfile)`,
    );
  }
  const exportName = expectNonEmptyString(obj.exportName, `${where}.exportName`);
  const artifactRole = expectNonEmptyString(obj.artifactRole, `${where}.artifactRole`);
  const devProfile =
    obj.devProfile === undefined
      ? undefined
      : parseDevProfile(obj.devProfile, `${where}.devProfile`);
  return {
    exportName,
    artifactRole,
    ...(devProfile !== undefined ? { devProfile } : {}),
  };
}

export function gateProductionAssemblyArtifacts(args: unknown): readonly AssemblyArtifactPlan[] {
  const obj = expectObject(args, 'gateProductionAssemblyArtifacts');
  expectKnownFields(obj, 'gateProductionAssemblyArtifacts', ['environment', 'artifacts']);
  const missing = ['environment', 'artifacts'].filter((key) => !Object.hasOwn(obj, key));
  if (missing.length > 0) {
    throw new ContractError(
      `gateProductionAssemblyArtifacts: ${missing.map((key) => `missing field ${JSON.stringify(key)}`).join(', ')}`,
    );
  }
  const environment = parseReleaseEnvironment(
    obj.environment,
    'gateProductionAssemblyArtifacts.environment',
  );
  const artifactsRaw = expectArray(
    obj.artifacts,
    'gateProductionAssemblyArtifacts.artifacts',
  );
  const plans = artifactsRaw.map((item, index) =>
    parseAssemblyArtifactPlan(item, `gateProductionAssemblyArtifacts.artifacts[${index}]`),
  );
  if (environment === 'dev') {
    return plans;
  }
  const offenders = plans
    .filter((plan) => plan.devProfile !== undefined)
    .map((plan) => plan.exportName)
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  if (offenders.length > 0) {
    const judgment = judgeDevOnlyAdmission({ environment, runtimeMode: 'dev-only' });
    const firstRefusal = judgment.verdict === 'refuse' ? judgment.detail : '';
    throw new DevArtifactProductionLeakError(
      `${DEV_ONLY_REFUSAL_CODE}: production release assembly refuses dev-only artifacts ` +
        `(offending exports: ${offenders.map((name) => JSON.stringify(name)).join(', ')}); ` +
        `all-or-nothing, nothing was admitted; ${firstRefusal}`,
      offenders,
    );
  }
  return plans;
}
