// P27 Seat 1 — Face A (real dispatch path): cross-tenant probing on the two
// dispatch faces stays an undetectable 404 against REAL workerd executors.
//
// The provider/peer cross-app fixture (the same shape scenario9 drives) gives
// both directions of the probe:
//   - the `greet` host service exists in tenant `hello` (200 on the provider
//     entry) while the peer entry answers `POST /host/greet` with exactly the
//     same bytes as a service that exists nowhere;
//   - the `greet` managed alias is served for peer consumers (200 through the
//     real provider) while the provider entry — which owns the export —
//     answers `POST /service/greet` with exactly the bytes of a never-declared
//     alias (its lock declares no serviceRefs).
// No refusal names the other tenant, the owning app, or the existing service.
import { expect, test } from '@playwright/test';

import { mintSyntheticSessionToken } from '../src/runtime/identity.js';
import { startDevServer } from '../src/runtime/server.js';
import type { DevServer } from '../src/runtime/entry.js';
import { exampleFullAppJson } from './helpers/modules.js';
import { cleanupScenario, makeScenario, type Scenario } from './helpers/makeScenario.js';
import { expectPortBindable, pickPort } from './helpers/pickPort.js';
import { startProviderPeerServer } from './helpers/providerPeerFixture.js';

const PORT_BAND = { min: 19900, max: 19909 } as const;

interface ProbeResult {
  status: number;
  body: string;
}

async function postJson(origin: string, path: string, headers: Record<string, string>, body: unknown): Promise<ProbeResult> {
  const res = await fetch(`${origin}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: await res.text() };
}

test.describe('P27 Face A e2e: cross-tenant probes are undetectable 404s on the real dispatch path', () => {
  test('host/service faces never reveal another tenant\'s service, alias, or ownership', async () => {
    const portProvider = await pickPort(PORT_BAND);
    const portPeer = await pickPort(PORT_BAND);
    const scenario: Scenario = makeScenario({
      name: 'p27-cross-tenant',
      fixturePath: exampleFullAppJson(),
      ports: [portProvider, portPeer],
    });
    let providerServer: DevServer | undefined;
    let peerHandle: Awaited<ReturnType<typeof startProviderPeerServer>> | undefined;
    try {
      peerHandle = await startProviderPeerServer(scenario);
      providerServer = await startDevServer({
        dbPath: scenario.dbPath,
        workDir: scenario.workDir,
        port: portProvider,
      });
      const providerOrigin = scenario.origins[0]!;
      const peerOrigin = scenario.origins[1]!;
      const alice = mintSyntheticSessionToken({ id: 'alice', scopes: ['invoke'] });

      const providerGreet = await postJson(providerOrigin, '/host/greet', {}, { name: 'p27' });
      expect(providerGreet.status, 'the greet service genuinely exists in tenant hello').toBe(200);

      const peerGreet = await postJson(peerOrigin, '/host/greet', {}, { name: 'p27' });
      const peerUnknown = await postJson(peerOrigin, '/host/never-anywhere', {}, { name: 'p27' });
      const peerGreetSession = await postJson(peerOrigin, '/host/greet', { 'x-aiapp-session': alice }, { name: 'p27' });
      expect(peerGreet.status).toBe(404);
      expect(peerUnknown.status).toBe(404);
      expect(peerGreetSession.status).toBe(404);
      expect(peerGreet.body, 'the cross-tenant host probe is byte-identical to a nonexistent service').toBe(
        peerUnknown.body,
      );
      expect(peerGreetSession.body).toBe(peerUnknown.body);
      expect(peerGreet.body).not.toContain('hello');
      expect(peerGreet.body).not.toContain('greet');

      const peerAlias = await postJson(peerOrigin, '/service/greet', { 'x-aiapp-session': alice }, { name: 'p27' });
      expect(peerAlias.status, 'the managed alias is served for the declaring consumer').toBe(200);

      const providerAlias = await postJson(providerOrigin, '/service/greet', { 'x-aiapp-session': alice }, { name: 'p27' });
      const providerUnknown = await postJson(
        providerOrigin,
        '/service/never-anywhere',
        { 'x-aiapp-session': alice },
        { name: 'p27' },
      );
      const providerAliasGuest = await postJson(providerOrigin, '/service/greet', {}, { name: 'p27' });
      expect(providerAlias.status).toBe(404);
      expect(providerUnknown.status).toBe(404);
      expect(providerAliasGuest.status).toBe(404);
      expect(providerAlias.body, 'the provider entry never reveals that it owns the served export').toBe(
        providerUnknown.body,
      );
      expect(providerAliasGuest.body).toBe(providerUnknown.body);
      expect(providerAlias.body).not.toContain('greet');
    } finally {
      if (providerServer) await providerServer.close().catch(() => {});
      if (peerHandle) {
        await peerHandle.peerServer.close().catch(() => {});
      }
      await expectPortBindable(portProvider).catch(() => {});
      await expectPortBindable(portPeer).catch(() => {});
      cleanupScenario(scenario);
    }
  });
});
