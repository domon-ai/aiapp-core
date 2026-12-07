// P34 Seat 1 — custom-hostnames contract (unit track).
// - A: RFC 1123 hostname grammar — accept/refuse matrix, case normalization,
//   wildcard form, IDN/punycode (RFC 3492 decode + non-pure-ASCII ACE rule),
//   length bounds, control chars, underscore, empty labels, trailing dot,
//   all-numeric last label.
// - B: ownership token determinism (domain+app binding), TXT name/value shape,
//   injected-reader verification (exact match, no repair, reader-unavailable
//   fail-closed).
// - C: explicit pending_dns -> active -> revoked transition table (3x3 matrix),
//   registry verify/activate/revoke with idempotent replay, revoked terminal.
// - D: hostname single-occupancy 409 across (appId, environment), reserved
//   suffix list, single-label refusal, re-entry with fresh serial (old TXT
//   challenge fails — one-time semantics).
// - E: resolved-address segment classification (loopback/private/link-local/
//   mapped v4 plus P33④ convergence: ::/96, NAT64, CGNAT, TEST-NET, 240/4,
//   6to4, Teredo, documentation) with malformed-input refusals.
import { expect, test } from '@playwright/test';

import {
  ForbiddenResolvedAddressError,
  HOSTNAME_STATUS_TRANSITIONS,
  HOSTNAME_TOKEN_PREFIX,
  IllegalHostnameTransitionError,
  RESERVED_CUSTOM_HOSTNAME_SUFFIXES,
  assertCustomHostnameAdmissible,
  assertPublicResolvedAddress,
  classifyResolvedAddress,
  deriveHostnameOwnershipToken,
  isForbiddenResolvedAddress,
  matchOwnershipChallenge,
  ownershipTxtName,
  parseCustomHostname,
  transitionCustomHostnameStatus,
  verifyDnsOwnership,
  ReservedHostnameError,
  type CustomHostnameStatus,
  type DnsTxtReader,
} from '../src/contracts/custom-hostnames.js';
import { parseCustomHostname as parseViaIndex } from '../src/contracts/index.js';
import {
  HostnameOccupiedError,
  activateCustomHostname,
  createCustomHostnameRegistry,
  getCustomHostnameRecord,
  recordOwnershipVerification,
  registerCustomHostname,
  resolveActiveCustomHostname,
  revokeCustomHostname,
} from '../src/control/custom-hostnames.js';
import { ContractError } from '../src/contracts/errors.js';

function makeReader(records: readonly string[]): DnsTxtReader {
  return { readTxtRecords: async () => records };
}

function makeThrowingReader(): DnsTxtReader {
  return {
    readTxtRecords: async () => {
      throw new Error('resolver timeout');
    },
  };
}

function expectContractError(action: () => unknown, messagePart: string): ContractError {
  let caught: unknown;
  try {
    action();
  } catch (err) {
    caught = err;
  }
  expect(caught, `expected a ContractError mentioning ${JSON.stringify(messagePart)}`).toBeInstanceOf(
    ContractError,
  );
  const err = caught as ContractError;
  expect(err.message).toContain(messagePart);
  return err;
}

test.describe('P34 Facet A — RFC 主机名语法', () => {
  test('A1 接受矩阵 + 大小写归一语义（返回规范小写形）', () => {
    expect(parseCustomHostname('example.com')).toBe('example.com');
    expect(parseCustomHostname('EXample.COM')).toBe('example.com');
    expect(parseCustomHostname('SHOP-1.Example.COM')).toBe('shop-1.example.com');
    expect(parseCustomHostname('a-b.example.com')).toBe('a-b.example.com');
    expect(parseCustomHostname('0a.example.com')).toBe('0a.example.com');
    expect(parseCustomHostname('a.example-2.b3.c9d.example.com')).toBe('a.example-2.b3.c9d.example.com');
    expect(parseCustomHostname('xn--bcher-kva.example.com')).toBe('xn--bcher-kva.example.com');
  });

  test('A2 控制字符/空白/NUL/下划线拒绝', () => {
    expectContractError(() => parseCustomHostname('exa mple.com'), 'hostname');
    expectContractError(() => parseCustomHostname('example.com\t'), 'hostname');
    expectContractError(() => parseCustomHostname('exa\nmple.com'), 'hostname');
    expectContractError(() => parseCustomHostname('exa\x00mple.com'), 'hostname');
    expectContractError(() => parseCustomHostname('exa\x1fmple.com'), 'hostname');
    expectContractError(() => parseCustomHostname('foo_bar.example.com'), 'hostname');
    expectContractError(() => parseCustomHostname(''), 'hostname');
    expectContractError(() => parseCustomHostname(42), 'expected a string');
    expectContractError(() => parseCustomHostname(null), 'expected a string');
  });

  test('A3 标签/总长界 + 空标签 + 结尾点', () => {
    expectContractError(() => parseCustomHostname(`${'x'.repeat(64)}.com`), '63');
    expect(parseCustomHostname(`${'x'.repeat(63)}.com`)).toBe(`${'x'.repeat(63)}.com`);
    const t253 = `${'a'.repeat(63)}.${'a'.repeat(63)}.${'a'.repeat(63)}.${'a'.repeat(61)}`;
    expect(t253.length).toBe(253);
    expect(parseCustomHostname(t253)).toBe(t253);
    const t254 = `${'a'.repeat(63)}.${'a'.repeat(63)}.${'a'.repeat(63)}.${'a'.repeat(62)}`;
    expect(t254.length).toBe(254);
    expectContractError(() => parseCustomHostname(t254), '253');
    expectContractError(() => parseCustomHostname('.example.com'), 'empty label');
    expectContractError(() => parseCustomHostname('example..com'), 'empty label');
    expectContractError(() => parseCustomHostname('example.com.'), 'empty label');
    expectContractError(() => parseCustomHostname('.'), 'empty label');
  });

  test('A4 通配符形态钉（仅最左整标签、至多一个、总标签 ≥3）', () => {
    expect(parseCustomHostname('*.example.com')).toBe('*.example.com');
    expect(parseCustomHostname('*.EXAMPLE.com')).toBe('*.example.com');
    expectContractError(() => parseCustomHostname('*.*.example.com'), 'wildcard');
    expectContractError(() => parseCustomHostname('a.*.example.com'), 'wildcard');
    expectContractError(() => parseCustomHostname('sub.*.example.com'), 'wildcard');
    expectContractError(() => parseCustomHostname('*.com'), 'wildcard');
    expectContractError(() => parseCustomHostname('*'), 'wildcard');
    expectContractError(() => parseCustomHostname('x*.example.com'), 'wildcard');
    expectContractError(() => parseCustomHostname('x*y.example.com'), 'wildcard');
    expectContractError(() => parseCustomHostname('*.ex-ample.*.com'), 'wildcard');
  });

  test('A5 IDN/punycode 钉（非 ASCII 拒、有效 ACE 过、伪 ACE/无效 punycode 拒）', () => {
    expectContractError(() => parseCustomHostname('münchen.example.com'), 'xn--');
    expectContractError(() => parseCustomHostname('例え.example.com'), 'xn--');
    expect(parseCustomHostname('xn--bcher-kva.example.com')).toBe('xn--bcher-kva.example.com');
    expect(parseCustomHostname('xn--80ak6aa92e.example.com')).toBe('xn--80ak6aa92e.example.com');
    expectContractError(() => parseCustomHostname('xn--abc.example.com'), 'punycode');
    expectContractError(() => parseCustomHostname('xn--.example.com'), 'punycode');
    expectContractError(() => parseCustomHostname('xn--zzzzzzzzz.example.com'), 'punycode');
    expectContractError(() => parseCustomHostname('xn--bcher-kv-a.example.com'), 'punycode');
  });

  test('A6 全数字末标签（IPv4 形态）拒绝', () => {
    expectContractError(() => parseCustomHostname('host.123'), 'numeric');
    expectContractError(() => parseCustomHostname('123.45.67.89'), 'numeric');
    expect(parseCustomHostname('host.1a')).toBe('host.1a');
    expect(parseCustomHostname('a0.b1.c2.d3')).toBe('a0.b1.c2.d3');
  });

  test('A7 contracts/index.ts 导出面钉（同一函数）', () => {
    expect(parseViaIndex).toBe(parseCustomHostname);
    expect(parseViaIndex('Export-Check.Example.COM')).toBe('export-check.example.com');
  });
});

test.describe('P34 Facet B — TXT 所有权令牌（确定性 + 注入式 reader）', () => {
  test('B1 token 确定性（域+app 绑定）与格式', () => {
    const t1 = deriveHostnameOwnershipToken('shop.customer-domains.net', 'app-a');
    expect(t1).toMatch(/^aiapp-ownership-verify=[0-9a-f]{64}$/);
    expect(HOSTNAME_TOKEN_PREFIX).toBe('aiapp-ownership-verify=');
    expect(deriveHostnameOwnershipToken('shop.customer-domains.net', 'app-a')).toBe(t1);
    expect(deriveHostnameOwnershipToken('SHOP.Customer-Domains.NET', 'app-a')).toBe(t1);
    expect(deriveHostnameOwnershipToken('shop.customer-domains.net', 'app-b')).not.toBe(t1);
    expect(deriveHostnameOwnershipToken('other.customer-domains.net', 'app-a')).not.toBe(t1);
  });

  test('B2 token 输入校验（appId 语法、hostname 语法）', () => {
    expectContractError(() => deriveHostnameOwnershipToken('shop.customer-domains.net', 'App_A'), 'appId');
    expectContractError(() => deriveHostnameOwnershipToken('exa mple.com', 'app-a'), 'hostname');
  });

  test('B3 TXT 记录名形态', () => {
    expect(ownershipTxtName('shop.customer-domains.net')).toBe('_aiapp-ownership.shop.customer-domains.net');
    expect(ownershipTxtName('WILD.Example.COM')).toBe('_aiapp-ownership.wild.example.com');
  });

  test('B4 注入式 reader 验证：精确命中 verified，空记录/未含 token 失败', async () => {
    const token = deriveHostnameOwnershipToken('shop.customer-domains.net', 'app-a');
    const hit = await verifyDnsOwnership({
      hostname: 'shop.customer-domains.net',
      appId: 'app-a',
      reader: makeReader([`v=spf1 -all`, token, 'other=text']),
    });
    expect(hit.verified).toBe(true);
    expect(hit.reason).toBe('match');
    expect(hit.expectedTxtName).toBe('_aiapp-ownership.shop.customer-domains.net');
    expect(hit.expectedTxtValue).toBe(token);

    const empty = await verifyDnsOwnership({
      hostname: 'shop.customer-domains.net',
      appId: 'app-a',
      reader: makeReader([]),
    });
    expect(empty.verified).toBe(false);
    expect(empty.reason).toBe('no-txt-records');

    const missing = await verifyDnsOwnership({
      hostname: 'shop.customer-domains.net',
      appId: 'app-a',
      reader: makeReader(['aiapp-ownership-verify=' + '0'.repeat(64)]),
    });
    expect(missing.verified).toBe(false);
    expect(missing.reason).toBe('token-not-found');
  });

  test('B5 fail-closed：不 trim、不大小写折叠、不做子串匹配', async () => {
    const token = deriveHostnameOwnershipToken('shop.customer-domains.net', 'app-a');
    for (const mutated of [` ${token}`, `${token} `, token.toUpperCase(), `x${token}`, token.slice(1)]) {
      const result = await verifyDnsOwnership({
        hostname: 'shop.customer-domains.net',
        appId: 'app-a',
        reader: makeReader([mutated]),
      });
      expect(result.verified, `padded/mutated variant must not verify: ${JSON.stringify(mutated)}`).toBe(false);
      expect(result.reason).toBe('token-not-found');
    }
  });

  test('B6 跨绑定令牌不可重放（另一 (hostname, appId) 的 token 不命中）', async () => {
    const foreign = deriveHostnameOwnershipToken('other.customer-domains.net', 'app-b');
    const result = await verifyDnsOwnership({
      hostname: 'shop.customer-domains.net',
      appId: 'app-a',
      reader: makeReader([foreign]),
    });
    expect(result.verified).toBe(false);
    expect(result.reason).toBe('token-not-found');
  });

  test('B7 reader 抛错按 fail-closed 记 reader-unavailable（具名，不静默吞）', async () => {
    const result = await verifyDnsOwnership({
      hostname: 'shop.customer-domains.net',
      appId: 'app-a',
      reader: makeThrowingReader(),
    });
    expect(result.verified).toBe(false);
    expect(result.reason).toBe('reader-unavailable');
    expect(result.expectedTxtName).toBe('_aiapp-ownership.shop.customer-domains.net');
  });

  test('B8 纯匹配核 matchOwnershipChallenge', () => {
    expect(matchOwnershipChallenge('tok', ['a', 'tok'])).toBe(true);
    expect(matchOwnershipChallenge('tok', [])).toBe(false);
    expect(matchOwnershipChallenge('tok', ['tokx'])).toBe(false);
    expectContractError(() => matchOwnershipChallenge('tok', ['a', 7]), 'string');
  });
});

test.describe('P34 Facet C — 显式状态机 pending_dns -> active -> revoked', () => {
  test('C1 显式转换表内容钉死', () => {
    expect(HOSTNAME_STATUS_TRANSITIONS).toEqual({
      pending_dns: ['active', 'revoked'],
      active: ['revoked'],
      revoked: [],
    });
  });

  test('C2 合法转换通过（返回目标态）', () => {
    expect(transitionCustomHostnameStatus('pending_dns', 'active')).toBe('active');
    expect(transitionCustomHostnameStatus('pending_dns', 'revoked')).toBe('revoked');
    expect(transitionCustomHostnameStatus('active', 'revoked')).toBe('revoked');
  });

  test('C3 表外转换全矩阵拒绝（IllegalHostnameTransitionError 具名 from→to）', () => {
    const statuses: CustomHostnameStatus[] = ['pending_dns', 'active', 'revoked'];
    const legal = new Set(['pending_dns->active', 'pending_dns->revoked', 'active->revoked']);
    for (const from of statuses) {
      for (const to of statuses) {
        if (legal.has(`${from}->${to}`)) continue;
        let caught: unknown;
        try {
          transitionCustomHostnameStatus(from, to);
        } catch (err) {
          caught = err;
        }
        expect(caught, `${from}->${to} must be refused`).toBeInstanceOf(IllegalHostnameTransitionError);
        const err = caught as IllegalHostnameTransitionError;
        expect(err.httpStatus).toBe(409);
        expect(err.code).toBe('illegal-transition');
        expect(err.message).toContain(`${from} -> ${to}`);
        expect(err.message).toContain(to);
      }
    }
  });

  test('C4 registry：注册 → 验证 → 激活 → 撤销全链 + 即时失效（无宽限）', async () => {
    const registry = createCustomHostnameRegistry();
    const token = deriveHostnameOwnershipToken('shop.customer-domains.net', 'app-a');
    const { record, challenge } = registerCustomHostname(registry, {
      hostname: 'shop.customer-domains.net',
      appId: 'app-a',
      environment: 'production',
    });
    expect(record.status).toBe('pending_dns');
    expect(record.hostname).toBe('shop.customer-domains.net');
    expect(record.appId).toBe('app-a');
    expect(record.environment).toBe('production');
    expect(Object.isFrozen(record)).toBe(true);
    expect(challenge.txtName).toBe('_aiapp-ownership.shop.customer-domains.net');
    expect(challenge.txtValue).toBe(`${token}.00000001`);

    expect(resolveActiveCustomHostname(registry, 'shop.customer-domains.net')).toBeUndefined();

    const verification = await recordOwnershipVerification(registry, {
      hostname: 'shop.customer-domains.net',
      appId: 'app-a',
      reader: makeReader([challenge.txtValue]),
    });
    expect(verification.verified).toBe(true);

    const activated = activateCustomHostname(registry, { hostname: 'shop.customer-domains.net', appId: 'app-a' });
    expect(activated.status).toBe('active');
    const resolved = resolveActiveCustomHostname(registry, 'shop.customer-domains.net');
    expect(resolved?.status).toBe('active');
    expect(resolved?.appId).toBe('app-a');

    const revoked = revokeCustomHostname(registry, { hostname: 'shop.customer-domains.net' });
    expect(revoked.status).toBe('revoked');
    expect(resolveActiveCustomHostname(registry, 'shop.customer-domains.net')).toBeUndefined();
  });

  test('C5 激活前置验证（无 evidence 拒绝；验证幂等稳定）', async () => {
    const registry = createCustomHostnameRegistry();
    const { challenge } = registerCustomHostname(registry, {
      hostname: 'gate.customer-domains.net',
      appId: 'app-g',
      environment: 'production',
    });
    expectContractError(
      () => activateCustomHostname(registry, { hostname: 'gate.customer-domains.net', appId: 'app-g' }),
      'verification-required',
    );
    const first = await recordOwnershipVerification(registry, {
      hostname: 'gate.customer-domains.net',
      appId: 'app-g',
      reader: makeReader([challenge.txtValue]),
    });
    const second = await recordOwnershipVerification(registry, {
      hostname: 'gate.customer-domains.net',
      appId: 'app-g',
      reader: makeReader([challenge.txtValue]),
    });
    expect(first.verified).toBe(true);
    expect(second.verified).toBe(true);
    const activated = activateCustomHostname(registry, { hostname: 'gate.customer-domains.net', appId: 'app-g' });
    expect(activated.status).toBe('active');
    const activatedAgain = activateCustomHostname(registry, {
      hostname: 'gate.customer-domains.net',
      appId: 'app-g',
    });
    expect(activatedAgain).toEqual(activated);
  });

  test('C6 撤销幂等 + revoked 终态（激活拒绝）+ 未知 hostname 具名拒绝', () => {
    const registry = createCustomHostnameRegistry();
    registerCustomHostname(registry, {
      hostname: 'rev.customer-domains.net',
      appId: 'app-r',
      environment: 'production',
    });
    const revoked1 = revokeCustomHostname(registry, { hostname: 'rev.customer-domains.net' });
    const revoked2 = revokeCustomHostname(registry, { hostname: 'rev.customer-domains.net' });
    expect(revoked2.status).toBe('revoked');
    expect(revoked2).toEqual(revoked1);
    let caught: unknown;
    try {
      activateCustomHostname(registry, { hostname: 'rev.customer-domains.net', appId: 'app-r' });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(IllegalHostnameTransitionError);
    expectContractError(() => revokeCustomHostname(registry, { hostname: 'nope.example.com' }), 'not-found');
  });

  test('C7 验证/激活的 appId 绑定与状态面拒绝', async () => {
    const registry = createCustomHostnameRegistry();
    const { challenge } = registerCustomHostname(registry, {
      hostname: 'bind.customer-domains.net',
      appId: 'app-b',
      environment: 'staging',
    });
    const verifyMismatch = await recordOwnershipVerification(registry, {
      hostname: 'bind.customer-domains.net',
      appId: 'app-x',
      reader: makeReader([challenge.txtValue]),
    }).then(
      () => undefined,
      (err) => err,
    );
    expect(verifyMismatch).toBeInstanceOf(ContractError);
    expect((verifyMismatch as ContractError).message).toContain('app');
    expectContractError(() => activateCustomHostname(registry, { hostname: 'bind.customer-domains.net', appId: 'app-x' }), 'app');
    const verifyGhost = await recordOwnershipVerification(registry, {
      hostname: 'ghost.example.com',
      appId: 'app-b',
      reader: makeReader([challenge.txtValue]),
    }).then(
      () => undefined,
      (err) => err,
    );
    expect(verifyGhost).toBeInstanceOf(ContractError);
    expect((verifyGhost as ContractError).message).toContain('not-found');
    const verified = await recordOwnershipVerification(registry, {
      hostname: 'bind.customer-domains.net',
      appId: 'app-b',
      reader: makeReader([challenge.txtValue]),
    });
    expect(verified.verified).toBe(true);
    activateCustomHostname(registry, { hostname: 'bind.customer-domains.net', appId: 'app-b' });
    const verifyAfterActive = await recordOwnershipVerification(registry, {
      hostname: 'bind.customer-domains.net',
      appId: 'app-b',
      reader: makeReader([challenge.txtValue]),
    }).then(
      () => undefined,
      (err) => err,
    );
    expect(verifyAfterActive).toBeInstanceOf(ContractError);
    expect((verifyAfterActive as ContractError).message).toContain('not-pending');
  });
});

test.describe('P34 Facet D — 防冲突与预留域', () => {
  test('D1 同 hostname 跨 (appId, env) 全局单占 409（pending 与 active 均占用）', () => {
    const registry = createCustomHostnameRegistry();
    registerCustomHostname(registry, {
      hostname: 'occupied.customer-domains.net',
      appId: 'app-a',
      environment: 'production',
    });
    for (const attempt of [
      { appId: 'app-b', environment: 'production' },
      { appId: 'app-a', environment: 'staging' },
      { appId: 'app-a', environment: 'production' },
    ]) {
      let caught: unknown;
      try {
        registerCustomHostname(registry, { hostname: 'occupied.customer-domains.net', ...attempt });
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(HostnameOccupiedError);
      const err = caught as HostnameOccupiedError;
      expect(err.httpStatus).toBe(409);
      expect(err.code).toBe('hostname-occupied');
      expect(err.message).toContain('app-a');
      expect(err.message).toContain('production');
    }
    expectContractError(
      () => registerCustomHostname(registry, { hostname: 'other.customer-domains.net', appId: 'Bad_App', environment: 'production' }),
      'appId',
    );
    expectContractError(
      () => registerCustomHostname(registry, { hostname: 'other.customer-domains.net', appId: 'app-a', environment: 'prod x' }),
      'environment',
    );
    expectContractError(
      () => registerCustomHostname(registry, { hostname: 'exa mple.com', appId: 'app-a', environment: 'production' }),
      'hostname',
    );
  });

  test('D2 预留/系统域名单逐项拒绝（含通配形与精确形）', () => {
    for (const suffix of RESERVED_CUSTOM_HOSTNAME_SUFFIXES) {
      for (const candidate of [`svc.${suffix}`, suffix]) {
        let caught: unknown;
        try {
          assertCustomHostnameAdmissible(candidate, 'customHostname');
        } catch (err) {
          caught = err;
        }
        expect(caught, `${candidate} must be refused`).toBeInstanceOf(ReservedHostnameError);
        const err = caught as ReservedHostnameError;
        expect(err.httpStatus).toBe(403);
        expect(err.code).toBe('reserved-hostname');
        expect(err.message).toContain(suffix);
      }
    }
    for (const suffix of RESERVED_CUSTOM_HOSTNAME_SUFFIXES) {
      const wild = `*.svc.${suffix}`;
      let caught: unknown;
      try {
        assertCustomHostnameAdmissible(wild, 'customHostname');
      } catch (err) {
        caught = err;
      }
      expect(caught, `${wild} must be refused`).toBeInstanceOf(ReservedHostnameError);
      expect((caught as ReservedHostnameError).message).toContain(suffix);
    }
    expect(RESERVED_CUSTOM_HOSTNAME_SUFFIXES).toContain('example.com');
    expect(RESERVED_CUSTOM_HOSTNAME_SUFFIXES).toContain('in-addr.arpa');
    expect(RESERVED_CUSTOM_HOSTNAME_SUFFIXES).toContain('ip6.arpa');
    expectContractError(() => assertCustomHostnameAdmissible('app.in-addr.arpa', 'customHostname'), 'reserved');
    expectContractError(() => assertCustomHostnameAdmissible('*.localhost', 'customHostname'), 'wildcard');
  });

  test('D3 单标签拒绝（自定义域名须 ≥2 标签）', () => {
    expectContractError(() => assertCustomHostnameAdmissible('myapp', 'customHostname'), 'reserved');
    expectContractError(() => assertCustomHostnameAdmissible('myapp.internal', 'customHostname'), 'reserved');
    expect(assertCustomHostnameAdmissible('myapp.customer-domains.net', 'customHostname')).toBe('myapp.customer-domains.net');
    expect(assertCustomHostnameAdmissible('*.myapp.customer-domains.net', 'customHostname')).toBe('*.myapp.customer-domains.net');
  });

  test('D4 撤销后重入：新 serial + 旧 TXT 挑战失效（一次性语义）', async () => {
    const registry = createCustomHostnameRegistry();
    const first = registerCustomHostname(registry, {
      hostname: 'reentry.customer-domains.net',
      appId: 'app-a',
      environment: 'production',
    });
    await recordOwnershipVerification(registry, {
      hostname: 'reentry.customer-domains.net',
      appId: 'app-a',
      reader: makeReader([first.challenge.txtValue]),
    });
    activateCustomHostname(registry, { hostname: 'reentry.customer-domains.net', appId: 'app-a' });
    revokeCustomHostname(registry, { hostname: 'reentry.customer-domains.net' });

    const second = registerCustomHostname(registry, {
      hostname: 'reentry.customer-domains.net',
      appId: 'app-b',
      environment: 'staging',
    });
    expect(second.record.status).toBe('pending_dns');
    expect(second.record.appId).toBe('app-b');
    expect(second.challenge.txtValue).not.toBe(first.challenge.txtValue);
    expect(second.challenge.txtValue).toMatch(/^aiapp-ownership-verify=[0-9a-f]{64}\.[0-9a-f]{8}$/);

    const stale = await recordOwnershipVerification(registry, {
      hostname: 'reentry.customer-domains.net',
      appId: 'app-b',
      reader: makeReader([first.challenge.txtValue]),
    });
    expect(stale.verified).toBe(false);
    expect(stale.reason).toBe('token-not-found');
    expectContractError(
      () => activateCustomHostname(registry, { hostname: 'reentry.customer-domains.net', appId: 'app-b' }),
      'verification-required',
    );

    const fresh = await recordOwnershipVerification(registry, {
      hostname: 'reentry.customer-domains.net',
      appId: 'app-b',
      reader: makeReader([second.challenge.txtValue]),
    });
    expect(fresh.verified).toBe(true);
    const activated = activateCustomHostname(registry, { hostname: 'reentry.customer-domains.net', appId: 'app-b' });
    expect(activated.status).toBe('active');
  });

  test('D5 通配 hostname 可注册且挑战跟随规范形', () => {
    const registry = createCustomHostnameRegistry();
    const { record, challenge } = registerCustomHostname(registry, {
      hostname: '*.wild.customer-domains.net',
      appId: 'app-w',
      environment: 'production',
    });
    expect(record.hostname).toBe('*.wild.customer-domains.net');
    expect(challenge.txtName).toBe('_aiapp-ownership.*.wild.customer-domains.net');
    expect(challenge.txtValue).toBe(
      `${deriveHostnameOwnershipToken('*.wild.customer-domains.net', 'app-w')}.00000001`,
    );
  });

  test('D6 记录查询面（快照冻结、未知 undefined）', () => {
    const registry = createCustomHostnameRegistry();
    registerCustomHostname(registry, {
      hostname: 'get.customer-domains.net',
      appId: 'app-g',
      environment: 'production',
    });
    const record = getCustomHostnameRecord(registry, 'get.customer-domains.net');
    expect(record?.appId).toBe('app-g');
    expect(Object.isFrozen(record)).toBe(true);
    expect(getCustomHostnameRecord(registry, 'ghost.example.com')).toBeUndefined();
  });
});

test.describe('P34 Facet E — 解析后 IP 复核（SSRF/环回阻断）', () => {
  test('E1 v4 段位矩阵', () => {
    const cases: ReadonlyArray<readonly [string, string]> = [
      ['0.0.0.0', 'unspecified'],
      ['0.1.2.3', 'unspecified'],
      ['127.0.0.1', 'loopback'],
      ['127.255.255.254', 'loopback'],
      ['10.1.2.3', 'private'],
      ['172.16.0.1', 'private'],
      ['172.31.255.255', 'private'],
      ['172.32.0.1', 'public'],
      ['192.168.1.1', 'private'],
      ['169.254.1.1', 'link-local'],
      ['169.254.169.254', 'link-local'],
      ['100.63.255.255', 'public'],
      ['100.64.0.1', 'cgnat'],
      ['100.127.255.255', 'cgnat'],
      ['100.128.0.1', 'public'],
      ['192.0.2.9', 'test-net'],
      ['198.51.100.7', 'test-net'],
      ['203.0.113.9', 'test-net'],
      ['224.0.0.1', 'multicast'],
      ['239.255.255.255', 'multicast'],
      ['240.0.0.1', 'reserved'],
      ['255.255.255.254', 'reserved'],
      ['255.255.255.255', 'broadcast'],
      ['8.8.8.8', 'public'],
      ['1.1.1.1', 'public'],
      ['9.255.255.255', 'public'],
    ];
    for (const [ip, expected] of cases) {
      expect(classifyResolvedAddress(ip), ip).toBe(expected);
    }
  });

  test('E2 v6 段位矩阵（含映射 v4 复核 / ::/96 / NAT64 / ULA / 弃用过渡段整段阻断）', () => {
    const cases: ReadonlyArray<readonly [string, string]> = [
      ['::1', 'loopback'],
      ['::', 'unspecified'],
      ['fc00::1', 'private'],
      ['fd00::1', 'private'],
      ['fe80::1', 'link-local'],
      ['febf::1', 'link-local'],
      ['ff02::1', 'multicast'],
      ['::ffff:127.0.0.1', 'loopback'],
      ['::FFFF:8.8.8.8', 'public'],
      ['::ffff:7f00:1', 'loopback'],
      ['::ffff:0a01:0203', 'private'],
      ['::7f00:1', 'ipv4-compatible'],
      ['::0102:0304', 'ipv4-compatible'],
      ['64:ff9b::7f00:1', 'loopback'],
      ['64:ff9b::801:8', 'public'],
      ['64:ff9b::169.254.1.1', 'link-local'],
      ['2001:db8::1', 'documentation'],
      ['2001:0::1', 'teredo'],
      ['2001:0000:1234:5678::1', 'teredo'],
      ['2002::1', '6to4'],
      ['2002:7f00:1::', '6to4'],
      ['2000::1', 'public'],
      ['2606:4700:4700::1111', 'public'],
      ['3fff:ffff::1', 'public'],
      ['4000::1', 'reserved'],
      ['5fff::1', 'reserved'],
      ['100::1', 'reserved'],
    ];
    for (const [ip, expected] of cases) {
      expect(classifyResolvedAddress(ip), ip).toBe(expected);
    }
  });

  test('E3 畸形输入拒绝（前导零/段数/越界/zone-id/非字面量）', () => {
    for (const bad of [
      '127.0.0.01',
      '1.2.3',
      '1.2.3.4.5',
      '256.1.1.1',
      '1.2.3.-4',
      'fe80::1%eth0',
      'not-an-ip',
      '',
      '1:2:3:4:5:6:7:8:9',
      ':::',
      '12345::',
      '1.2.3.4 ',
    ]) {
      expectContractError(() => classifyResolvedAddress(bad), 'IP');
    }
    expectContractError(() => classifyResolvedAddress(7), 'IP');
  });

  test('E4 阻断门槛（isForbidden + assert 抛具名 ForbiddenResolvedAddressError）', () => {
    expect(isForbiddenResolvedAddress('8.8.8.8')).toBe(false);
    expect(isForbiddenResolvedAddress('2606:4700:4700::1111')).toBe(false);
    for (const forbidden of ['127.0.0.1', '10.0.0.1', '169.254.169.254', '::1', '::ffff:10.0.0.1', '100.64.0.1', '192.0.2.1', '240.1.1.1', '64:ff9b::7f00:1']) {
      expect(isForbiddenResolvedAddress(forbidden), forbidden).toBe(true);
      let caught: unknown;
      try {
        assertPublicResolvedAddress(forbidden);
      } catch (err) {
        caught = err;
      }
      expect(caught, forbidden).toBeInstanceOf(ForbiddenResolvedAddressError);
      const err = caught as ForbiddenResolvedAddressError;
      expect(err.httpStatus).toBe(403);
      expect(err.code).toBe('forbidden-resolved-address');
      expect(err.message.length).toBeGreaterThan(0);
    }
  });
});
