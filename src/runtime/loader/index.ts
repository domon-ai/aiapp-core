import { Miniflare } from 'miniflare';

import { canonicalJson, sha256Hex } from '../../contracts/index.js';
import type { Digest } from '../../contracts/index.js';
import type { SyntheticUser } from '../identity.js';

export interface HostCallContext {
  user: SyntheticUser | null;
  caller: { appId: string; environment: string; releaseId: string } | null;
  provider: { appId: string; environment: string; releaseId: string };
}

export interface HostRunConfig {
  compatibilityDate: '2026-07-12';
  compatibilityFlags: ['nodejs_compat'];
  limits: { cpuMs: number; subRequests: number };
  globalOutbound: null;
}

export const HOST_RUN_CONFIG: HostRunConfig = {
  compatibilityDate: '2026-07-12',
  compatibilityFlags: ['nodejs_compat'],
  limits: { cpuMs: 5000, subRequests: 0 },
  globalOutbound: null,
};

Object.freeze(HOST_RUN_CONFIG.compatibilityFlags);
Object.freeze(HOST_RUN_CONFIG.limits);
Object.freeze(HOST_RUN_CONFIG);

export interface HostKeyInit {
  appId: string;
  environment: string;
  kernel: string;
  hostArtifactDigest: Digest;
  hostInterfaceVersion: number;
  runConfig: HostRunConfig;
}

/**
 * Compute a deterministic dynamic-worker key from the host tuple and run config.
 * Independent of request origin, aliases, static themes, or releaseId.
 */
export function computeHostKey(init: HostKeyInit): string {
  const normalizedInit: HostKeyInit = {
    appId: init.appId,
    environment: init.environment,
    kernel: init.kernel,
    hostArtifactDigest: init.hostArtifactDigest,
    hostInterfaceVersion: init.hostInterfaceVersion,
    runConfig: {
      compatibilityDate: init.runConfig.compatibilityDate,
      compatibilityFlags: [...init.runConfig.compatibilityFlags] as ['nodejs_compat'],
      limits: {
        cpuMs: init.runConfig.limits.cpuMs,
        subRequests: init.runConfig.limits.subRequests,
      },
      globalOutbound: init.runConfig.globalOutbound,
    },
  };
  return `aiapp-host:${sha256Hex(canonicalJson(normalizedInit))}`;
}

export interface LoaderDispatchRequest {
  hostKey: string;
  hostSource: string;
  service: string;
  input: unknown;
  context?: HostCallContext;
}

export interface LoaderDispatchResult {
  status: number;
  body: string;
  loaderGets: number;
  loaderBinds: number;
  codeFetches: number;
}

export interface LoaderGatewayStats {
  loaderGets: number;
  loaderBinds: number;
  codeFetches: number;
  boundKeys: string[];
}

export interface LoaderGateway {
  dispatch(req: LoaderDispatchRequest): Promise<LoaderDispatchResult>;
  stats(): LoaderGatewayStats;
  dispose(): Promise<void>;
}

const CONTRACT_VIOLATION_PREFIX = '{"error":"host bundle violates the HostModule contract:';

const WRAPPER_SOURCE = `
export default {
  async fetch(req) {
    const url = new URL(req.url);
    const service = decodeURIComponent(url.pathname.replace(/^\\/+/, ''));
    let host;
    try {
      const mod = await import('./host.js');
      host = mod.default;
    } catch (err) {
      return Response.json(
        {
          error:
            'host bundle violates the HostModule contract: default export must expose a "services" record (artifact import failed: ' +
            ((err && err.message) || String(err)) +
            ')',
        },
        { status: 500 },
      );
    }
    if (
      !host ||
      typeof host !== 'object' ||
      typeof host.services !== 'object' ||
      host.services === null ||
      Array.isArray(host.services)
    ) {
      return Response.json(
        { error: 'host bundle violates the HostModule contract: default export must expose a "services" record' },
        { status: 500 },
      );
    }
    const fn = Object.hasOwn(host.services, service) ? host.services[service] : undefined;
    if (typeof fn !== 'function') {
      return Response.json({ error: 'host service not found: ' + service }, { status: 404 });
    }
    let input;
    try {
      input = await req.json();
    } catch {
      return Response.json({ error: 'invalid JSON body' }, { status: 400 });
    }
    const rawContext = req.headers.get('x-aiapp-internal-context');
    let trustedContext = null;
    if (rawContext) {
      try {
        trustedContext = JSON.parse(rawContext);
      } catch {
        return Response.json({ error: 'invalid internal context' }, { status: 400 });
      }
    }
    try {
      const result = await fn(input, trustedContext);
      if (result === undefined) {
        return new Response('', { status: 200, headers: { 'content-type': 'application/json' } });
      }
      return Response.json(result);
    } catch (err) {
      return Response.json(
        { error: 'host service error: ' + ((err && err.message) || String(err)) },
        { status: 500 },
      );
    }
  },
};
`;

const GATEWAY_SOURCE = `
let loaderGets = 0;
let loaderBinds = 0;
let codeFetches = 0;
const WRAPPER = ${JSON.stringify(WRAPPER_SOURCE)};
const RUN_CONFIG = ${JSON.stringify(HOST_RUN_CONFIG)};
const CONTRACT_VIOLATION_PREFIX = ${JSON.stringify(CONTRACT_VIOLATION_PREFIX)};

export default {
  async fetch(req, env) {
    const { hostKey, hostSource, service, input, context } = await req.json();
    let didLoad = false;
    loaderGets += 1;
    const workerCode = {
      compatibilityDate: RUN_CONFIG.compatibilityDate,
      compatibilityFlags: RUN_CONFIG.compatibilityFlags,
      mainModule: 'main.js',
      modules: {
        'host.js': { js: hostSource },
        'main.js': { js: WRAPPER },
      },
      env: {},
      globalOutbound: RUN_CONFIG.globalOutbound,
      limits: RUN_CONFIG.limits,
    };
    const stub = env.LOADER.get(hostKey, async () => {
      codeFetches += 1;
      didLoad = true;
      return workerCode;
    });
    let res;
    let body;
    try {
      const headers = { 'content-type': 'application/json' };
      if (context !== undefined) {
        headers['x-aiapp-internal-context'] = JSON.stringify(context);
      }
      res = await stub.getEntrypoint().fetch(
        'https://host.invalid/' + encodeURIComponent(service),
        {
          method: 'POST',
          headers,
          body: JSON.stringify(input),
        },
      );
      body = await res.text();
    } catch (err) {
      const msg = (err && err.message) || String(err);
      return Response.json({
        status: 500,
        body: JSON.stringify({
          error:
            'host bundle violates the HostModule contract: default export must expose a "services" record (worker load failed: ' +
            msg +
            ')',
        }),
        loaderGets,
        loaderBinds,
        codeFetches,
        didBind: false,
      });
    }
    const isContractViolation =
      res.status === 500 && body.startsWith(CONTRACT_VIOLATION_PREFIX);
    const didBind = didLoad && !isContractViolation;
    if (didBind) {
      loaderBinds += 1;
    }
    return Response.json({
      status: res.status,
      body,
      loaderGets,
      loaderBinds,
      codeFetches,
      didBind,
    });
  },
};
`;

interface GatewayWireResponse {
  status: number;
  body: string;
  loaderGets: number;
  loaderBinds: number;
  codeFetches: number;
  didBind: boolean;
}

/**
 * Create a single-Miniflare-instance Worker Loader gateway.
 * All dynamic host isolates are loaded and cached inside this parent instance.
 */
export async function createLoaderGateway(): Promise<LoaderGateway> {
  const mf = new Miniflare({
    modules: [{ type: 'ESModule', path: 'gateway.mjs', contents: GATEWAY_SOURCE }],
    compatibilityDate: '2026-07-12',
    compatibilityFlags: ['nodejs_compat', 'experimental'],
    workerLoaders: { LOADER: {} },
    outboundService: () => {
      throw new Error('External network prohibited');
    },
  });

  await mf.ready;

  let disposed = false;
  let disposePromise: Promise<void> | undefined;
  let loaderGets = 0;
  let loaderBinds = 0;
  let codeFetches = 0;
  const boundKeys = new Set<string>();

  return {
    async dispatch(req: LoaderDispatchRequest): Promise<LoaderDispatchResult> {
      if (disposed) {
        throw new Error('aiapp-core: loader gateway has been disposed');
      }

      const res = await mf.dispatchFetch('https://gateway.invalid/dispatch', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          hostKey: req.hostKey,
          hostSource: req.hostSource,
          service: req.service,
          input: req.input,
          ...(req.context !== undefined ? { context: req.context } : {}),
        }),
      });

      const payload = (await res.json()) as GatewayWireResponse;
      loaderGets = Math.max(loaderGets, payload.loaderGets);
      loaderBinds = Math.max(loaderBinds, payload.loaderBinds);
      codeFetches = Math.max(codeFetches, payload.codeFetches);
      if (payload.didBind) {
        boundKeys.add(req.hostKey);
      }

      return {
        status: payload.status,
        body: payload.body,
        loaderGets: payload.loaderGets,
        loaderBinds: payload.loaderBinds,
        codeFetches: payload.codeFetches,
      };
    },

    stats(): LoaderGatewayStats {
      return {
        loaderGets,
        loaderBinds,
        codeFetches,
        boundKeys: [...boundKeys],
      };
    },

    async dispose(): Promise<void> {
      disposed = true;
      disposePromise ??= mf.dispose();
      await disposePromise;
    },
  };
}
