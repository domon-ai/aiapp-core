import { parseSafeJson, readBoundedResponseBytes, readBoundedResponseText, ResponseTooLargeError } from '../contracts/safe-json.js';

const MAX_MANIFEST_BYTES = 1024 * 1024;
const MAX_KERNEL_ARTIFACT_BYTES = 16 * 1024 * 1024;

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

export interface KernelIdentityEndpoints {
  /** Fetch URL for the bundled manifest (default `./bundle-manifest.json`). */
  readonly manifestUrl?: string;
  /** Fetch URL for the bundled kernel bytes (default `./dsh-kernel-base.js`). */
  readonly kernelUrl?: string;
}

class KernelIdentityError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'KernelIdentityError';
    this.code = code;
  }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function expectNonEmptyString(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new KernelIdentityError('kernel_identity_invalid', `Missing or invalid ${field} in bundle-manifest.json`);
  }
  return value;
}

/**
 * Strict boundary parse of the fetched manifest document: a non-object or
 * unparsable document is a named refusal carrying a fixed sentence — never the
 * raw JSON.parse prose (V8 embeds a snippet of the document) and never a
 * TypeError from downstream property access on a foreign shape.
 */
function parseManifestDocument(raw: unknown): Record<string, unknown> {
  if (!isPlainRecord(raw)) {
    throw new KernelIdentityError('kernel_manifest_invalid', 'bundle-manifest.json must be a JSON object');
  }
  return raw;
}

async function computeSha256Prefixed(bytes: Uint8Array): Promise<string> {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const digest = await crypto.subtle.digest('SHA-256', copy);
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
function isRedirectOrFailure(res: Response): boolean {
  return !res.ok || res.type === 'opaqueredirect' || (res.status >= 300 && res.status < 400);
}

const KERNEL_FETCH_TIMEOUT_MS = 15_000;

export async function resolveAndVerifyKernelIdentity(
  loaderActive: boolean,
  endpoints?: KernelIdentityEndpoints,
): Promise<VerifiedKernelIdentity> {
  const [manifestRes, kernelRes] = await Promise.all([
    fetch(endpoints?.manifestUrl ?? './bundle-manifest.json', {
      cache: 'no-store',
      redirect: 'manual',
      signal: AbortSignal.timeout(KERNEL_FETCH_TIMEOUT_MS),
    }),
    fetch(endpoints?.kernelUrl ?? './dsh-kernel-base.js', {
      cache: 'no-store',
      redirect: 'manual',
      signal: AbortSignal.timeout(KERNEL_FETCH_TIMEOUT_MS),
    }),
  ]);

  if (isRedirectOrFailure(manifestRes)) {
    await Promise.all([
      manifestRes.body?.cancel().catch(() => undefined),
      kernelRes.body?.cancel().catch(() => undefined),
    ]);
    throw new KernelIdentityError(
      'kernel_manifest_fetch_failed',
      `Failed to fetch bundle-manifest.json: HTTP ${manifestRes.status}`,
    );
  }
  if (isRedirectOrFailure(kernelRes)) {
    await Promise.all([
      manifestRes.body?.cancel().catch(() => undefined),
      kernelRes.body?.cancel().catch(() => undefined),
    ]);
    throw new KernelIdentityError(
      'kernel_artifact_fetch_failed',
      `Failed to fetch dsh-kernel-base.js: HTTP ${kernelRes.status}`,
    );
  }

  let manifestDocument: unknown;
  try {
    manifestDocument = parseSafeJson(await readBoundedResponseText(manifestRes, MAX_MANIFEST_BYTES));
  } catch {
    await kernelRes.body?.cancel().catch(() => undefined);
    throw new KernelIdentityError(
      'kernel_manifest_invalid',
      'bundle-manifest.json is not a parseable JSON document',
    );
  }
  let manifest: Record<string, unknown>;
  try {
    manifest = parseManifestDocument(manifestDocument);
  } catch (err) {
    await kernelRes.body?.cancel().catch(() => undefined);
    throw err;
  }
  let kernelBytes: Uint8Array;
  try {
    kernelBytes = await readBoundedResponseBytes(kernelRes, MAX_KERNEL_ARTIFACT_BYTES);
  } catch (err) {
    if (err instanceof ResponseTooLargeError) {
      throw new KernelIdentityError(
        'kernel_artifact_fetch_failed',
        `dsh-kernel-base.js exceeded the ${MAX_KERNEL_ARTIFACT_BYTES}-byte read budget`,
      );
    }
    throw err;
  }
  const loadedKernelByteSize = kernelBytes.byteLength;
  const loadedKernelSha256 = await computeSha256Prefixed(kernelBytes);

  const executionTarget = manifest['executionTarget'];
  if (!isPlainRecord(executionTarget)) {
    throw new KernelIdentityError(
      'kernel_digest_mismatch',
      'kernel_digest_mismatch: missing executionTarget.kernelArtifactSha256 or kernelByteSize',
    );
  }
  const expectedSha256 = executionTarget['kernelArtifactSha256'];
  const expectedByteSize = executionTarget['kernelByteSize'];
  if (
    typeof expectedSha256 !== 'string' ||
    typeof expectedByteSize !== 'number' ||
    !Number.isSafeInteger(expectedByteSize) ||
    expectedByteSize < 0
  ) {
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

  const sel = manifest['declaredSelection'];
  if (!isPlainRecord(sel)) {
    throw new KernelIdentityError(
      'kernel_identity_invalid',
      'Missing declaredSelection in bundle-manifest.json',
    );
  }

  const declaredSelection: DeclaredKernelSelection = {
    kernelVersion: expectNonEmptyString(sel['kernelVersion'], 'declaredSelection.kernelVersion'),
    upstreamTag: expectNonEmptyString(sel['upstreamTag'], 'declaredSelection.upstreamTag'),
    upstreamCommit: expectNonEmptyString(sel['upstreamCommit'], 'declaredSelection.upstreamCommit'),
    targetHost: expectNonEmptyString(sel['targetHost'], 'declaredSelection.targetHost'),
    transformId: expectNonEmptyString(sel['transformId'], 'declaredSelection.transformId'),
    manifestSha256: expectNonEmptyString(sel['manifestSha256'], 'declaredSelection.manifestSha256'),
  };

  const moduleGraphDigest = expectNonEmptyString(
    executionTarget['moduleGraphDigest'],
    'executionTarget.moduleGraphDigest',
  );
  const pluginHostSha256 = expectNonEmptyString(
    manifest['bundledHostSha256'],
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
