/**
 * aiapp-core contract layer: the shared interface for all kernel modules.
 *
 * Public surface:
 * - Types: Digest, ExportKind (incl. `'public-detail'`), PluginExportDecl,
 *   PluginManifest, AppPluginRef, SelectedPublicDetailExport,
 *   AppPublicPageDecl, SelectedPublicPageExport, AppDeclaration,
 *   ArtifactRole (incl. `'public-detail'` and `` `public-page:${string}` ``),
 *   ArtifactRecord, CompositionLockPublicPage, CompositionLock,
 *   HostModule, KernelIdentity (`kernel-v1`), KernelUpstreamIdentity,
 *   KernelExecutionTarget, KernelExecutionModule, KernelAbiIdentity,
 *   KernelSdkMetadata, AppKernelTargetDecl, CompositionLockClassification
 * - Errors: ContractError
 * - Hashing: sha256Hex, canonicalJson, digestOf, digestOfJson
 * - Constants & public page helpers: MAX_PUBLIC_PAGES, PUBLIC_PAGE_ROLE_PREFIX,
 *   PUBLIC_PAGE_RESERVED_PATHS, PUBLIC_PAGE_RESERVED_PREFIXES,
 *   parsePublicPagePath, isValidPublicPagePath, publicPageArtifactRole
 * - Parsers & slot checks: parsePluginManifest, parseAppDeclaration,
 *   resolvePublicDetailSelection, resolvePublicPages, parseCompositionLock,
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
 * - Multi-source release manifests: signReleaseSourceManifest /
 *   verifyReleaseSourceSignature / crossVerifyReleaseManifestContents /
 *   assembleMultiSourceReleaseManifest (source-bound signatures, canonical
 *   digest cross-verification, conflict fail-closed, deterministic detection)
 * - Cross-plugin permissions: parseCrossPluginPermissions,
 *   evaluateCrossPluginPermissionMinimization (subset passes, superset
 *   rejected, undeclared calls fail closed, granularity classes distinct)
 * - Cross-plugin permission policy sets: createPermissionPolicySet,
 *   hotSwapPermissionPolicySet, reloadPermissionPolicySet (atomic hot-reload,
 *   initiation-time evidence, reload-failure rollback, monotonic revisions)
 * - Build-time disk verification: verifyPluginManifestEntriesOnDisk
 */
export * from './cross-plugin-permission.js';
export * from './permission-policy.js';
export * from './errors.js';
export * from './hash.js';
export * from './kernel.js';
export * from './on-disk.js';
export * from './parse.js';
export * from './plugin-manifest.js';
export * from './release-manifest-sources.js';
export * from './types.js';
export * from './version-range.js';
export * from './versioning.js';
