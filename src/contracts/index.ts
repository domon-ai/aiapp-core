/**
 * aiapp-core contract layer: the shared interface for all kernel modules.
 *
 * Public surface:
 * - Types: Digest, ExportKind (incl. `'public-detail'`), PluginExportDecl,
 *   PluginManifest, AppPluginRef, SelectedPublicDetailExport, AppDeclaration,
 *   ArtifactRole (incl. `'public-detail'`), ArtifactRecord, CompositionLock,
 *   HostModule, KernelIdentity (`kernel-v1`), KernelUpstreamIdentity,
 *   KernelExecutionTarget, KernelExecutionModule, KernelAbiIdentity,
 *   KernelSdkMetadata, AppKernelTargetDecl, CompositionLockClassification
 * - Errors: ContractError
 * - Hashing: sha256Hex, canonicalJson, digestOf, digestOfJson
 * - Parsers & slot checks: parsePluginManifest, parseAppDeclaration,
 *   resolvePublicDetailSelection, parseCompositionLock,
 *   parseCompositionLockWithMigration, parseBuildInfo (trace-only
 *   `build-info.json`, outside the release identity), parseKernelIdentity,
 *   parseAppKernelTargetDecl
 * - Kernel identity & module graph: normalizeKernelModuleName,
 *   buildKernelExecutionModules, computeModuleGraphDigest,
 *   verifyExecutionModulesAgainstIdentity, computeKernelHostCacheKey,
 *   classifyCompositionLock, requireKernelV1Lock, assertNotHistoricalLock,
 *   deriveLegacyDshKernelPin
 * - Cross-document pinning: assertExactVersionMatch (exact version or refuse,
 *   no fallback)
 * - Build-time disk verification: verifyPluginManifestEntriesOnDisk
 */
export * from './errors.js';
export * from './hash.js';
export * from './kernel.js';
export * from './on-disk.js';
export * from './parse.js';
export * from './types.js';
export * from './versioning.js';
