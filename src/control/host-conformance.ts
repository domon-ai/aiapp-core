/**
 * Host Conformance Test Kit (barrel): deterministic, structured conformance
 * suites for host adapters of the four capabilities — AppData, Secrets,
 * CustomHostnames and ReleaseManifest — plus the P42 devProfile /
 * PluginIsolateDispatcher admission-consistency suite.
 *
 * Every suite takes the adapter under test via `ConformanceAdapterSource`
 * (a factory receiving the kit's deterministic clock, or a ready instance
 * plus the clock it was built with), runs a fixed list of named checks and
 * returns a `ConformanceSuiteReport` whose results are a discriminated union
 * with check id and deterministic diagnostics. `runHostConformance` runs any
 * subset of the four suites in fixed capability order and
 * `formatConformanceReports` renders byte-stable text. No check touches the
 * network, a port or the wall clock.
 */
import type { ConformanceSuiteReport } from './host-conformance/types.js';
import { runAppDataHostConformance, type AppDataConformanceInput } from './host-conformance/appdata.js';
import { runSecretsConformance, type SecretsConformanceInput } from './host-conformance/secrets.js';
import { runCustomHostnamesConformance, type CustomHostnamesConformanceInput } from './host-conformance/custom-hostnames.js';
import { runReleaseManifestConformance, type ReleaseManifestConformanceInput } from './host-conformance/release-manifest.js';
import {
  runDevProfileIsolateConsistency,
  type DevProfileIsolateConsistencyFaces,
  type DevProfileIsolateConsistencyInput,
} from './host-conformance/dev-profile-isolate.js';

export {
  CONFORMANCE_CLOCK_EPOCH_SECONDS,
  ConformanceCheckFailure,
  conformanceSuiteReport,
  createConformanceClock,
  describeCaught,
  expectEqual,
  expectAsyncError,
  expectError,
  expectTrue,
  formatConformanceReports,
  renderConformanceValue,
  resolveConformanceAdapter,
  runConformanceChecks,
  toAdapterSource,
} from './host-conformance/types.js';
export type {
  ConformanceAdapterSource,
  ConformanceCheck,
  ConformanceCheckFail,
  ConformanceCheckPass,
  ConformanceCheckResult,
  ConformanceClock,
  ConformanceDeps,
  ConformanceSuiteReport,
  ExpectedErrorShape,
  HostCapability,
} from './host-conformance/types.js';

export { runAppDataHostConformance } from './host-conformance/appdata.js';
export type { AppDataConformanceInput, ConformanceAppDataAdapter, ConformanceAppDataOpenIdentity, ConformanceAppDataScope } from './host-conformance/appdata.js';

export { runSecretsConformance } from './host-conformance/secrets.js';
export type { ConformanceSecretsAdapter, SecretsConformanceInput } from './host-conformance/secrets.js';

export { runCustomHostnamesConformance } from './host-conformance/custom-hostnames.js';
export type {
  ConformanceCustomHostnamesAdapter,
  ConformanceDispatchRefusal,
  ConformanceDispatchVerdict,
  ConformanceHostnameChallenge,
  ConformanceHostnameRecord,
  CustomHostnamesConformanceInput,
} from './host-conformance/custom-hostnames.js';

export { runReleaseManifestConformance } from './host-conformance/release-manifest.js';
export type {
  ConformanceReleaseManifestAdapter,
  ConformanceReleaseManifestAdmissionArgs,
  ReleaseManifestConformanceInput,
} from './host-conformance/release-manifest.js';

export { DEV_PROD_DIAGNOSTIC_SEVERITIES, DEV_PROD_PROD_SEMANTICS, validateDevProdSchemaConsistency } from './host-conformance/dev-prod-schema.js';
export type {
  DevProdDiagnostic,
  DevProdPolicyEntry,
  DevProdProdSemantics,
  DevProdSeverity,
  DevSchemaDoc,
  DevSchemaFieldDecl,
  DevSchemaFieldPresence,
  ProdSchemaDoc,
  ProdSchemaFieldDecl,
} from './host-conformance/dev-prod-schema.js';

export { runDevProfileIsolateConsistency, createDefaultDevProfileIsolateFaces } from './host-conformance/dev-profile-isolate.js';
export type {
  DevProfileIsolateConsistencyFaces,
  DevProfileIsolateConsistencyInput,
} from './host-conformance/dev-profile-isolate.js';

export interface HostConformanceInputs {
  readonly appdata?: AppDataConformanceInput;
  readonly secrets?: SecretsConformanceInput;
  readonly customHostnames?: CustomHostnamesConformanceInput;
  readonly releaseManifest?: ReleaseManifestConformanceInput;
  readonly devProfileIsolate?: DevProfileIsolateConsistencyInput;
}

/** Run any subset of the capability suites in fixed capability order. */
export async function runHostConformance(inputs: HostConformanceInputs): Promise<readonly ConformanceSuiteReport[]> {
  const reports: ConformanceSuiteReport[] = [];
  if (inputs.appdata !== undefined) reports.push(await runAppDataHostConformance(inputs.appdata));
  if (inputs.secrets !== undefined) reports.push(await runSecretsConformance(inputs.secrets));
  if (inputs.customHostnames !== undefined) reports.push(await runCustomHostnamesConformance(inputs.customHostnames));
  if (inputs.releaseManifest !== undefined) reports.push(await runReleaseManifestConformance(inputs.releaseManifest));
  if (inputs.devProfileIsolate !== undefined) {
    reports.push(await runDevProfileIsolateConsistency(inputs.devProfileIsolate));
  }
  return reports;
}
