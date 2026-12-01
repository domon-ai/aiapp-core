/**
 * A06-a66-scope-tests: Real workerd + createAppStorageGateway + startDevServer
 * isolation and failure-honesty tests for app-owned SQLite storage.
 *
 * Strict constraints:
 * - Zero `waitForTimeout` / `sleep`.
 * - Real `workerd` (via `createAppStorageGateway` / `createUnconfiguredGateway`) + `startDevServer`.
 * - Ephemeral per-run `syntheticAuthSecret` (no hardcoded secrets).
 */
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { expect, test, type APIRequestContext } from '@playwright/test';

import { SqliteAppKvStore } from '../../examples/app-storage-restart/backend/sqlite-store.js';
import {
  createAppStorageGateway,
  createUnconfiguredGateway,
} from '../../examples/app-storage-restart/binding/index.js';
import { buildAppStorageRestartApp } from '../../examples/app-storage-restart/demo/dev.js';
import { sha256Hex } from '../../src/contracts/index.js';
import { mintSyntheticSessionToken } from '../../src/runtime/identity.js';
import {
  computeHostKey,
  HOST_RUN_CONFIG,
  type LoaderGateway,
} from '../../src/runtime/loader/index.js';
import { startDevServer } from '../../src/runtime/server.js';

type DevServer = Awaited<ReturnType<typeof startDevServer>>;

interface PersistedMessageDto {
  messageId: string;
  seq: number;
  text: string;
  timestamp: string;
  eventType: string;
}

interface AppendResponseDto {
  ok: boolean;
  code?: string;
  error?: string;
  persistenceScope?: string;
  messageId?: string;
  seq?: number;
  text?: string;
}

interface ReadResponseDto {
  ok: boolean;
  code?: string;
  error?: string;
  persistenceScope?: string;
  exists?: boolean;
  messages?: PersistedMessageDto[];
}

async function pickFreePort(): Promise<number> {
  return await new Promise<number>((resolvePort, reject) => {
    const probe = createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const address = probe.address() as AddressInfo;
      const picked = address.port;
      probe.close(() => {
        if (picked > 0) {
          resolvePort(picked);
        } else {
          reject(new Error('failed to pick free loopback port'));
        }
      });
    });
  });
}

async function postAppendMessage(
  request: APIRequestContext,
  origin: string,
  sessionToken: string,
  sessionId: string,
  text: string,
): Promise<AppendResponseDto> {
  const res = await request.post(`${origin}/host/appendSessionMessage`, {
    headers: {
      'content-type': 'application/json',
      cookie: `aiapp_session=${encodeURIComponent(sessionToken)}`,
    },
    data: { sessionId, text },
  });
  return (await res.json()) as AppendResponseDto;
}

async function postReadMessages(
  request: APIRequestContext,
  origin: string,
  sessionToken: string,
  sessionId: string,
): Promise<ReadResponseDto> {
  const res = await request.post(`${origin}/host/readSessionMessages`, {
    headers: {
      'content-type': 'application/json',
      cookie: `aiapp_session=${encodeURIComponent(sessionToken)}`,
    },
    data: { sessionId },
  });
  return (await res.json()) as ReadResponseDto;
}

test.describe('App-owned storage scope isolation & failure honesty (A06)', () => {
  test('1. Two distinct Apps sharing one SqliteAppKvStore file and same sessionId/user remain strictly isolated', async ({
    request,
  }) => {
    const tempRoot = mkdtempSync(join(tmpdir(), 'aiapp-a66-scope-isolation-'));
    const storePath = join(tempRoot, 'shared-app-kv.sqlite');
    const sharedSessionId = 'shared-session-1';
    const sharedUser = { id: 'synth-user-shared', scopes: ['session:rw'] as const };
    const authSecret = randomBytes(32).toString('hex');
    const sessionToken = mintSyntheticSessionToken(
      { id: sharedUser.id, scopes: [...sharedUser.scopes] },
      authSecret,
    );

    const store = new SqliteAppKvStore(storePath);
    let gatewayA: LoaderGateway | undefined;
    let gatewayB: LoaderGateway | undefined;
    let serverA: DevServer | undefined;
    let serverB: DevServer | undefined;

    try {
      const portA = await pickFreePort();
      const portB = await pickFreePort();

      const appA = await buildAppStorageRestartApp({
        workDir: join(tempRoot, 'work-alpha'),
        dbPath: join(tempRoot, 'catalog-alpha.sqlite'),
        origin: `http://127.0.0.1:${portA}`,
        appId: 'app-storage-scope-alpha',
        environment: 'local',
      });
      const appB = await buildAppStorageRestartApp({
        workDir: join(tempRoot, 'work-beta'),
        dbPath: join(tempRoot, 'catalog-beta.sqlite'),
        origin: `http://127.0.0.1:${portB}`,
        appId: 'app-storage-scope-beta',
        environment: 'local',
      });

      const sharedScopes = [
        { appId: appA.appId, environment: appA.environment },
        { appId: appB.appId, environment: appB.environment },
      ];
      gatewayA = await createAppStorageGateway({ store, scopes: sharedScopes });
      gatewayB = await createAppStorageGateway({ store, scopes: sharedScopes });

      serverA = await startDevServer({
        dbPath: appA.dbPath,
        workDir: appA.workDir,
        port: portA,
        gateway: gatewayA,
        syntheticAuthSecret: authSecret,
      });
      serverB = await startDevServer({
        dbPath: appB.dbPath,
        workDir: appB.workDir,
        port: portB,
        gateway: gatewayB,
        syntheticAuthSecret: authSecret,
      });

      const alphaText = 'Alpha app message in shared-session-1';
      const betaText = 'Beta app message in shared-session-1';

      // App A writes a message into "shared-session-1".
      const appendA = await postAppendMessage(
        request,
        serverA.origin,
        sessionToken,
        sharedSessionId,
        alphaText,
      );
      expect(appendA.ok).toBe(true);
      expect(appendA.messageId).toBeTruthy();
      expect(appendA.persistenceScope).toBe('app-owned-sqlite-service-binding');

      // App B reads "shared-session-1" -> MUST get exists: false, messages: [].
      const readBInitial = await postReadMessages(
        request,
        serverB.origin,
        sessionToken,
        sharedSessionId,
      );
      expect(readBInitial.ok).toBe(true);
      expect(readBInitial.exists).toBe(false);
      expect(readBInitial.messages).toEqual([]);

      // App B writes its own message into "shared-session-1".
      const appendB = await postAppendMessage(
        request,
        serverB.origin,
        sessionToken,
        sharedSessionId,
        betaText,
      );
      expect(appendB.ok).toBe(true);
      expect(appendB.messageId).toBeTruthy();
      expect(appendB.messageId).not.toBe(appendA.messageId);

      // App A reads ONLY App A's message.
      const readAFinal = await postReadMessages(
        request,
        serverA.origin,
        sessionToken,
        sharedSessionId,
      );
      expect(readAFinal.ok).toBe(true);
      expect(readAFinal.exists).toBe(true);
      expect(readAFinal.messages).toHaveLength(1);
      expect(readAFinal.messages![0]!.messageId).toBe(appendA.messageId);
      expect(readAFinal.messages![0]!.text).toBe(alphaText);

      // App B reads ONLY App B's message.
      const readBFinal = await postReadMessages(
        request,
        serverB.origin,
        sessionToken,
        sharedSessionId,
      );
      expect(readBFinal.ok).toBe(true);
      expect(readBFinal.exists).toBe(true);
      expect(readBFinal.messages).toHaveLength(1);
      expect(readBFinal.messages![0]!.messageId).toBe(appendB.messageId);
      expect(readBFinal.messages![0]!.text).toBe(betaText);
    } finally {
      if (serverA !== undefined) await serverA.close();
      if (serverB !== undefined) await serverB.close();
      if (gatewayA !== undefined) await gatewayA.dispose();
      if (gatewayB !== undefined) await gatewayB.dispose();
      store.close();
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  test('2. Unconfigured App (no storage binding) fails closed with storage_unconfigured and blocks outbound fetch', async ({
    request,
  }) => {
    const tempRoot = mkdtempSync(join(tmpdir(), 'aiapp-a66-unconfigured-'));
    const authSecret = randomBytes(32).toString('hex');
    const sessionToken = mintSyntheticSessionToken(
      { id: 'synth-user-unconfigured', scopes: ['session:rw'] },
      authSecret,
    );

    let gateway: LoaderGateway | undefined;
    let server: DevServer | undefined;

    try {
      const port = await pickFreePort();
      const app = await buildAppStorageRestartApp({
        workDir: join(tempRoot, 'work'),
        dbPath: join(tempRoot, 'catalog.sqlite'),
        origin: `http://127.0.0.1:${port}`,
        appId: 'app-storage-scope-unconfigured',
        environment: 'local',
      });

      // Default unconfigured gateway: no testAppStorageBindings.
      gateway = await createUnconfiguredGateway();
      server = await startDevServer({
        dbPath: app.dbPath,
        workDir: app.workDir,
        port,
        gateway,
        syntheticAuthSecret: authSecret,
      });

      const appendRes = await postAppendMessage(
        request,
        server.origin,
        sessionToken,
        'unconfigured-session-1',
        'Must not silently fall back to memory',
      );
      expect(appendRes).toMatchObject({
        ok: false,
        code: 'storage_unconfigured',
        persistenceScope: 'none',
      });

      const readRes = await postReadMessages(
        request,
        server.origin,
        sessionToken,
        'unconfigured-session-1',
      );
      expect(readRes).toMatchObject({
        ok: false,
        code: 'storage_unconfigured',
        persistenceScope: 'none',
      });

      // Verify external internet fetch remains blocked inside workerd (globalOutbound: null).
      const outboundProbeSource = `
        export default {
          services: {
            async outboundProbe() {
              try {
                const res = await fetch('https://example.com');
                return { blocked: false, status: res.status };
              } catch (err) {
                return {
                  blocked: true,
                  error: err instanceof Error ? err.message : String(err),
                };
              }
            },
          },
        };
      `;
      const probeKey = computeHostKey({
        appId: app.appId,
        environment: app.environment,
        kernel: 'workerd-outbound-probe',
        hostArtifactDigest: `sha256:${sha256Hex(outboundProbeSource)}`,
        hostInterfaceVersion: 1,
        runConfig: HOST_RUN_CONFIG,
      });
      const probeResult = await gateway.dispatch({
        hostKey: probeKey,
        hostSource: outboundProbeSource,
        service: 'outboundProbe',
        input: {},
        context: {
          user: null,
          caller: null,
          provider: {
            appId: app.appId,
            environment: app.environment,
            releaseId: 'rel-outbound-probe',
          },
        },
      });
      expect(probeResult.status).toBe(200);
      const probePayload = JSON.parse(probeResult.body) as { blocked: boolean; error?: string };
      expect(probePayload.blocked).toBe(true);
      expect(probePayload.error).toBeTruthy();
    } finally {
      if (server !== undefined) await server.close();
      if (gateway !== undefined) await gateway.dispose();
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  test('3. Storage temporarily unavailable fails honestly without phantom writes, then recovers old data', async ({
    request,
  }) => {
    const tempRoot = mkdtempSync(join(tmpdir(), 'aiapp-a66-outage-recovery-'));
    const storePath = join(tempRoot, 'outage-recovery.sqlite');
    const authSecret = randomBytes(32).toString('hex');
    const sessionToken = mintSyntheticSessionToken(
      { id: 'synth-user-outage', scopes: ['session:rw'] },
      authSecret,
    );
    const sessionId = 'outage-session-1';

    const store = new SqliteAppKvStore(storePath);
    let gateway: LoaderGateway | undefined;
    let server: DevServer | undefined;

    try {
      const port = await pickFreePort();
      const app = await buildAppStorageRestartApp({
        workDir: join(tempRoot, 'work'),
        dbPath: join(tempRoot, 'catalog.sqlite'),
        origin: `http://127.0.0.1:${port}`,
        appId: 'app-storage-scope-outage',
        environment: 'local',
      });

      gateway = await createAppStorageGateway({
        store,
        scopes: [{ appId: app.appId, environment: app.environment }],
      });
      server = await startDevServer({
        dbPath: app.dbPath,
        workDir: app.workDir,
        port,
        gateway,
        syntheticAuthSecret: authSecret,
      });

      // Step 1: Write message #1 while store is available.
      const text1 = 'Committed message #1 before outage';
      const append1 = await postAppendMessage(request, server.origin, sessionToken, sessionId, text1);
      expect(append1.ok).toBe(true);
      const messageId1 = append1.messageId;
      expect(messageId1).toBeTruthy();

      // Step 2: Simulate temporary storage outage.
      store.setAvailable(false);

      const append2DuringOutage = await postAppendMessage(
        request,
        server.origin,
        sessionToken,
        sessionId,
        'Message #2 during outage MUST NOT succeed',
      );
      expect(append2DuringOutage).toMatchObject({
        ok: false,
        code: 'storage_unavailable',
        persistenceScope: 'app-owned-sqlite-service-binding',
      });

      const readDuringOutage = await postReadMessages(
        request,
        server.origin,
        sessionToken,
        sessionId,
      );
      expect(readDuringOutage).toMatchObject({
        ok: false,
        code: 'storage_unavailable',
        persistenceScope: 'app-owned-sqlite-service-binding',
      });

      // Step 3: Recover storage availability and verify ONLY message #1 is present.
      store.setAvailable(true);

      const readAfterRecovery = await postReadMessages(
        request,
        server.origin,
        sessionToken,
        sessionId,
      );
      expect(readAfterRecovery.ok).toBe(true);
      expect(readAfterRecovery.exists).toBe(true);
      expect(readAfterRecovery.messages).toHaveLength(1);
      expect(readAfterRecovery.messages![0]!.messageId).toBe(messageId1);
      expect(readAfterRecovery.messages![0]!.text).toBe(text1);
    } finally {
      if (server !== undefined) await server.close();
      if (gateway !== undefined) await gateway.dispose();
      store.close();
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });
});
