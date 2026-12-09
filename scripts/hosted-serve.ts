// Hosted-entry loopback server CLI: one port, Host-based entry resolution.
//
// Usage:
//   tsx scripts/hosted-serve.ts --db <catalog.sqlite> --work-dir <dir> --port <n>
//
// Binds 127.0.0.1 only. The catalog read face wraps the runtime's read-only
// sqlite view (src/runtime/catalog.js); the artifact face reads the
// content-addressed workDir store. Digest pinning and all fail-closed
// judgments live in src/runtime/hosted-entry.js — this adapter only maps
// node:http onto that face, so a D1/R2 Worker adapter can reuse it verbatim.
import * as http from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';

import { CatalogUnavailableError, resolveActiveEntry } from '../src/runtime/catalog.js';
import {
  handleHostedRequest,
  HostedCatalogUnavailableError,
  type HostedArtifactFace,
  type HostedCatalogFace,
  type HostedResponse,
} from '../src/runtime/hosted-entry.js';

interface ParsedCliArgs {
  dbPath?: string;
  workDir?: string;
  port?: number;
}

const USAGE =
  'usage: tsx scripts/hosted-serve.ts --db <catalog.sqlite> --work-dir <dir> --port <n>';

function failUsage(message: string): never {
  console.error(`hosted-serve: ${message}`);
  console.error(USAGE);
  process.exit(2);
}

function parseArgs(argv: string[]): ParsedCliArgs {
  const parsed: ParsedCliArgs = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--db') {
      const value = argv[++i];
      if (!value || value.trim().length === 0) failUsage('--db requires a catalog sqlite path');
      parsed.dbPath = value.trim();
    } else if (arg === '--work-dir') {
      const value = argv[++i];
      if (!value || value.trim().length === 0) failUsage('--work-dir requires a directory');
      parsed.workDir = value.trim();
    } else if (arg === '--port') {
      const value = argv[++i];
      if (value === undefined || !/^\d+$/.test(value)) failUsage('--port expects an integer in 1..65535');
      const n = Number(value);
      if (!Number.isSafeInteger(n) || n < 1 || n > 65535) failUsage('--port expects an integer in 1..65535');
      parsed.port = n;
    } else if (arg === '--help' || arg === '-h') {
      console.error(USAGE);
      process.exit(0);
    } else {
      failUsage(`unknown argument: ${String(arg)}`);
    }
  }
  if (parsed.dbPath === undefined) failUsage('--db is required');
  if (parsed.workDir === undefined) failUsage('--work-dir is required');
  if (parsed.port === undefined) failUsage('--port is required');
  return parsed;
}

function makeCatalogFace(dbPath: string): HostedCatalogFace {
  return {
    resolveEntry(origin: string) {
      let resolution;
      try {
        resolution = resolveActiveEntry(dbPath, origin);
      } catch (err) {
        if (err instanceof CatalogUnavailableError) {
          throw new HostedCatalogUnavailableError('catalog unavailable', { cause: err });
        }
        throw err;
      }
      if (resolution.status !== 'ok') return resolution;
      return {
        status: 'ok',
        appId: resolution.appId,
        environment: resolution.environment,
        releaseId: resolution.releaseId,
        canonicalOrigin: resolution.canonicalOrigin,
        publicOrigins: resolution.publicOrigins,
        hostDepsRevoked: resolution.hostDepsRevoked,
        artifacts: resolution.lock.artifacts.map((a) => ({
          role: a.role,
          digest: a.digest,
          mediaType: a.mediaType,
        })),
      };
    },
  };
}

function makeArtifactFace(workDir: string): HostedArtifactFace {
  return {
    async loadArtifact(digest: string): Promise<Uint8Array | null> {
      const prefix = 'sha256:';
      if (!digest.startsWith(prefix)) return null;
      const { readFile } = await import('node:fs/promises');
      const path = await import('node:path');
      const hex = digest.slice(prefix.length);
      try {
        return new Uint8Array(await readFile(path.join(workDir, 'artifacts', hex)));
      } catch {
        return null;
      }
    },
  };
}

function requestUrlFromHost(req: IncomingMessage): string {
  const hostHeader = req.headers.host;
  if (typeof hostHeader !== 'string' || hostHeader.length === 0) return '';
  return `http://${hostHeader}${req.url ?? '/'}`;
}

async function writeResponse(res: ServerResponse, outcome: HostedResponse): Promise<void> {
  res.statusCode = outcome.status;
  for (const [name, value] of Object.entries(outcome.headers)) {
    res.setHeader(name, value);
  }
  if (outcome.body === null) {
    res.end();
    return;
  }
  res.end(Buffer.from(outcome.body));
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const catalog = makeCatalogFace(args.dbPath as string);
  const artifacts = makeArtifactFace(args.workDir as string);
  const port = args.port as number;

  const server = http.createServer((req, res) => {
    const requestUrl = requestUrlFromHost(req);
    void handleHostedRequest({
      method: req.method ?? 'GET',
      url: requestUrl,
      catalog,
      artifacts,
    })
      .then(async (outcome) => {
        console.log(`${new Date().toISOString()} ${req.method} ${requestUrl === '' ? '(no host)' : requestUrl} -> ${outcome.status}`);
        await writeResponse(res, outcome);
      })
      .catch((err: unknown) => {
        console.error(`hosted-serve: unhandled request error: ${err instanceof Error ? err.message : String(err)}`);
        if (!res.headersSent) {
          res.statusCode = 500;
          res.setHeader('content-type', 'text/plain; charset=utf-8');
        }
        res.end('aiapp-core: internal error\n');
      });
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => resolve());
  });
  console.log(`hosted-serve: listening on http://127.0.0.1:${port} (db=${args.dbPath}, workDir=${args.workDir})`);

  const shutdown = (): void => {
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 2000).unref();
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

void main().catch((err: unknown) => {
  console.error(`hosted-serve: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
