/**
 * Plugin `devProfile` contract: the exact-key discriminated union declaring
 * plugin development-only surface (`devEntry` module plus named `devFixtures`).
 *
 * The union discriminates on `runtimeMode` and admits exactly one member,
 * `runtimeMode: 'dev-only'` — the family has no production member, so every
 * other `runtimeMode` value is refused by name. Documents are fail-closed:
 * unknown keys, missing keys, wrong types, duplicate fixture names and
 * escaping entry paths throw `ContractError`; nothing is silently repaired.
 *
 * The same module hosts the shared dev-only admission judgment used by BOTH
 * zero-leak doors (build-time release assembly and runtime dispatch), so the
 * two gates cannot drift: refuse iff a `dev-only` artifact is admitted or
 * dispatched outside the `dev` environment, with a pinned refusal code and
 * the 403 forbidden class (a dev-only artifact outside dev is forbidden
 * outright, never a 409 conflict).
 */
import { ContractError } from './errors.js';
import {
  ID_PATTERN,
  expectArray,
  expectKnownFields,
  expectNonEmptyString,
  expectObject,
  expectSafePluginEntry,
  fmt,
} from './validate.js';

export const DEV_PROFILE_RUNTIME_MODES = ['dev-only'] as const;
export type DevProfileRuntimeMode = (typeof DEV_PROFILE_RUNTIME_MODES)[number];

export const RELEASE_ENVIRONMENTS = ['dev', 'production'] as const;
export type ReleaseEnvironment = (typeof RELEASE_ENVIRONMENTS)[number];

export const DEV_ONLY_REFUSAL_CODE = 'dev-only-artifact-outside-dev' as const;
export const DEV_ONLY_REFUSAL_HTTP_STATUS = 403 as const;

export interface DevFixtureDecl {
  readonly name: string;
  readonly entry: string;
}

export interface DevProfile {
  readonly runtimeMode: DevProfileRuntimeMode;
  readonly devEntry: string;
  readonly devFixtures: readonly DevFixtureDecl[];
}

export interface DevOnlyAdmissionRefusal {
  readonly verdict: 'refuse';
  readonly code: typeof DEV_ONLY_REFUSAL_CODE;
  readonly httpStatus: typeof DEV_ONLY_REFUSAL_HTTP_STATUS;
  readonly detail: string;
}

export type DevOnlyAdmission = { readonly verdict: 'admit' } | DevOnlyAdmissionRefusal;

const DEV_PROFILE_FIELDS = ['runtimeMode', 'devEntry', 'devFixtures'] as const;
const DEV_FIXTURE_FIELDS = ['name', 'entry'] as const;

export function parseRuntimeMode(input: unknown, where = 'runtimeMode'): DevProfileRuntimeMode {
  if (input !== 'dev-only') {
    throw new ContractError(
      `${where}: expected runtimeMode "dev-only" (the devProfile family admits exactly ${DEV_PROFILE_RUNTIME_MODES.map((mode) => JSON.stringify(mode)).join(', ')}), got ${fmt(input)}`,
    );
  }
  return input;
}

export function parseReleaseEnvironment(input: unknown, where = 'environment'): ReleaseEnvironment {
  if (input !== 'dev' && input !== 'production') {
    throw new ContractError(
      `${where}: expected a release environment ${RELEASE_ENVIRONMENTS.map((env) => JSON.stringify(env)).join(' or ')}, got ${fmt(input)}`,
    );
  }
  return input;
}

function expectRequiredFields(
  obj: Record<string, unknown>,
  where: string,
  required: readonly string[],
): void {
  const missing = required.filter((key) => !Object.hasOwn(obj, key));
  if (missing.length > 0) {
    throw new ContractError(
      `${where}: ${missing.map((key) => `missing field ${JSON.stringify(key)}`).join(', ')} ` +
        `(required fields: ${required.join(', ')})`,
    );
  }
}

function parseDevFixture(input: unknown, where: string): DevFixtureDecl {
  const obj = expectObject(input, where);
  expectKnownFields(obj, where, [...DEV_FIXTURE_FIELDS]);
  expectRequiredFields(obj, where, [...DEV_FIXTURE_FIELDS]);
  const name = expectNonEmptyString(obj.name, `${where}.name`);
  if (!ID_PATTERN.test(name)) {
    throw new ContractError(
      `${where}.name: expected a fixture name matching ${ID_PATTERN}, got ${JSON.stringify(name)}`,
    );
  }
  const entry = expectSafePluginEntry(obj.entry, `${where}.entry`);
  return { name, entry };
}

export function parseDevProfile(input: unknown, where = 'devProfile'): DevProfile {
  const obj = expectObject(input, where);
  expectKnownFields(obj, where, [...DEV_PROFILE_FIELDS]);
  expectRequiredFields(obj, where, [...DEV_PROFILE_FIELDS]);
  const runtimeMode = parseRuntimeMode(obj.runtimeMode, `${where}.runtimeMode`);
  const devEntry = expectSafePluginEntry(obj.devEntry, `${where}.devEntry`);
  const fixturesRaw = expectArray(obj.devFixtures, `${where}.devFixtures`);
  const seenNames = new Set<string>();
  const devFixtures = fixturesRaw.map((item, index) => {
    const fixture = parseDevFixture(item, `${where}.devFixtures[${index}]`);
    if (seenNames.has(fixture.name)) {
      throw new ContractError(
        `${where}.devFixtures[${index}]: duplicate fixture name ${JSON.stringify(fixture.name)} (must be unique)`,
      );
    }
    seenNames.add(fixture.name);
    return fixture;
  });
  devFixtures.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  return { runtimeMode, devEntry, devFixtures };
}

function devOnlyAdmissionDetail(environment: ReleaseEnvironment): string {
  return (
    `dev-only artifact cannot be admitted outside the dev environment ` +
    `(environment=${JSON.stringify(environment)}, runtimeMode=${JSON.stringify('dev-only')})`
  );
}

/**
 * The single dev-only admission judgment shared by the build-time assembly
 * gate and the runtime dispatch gate: refuse exactly when a `dev-only`
 * artifact leaves the `dev` environment. Everything else — any environment
 * with a non-dev-only artifact, or a dev environment with any artifact —
 * admits.
 */
export function judgeDevOnlyAdmission(input: unknown): DevOnlyAdmission {
  const obj = expectObject(input, 'judgeDevOnlyAdmission');
  expectKnownFields(obj, 'judgeDevOnlyAdmission', ['environment', 'runtimeMode']);
  expectRequiredFields(obj, 'judgeDevOnlyAdmission', ['environment']);
  const environment = parseReleaseEnvironment(obj.environment, 'judgeDevOnlyAdmission.environment');
  const runtimeMode =
    obj.runtimeMode === undefined
      ? undefined
      : parseRuntimeMode(obj.runtimeMode, 'judgeDevOnlyAdmission.runtimeMode');
  if (runtimeMode === 'dev-only' && environment !== 'dev') {
    return {
      verdict: 'refuse',
      code: DEV_ONLY_REFUSAL_CODE,
      httpStatus: DEV_ONLY_REFUSAL_HTTP_STATUS,
      detail: devOnlyAdmissionDetail(environment),
    };
  }
  return { verdict: 'admit' };
}
