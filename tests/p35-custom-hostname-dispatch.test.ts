// P35 Seat 3 — deterministic custom-hostname dispatch verifier (unit track).
// `verifyCustomHostnameDispatch` must re-derive the whole hostname ->
// dispatch-target verdict with NO network I/O: admission (RFC 1123 grammar +
// reserved suffix), identity and target-literal parses throw the existing
// typed errors, and state/policy faults return discriminated refusal verdicts
// in the pinned judgment order not-found -> not-owned -> not-active ->
// ownership-unverified -> forbidden-target. Pins:
// - V: the full happy path register -> verify -> activate -> dispatch, plus
//   determinism (same inputs, same verdict object) and the injected reader
//   being the only TXT source (no registry mutation).
// - R: every refusal reason, including revocation immediacy, ownership
//   rotation (stale TXT never dispatches — one-time semantics), fail-closed
//   reader-unavailable, and the SSRF gate over the resolved target address.
import { expect, test } from '@playwright/test';

import {
  ContractError,
} from '../src/contracts/errors.js';
import {
  ReservedHostnameError,
  type DnsTxtReader,
} from '../src/contracts/custom-hostnames.js';
import {
  activateCustomHostname,
  createCustomHostnameRegistry,
  getCustomHostnameRecord,
  recordOwnershipVerification,
  registerCustomHostname,
  revokeCustomHostname,
  verifyCustomHostnameDispatch,
  type CustomHostnameRegistry,
} from '../src/control/custom-hostnames.js';

function readerFor(dns: Map<string, string[]>): DnsTxtReader & { readonly names: string[] } {
  const names: string[] = [];
  return {
    names,
    readTxtRecords: async (name: string) => {
      names.push(name);
      return dns.get(name) ?? [];
    },
  };
}

function makeThrowingReader(): DnsTxtReader {
  return {
    readTxtRecords: async () => {
      throw new Error('resolver timeout');
    },
  };
}

interface RegisteredHost {
  readonly registry: CustomHostnameRegistry;
  readonly hostname: string;
  readonly appId: string;
  readonly dns: Map<string, string[]>;
  readonly txtName: string;
  readonly txtValue: string;
}

async function registerActivatedHost(hostname: string, appId: string): Promise<RegisteredHost> {
  const registry = createCustomHostnameRegistry();
  const dns = new Map<string, string[]>();
  const { challenge } = registerCustomHostname(registry, {
    hostname,
    appId,
    environment: 'production',
  });
  dns.set(challenge.txtName, [challenge.txtValue]);
  const verification = await recordOwnershipVerification(registry, { hostname, appId, reader: readerFor(dns) });
  expect(verification.verified).toBe(true);
  activateCustomHostname(registry, { hostname, appId });
  return { registry, hostname, appId, dns, txtName: challenge.txtName, txtValue: challenge.txtValue };
}

test.describe('P35 custom-hostname dispatch verifier — 判定主链与确定性', () => {
  test('V1 全链放行：注册→DNS 验证→激活→dispatch verdict 为 true（形态完整）', async () => {
    const host = await registerActivatedHost('dispatch.customer-domains.net', 'dispatch-app');
    const reader = readerFor(host.dns);
    const verdict = await verifyCustomHostnameDispatch(host.registry, {
      hostname: host.hostname,
      appId: host.appId,
      targetAddress: '2606:4700:4700::1111',
      reader,
    });
    expect(verdict.dispatch).toBe(true);
    expect(reader.names).toEqual(['_aiapp-ownership.dispatch.customer-domains.net']);
    if (verdict.dispatch) {
      expect(verdict.hostname).toBe('dispatch.customer-domains.net');
      expect(verdict.appId).toBe('dispatch-app');
      expect(verdict.addressClass).toBe('public');
      expect(verdict.targetAddress).toBe('2606:4700:4700::1111');
      expect(verdict.record).toMatchObject({
        hostname: host.hostname,
        appId: host.appId,
        environment: 'production',
        status: 'active',
      });
    }
  });

  test('V2 确定性：同输入重复判定得到深度一致 verdict；判定不改变注册表状态', async () => {
    const host = await registerActivatedHost('stable.customer-domains.net', 'stable-app');
    const first = await verifyCustomHostnameDispatch(host.registry, {
      hostname: host.hostname,
      appId: host.appId,
      targetAddress: '8.8.8.8',
      reader: readerFor(host.dns),
    });
    const second = await verifyCustomHostnameDispatch(host.registry, {
      hostname: 'STABLE.Customer-Domains.net',
      appId: host.appId,
      targetAddress: '8.8.8.8',
      reader: readerFor(host.dns),
    });
    expect(JSON.parse(JSON.stringify(second))).toEqual(JSON.parse(JSON.stringify(first)));
    const record = getCustomHostnameRecord(host.registry, host.hostname);
    expect(record?.status).toBe('active');
    expect(record?.serial).toBe(1);
  });

  test('V3 结构性输入按既有类型错误抛出（保留域、单标签、畸形、非字符串地址）', async () => {
    const registry = createCustomHostnameRegistry();
    const reader = readerFor(new Map());
    await expect(
      verifyCustomHostnameDispatch(registry, {
        hostname: 'app.localhost',
        appId: 'a',
        targetAddress: '8.8.8.8',
        reader,
      }),
    ).rejects.toThrow(ReservedHostnameError);
    await expect(
      verifyCustomHostnameDispatch(registry, { hostname: 'myapp', appId: 'a', targetAddress: '8.8.8.8', reader }),
    ).rejects.toThrow(ReservedHostnameError);
    await expect(
      verifyCustomHostnameDispatch(registry, {
        hostname: 'exa mple.com',
        appId: 'a',
        targetAddress: '8.8.8.8',
        reader,
      }),
    ).rejects.toThrow(ContractError);
    await expect(
      verifyCustomHostnameDispatch(registry, {
        hostname: 'ok.customer-domains.net',
        appId: 'a',
        targetAddress: 42,
        reader,
      }),
    ).rejects.toThrow(ContractError);
    await expect(
      verifyCustomHostnameDispatch(registry, {
        hostname: 'ok.customer-domains.net',
        appId: 'a',
        targetAddress: 'not-an-ip',
        reader,
      }),
    ).rejects.toThrow(ContractError);
  });
});

test.describe('P35 custom-hostname dispatch verifier — 拒绝判定矩阵', () => {
  test('R1 未注册 → not-found；他人持有 → not-owned（判定序 not-found 先于 not-owned）', async () => {
    const host = await registerActivatedHost('owned.customer-domains.net', 'owner-app');
    const ghost = await verifyCustomHostnameDispatch(host.registry, {
      hostname: 'ghost.customer-domains.net',
      appId: 'ghost-app',
      targetAddress: '8.8.8.8',
      reader: readerFor(host.dns),
    });
    expect(ghost.dispatch).toBe(false);
    if (!ghost.dispatch) expect(ghost.refusal).toEqual({ reason: 'not-found' });

    const foreign = await verifyCustomHostnameDispatch(host.registry, {
      hostname: host.hostname,
      appId: 'sneaky-app',
      targetAddress: '8.8.8.8',
      reader: readerFor(host.dns),
    });
    expect(foreign.dispatch).toBe(false);
    if (!foreign.dispatch) {
      expect(foreign.refusal).toEqual({ reason: 'not-owned', ownedBy: 'owner-app' });
    }
  });

  test('R2 pending_dns → not-active；撤销即时失效 → not-active (revoked)', async () => {
    const registry = createCustomHostnameRegistry();
    const dns = new Map<string, string[]>();
    const { challenge } = registerCustomHostname(registry, {
      hostname: 'pending.customer-domains.net',
      appId: 'pending-app',
      environment: 'production',
    });
    dns.set(challenge.txtName, [challenge.txtValue]);

    const pending = await verifyCustomHostnameDispatch(registry, {
      hostname: 'pending.customer-domains.net',
      appId: 'pending-app',
      targetAddress: '8.8.8.8',
      reader: readerFor(dns),
    });
    expect(pending.dispatch).toBe(false);
    if (!pending.dispatch) {
      expect(pending.refusal).toEqual({ reason: 'not-active', status: 'pending_dns' });
    }

    const verification = await recordOwnershipVerification(registry, {
      hostname: 'pending.customer-domains.net',
      appId: 'pending-app',
      reader: readerFor(dns),
    });
    expect(verification.verified).toBe(true);
    activateCustomHostname(registry, {
      hostname: 'pending.customer-domains.net',
      appId: 'pending-app',
    });
    const revoked = revokeCustomHostname(registry, {
      hostname: 'pending.customer-domains.net',
      appId: 'pending-app',
    });
    expect(revoked.status).toBe('revoked');
    const afterRevoke = await verifyCustomHostnameDispatch(registry, {
      hostname: 'pending.customer-domains.net',
      appId: 'pending-app',
      targetAddress: '8.8.8.8',
      reader: readerFor(dns),
    });
    expect(afterRevoke.dispatch).toBe(false);
    if (!afterRevoke.dispatch) {
      expect(afterRevoke.refusal).toEqual({ reason: 'not-active', status: 'revoked' });
    }
  });

  test('R3 TXT 轮换后拒绝（旧 token 不再放行）；空记录与坏 token 区分 reason；reader 故障 fail-closed', async () => {
    const host = await registerActivatedHost('rotating.customer-domains.net', 'rotate-app');
    host.dns.set(host.txtName, []);

    const empty = await verifyCustomHostnameDispatch(host.registry, {
      hostname: host.hostname,
      appId: host.appId,
      targetAddress: '8.8.8.8',
      reader: readerFor(host.dns),
    });
    expect(empty.dispatch).toBe(false);
    if (!empty.dispatch) {
      expect(empty.refusal.reason).toBe('ownership-unverified');
      if (empty.refusal.reason === 'ownership-unverified') {
        expect(empty.refusal.dns).toMatchObject({
          verified: false,
          reason: 'no-txt-records',
          expectedTxtName: host.txtName,
          expectedTxtValue: host.txtValue,
        });
      }
    }

    host.dns.set(host.txtName, ['aiapp-ownership-verify=stale.00000001']);
    const stale = await verifyCustomHostnameDispatch(host.registry, {
      hostname: host.hostname,
      appId: host.appId,
      targetAddress: '8.8.8.8',
      reader: readerFor(host.dns),
    });
    expect(stale.dispatch).toBe(false);
    if (!stale.dispatch && stale.refusal.reason === 'ownership-unverified') {
      expect(stale.refusal.dns.reason).toBe('token-not-found');
    }

    const unavailable = await verifyCustomHostnameDispatch(host.registry, {
      hostname: host.hostname,
      appId: host.appId,
      targetAddress: '8.8.8.8',
      reader: makeThrowingReader(),
    });
    expect(unavailable.dispatch).toBe(false);
    if (!unavailable.dispatch && unavailable.refusal.reason === 'ownership-unverified') {
      expect(unavailable.refusal.dns.reason).toBe('reader-unavailable');
    }
  });

  test('R4 SSRF 门：非公网目标地址 refused with addressClass（含新增段位与映射 v4）', async () => {
    const host = await registerActivatedHost('egress.customer-domains.net', 'egress-app');
    const cases: ReadonlyArray<readonly [string, string]> = [
      ['127.0.0.1', 'loopback'],
      ['10.0.0.1', 'private'],
      ['169.254.169.254', 'link-local'],
      ['100.64.0.1', 'cgnat'],
      ['192.0.2.9', 'test-net'],
      ['198.18.0.1', 'benchmarking'],
      ['198.19.255.255', 'benchmarking'],
      ['192.0.0.5', 'ietf-protocol'],
      ['224.0.0.1', 'multicast'],
      ['::1', 'loopback'],
      ['::ffff:10.0.0.1', 'private'],
      ['64:ff9b::7f00:1', 'loopback'],
      ['100::1', 'discard'],
      ['fd00::1', 'private'],
      ['2001:db8::1', 'documentation'],
    ];
    for (const [address, addressClass] of cases) {
      const verdict = await verifyCustomHostnameDispatch(host.registry, {
        hostname: host.hostname,
        appId: host.appId,
        targetAddress: address,
        reader: readerFor(host.dns),
      });
      expect(verdict.dispatch, address).toBe(false);
      if (!verdict.dispatch) {
        expect(verdict.refusal.reason, address).toBe('forbidden-target');
        if (verdict.refusal.reason === 'forbidden-target') {
          expect(verdict.refusal.addressClass, address).toBe(addressClass);
        }
      }
    }
  });

  test('R5 重入后旧 serial 的 TXT 不放行新注册：新挑战重新放行', async () => {
    const host = await registerActivatedHost('reentry.customer-domains.net', 'reentry-app');
    revokeCustomHostname(host.registry, { hostname: host.hostname, appId: host.appId });
    const staleTxt = host.txtValue;
    const { challenge } = registerCustomHostname(host.registry, {
      hostname: host.hostname,
      appId: 'reentry-two',
      environment: 'staging',
    });
    expect(challenge.txtValue).not.toBe(staleTxt);
    host.dns.set(challenge.txtName, [challenge.txtValue]);
    const verification = await recordOwnershipVerification(host.registry, {
      hostname: host.hostname,
      appId: 'reentry-two',
      reader: readerFor(host.dns),
    });
    expect(verification.verified).toBe(true);
    activateCustomHostname(host.registry, { hostname: host.hostname, appId: 'reentry-two' });

    host.dns.set(challenge.txtName, [staleTxt]);
    const stale = await verifyCustomHostnameDispatch(host.registry, {
      hostname: host.hostname,
      appId: 'reentry-two',
      targetAddress: '8.8.8.8',
      reader: readerFor(host.dns),
    });
    expect(stale.dispatch).toBe(false);
    if (!stale.dispatch && stale.refusal.reason === 'ownership-unverified') {
      expect(stale.refusal.dns.reason).toBe('token-not-found');
    }

    host.dns.set(challenge.txtName, [challenge.txtValue]);
    const fresh = await verifyCustomHostnameDispatch(host.registry, {
      hostname: host.hostname,
      appId: 'reentry-two',
      targetAddress: '8.8.8.8',
      reader: readerFor(host.dns),
    });
    expect(fresh.dispatch).toBe(true);
  });
});
