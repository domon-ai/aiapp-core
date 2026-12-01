/**
 * Independent black-box audit boundary for Worker Loader module sampling.
 *
 * Never trusts HTTP response echoes or self-reported digest objects as sole
 * evidence. Instead, it intercepts the exact `gateway.mjs` module and wire
 * dispatch bodies crossing the `Miniflare` boundary while delegating all real
 * execution unchanged to `workerd`, then independently evaluates `gateway.mjs`
 * against an in-process spy `env.LOADER` to extract and SHA-256 hash the exact
 * `workerCode.modules` bytes provided to `env.LOADER.get(hostKey, getCode)`.
 */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

import { repoRoot } from './crossApp.js';

export interface AuditedModuleSample {
  name: string;
  digest: string;
  byteSize: number;
  rawText: string;
}

export interface SampledLoaderInvocation {
  index: number;
  hostKey: string;
  mainModule: string;
  compatibilityDate: string | null;
  compatibilityFlags: string[];
  modules: Record<string, AuditedModuleSample>;
  moduleNames: string[];
  /** Independent SHA-256 over canonical sorted [moduleName, digest] entries. */
  moduleGraphDigest: string;
  /** Raw JSON payload sent over dispatchFetch to gateway.mjs. */
  wirePayload: Record<string, unknown>;
  /** Raw LoaderDispatchRequest passed into gateway.dispatch(req). */
  gatewayRequest: Record<string, unknown> | null;
}

export interface AuditedLoaderGateway {
  /** Real LoaderGateway surface (pass directly to startDevServer({ gateway })). */
  dispatch(req: Record<string, unknown>): Promise<Record<string, unknown>>;
  stats(): Record<string, unknown>;
  /** Z4 observation surface: defensive copy of most recent dispatch's raw module bytes + audit. */
  lastDispatchModuleSample(): Record<string, unknown> | null;
  dispose(): Promise<void>;
  /** Number of wire dispatches observed crossing into Miniflare. */
  wireDispatchCount(): number;
  /** Raw gateway.mjs source captured from Miniflare constructor options. */
  gatewayModuleSource(): string;
  /** Independently replay captured wire dispatch at `index` against spy LOADER. */
  sampleLoaderModulesAt(index: number): Promise<SampledLoaderInvocation>;
  /** Independently sample the most recent wire dispatch's LOADER.get modules. */
  sampleLastLoaderModules(): Promise<SampledLoaderInvocation>;
}

interface InternalAuditCapture {
  gatewayModules: Array<{ type?: string; path?: string; contents?: string | Uint8Array }> | null;
  wireDispatches: Array<{ url: string; body: string | null }>;
}

const AUDIT_REGISTRY_KEY = '__AIAPP_Z6_MINIFLARE_AUDIT_REGISTRY__';

function getAuditRegistry(): Map<string, InternalAuditCapture> {
  const g = globalThis as Record<string, unknown>;
  let map = g[AUDIT_REGISTRY_KEY] as Map<string, InternalAuditCapture> | undefined;
  if (!(map instanceof Map)) {
    map = new Map<string, InternalAuditCapture>();
    g[AUDIT_REGISTRY_KEY] = map;
  }
  return map;
}

let auditCounter = 0;

export function sha256Buffer(data: Buffer | Uint8Array | string): string {
  const buf = typeof data === 'string' ? Buffer.from(data, 'utf8') : Buffer.from(data);
  return `sha256:${createHash('sha256').update(buf).digest('hex')}`;
}

export function normalizeHexDigest(digest: string): string {
  return digest.startsWith('sha256:') ? digest.slice('sha256:'.length) : digest;
}

/**
 * Independently read and SHA-256 hash an arbitrary file on disk.
 */
export function hashDiskFile(
  filePath: string,
): { path: string; digest: string; byteSize: number; bytes: Buffer } {
  const bytes = readFileSync(filePath);
  return {
    path: filePath,
    digest: sha256Buffer(bytes),
    byteSize: bytes.byteLength,
    bytes,
  };
}

/**
 * Independently read and SHA-256 hash a content-addressed artifact file from
 * `<workDir>/artifacts/<hex>` on disk.
 */
export function hashDiskArtifact(
  workDir: string,
  expectedDigest: string,
): { path: string; digest: string; byteSize: number; bytes: Buffer } {
  const filePath = join(workDir, 'artifacts', normalizeHexDigest(expectedDigest));
  return hashDiskFile(filePath);
}

function extractModuleBytes(spec: unknown): { bytes: Buffer; rawText: string } {
  if (typeof spec === 'string') {
    const bytes = Buffer.from(spec, 'utf8');
    return { bytes, rawText: spec };
  }
  if (spec instanceof Uint8Array) {
    const bytes = Buffer.from(spec);
    return { bytes, rawText: bytes.toString('utf8') };
  }
  if (spec !== null && typeof spec === 'object') {
    const rec = spec as Record<string, unknown>;
    for (const key of ['js', 'cjs', 'text', 'json']) {
      const val = rec[key];
      if (typeof val === 'string') {
        const bytes = Buffer.from(val, 'utf8');
        return { bytes, rawText: val };
      }
    }
    for (const key of ['data', 'wasm', 'bytes']) {
      const val = rec[key];
      if (val instanceof Uint8Array) {
        const bytes = Buffer.from(val);
        return { bytes, rawText: bytes.toString('utf8') };
      }
    }
  }
  const serialized = JSON.stringify(spec ?? null);
  const bytes = Buffer.from(serialized, 'utf8');
  return { bytes, rawText: serialized };
}

/**
 * Compute a deterministic independent digest over all module names & SHA-256
 * hashes handed to `env.LOADER.get`.
 */
export function computeIndependentModuleGraphDigest(
  modules: Record<string, Pick<AuditedModuleSample, 'digest' | 'byteSize'>>,
): string {
  const sortedNames = Object.keys(modules).sort();
  const canonical = sortedNames.map((name) => [name, modules[name]!.digest, modules[name]!.byteSize]);
  return sha256Buffer(JSON.stringify(canonical));
}

/**
 * Create a REAL workerd-backed LoaderGateway wrapped at the Miniflare boundary
 * so every dispatch runs in real workerd while the test can independently
 * sample the exact `workerCode.modules` passed to `env.LOADER.get`.
 */
export async function createAuditedLoaderGateway(): Promise<AuditedLoaderGateway> {
  const sessionId = `z6audit-${++auditCounter}-${Date.now()}`;
  const capture: InternalAuditCapture = {
    gatewayModules: null,
    wireDispatches: [],
  };
  const registry = getAuditRegistry();
  registry.set(sessionId, capture);

  const proxyUrl = pathToFileURL(
    join(repoRoot, 'tests', 'helpers', `__audit_miniflare_${sessionId}.mjs`),
  ).href;

  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (
        specifier === 'miniflare' &&
        typeof context.parentURL === 'string' &&
        context.parentURL.includes(`z6audit=${sessionId}`)
      ) {
        return { url: proxyUrl, shortCircuit: true };
      }
      return nextResolve(specifier, context);
    },
    load(url, context, nextLoad) {
      if (url === proxyUrl) {
        return {
          format: 'module',
          shortCircuit: true,
          source: `
            import { Miniflare as RealMiniflare } from 'miniflare';
            export class Miniflare extends RealMiniflare {
              constructor(opts) {
                super(opts);
                const reg = globalThis[${JSON.stringify(AUDIT_REGISTRY_KEY)}];
                const cap = reg && reg.get(${JSON.stringify(sessionId)});
                if (cap) {
                  cap.gatewayModules = Array.isArray(opts && opts.modules) ? opts.modules : null;
                }
                const origDispatchFetch = this.dispatchFetch.bind(this);
                this.dispatchFetch = async (input, init) => {
                  if (cap) {
                    cap.wireDispatches.push({
                      url: String(input),
                      body: typeof (init && init.body) === 'string' ? init.body : null,
                    });
                  }
                  return origDispatchFetch(input, init);
                };
              }
            }
          `,
        };
      }
      return nextLoad(url, context);
    },
  });

  let realGateway: {
    dispatch(req: Record<string, unknown>): Promise<Record<string, unknown>>;
    stats(): Record<string, unknown>;
    lastDispatchModuleSample?: () => Record<string, unknown> | null;
    dispose(): Promise<void>;
  };

  try {
    const loaderUrl = `${pathToFileURL(join(repoRoot, 'src', 'runtime', 'loader', 'index.ts')).href}?z6audit=${sessionId}`;
    const loaderMod = (await import(loaderUrl)) as {
      createLoaderGateway: () => Promise<typeof realGateway>;
    };
    realGateway = await loaderMod.createLoaderGateway();
  } catch (err) {
    hooks.deregister();
    registry.delete(sessionId);
    throw err;
  }

  const gatewayRequests: Array<Record<string, unknown>> = [];

  function getGatewayModuleSource(): string {
    const first = capture.gatewayModules?.[0];
    if (!first || first.contents === undefined) {
      throw new Error('kernelAudit: failed to capture gateway.mjs source from Miniflare constructor');
    }
    return typeof first.contents === 'string'
      ? first.contents
      : Buffer.from(first.contents).toString('utf8');
  }

  async function sampleLoaderModulesAt(index: number): Promise<SampledLoaderInvocation> {
    const wire = capture.wireDispatches[index];
    if (!wire || typeof wire.body !== 'string') {
      throw new Error(
        `kernelAudit: no wire dispatch recorded at index ${index} (total: ${capture.wireDispatches.length})`,
      );
    }

    const gwSource = getGatewayModuleSource();
    const gwModuleUrl = `data:text/javascript;base64,${Buffer.from(gwSource, 'utf8').toString('base64')}`;
    const gwMod = (await import(gwModuleUrl)) as {
      default?: {
        fetch?: (req: Request, env: Record<string, unknown>) => Promise<Response>;
      };
    };
    if (typeof gwMod.default?.fetch !== 'function') {
      throw new Error('kernelAudit: captured gateway.mjs does not export default.fetch');
    }

    let capturedHostKey: string | null = null;
    let capturedWorkerCode: Record<string, unknown> | null = null;

    const spyEnv = {
      LOADER: {
        get(hostKey: string, getCode: () => Promise<Record<string, unknown>>) {
          capturedHostKey = hostKey;
          return {
            getEntrypoint() {
              return {
                async fetch() {
                  capturedWorkerCode = await getCode();
                  return new Response('{}', {
                    status: 200,
                    headers: { 'content-type': 'application/json' },
                  });
                },
              };
            },
          };
        },
      },
    };

    const replayReq = new Request(wire.url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: wire.body,
    });
    await gwMod.default.fetch(replayReq, spyEnv);

    if (capturedHostKey === null || capturedWorkerCode === null) {
      throw new Error(
        `kernelAudit: gateway.mjs did not invoke env.LOADER.get(hostKey, getCode) for wire dispatch #${index}`,
      );
    }

    const wc = capturedWorkerCode as Record<string, unknown>;
    const rawModules = wc['modules'];
    if (rawModules === null || typeof rawModules !== 'object' || Array.isArray(rawModules)) {
      throw new Error(
        `kernelAudit: workerCode.modules is missing or not an object for wire dispatch #${index}`,
      );
    }

    const modules: Record<string, AuditedModuleSample> = {};
    for (const [name, spec] of Object.entries(rawModules as Record<string, unknown>)) {
      const { bytes, rawText } = extractModuleBytes(spec);
      modules[name] = {
        name,
        digest: sha256Buffer(bytes),
        byteSize: bytes.byteLength,
        rawText,
      };
    }

    const moduleNames = Object.keys(modules).sort();
    const wirePayload = JSON.parse(wire.body) as Record<string, unknown>;
    const compatFlags = Array.isArray(wc['compatibilityFlags'])
      ? (wc['compatibilityFlags'] as unknown[]).map(String)
      : [];

    return {
      index,
      hostKey: capturedHostKey,
      mainModule: typeof wc['mainModule'] === 'string' ? wc['mainModule'] : '',
      compatibilityDate: typeof wc['compatibilityDate'] === 'string' ? wc['compatibilityDate'] : null,
      compatibilityFlags: compatFlags,
      modules,
      moduleNames,
      moduleGraphDigest: computeIndependentModuleGraphDigest(modules),
      wirePayload,
      gatewayRequest: gatewayRequests[index] ?? null,
    };
  }

  return {
    async dispatch(req: Record<string, unknown>): Promise<Record<string, unknown>> {
      gatewayRequests.push({ ...req });
      return realGateway.dispatch(req);
    },
    stats(): Record<string, unknown> {
      return realGateway.stats();
    },
    lastDispatchModuleSample(): Record<string, unknown> | null {
      return typeof realGateway.lastDispatchModuleSample === 'function'
        ? realGateway.lastDispatchModuleSample()
        : null;
    },
    async dispose(): Promise<void> {
      try {
        await realGateway.dispose();
      } finally {
        hooks.deregister();
        registry.delete(sessionId);
      }
    },
    wireDispatchCount(): number {
      return capture.wireDispatches.length;
    },
    gatewayModuleSource: getGatewayModuleSource,
    sampleLoaderModulesAt,
    async sampleLastLoaderModules(): Promise<SampledLoaderInvocation> {
      if (capture.wireDispatches.length === 0) {
        throw new Error('kernelAudit: no wire dispatches have been recorded yet');
      }
      return sampleLoaderModulesAt(capture.wireDispatches.length - 1);
    },
  };
}

/**
 * Find the DSH kernel artifact entry in a composition lock. Prefers an explicit
 * target-specific role (e.g. `dsh-kernel-workerd` / `dsh-kernel-target`) if Z1/Z2
 * introduce one, falling back to `dsh-kernel-base`.
 */
export function findLockKernelArtifact(
  lock: { artifacts?: Array<{ role: string; digest: string; byteSize?: number }> },
): { role: string; digest: string; byteSize?: number } | undefined {
  const artifacts = lock.artifacts ?? [];
  return (
    artifacts.find((a) => a.role === 'dsh-kernel-workerd' || a.role === 'dsh-kernel-target') ??
    artifacts.find((a) => a.role === 'dsh-kernel-base')
  );
}

/**
 * Find the DSH kernel module inside `workerCode.modules` handed to `env.LOADER.get`.
 */
export function findSampledKernelModule(
  sample: SampledLoaderInvocation,
): AuditedModuleSample | undefined {
  return (
    sample.modules['dsh-kernel-base.js'] ??
    sample.modules['dsh-kernel-workerd.js'] ??
    sample.modules['dsh-kernel.js'] ??
    Object.values(sample.modules).find((m) => m.name.includes('dsh-kernel'))
  );
}

/**
 * Extract the reported execution kernel digest from an HTTP response `dshKernel`
 * object (supporting both current `runtimeArtifactSha256` and explicit R7 target
 * execution fields if added by Z1/Z4).
 */
export function extractReportedExecutionKernelSha(
  dshKernel: Record<string, unknown> | undefined,
): string | undefined {
  if (!dshKernel) return undefined;
  for (const field of [
    'executionArtifactSha256',
    'executedKernelSha256',
    'targetRuntimeArtifactSha256',
    'workerdArtifactSha256',
    'runtimeArtifactSha256',
  ]) {
    const val = dshKernel[field];
    if (typeof val === 'string' && val.startsWith('sha256:')) {
      return val;
    }
  }
  return undefined;
}
