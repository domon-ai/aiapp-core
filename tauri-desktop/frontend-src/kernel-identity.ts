export interface DeclaredKernelSelection {
  kernelVersion: string;
  upstreamTag: string;
  upstreamCommit: string;
  targetHost: string;
  transformId: string;
  manifestSha256: string;
}

export interface RuntimeKernelProof {
  kernelMounted: true;
  loaderActive: boolean;
  loadedKernelSha256: string;
  loadedKernelByteSize: number;
  moduleGraphDigest: string;
  pluginHostSha256: string;
}

export interface VerifiedKernelIdentity {
  declaredSelection: DeclaredKernelSelection;
  runtimeProof: RuntimeKernelProof;
}

interface BundleManifestShape {
  bundledHostSha256?: unknown;
  declaredSelection?: {
    kernelVersion?: unknown;
    upstreamTag?: unknown;
    upstreamCommit?: unknown;
    targetHost?: unknown;
    transformId?: unknown;
    manifestSha256?: unknown;
  };
  executionTarget?: {
    kernelArtifactSha256?: unknown;
    kernelByteSize?: unknown;
    moduleGraphDigest?: unknown;
  };
}

class KernelIdentityError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'KernelIdentityError';
    this.code = code;
  }
}

function expectNonEmptyString(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new KernelIdentityError('kernel_identity_invalid', `Missing or invalid ${field} in bundle-manifest.json`);
  }
  return value;
}

async function computeSha256Prefixed(bytes: ArrayBuffer): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  const view = new Uint8Array(digest);
  let hex = '';
  for (let i = 0; i < view.length; i += 1) {
    const byte = view[i];
    if (byte === undefined) {
      throw new KernelIdentityError('kernel_digest_mismatch', 'kernel_digest_mismatch: unexpected digest read');
    }
    hex += byte.toString(16).padStart(2, '0');
  }
  return `sha256:${hex}`;
}

/**
 * Fetches the bundled manifest and the actual kernel script bytes at runtime,
 * verifies the loaded kernel digest and byte size against executionTarget,
 * and returns separated declaredSelection and runtimeProof objects.
 */
export async function resolveAndVerifyKernelIdentity(
  loaderActive: boolean,
): Promise<VerifiedKernelIdentity> {
  const [manifestRes, kernelRes] = await Promise.all([
    fetch('./bundle-manifest.json', { cache: 'no-store' }),
    fetch('./dsh-kernel-base.js', { cache: 'no-store' }),
  ]);

  if (!manifestRes.ok) {
    throw new KernelIdentityError(
      'kernel_manifest_fetch_failed',
      `Failed to fetch bundle-manifest.json: HTTP ${manifestRes.status}`,
    );
  }
  if (!kernelRes.ok) {
    throw new KernelIdentityError(
      'kernel_artifact_fetch_failed',
      `Failed to fetch dsh-kernel-base.js: HTTP ${kernelRes.status}`,
    );
  }

  const manifest = (await manifestRes.json()) as BundleManifestShape;
  const kernelBytes = await kernelRes.arrayBuffer();
  const loadedKernelByteSize = kernelBytes.byteLength;
  const loadedKernelSha256 = await computeSha256Prefixed(kernelBytes);

  const expectedSha256 = manifest.executionTarget?.kernelArtifactSha256;
  const expectedByteSize = manifest.executionTarget?.kernelByteSize;
  if (typeof expectedSha256 !== 'string' || typeof expectedByteSize !== 'number') {
    throw new KernelIdentityError(
      'kernel_digest_mismatch',
      'kernel_digest_mismatch: missing executionTarget.kernelArtifactSha256 or kernelByteSize',
    );
  }

  if (loadedKernelSha256 !== expectedSha256 || loadedKernelByteSize !== expectedByteSize) {
    throw new KernelIdentityError(
      'kernel_digest_mismatch',
      `kernel_digest_mismatch: expected (${expectedSha256}, ${expectedByteSize} bytes), got (${loadedKernelSha256}, ${loadedKernelByteSize} bytes)`,
    );
  }

  const sel = manifest.declaredSelection;
  if (!sel || typeof sel !== 'object') {
    throw new KernelIdentityError(
      'kernel_identity_invalid',
      'Missing declaredSelection in bundle-manifest.json',
    );
  }

  const declaredSelection: DeclaredKernelSelection = {
    kernelVersion: expectNonEmptyString(sel.kernelVersion, 'declaredSelection.kernelVersion'),
    upstreamTag: expectNonEmptyString(sel.upstreamTag, 'declaredSelection.upstreamTag'),
    upstreamCommit: expectNonEmptyString(sel.upstreamCommit, 'declaredSelection.upstreamCommit'),
    targetHost: expectNonEmptyString(sel.targetHost, 'declaredSelection.targetHost'),
    transformId: expectNonEmptyString(sel.transformId, 'declaredSelection.transformId'),
    manifestSha256: expectNonEmptyString(sel.manifestSha256, 'declaredSelection.manifestSha256'),
  };

  const moduleGraphDigest = expectNonEmptyString(
    manifest.executionTarget?.moduleGraphDigest,
    'executionTarget.moduleGraphDigest',
  );
  const pluginHostSha256 = expectNonEmptyString(
    manifest.bundledHostSha256,
    'bundledHostSha256',
  );

  return {
    declaredSelection,
    runtimeProof: {
      kernelMounted: true,
      loaderActive,
      loadedKernelSha256,
      loadedKernelByteSize,
      moduleGraphDigest,
      pluginHostSha256,
    },
  };
}
