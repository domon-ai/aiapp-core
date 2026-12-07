/**
 * Custom-hostname control registry: in-process occupancy slots over the
 * contracts state machine (WeakMap side table, opaque handle, SecretsVault
 * precedent). A hostname is globally single-occupancy across all
 * (appId, environment) tuples: a slot holding a `pending_dns` or `active`
 * record refuses registration with the named 409 `HostnameOccupiedError`;
 * a `revoked` slot admits re-entry as a brand-new `pending_dns` record with
 * a fresh monotonically increasing serial, so the previous registration's
 * DNS TXT challenge can never satisfy the new one (one-time semantics).
 *
 * Verification evidence lives on the slot and is consumed by activation:
 * `activateCustomHostname` refuses without accepted evidence, replays
 * idempotently once active, and reaches a revoked record only through the
 * explicit transition table (terminal — refused). Revocation takes effect
 * immediately: `resolveActiveCustomHostname` stops resolving a revoked
 * hostname on the same call, with no grace window.
 */
import { ContractError } from '../contracts/errors.js';
import { canonicalJson, sha256Hex } from '../contracts/hash.js';
import {
  assertCustomHostnameAdmissible,
  deriveHostnameOwnershipToken,
  matchOwnershipChallenge,
  ownershipTxtName,
  parseCustomHostname,
  transitionCustomHostnameStatus,
  type CustomHostnameStatus,
  type DnsOwnershipReason,
  type DnsOwnershipResult,
  type DnsTxtReader,
} from '../contracts/custom-hostnames.js';
import { ID_PATTERN, expectPattern, isRecord } from '../contracts/validate.js';

const APP_ID_DESCRIPTION =
  'an app id matching /^[a-z][a-z0-9-]*$/ (lowercase ASCII letter first, then lowercase letters, digits or hyphens)';
const ENVIRONMENT_DESCRIPTION =
  'an environment matching /^[a-z][a-z0-9-]*$/ (lowercase ASCII letter first, then lowercase letters, digits or hyphens)';
const CHALLENGE_SERIAL_WIDTH = 8;

export class HostnameOccupiedError extends ContractError {
  readonly httpStatus = 409 as const;
  readonly code = 'hostname-occupied' as const;

  constructor(
    readonly hostname: string,
    readonly occupiedBy: {
      readonly appId: string;
      readonly environment: string;
      readonly status: CustomHostnameStatus;
    },
    message?: string,
  ) {
    super(
      message ??
        `custom hostname ${hostname} is occupied by (${occupiedBy.appId}, ${occupiedBy.environment}) in status ${occupiedBy.status}`,
    );
    this.name = 'HostnameOccupiedError';
  }
}

export interface CustomHostnameRecord {
  readonly hostname: string;
  readonly appId: string;
  readonly environment: string;
  readonly status: CustomHostnameStatus;
  readonly serial: number;
}

export interface CustomHostnameChallenge {
  readonly txtName: string;
  readonly txtValue: string;
}

export interface CustomHostnameRegistry {
  readonly customHostnameRegistryBrand: 'custom-hostname-registry-v1';
}

interface RegistrySlot {
  record: CustomHostnameRecord;
  challenge: CustomHostnameChallenge;
  evidenceDigest?: string;
}

const registrySlots = new WeakMap<CustomHostnameRegistry, Map<string, RegistrySlot>>();
const registrySerials = new WeakMap<CustomHostnameRegistry, { serial: number }>();

function requireSlots(registry: CustomHostnameRegistry): Map<string, RegistrySlot> {
  const slots = registrySlots.get(registry);
  if (!slots) {
    throw new ContractError('custom hostname registry was not created by createCustomHostnameRegistry');
  }
  return slots;
}

function parseAppId(raw: unknown): string {
  return expectPattern(raw, 'customHostname.appId', ID_PATTERN, APP_ID_DESCRIPTION);
}

function parseEnvironment(raw: unknown): string {
  return expectPattern(raw, 'customHostname.environment', ID_PATTERN, ENVIRONMENT_DESCRIPTION);
}

function composeChallenge(hostname: string, appId: string, serial: number): string {
  return `${deriveHostnameOwnershipToken(hostname, appId)}.${serial.toString(16).padStart(CHALLENGE_SERIAL_WIDTH, '0')}`;
}

export function createCustomHostnameRegistry(): CustomHostnameRegistry {
  const registry: CustomHostnameRegistry = { customHostnameRegistryBrand: 'custom-hostname-registry-v1' };
  registrySlots.set(registry, new Map());
  registrySerials.set(registry, { serial: 0 });
  return registry;
}

export function registerCustomHostname(
  registry: CustomHostnameRegistry,
  input: { readonly hostname: unknown; readonly appId: unknown; readonly environment: unknown },
): { readonly record: CustomHostnameRecord; readonly challenge: CustomHostnameChallenge } {
  const slots = requireSlots(registry);
  if (!isRecord(input)) {
    throw new ContractError(
      `registerCustomHostname: expected an object with hostname, appId and environment, got ${JSON.stringify(input)}`,
    );
  }
  const hostname = assertCustomHostnameAdmissible(input.hostname, 'customHostname');
  const appId = parseAppId(input.appId);
  const environment = parseEnvironment(input.environment);
  const existing = slots.get(hostname);
  if (existing && existing.record.status !== 'revoked') {
    throw new HostnameOccupiedError(hostname, {
      appId: existing.record.appId,
      environment: existing.record.environment,
      status: existing.record.status,
    });
  }
  const counter = registrySerials.get(registry)!;
  counter.serial += 1;
  const record: CustomHostnameRecord = Object.freeze({
    hostname,
    appId,
    environment,
    status: 'pending_dns',
    serial: counter.serial,
  });
  const challenge: CustomHostnameChallenge = Object.freeze({
    txtName: ownershipTxtName(hostname),
    txtValue: composeChallenge(hostname, appId, counter.serial),
  });
  slots.set(hostname, { record, challenge });
  return { record, challenge };
}

export async function recordOwnershipVerification(
  registry: CustomHostnameRegistry,
  input: { readonly hostname: unknown; readonly appId: unknown; readonly reader: DnsTxtReader },
): Promise<DnsOwnershipResult> {
  const slots = requireSlots(registry);
  const hostname = parseCustomHostname(input.hostname);
  const appId = parseAppId(input.appId);
  const slot = slots.get(hostname);
  if (!slot) {
    throw new ContractError(`recordOwnershipVerification: hostname ${hostname} not-found in registry`);
  }
  if (slot.record.appId !== appId) {
    throw new ContractError(
      `recordOwnershipVerification: appId ${appId} does not own ${hostname} (owned by ${slot.record.appId})`,
    );
  }
  if (slot.record.status !== 'pending_dns') {
    throw new ContractError(
      `recordOwnershipVerification: hostname ${hostname} is ${slot.record.status} — not-pending, verification face is closed`,
    );
  }
  let records: readonly string[];
  try {
    records = await input.reader.readTxtRecords(slot.challenge.txtName);
  } catch {
    return {
      verified: false,
      reason: 'reader-unavailable',
      expectedTxtName: slot.challenge.txtName,
      expectedTxtValue: slot.challenge.txtValue,
    };
  }
  const matched = matchOwnershipChallenge(slot.challenge.txtValue, records);
  const reason: DnsOwnershipReason = matched
    ? 'match'
    : records.length === 0
      ? 'no-txt-records'
      : 'token-not-found';
  if (matched) {
    slot.evidenceDigest = sha256Hex(
      canonicalJson({ hostname, appId, serial: slot.record.serial, txtValue: slot.challenge.txtValue }),
    );
  }
  return { verified: matched, reason, expectedTxtName: slot.challenge.txtName, expectedTxtValue: slot.challenge.txtValue };
}

export function activateCustomHostname(
  registry: CustomHostnameRegistry,
  input: { readonly hostname: unknown; readonly appId: unknown },
): CustomHostnameRecord {
  const slots = requireSlots(registry);
  const hostname = parseCustomHostname(input.hostname);
  const appId = parseAppId(input.appId);
  const slot = slots.get(hostname);
  if (!slot) {
    throw new ContractError(`activateCustomHostname: hostname ${hostname} not-found in registry`);
  }
  if (slot.record.appId !== appId) {
    throw new ContractError(
      `activateCustomHostname: appId ${appId} does not own ${hostname} (owned by ${slot.record.appId})`,
    );
  }
  if (slot.record.status === 'active') return slot.record;
  transitionCustomHostnameStatus(slot.record.status, 'active', 'activateCustomHostname');
  if (slot.evidenceDigest === undefined) {
    throw new ContractError(
      `activateCustomHostname: verification-required — no accepted DNS ownership evidence for ${hostname}`,
    );
  }
  slot.record = Object.freeze({ ...slot.record, status: 'active' });
  return slot.record;
}

export function revokeCustomHostname(
  registry: CustomHostnameRegistry,
  input: { readonly hostname: unknown; readonly appId?: unknown },
): CustomHostnameRecord {
  const slots = requireSlots(registry);
  const hostname = parseCustomHostname(input.hostname);
  const slot = slots.get(hostname);
  if (!slot) {
    throw new ContractError(`revokeCustomHostname: hostname ${hostname} not-found in registry`);
  }
  if (input.appId !== undefined) {
    const appId = parseAppId(input.appId);
    if (slot.record.appId !== appId) {
      throw new ContractError(
        `revokeCustomHostname: appId ${appId} does not own ${hostname} (owned by ${slot.record.appId})`,
      );
    }
  }
  if (slot.record.status === 'revoked') return slot.record;
  slot.record = Object.freeze({
    ...slot.record,
    status: transitionCustomHostnameStatus(slot.record.status, 'revoked', 'revokeCustomHostname'),
  });
  return slot.record;
}

export function getCustomHostnameRecord(
  registry: CustomHostnameRegistry,
  hostname: unknown,
): CustomHostnameRecord | undefined {
  const slots = requireSlots(registry);
  return slots.get(parseCustomHostname(hostname))?.record;
}

export function resolveActiveCustomHostname(
  registry: CustomHostnameRegistry,
  hostname: unknown,
): CustomHostnameRecord | undefined {
  const record = getCustomHostnameRecord(registry, hostname);
  return record?.status === 'active' ? record : undefined;
}
