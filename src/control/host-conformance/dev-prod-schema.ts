/**
 * Host Conformance — dev/prod schema consistency check (P40 Face C).
 *
 * Validates a dev schema document, a prod schema document and the policy
 * matrix pinning each dev-only field's production semantics against the
 * consistency matrix: a dev-only field must never appear in the prod schema
 * (zero-leak, fail-closed) and must carry a pinned `strip`/`reject` prod
 * semantic; a shared field must exist in prod with the identical declared
 * type. Findings are structured, machine-readable diagnostics with EXACTLY
 * six keys — `{ code, severity, file, line, rule, fixHint }` — over the
 * pinned severity enum `['error', 'warning']`.
 *
 * Deterministic by construction: no clock, no randomness, no I/O; the
 * diagnostic list is sorted by `(file, line, code, rule)`, so identical
 * inputs render byte-identical canonical JSON regardless of input key or
 * policy entry order. All inputs are fail-closed parsed (exact key sets,
 * positive safe integer lines, unique field names, pinned enums).
 */
import { ContractError } from '../../contracts/errors.js';
import {
  expectArray,
  expectKnownFields,
  expectNonEmptyString,
  expectObject,
  expectPositiveSafeInt,
} from '../../contracts/validate.js';

export const DEV_PROD_DIAGNOSTIC_SEVERITIES = ['error', 'warning'] as const;
export type DevProdSeverity = (typeof DEV_PROD_DIAGNOSTIC_SEVERITIES)[number];

export const DEV_PROD_PROD_SEMANTICS = ['strip', 'reject', 'shared'] as const;
export type DevProdProdSemantics = (typeof DEV_PROD_PROD_SEMANTICS)[number];

export interface DevProdDiagnostic {
  readonly code: string;
  readonly severity: DevProdSeverity;
  readonly file: string;
  readonly line: number;
  readonly rule: string;
  readonly fixHint: string;
}

export type DevSchemaFieldPresence = 'dev-only' | 'shared';

export interface DevSchemaFieldDecl {
  readonly name: string;
  readonly type: string;
  readonly line: number;
  readonly presence: DevSchemaFieldPresence;
}

export interface DevSchemaDoc {
  readonly file: string;
  readonly fields: readonly DevSchemaFieldDecl[];
}

export interface ProdSchemaFieldDecl {
  readonly name: string;
  readonly type: string;
  readonly line: number;
}

export interface ProdSchemaDoc {
  readonly file: string;
  readonly fields: readonly ProdSchemaFieldDecl[];
}

export interface DevProdPolicyEntry {
  readonly field: string;
  readonly prodSemantics: DevProdProdSemantics;
  readonly file: string;
  readonly line: number;
}

const DEV_FIELD_FIELDS = ['name', 'type', 'line', 'presence'] as const;
const PROD_FIELD_FIELDS = ['name', 'type', 'line'] as const;
const POLICY_FIELDS = ['field', 'prodSemantics', 'file', 'line'] as const;
const ARGS_FIELDS = ['dev', 'prod', 'policy'] as const;

const PRESENCES: readonly DevSchemaFieldPresence[] = ['dev-only', 'shared'];

interface ParsedDevProdInput {
  readonly dev: DevSchemaDoc;
  readonly prod: ProdSchemaDoc;
  readonly policy: readonly DevProdPolicyEntry[];
}

function parseDevField(input: unknown, where: string): DevSchemaFieldDecl {
  const obj = expectObject(input, where);
  expectKnownFields(obj, where, [...DEV_FIELD_FIELDS]);
  const missing = [...DEV_FIELD_FIELDS].filter((key) => !Object.hasOwn(obj, key));
  if (missing.length > 0) {
    throw new ContractError(
      `${where}: ${missing.map((key) => `missing field ${JSON.stringify(key)}`).join(', ')}`,
    );
  }
  const name = expectNonEmptyString(obj.name, `${where}.name`);
  const type = expectNonEmptyString(obj.type, `${where}.type`);
  const line = expectPositiveSafeInt(obj.line, `${where}.line`);
  if (obj.presence !== 'dev-only' && obj.presence !== 'shared') {
    throw new ContractError(
      `${where}.presence: expected ${PRESENCES.map((p) => JSON.stringify(p)).join(' or ')}, got ${JSON.stringify(obj.presence)}`,
    );
  }
  return { name, type, line, presence: obj.presence };
}

function parseProdField(input: unknown, where: string): ProdSchemaFieldDecl {
  const obj = expectObject(input, where);
  expectKnownFields(obj, where, [...PROD_FIELD_FIELDS]);
  const missing = [...PROD_FIELD_FIELDS].filter((key) => !Object.hasOwn(obj, key));
  if (missing.length > 0) {
    throw new ContractError(
      `${where}: ${missing.map((key) => `missing field ${JSON.stringify(key)}`).join(', ')}`,
    );
  }
  return {
    name: expectNonEmptyString(obj.name, `${where}.name`),
    type: expectNonEmptyString(obj.type, `${where}.type`),
    line: expectPositiveSafeInt(obj.line, `${where}.line`),
  };
}

function parsePolicyEntry(input: unknown, where: string): DevProdPolicyEntry {
  const obj = expectObject(input, where);
  expectKnownFields(obj, where, [...POLICY_FIELDS]);
  const missing = [...POLICY_FIELDS].filter((key) => !Object.hasOwn(obj, key));
  if (missing.length > 0) {
    throw new ContractError(
      `${where}: ${missing.map((key) => `missing field ${JSON.stringify(key)}`).join(', ')}`,
    );
  }
  if (
    obj.prodSemantics !== 'strip' &&
    obj.prodSemantics !== 'reject' &&
    obj.prodSemantics !== 'shared'
  ) {
    throw new ContractError(
      `${where}.prodSemantics: expected ${DEV_PROD_PROD_SEMANTICS.map((s) => JSON.stringify(s)).join(', ')}, got ${JSON.stringify(obj.prodSemantics)}`,
    );
  }
  return {
    field: expectNonEmptyString(obj.field, `${where}.field`),
    prodSemantics: obj.prodSemantics,
    file: expectNonEmptyString(obj.file, `${where}.file`),
    line: expectPositiveSafeInt(obj.line, `${where}.line`),
  };
}

function parseFields<T extends { readonly name: string }>(
  docInput: unknown,
  where: string,
  parseField: (input: unknown, fieldWhere: string) => T,
): { readonly file: string; readonly fields: readonly T[] } {
  const doc = expectObject(docInput, where);
  expectKnownFields(doc, where, ['file', 'fields']);
  const missing = ['file', 'fields'].filter((key) => !Object.hasOwn(doc, key));
  if (missing.length > 0) {
    throw new ContractError(
      `${where}: ${missing.map((key) => `missing field ${JSON.stringify(key)}`).join(', ')}`,
    );
  }
  const file = expectNonEmptyString(doc.file, `${where}.file`);
  const fieldsRaw = expectArray(doc.fields, `${where}.fields`);
  const seen = new Set<string>();
  const fields = fieldsRaw.map((item, index) => {
    const field = parseField(item, `${where}.fields[${index}]`);
    if (seen.has(field.name)) {
      throw new ContractError(
        `${where}.fields[${index}]: duplicate field name ${JSON.stringify(field.name)} (must be unique)`,
      );
    }
    seen.add(field.name);
    return field;
  });
  return { file, fields };
}

export function validateDevProdSchemaConsistency(args: unknown): readonly DevProdDiagnostic[] {
  const root = expectObject(args, 'validateDevProdSchemaConsistency');
  expectKnownFields(root, 'validateDevProdSchemaConsistency', [...ARGS_FIELDS]);
  const missing = [...ARGS_FIELDS].filter((key) => !Object.hasOwn(root, key));
  if (missing.length > 0) {
    throw new ContractError(
      `validateDevProdSchemaConsistency: ${missing.map((key) => `missing field ${JSON.stringify(key)}`).join(', ')}`,
    );
  }
  const dev = parseFields<DevSchemaFieldDecl>(root.dev, 'dev', parseDevField);
  const prod = parseFields<ProdSchemaFieldDecl>(root.prod, 'prod', parseProdField);
  const policyRaw = expectArray(root.policy, 'policy');
  const seenPolicyFields = new Set<string>();
  const policy = policyRaw.map((item, index) => {
    const entry = parsePolicyEntry(item, `policy[${index}]`);
    if (seenPolicyFields.has(entry.field)) {
      throw new ContractError(
        `policy[${index}]: duplicate policy field ${JSON.stringify(entry.field)} (must be unique)`,
      );
    }
    seenPolicyFields.add(entry.field);
    return entry;
  });

  const input: ParsedDevProdInput = { dev, prod, policy };
  const diagnostics: DevProdDiagnostic[] = [];
  const prodByName = new Map(prod.fields.map((field) => [field.name, field]));
  const policyByField = new Map(policy.map((entry) => [entry.field, entry]));

  for (const devField of dev.fields) {
    const prodField = prodByName.get(devField.name);
    const policyEntry = policyByField.get(devField.name);
    if (devField.presence === 'dev-only') {
      if (prodField !== undefined) {
        diagnostics.push({
          code: 'DEVPROD-001',
          severity: 'error',
          file: prod.file,
          line: prodField.line,
          rule: 'dev-only-field-in-prod-schema',
          fixHint:
            `remove ${JSON.stringify(devField.name)} from the prod schema ` +
            '(dev-only fields never enter production)',
        });
      }
      if (policyEntry === undefined) {
        diagnostics.push({
          code: 'DEVPROD-002',
          severity: 'error',
          file: dev.file,
          line: devField.line,
          rule: 'dev-only-field-unpinned-prod-semantics',
          fixHint:
            `pin prodSemantics "strip" or "reject" for dev-only field ${JSON.stringify(devField.name)} ` +
            'in the policy matrix',
        });
      } else if (policyEntry.prodSemantics === 'shared') {
        diagnostics.push({
          code: 'DEVPROD-003',
          severity: 'error',
          file: policyEntry.file,
          line: policyEntry.line,
          rule: 'dev-only-field-policy-shared-conflict',
          fixHint:
            `change prodSemantics of ${JSON.stringify(devField.name)} from "shared" to "strip" or "reject" ` +
            '(shared contradicts dev-only presence)',
        });
      }
    } else {
      if (prodField === undefined) {
        diagnostics.push({
          code: 'DEVPROD-005',
          severity: 'error',
          file: dev.file,
          line: devField.line,
          rule: 'shared-field-missing-in-prod',
          fixHint:
            `add ${JSON.stringify(devField.name)} to the prod schema or re-declare it presence "dev-only" ` +
            'with a pinned prodSemantics',
        });
      } else if (prodField.type !== devField.type) {
        diagnostics.push({
          code: 'DEVPROD-004',
          severity: 'error',
          file: prod.file,
          line: prodField.line,
          rule: 'shared-field-type-drift',
          fixHint:
            `align the declared type of ${JSON.stringify(devField.name)} between dev ` +
            `(${JSON.stringify(devField.type)}) and prod (${JSON.stringify(prodField.type)}) schemas`,
        });
      }
    }
  }

  const devByName = new Set(dev.fields.map((field) => field.name));
  for (const prodField of prod.fields) {
    if (!devByName.has(prodField.name)) {
      diagnostics.push({
        code: 'DEVPROD-006',
        severity: 'warning',
        file: prod.file,
        line: prodField.line,
        rule: 'prod-only-field',
        fixHint:
          `declare ${JSON.stringify(prodField.name)} in the dev schema or accept and document ` +
          'the prod-only drift',
      });
    }
  }

  const knownNames = new Set([...dev.fields, ...prod.fields].map((field) => field.name));
  for (const entry of policy) {
    if (!knownNames.has(entry.field)) {
      diagnostics.push({
        code: 'DEVPROD-007',
        severity: 'error',
        file: entry.file,
        line: entry.line,
        rule: 'policy-entry-unknown-field',
        fixHint:
          `drop the policy entry for ${JSON.stringify(entry.field)} or declare the field ` +
          'in the dev/prod schemas',
      });
    }
  }

  return diagnostics.sort((a, b) => {
    if (a.file !== b.file) return a.file < b.file ? -1 : 1;
    if (a.line !== b.line) return a.line - b.line;
    if (a.code !== b.code) return a.code < b.code ? -1 : 1;
    if (a.rule !== b.rule) return a.rule < b.rule ? -1 : 1;
    return a.fixHint < b.fixHint ? -1 : a.fixHint > b.fixHint ? 1 : 0;
  });
}
