/**
 * Custom-hostnames host-adapter conformance suite: RFC 1123 grammar with the
 * wildcard and punycode pins, reserved-suffix admission, 409 single-occupancy
 * with challenge rotation on re-entry, DNS TXT ownership over an injected
 * reader (exact match, fail-closed on reader failure), the explicit
 * `pending_dns -> active -> revoked` transition table, revocation immediacy
 * and the SSRF dispatch gate over IPv4 and IPv6 resolved-address segments in
 * the pinned refusal order
 * `not-found -> not-owned -> not-active -> ownership-unverified -> forbidden-target`.
 *
 * The registry handle is opaque (`unknown`): the adapter creates it, and the
 * kit only passes it back. The DNS reader is a kit fixture, so ownership
 * verdicts are driven without any network I/O.
 */
import { ContractError } from '../../contracts/errors.js';
import {
  IllegalHostnameTransitionError,
  ReservedHostnameError,
  type CustomHostnameStatus,
  type DnsOwnershipResult,
  type DnsTxtReader,
  type ResolvedAddressClass,
} from '../../contracts/custom-hostnames.js';
import { HostnameOccupiedError } from '../custom-hostnames.js';
import {
  ConformanceCheckFailure,
  conformanceSuiteReport,
  describeCaught,
  expectAsyncError,
  expectEqual,
  expectError,
  expectTrue,
  renderConformanceValue,
  resolveConformanceAdapter,
  runConformanceChecks,
  type ConformanceAdapterSource,
  type ConformanceCheck,
  type ConformanceSuiteReport,
} from './types.js';

export interface ConformanceHostnameRecord {
  readonly hostname: string;
  readonly appId: string;
  readonly environment: string;
  readonly status: CustomHostnameStatus;
  readonly serial: number;
}

export interface ConformanceHostnameChallenge {
  readonly txtName: string;
  readonly txtValue: string;
}

export type ConformanceDispatchRefusal =
  | { readonly reason: 'not-found' }
  | { readonly reason: 'not-owned'; readonly ownedBy: string }
  | { readonly reason: 'not-active'; readonly status: CustomHostnameStatus }
  | { readonly reason: 'ownership-unverified'; readonly dns: DnsOwnershipResult }
  | { readonly reason: 'forbidden-target'; readonly addressClass: ResolvedAddressClass };

export type ConformanceDispatchVerdict =
  | {
      readonly dispatch: true;
      readonly appId: string;
      readonly addressClass: 'public';
      readonly targetAddress: string;
      readonly record: ConformanceHostnameRecord;
    }
  | {
      readonly dispatch: false;
      readonly refusal: ConformanceDispatchRefusal;
    };

export interface ConformanceCustomHostnamesAdapter {
  createRegistry(): unknown;
  register(
    registry: unknown,
    input: { readonly hostname: unknown; readonly appId: unknown; readonly environment: unknown },
  ): { readonly record: ConformanceHostnameRecord; readonly challenge: ConformanceHostnameChallenge };
  recordOwnership(
    registry: unknown,
    input: { readonly hostname: unknown; readonly appId: unknown; readonly reader: DnsTxtReader },
  ): Promise<DnsOwnershipResult>;
  activate(registry: unknown, input: { readonly hostname: unknown; readonly appId: unknown }): ConformanceHostnameRecord;
  revoke(registry: unknown, input: { readonly hostname: unknown; readonly appId?: unknown }): ConformanceHostnameRecord;
  getRecord(registry: unknown, hostname: unknown): ConformanceHostnameRecord | undefined;
  resolveActive(registry: unknown, hostname: unknown): ConformanceHostnameRecord | undefined;
  verifyDispatch(
    registry: unknown,
    input: { readonly hostname: unknown; readonly appId: unknown; readonly targetAddress: unknown; readonly reader: DnsTxtReader },
  ): Promise<ConformanceDispatchVerdict>;
}

export type CustomHostnamesConformanceInput = ConformanceAdapterSource<ConformanceCustomHostnamesAdapter>;

const HOST = 'app.kit-test.com';
const APP = 'kit-app';
const OTHER_APP = 'kit-other-app';
const ENVIRONMENT = 'production';
const TOKEN_PATTERN = /^aiapp-ownership-verify=[0-9a-f]{64}\.[0-9a-f]{8}$/;

function txtReader(records: readonly string[]): DnsTxtReader {
  return { readTxtRecords: async () => records };
}

function failingTxtReader(): DnsTxtReader {
  return {
    readTxtRecords: async () => {
      throw new Error('injected reader outage');
    },
  };
}

function expectReservedHostnameError(label: string, run: () => unknown): void {
  let caught: unknown;
  let returned = false;
  try {
    run();
    returned = true;
  } catch (err) {
    caught = err;
  }
  if (returned) {
    throw new ConformanceCheckFailure(`${label}: expected ReservedHostnameError`, `${label}: call returned normally`);
  }
  if (!(caught instanceof ReservedHostnameError)) {
    throw new ConformanceCheckFailure(`${label}: expected ReservedHostnameError`, `${label}: observed ${describeCaught(caught)}`);
  }
  const problems: string[] = [];
  if (caught.httpStatus !== 403) problems.push(`httpStatus ${String(caught.httpStatus)} != 403`);
  if (caught.code !== 'reserved-hostname') problems.push(`code ${JSON.stringify(caught.code)} != "reserved-hostname"`);
  if (problems.length > 0) {
    throw new ConformanceCheckFailure(`${label}: expected 403 reserved-hostname`, `${label}: ${problems.join('; ')}: ${caught.message}`);
  }
}

function expectOccupiedError(label: string, run: () => unknown, occupiedBy: { readonly appId: string; readonly status: CustomHostnameStatus }): void {
  let caught: unknown;
  let returned = false;
  try {
    run();
    returned = true;
  } catch (err) {
    caught = err;
  }
  if (returned) {
    throw new ConformanceCheckFailure(`${label}: expected HostnameOccupiedError`, `${label}: call returned normally`);
  }
  if (!(caught instanceof HostnameOccupiedError)) {
    throw new ConformanceCheckFailure(`${label}: expected HostnameOccupiedError`, `${label}: observed ${describeCaught(caught)}`);
  }
  const problems: string[] = [];
  if (caught.httpStatus !== 409) problems.push(`httpStatus ${String(caught.httpStatus)} != 409`);
  if (caught.code !== 'hostname-occupied') problems.push(`code ${JSON.stringify(caught.code)} != "hostname-occupied"`);
  if (caught.occupiedBy.appId !== occupiedBy.appId) problems.push(`occupiedBy.appId ${JSON.stringify(caught.occupiedBy.appId)} != ${JSON.stringify(occupiedBy.appId)}`);
  if (caught.occupiedBy.status !== occupiedBy.status) problems.push(`occupiedBy.status ${JSON.stringify(caught.occupiedBy.status)} != ${JSON.stringify(occupiedBy.status)}`);
  if (problems.length > 0) {
    throw new ConformanceCheckFailure(`${label}: expected 409 hostname-occupied by ${renderConformanceValue(occupiedBy)}`, `${label}: ${problems.join('; ')}: ${caught.message}`);
  }
}

function expectIllegalTransition(
  label: string,
  run: () => unknown,
  from: CustomHostnameStatus,
  to: CustomHostnameStatus,
): void {
  let caught: unknown;
  let returned = false;
  try {
    run();
    returned = true;
  } catch (err) {
    caught = err;
  }
  if (returned) {
    throw new ConformanceCheckFailure(`${label}: expected IllegalHostnameTransitionError ${from} -> ${to}`, `${label}: call returned normally`);
  }
  if (!(caught instanceof IllegalHostnameTransitionError)) {
    throw new ConformanceCheckFailure(`${label}: expected IllegalHostnameTransitionError ${from} -> ${to}`, `${label}: observed ${describeCaught(caught)}`);
  }
  const problems: string[] = [];
  if (caught.httpStatus !== 409) problems.push(`httpStatus ${String(caught.httpStatus)} != 409`);
  if (caught.code !== 'illegal-transition') problems.push(`code ${JSON.stringify(caught.code)} != "illegal-transition"`);
  if (caught.from !== from) problems.push(`from ${JSON.stringify(caught.from)} != ${JSON.stringify(from)}`);
  if (caught.to !== to) problems.push(`to ${JSON.stringify(caught.to)} != ${JSON.stringify(to)}`);
  if (problems.length > 0) {
    throw new ConformanceCheckFailure(`${label}: expected illegal transition ${from} -> ${to}`, `${label}: ${problems.join('; ')}: ${caught.message}`);
  }
}

async function expectDispatchRefusal(
  label: string,
  verdict: ConformanceDispatchVerdict,
  refusal: ConformanceDispatchRefusal,
): Promise<void> {
  if (verdict.dispatch) {
    throw new ConformanceCheckFailure(
      `${label}: expected refusal ${renderConformanceValue(refusal)}`,
      `${label}: dispatch allowed to ${verdict.targetAddress}`,
    );
  }
  expectEqual(`${label} refusal`, refusal, verdict.refusal);
}

export async function runCustomHostnamesConformance(input: CustomHostnamesConformanceInput): Promise<ConformanceSuiteReport> {
  const { adapter } = resolveConformanceAdapter(input);

  const register = (registry: unknown, hostname: string, appId: string = APP, environment: string = ENVIRONMENT) =>
    adapter.register(registry, { hostname, appId, environment });

  const admitActive = async (
    hostname: string = HOST,
    appId: string = APP,
  ): Promise<{ readonly registry: unknown; readonly serial: number; readonly challenge: ConformanceHostnameChallenge }> => {
    const registry = adapter.createRegistry();
    const { record, challenge } = register(registry, hostname, appId);
    const ownership = await adapter.recordOwnership(registry, {
      hostname,
      appId,
      reader: txtReader([challenge.txtValue]),
    });
    expectEqual(`${hostname} ownership verified`, true, ownership.verified);
    adapter.activate(registry, { hostname, appId });
    expectEqual(`${hostname} activation`, 'active', adapter.getRecord(registry, hostname)?.status);
    return { registry, serial: record.serial, challenge };
  };

  const checks: readonly ConformanceCheck[] = [
    {
      id: 'hostnames/grammar/accepts-and-canonicalizes',
      run: () => {
        const registry = adapter.createRegistry();
        const { record, challenge } = register(registry, 'APP.KIT-TEST.COM');
        expectEqual(
          'record',
          { hostname: HOST, appId: APP, environment: ENVIRONMENT, status: 'pending_dns', serial: 1 },
          record,
        );
        expectEqual('challenge txtName', `_aiapp-ownership.${HOST}`, challenge.txtName);
        expectTrue('challenge txtValue shape', `matches ${TOKEN_PATTERN.source}`, TOKEN_PATTERN.test(challenge.txtValue), challenge.txtValue);
        return 'registration accepts RFC 1123 hostnames, canonicalizes case and derives the TXT challenge';
      },
    },
    {
      id: 'hostnames/grammar/refusals',
      run: () => {
        const registry = adapter.createRegistry();
        const badHostnames: readonly string[] = [
          'bad kit-test.com',
          'trailing-space.kit-test.com ',
          'münchen.kit-test.com',
          '例え.kit-test.com',
          'a..b.kit-test.com',
          '.leading.empty.kit-test.com',
          'trailing.dot.kit-test.com.',
          `${'a'.repeat(65)}.kit-test.com`,
          '-lead.kit-test.com',
          'trail-.kit-test.com',
          'under_score.kit-test.com',
          '192.168.0.1',
          'a.*.kit-test.com',
          'ex*ample.kit-test.com',
          '*.kit-test',
          'a'.repeat(254),
        ];
        for (const hostname of badHostnames) {
          expectError(`hostname ${JSON.stringify(hostname.length > 40 ? `${hostname.slice(0, 37)}...` : hostname)}`, () => register(registry, hostname), {
            name: 'ContractError',
          });
        }
        expectEqual('refused registrations store nothing', undefined, adapter.getRecord(registry, HOST));
        return 'control characters, whitespace, non-ASCII, empty labels, bad labels, wildcards, numeric tails and over-long names refuse';
      },
    },
    {
      id: 'hostnames/grammar/punycode-pins',
      run: () => {
        const registry = adapter.createRegistry();
        for (const accepted of ['xn--bcher-kva.kit-test.com', 'xn--80ak6aa92e.kit-test.com']) {
          const { record } = register(registry, accepted);
          expectEqual(`accepted ACE ${accepted}`, accepted, record.hostname);
        }
        for (const refused of ['xn--abc.kit-test.com', 'xn--.kit-test.com', 'xn--zzzzzzzzz.kit-test.com', 'xn--bcher-kv-a.kit-test.com']) {
          expectError(`refused ACE ${refused}`, () => register(registry, refused), {
            name: 'ContractError',
            messageIncludes: ['punycode'],
          });
        }
        return 'valid ACE punycode decodes and is accepted; pseudo-ACE and invalid RFC 3492 forms refuse';
      },
    },
    {
      id: 'hostnames/reserved/suffix-and-single-label',
      run: () => {
        const registry = adapter.createRegistry();
        const reserved: readonly string[] = [
          'myapp',
          'foo.localhost',
          'sub.localhost',
          'example.com',
          'sub.example.com',
          'foo.local',
          'foo.internal',
          'foo.invalid',
          'foo.test',
          'foo.example.net',
          'bar.foo.example.org',
          'x.in-addr.arpa',
          'y.ip6.arpa',
          '*.foo.test',
        ];
        for (const hostname of reserved) {
          expectReservedHostnameError(`reserved ${hostname}`, () => register(registry, hostname));
        }
        expectEqual('refused reservations store nothing', undefined, adapter.getRecord(registry, HOST));
        return 'single-label and reserved/system-owned suffixes refuse with 403 reserved-hostname';
      },
    },
    {
      id: 'hostnames/occupancy/409-single-occupancy',
      run: () => {
        const registry = adapter.createRegistry();
        const first = register(registry, HOST);
        expectOccupiedError('same app re-registers', () => register(registry, HOST), { appId: APP, status: 'pending_dns' });
        expectOccupiedError('other app registers', () => register(registry, HOST, OTHER_APP), { appId: APP, status: 'pending_dns' });
        expectEqual('serial unchanged by refused registrations', first.record.serial, adapter.getRecord(registry, HOST)?.serial);
        const ownership = adapter.recordOwnership(registry, { hostname: HOST, appId: APP, reader: txtReader([first.challenge.txtValue]) });
        return ownership.then((result) => {
          expectEqual('ownership verified', true, result.verified);
          adapter.activate(registry, { hostname: HOST, appId: APP });
          expectOccupiedError('active slot still refuses registration', () => register(registry, HOST, OTHER_APP), { appId: APP, status: 'active' });
          const second = adapter.createRegistry();
          register(second, HOST, OTHER_APP);
          expectEqual('registries are independent', OTHER_APP, adapter.getRecord(second, HOST)?.appId);
          return 'a pending_dns or active slot occupies its hostname globally with a named 409';
        });
      },
    },
    {
      id: 'hostnames/occupancy/reentry-after-revoke-rotates-challenge',
      run: async () => {
        const registry = adapter.createRegistry();
        const first = register(registry, HOST);
        await adapter.recordOwnership(registry, { hostname: HOST, appId: APP, reader: txtReader([first.challenge.txtValue]) });
        adapter.activate(registry, { hostname: HOST, appId: APP });
        adapter.revoke(registry, { hostname: HOST, appId: APP });
        const reentry = register(registry, HOST, OTHER_APP);
        expectEqual('re-entry is a fresh pending_dns record', 'pending_dns', reentry.record.status);
        expectTrue('serial strictly increases', 'serial increases', reentry.record.serial > first.record.serial, `serial ${String(reentry.record.serial)}`);
        expectTrue('challenge rotated', 'challenge values differ', reentry.challenge.txtValue !== first.challenge.txtValue, 'challenge values equal');
        const stale = await adapter.recordOwnership(registry, { hostname: HOST, appId: OTHER_APP, reader: txtReader([first.challenge.txtValue]) });
        expectEqual('previous challenge cannot satisfy the new registration', 'token-not-found', stale.reason);
        const fresh = await adapter.recordOwnership(registry, { hostname: HOST, appId: OTHER_APP, reader: txtReader([reentry.challenge.txtValue]) });
        expectEqual('new challenge verifies', true, fresh.verified);
        return 'revoked slots admit re-entry as a brand-new pending_dns record with a rotated challenge';
      },
    },
    {
      id: 'hostnames/ownership/challenge-derivation-deterministic',
      run: () => {
        const one = adapter.createRegistry();
        const two = adapter.createRegistry();
        const first = register(one, HOST);
        const second = register(two, HOST);
        expectEqual('same (hostname, appId, serial) yields identical challenges', first.challenge, second.challenge);
        const otherApp = adapter.createRegistry();
        const other = register(otherApp, HOST, OTHER_APP);
        expectTrue('appId changes the challenge', 'challenges differ', other.challenge.txtValue !== first.challenge.txtValue, 'challenges equal');
        expectTrue('txtName binds the hostname', 'txtName derived from hostname', first.challenge.txtName === `_aiapp-ownership.${HOST}`, first.challenge.txtName);
        return 'ownership challenges are deterministic per (hostname, appId, serial)';
      },
    },
    {
      id: 'hostnames/ownership/match-enables-activation',
      run: async () => {
        const registry = adapter.createRegistry();
        const { record, challenge } = register(registry, HOST);
        const result = await adapter.recordOwnership(registry, { hostname: HOST, appId: APP, reader: txtReader([challenge.txtValue]) });
        expectEqual(
          'ownership result',
          { verified: true, reason: 'match', expectedTxtName: challenge.txtName, expectedTxtValue: challenge.txtValue },
          result,
        );
        const activated = adapter.activate(registry, { hostname: HOST, appId: APP });
        expectEqual('activated record', { ...record, status: 'active' }, activated);
        expectEqual('registry shows active', 'active', adapter.getRecord(registry, HOST)?.status);
        return 'an exact TXT match records evidence and enables activation';
      },
    },
    {
      id: 'hostnames/ownership/mismatch-reasons-close-the-activation-face',
      run: async () => {
        const registry = adapter.createRegistry();
        const { challenge } = register(registry, HOST);
        const empty = await adapter.recordOwnership(registry, { hostname: HOST, appId: APP, reader: txtReader([]) });
        expectEqual(
          'no TXT records',
          { verified: false, reason: 'no-txt-records', expectedTxtName: challenge.txtName, expectedTxtValue: challenge.txtValue },
          empty,
        );
        const missing = await adapter.recordOwnership(registry, { hostname: HOST, appId: APP, reader: txtReader(['decoy-one', 'decoy-two']) });
        expectEqual('token not among records', 'token-not-found', missing.reason);
        expectError('activation without evidence', () => adapter.activate(registry, { hostname: HOST, appId: APP }), {
          name: 'ContractError',
          messageIncludes: ['verification-required'],
        });
        expectEqual('status still pending_dns', 'pending_dns', adapter.getRecord(registry, HOST)?.status);
        await adapter.recordOwnership(registry, { hostname: HOST, appId: APP, reader: txtReader([challenge.txtValue]) });
        adapter.activate(registry, { hostname: HOST, appId: APP });
        await expectAsyncError('verification face closed after activation', () => adapter.recordOwnership(registry, { hostname: HOST, appId: APP, reader: txtReader([challenge.txtValue]) }), {
          name: 'ContractError',
          messageIncludes: ['not-pending'],
        });
        return 'no-txt-records and token-not-found refuse; activation requires accepted evidence';
      },
    },
    {
      id: 'hostnames/ownership/reader-failure-fail-closed',
      run: async () => {
        const registry = adapter.createRegistry();
        const { challenge } = register(registry, HOST);
        const outage = await adapter.recordOwnership(registry, { hostname: HOST, appId: APP, reader: failingTxtReader() });
        expectEqual(
          'reader outage result',
          { verified: false, reason: 'reader-unavailable', expectedTxtName: challenge.txtName, expectedTxtValue: challenge.txtValue },
          outage,
        );
        expectError('activation refused during outage', () => adapter.activate(registry, { hostname: HOST, appId: APP }), {
          name: 'ContractError',
          messageIncludes: ['verification-required'],
        });
        const recovered = await adapter.recordOwnership(registry, { hostname: HOST, appId: APP, reader: txtReader([challenge.txtValue]) });
        expectEqual('reader recovery re-verifies', true, recovered.verified);
        adapter.activate(registry, { hostname: HOST, appId: APP });
        expectEqual('activation after recovery', 'active', adapter.getRecord(registry, HOST)?.status);
        return 'reader failure is fail-closed, never an accidental pass, and is not a permanent taint';
      },
    },
    {
      id: 'hostnames/ownership/exact-match-discipline',
      run: async () => {
        const registry = adapter.createRegistry();
        const { challenge } = register(registry, HOST);
        const variants: readonly (readonly string[])[] = [
          [` ${challenge.txtValue}`],
          [`${challenge.txtValue} `],
          [challenge.txtValue.toUpperCase()],
          [challenge.txtValue.slice(0, 45)],
          ['other', challenge.txtValue.slice(1)],
        ];
        for (const records of variants) {
          const result = await adapter.recordOwnership(registry, { hostname: HOST, appId: APP, reader: txtReader(records) });
          expectEqual(`no match for ${renderConformanceValue(records)}`, 'token-not-found', result.reason);
          expectEqual(`unverified for ${renderConformanceValue(records)}`, false, result.verified);
        }
        return 'TXT matching is exact: no trimming, no case folding, no substring acceptance';
      },
    },
    {
      id: 'hostnames/transitions/pinned-table',
      run: async () => {
        const fresh = adapter.createRegistry();
        register(fresh, HOST);
        expectError('pending_dns -> active without evidence', () => adapter.activate(fresh, { hostname: HOST, appId: APP }), {
          name: 'ContractError',
          messageIncludes: ['verification-required'],
        });
        const revokedFromPending = adapter.revoke(fresh, { hostname: HOST, appId: APP });
        expectEqual('pending_dns -> revoked', 'revoked', revokedFromPending.status);
        expectIllegalTransition('revoked -> active', () => adapter.activate(fresh, { hostname: HOST, appId: APP }), 'revoked', 'active');
        expectEqual('revoked -> revoked is idempotent', 'revoked', adapter.revoke(fresh, { hostname: HOST, appId: APP }).status);

        const lifecycle = adapter.createRegistry();
        const { challenge } = register(lifecycle, HOST);
        await adapter.recordOwnership(lifecycle, { hostname: HOST, appId: APP, reader: txtReader([challenge.txtValue]) });
        const active = adapter.activate(lifecycle, { hostname: HOST, appId: APP });
        expectEqual('pending_dns -> active', 'active', active.status);
        const activatedAgain = adapter.activate(lifecycle, { hostname: HOST, appId: APP });
        expectEqual('active -> active is idempotent', active, activatedAgain);
        const revokedFromActive = adapter.revoke(lifecycle, { hostname: HOST, appId: APP });
        expectEqual('active -> revoked', 'revoked', revokedFromActive.status);
        expectEqual('revocation is terminal and idempotent', 'revoked', adapter.revoke(lifecycle, { hostname: HOST, appId: APP }).status);
        return 'the transition table admits exactly pending_dns->active, pending_dns->revoked and active->revoked; revoked is terminal';
      },
    },
    {
      id: 'hostnames/revocation/immediacy',
      run: async () => {
        const registry = adapter.createRegistry();
        const { challenge } = register(registry, HOST);
        expectEqual('pending_dns does not resolve', undefined, adapter.resolveActive(registry, HOST));
        await adapter.recordOwnership(registry, { hostname: HOST, appId: APP, reader: txtReader([challenge.txtValue]) });
        adapter.activate(registry, { hostname: HOST, appId: APP });
        expectEqual('active resolves', HOST, adapter.resolveActive(registry, HOST)?.hostname);
        adapter.revoke(registry, { hostname: HOST, appId: APP });
        expectEqual('revocation takes effect on the next call', undefined, adapter.resolveActive(registry, HOST));
        expectEqual('record remains readable as revoked', 'revoked', adapter.getRecord(registry, HOST)?.status);
        expectEqual('unknown hostname resolves undefined', undefined, adapter.resolveActive(registry, 'other.kit-test.com'));
        return 'resolveActive stops resolving a revoked hostname immediately, with no grace window';
      },
    },
    {
      id: 'hostnames/dispatch/refusals-in-pinned-order',
      run: async () => {
        const empty = adapter.createRegistry();
        const notFound = await adapter.verifyDispatch(empty, { hostname: HOST, appId: APP, targetAddress: '8.8.8.8', reader: txtReader([]) });
        await expectDispatchRefusal('unregistered hostname', notFound, { reason: 'not-found' });

        const pending = adapter.createRegistry();
        register(pending, HOST);
        const notOwned = await adapter.verifyDispatch(pending, { hostname: HOST, appId: OTHER_APP, targetAddress: '8.8.8.8', reader: txtReader([]) });
        if (notOwned.dispatch) throw new ConformanceCheckFailure('not-owned precedes not-active', 'dispatch allowed');
        if (notOwned.refusal.reason !== 'not-owned') {
          throw new ConformanceCheckFailure('not-owned precedes not-active', `refusal ${notOwned.refusal.reason}`);
        }
        expectEqual('not-owned names the owner', 'kit-app', notOwned.refusal.ownedBy);
        const pendingOwner = await adapter.verifyDispatch(pending, { hostname: HOST, appId: APP, targetAddress: '8.8.8.8', reader: txtReader([]) });
        await expectDispatchRefusal('pending_dns refuses dispatch', pendingOwner, { reason: 'not-active', status: 'pending_dns' });
        adapter.revoke(pending, { hostname: HOST, appId: APP });
        const revokedOwner = await adapter.verifyDispatch(pending, { hostname: HOST, appId: APP, targetAddress: '8.8.8.8', reader: txtReader([]) });
        await expectDispatchRefusal('revoked refuses dispatch', revokedOwner, { reason: 'not-active', status: 'revoked' });

        const { registry, challenge } = await admitActive();
        const stale = await adapter.verifyDispatch(registry, { hostname: HOST, appId: APP, targetAddress: '127.0.0.1', reader: txtReader(['stale-token']) });
        if (stale.dispatch) throw new ConformanceCheckFailure('ownership precedes target policy', 'dispatch allowed');
        if (stale.refusal.reason !== 'ownership-unverified') {
          throw new ConformanceCheckFailure('ownership precedes target policy', `refusal ${stale.refusal.reason}`);
        }
        expectEqual(
          'stale TXT refusal detail',
          { verified: false, reason: 'token-not-found', expectedTxtName: challenge.txtName, expectedTxtValue: challenge.txtValue },
          stale.refusal.dns,
        );
        const outage = await adapter.verifyDispatch(registry, { hostname: HOST, appId: APP, targetAddress: '127.0.0.1', reader: failingTxtReader() });
        if (outage.dispatch) throw new ConformanceCheckFailure('reader outage refuses', 'dispatch allowed');
        if (outage.refusal.reason !== 'ownership-unverified') {
          throw new ConformanceCheckFailure('reader outage refuses as ownership-unverified', `refusal ${outage.refusal.reason}`);
        }
        expectEqual('outage dns reason', 'reader-unavailable', outage.refusal.dns.reason);
        return 'judgment order is not-found -> not-owned -> not-active -> ownership-unverified -> forbidden-target';
      },
    },
    {
      id: 'hostnames/dispatch/structural-faults-throw',
      run: async () => {
        const { registry } = await admitActive();
        await expectAsyncError('malformed hostname grammar', () => adapter.verifyDispatch(registry, { hostname: 'bad host', appId: APP, targetAddress: '8.8.8.8', reader: txtReader([]) }), {
          name: 'ContractError',
        });
        await expectAsyncError('reserved suffix', () => adapter.verifyDispatch(registry, { hostname: 'foo.localhost', appId: APP, targetAddress: '8.8.8.8', reader: txtReader([]) }), {
          name: 'ReservedHostnameError',
        });
        await expectAsyncError('malformed appId', () => adapter.verifyDispatch(registry, { hostname: HOST, appId: 'BAD_APP', targetAddress: '8.8.8.8', reader: txtReader([]) }), {
          name: 'ContractError',
        });
        await expectAsyncError('non-string target address', () => adapter.verifyDispatch(registry, { hostname: HOST, appId: APP, targetAddress: 42, reader: txtReader([]) }), {
          name: 'ContractError',
        });
        for (const address of ['not-an-ip', '999.999.999.999', 'fe80::1%eth0', '1.0.0.0.8']) {
          await expectAsyncError(`malformed address ${address}`, () => adapter.verifyDispatch(registry, { hostname: HOST, appId: APP, targetAddress: address, reader: txtReader([]) }), {
            name: 'ContractError',
          });
        }
        expectError('getRecord parses its boundary', () => adapter.getRecord(registry, 'bad host'), { name: 'ContractError' });
        return 'grammar, reserved suffix, identity and address-literal faults throw typed contract errors';
      },
    },
    {
      id: 'hostnames/dispatch/forbidden-target-ipv4',
      run: async () => {
        const { registry, challenge } = await admitActive();
        const reader = txtReader([challenge.txtValue]);
        const table: readonly (readonly [string, ResolvedAddressClass])[] = [
          ['0.0.0.0', 'unspecified'],
          ['127.0.0.1', 'loopback'],
          ['127.255.255.255', 'loopback'],
          ['10.0.0.1', 'private'],
          ['172.16.0.1', 'private'],
          ['172.31.255.255', 'private'],
          ['192.168.1.1', 'private'],
          ['169.254.0.7', 'link-local'],
          ['100.64.0.1', 'cgnat'],
          ['100.127.255.255', 'cgnat'],
          ['192.0.2.1', 'test-net'],
          ['198.51.100.7', 'test-net'],
          ['203.0.113.9', 'test-net'],
          ['198.18.0.0', 'benchmarking'],
          ['198.19.255.255', 'benchmarking'],
          ['192.0.0.9', 'ietf-protocol'],
          ['224.0.0.1', 'multicast'],
          ['239.255.255.255', 'multicast'],
          ['240.0.0.1', 'reserved'],
          ['255.255.255.255', 'broadcast'],
        ];
        for (const [address, addressClass] of table) {
          const verdict = await adapter.verifyDispatch(registry, { hostname: HOST, appId: APP, targetAddress: address, reader });
          if (verdict.dispatch) {
            throw new ConformanceCheckFailure(`SSRF gate refuses ${address} (${addressClass})`, `dispatch allowed to ${verdict.targetAddress}`);
          }
          if (verdict.refusal.reason !== 'forbidden-target') {
            throw new ConformanceCheckFailure(`SSRF gate refuses ${address} (${addressClass})`, `refusal ${verdict.refusal.reason}`);
          }
          expectEqual(`${address} class`, addressClass, verdict.refusal.addressClass);
        }
        return `${String(table.length)} IPv4 non-public segments refuse with their named class`;
      },
    },
    {
      id: 'hostnames/dispatch/forbidden-target-ipv6',
      run: async () => {
        const { registry, challenge } = await admitActive();
        const reader = txtReader([challenge.txtValue]);
        const table: readonly (readonly [string, ResolvedAddressClass])[] = [
          ['::', 'unspecified'],
          ['::1', 'loopback'],
          ['::ffff:127.0.0.1', 'loopback'],
          ['::ffff:198.18.0.0', 'benchmarking'],
          ['::ffff:192.0.0.1', 'ietf-protocol'],
          ['::ffff:224.0.0.0', 'multicast'],
          ['64:ff9b::7f00:1', 'loopback'],
          ['64:ff9b::e000:0', 'multicast'],
          ['2001:db8::1', 'documentation'],
          ['2002::', '6to4'],
          ['2001:0::', 'teredo'],
          ['fd00::1', 'private'],
          ['fe80::1', 'link-local'],
          ['ff02::1', 'multicast'],
          ['100::', 'discard'],
          ['100::1', 'discard'],
        ];
        for (const [address, addressClass] of table) {
          const verdict = await adapter.verifyDispatch(registry, { hostname: HOST, appId: APP, targetAddress: address, reader });
          if (verdict.dispatch) {
            throw new ConformanceCheckFailure(`SSRF gate refuses ${address} (${addressClass})`, `dispatch allowed to ${verdict.targetAddress}`);
          }
          if (verdict.refusal.reason !== 'forbidden-target') {
            throw new ConformanceCheckFailure(`SSRF gate refuses ${address} (${addressClass})`, `refusal ${verdict.refusal.reason}`);
          }
          expectEqual(`${address} class`, addressClass, verdict.refusal.addressClass);
        }
        return `${String(table.length)} IPv6 non-public segments refuse; mapped-v4 and NAT64 tails reclassify through the IPv4 table`;
      },
    },
    {
      id: 'hostnames/dispatch/public-targets-dispatch',
      run: async () => {
        const { registry, serial, challenge } = await admitActive();
        const reader = txtReader([challenge.txtValue]);
        const table: readonly string[] = ['8.8.8.8', '::ffff:8.8.8.8', '2606:4700:4700::1111', '64:ff9b::806:101'];
        for (const address of table) {
          const verdict = await adapter.verifyDispatch(registry, { hostname: HOST, appId: APP, targetAddress: address, reader });
          if (!verdict.dispatch) {
            throw new ConformanceCheckFailure(`public target ${address} dispatches`, `refusal ${renderConformanceValue(verdict.refusal)}`);
          }
          expectEqual(`${address} addressClass`, 'public', verdict.addressClass);
          expectEqual(`${address} echoed target`, address, verdict.targetAddress);
          expectEqual(
            `${address} record`,
            { hostname: HOST, appId: APP, environment: ENVIRONMENT, status: 'active', serial },
            verdict.record,
          );
        }
        return 'only the public segment class dispatches, echoing the verified record';
      },
    },
  ];

  return conformanceSuiteReport('custom-hostnames', await runConformanceChecks(checks));
}
