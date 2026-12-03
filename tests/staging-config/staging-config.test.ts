import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { expect, test } from '@playwright/test';

import { ContractError } from '../../src/contracts/errors.js';
import {
  REQUIRED_STAGING_D1_BINDINGS,
  REQUIRED_STAGING_R2_BINDINGS,
  REQUIRED_STAGING_SECRET_ENV_KEYS,
  evaluateStagingDeployPreflight,
  loadWranglerStagingConfigFile,
  parseJsonc,
  parseStagingRuntimeEnv,
  parseWranglerStagingConfig,
  safeParseWranglerStagingConfig,
  stripJsoncCommentsAndTrailingCommas,
} from '../../src/control/staging-config.js';

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(THIS_DIR, '../..');
const STAGING_CONFIG_PATH = path.join(REPO_ROOT, 'config', 'wrangler-staging.jsonc');

const VALID_ACCOUNT_ID = '0123456789abcdef0123456789abcdef';
const VALID_D1_UUID = '935ebf6e-868b-411c-996a-4079d73120d3';

function makeProvisionedConfig(overrides?: Record<string, unknown>): Record<string, unknown> {
  return {
    name: 'aiapp-core-staging',
    account_id: VALID_ACCOUNT_ID,
    main: 'dist/worker.js',
    compatibility_date: '2026-12-03',
    compatibility_flags: ['nodejs_compat'],
    workers_dev: false,
    observability: {
      enabled: true,
      traces: { enabled: true },
    },
    routes: [{ pattern: 'staging.aiapp.run', custom_domain: true }],
    d1_databases: [
      {
        binding: 'CATALOG_DB',
        database_name: 'aiapp-core-catalog-staging',
        database_id: VALID_D1_UUID,
        migrations_dir: 'db/migrations',
      },
    ],
    r2_buckets: [
      {
        binding: 'ARTIFACTS_BUCKET',
        bucket_name: 'aiapp-core-artifacts-staging',
      },
    ],
    vars: {
      AIAPP_ENV: 'staging',
      AIAPP_ALLOWED_ORIGINS: 'https://staging.aiapp.run',
      AIAPP_RELEASE_CATALOG_MODE: 'read-only',
      AIAPP_SSO_ISSUER: 'https://staging-auth.aiapp.run/api/auth',
    },
    secrets: {
      required: [...REQUIRED_STAGING_SECRET_ENV_KEYS],
    },
    ...overrides,
  };
}

function makeValidDeployEnv(overrides?: Record<string, unknown>): Record<string, unknown> {
  return {
    CLOUDFLARE_API_TOKEN: 'cf-staging-api-token-0123456789abcdef',
    CLOUDFLARE_ACCOUNT_ID: VALID_ACCOUNT_ID,
    AIAPP_SESSION_SECRET: 'staging-session-secret-0123456789abcdef',
    STORE_PUBLISH_IDENTITY: 'staging-ci-publisher',
    STORE_PUBLISH_TOKEN: 'staging-publish-token-0123456789abcdef',
    ...overrides,
  };
}

test.describe('staging-config: committed wrangler-staging.jsonc template & JSONC parser', () => {
  test('validates committed config/wrangler-staging.jsonc in template mode and blocks unprovisioned deploy mode', () => {
    expect(existsSync(STAGING_CONFIG_PATH)).toBe(true);

    const templateConfig = loadWranglerStagingConfigFile(STAGING_CONFIG_PATH, {
      mode: 'template',
    });
    expect(templateConfig.name).toBe('aiapp-core-staging');
    expect(templateConfig.workersDev).toBe(false);
    expect(templateConfig.observability).toEqual({ enabled: true, tracesEnabled: true });
    expect(templateConfig.d1Databases.map((d) => d.binding)).toEqual([...REQUIRED_STAGING_D1_BINDINGS]);
    expect(templateConfig.r2Buckets.map((b) => b.binding)).toEqual([...REQUIRED_STAGING_R2_BINDINGS]);
    expect(templateConfig.vars.AIAPP_ENV).toBe('staging');
    expect(templateConfig.vars.AIAPP_ALLOWED_ORIGINS).toEqual(['https://staging.aiapp.run']);
    expect(templateConfig.vars.AIAPP_RELEASE_CATALOG_MODE).toBe('read-only');
    expect(templateConfig.requiredSecrets).toEqual([...REQUIRED_STAGING_SECRET_ENV_KEYS]);

    const migrationsDir = path.join(REPO_ROOT, templateConfig.d1Databases[0].migrationsDir);
    expect(existsSync(migrationsDir)).toBe(true);
    expect(readdirSync(migrationsDir).some((file) => file.endsWith('.sql'))).toBe(true);

    expect(() => loadWranglerStagingConfigFile(STAGING_CONFIG_PATH)).toThrow(ContractError);

    const parsedRaw = parseJsonc(readFileSync(STAGING_CONFIG_PATH, 'utf8'), STAGING_CONFIG_PATH);
    const preflightTemplate = evaluateStagingDeployPreflight({
      configInput: parsedRaw,
      mode: 'template',
    });
    expect(preflightTemplate.kind).toBe('template-only');
    if (preflightTemplate.kind === 'template-only') {
      expect(preflightTemplate.pendingPlaceholders).toEqual([
        'account_id=REPLACE_WITH_STAGING_ACCOUNT_ID',
        'd1_databases[CATALOG_DB].database_id=REPLACE_WITH_STAGING_D1_DATABASE_ID',
      ]);
    }

    const preflightDeploy = evaluateStagingDeployPreflight({
      configInput: parsedRaw,
      envInput: makeValidDeployEnv(),
      mode: 'deploy',
    });
    expect(preflightDeploy.kind).toBe('blocked');
  });

  test('strips JSONC comments and trailing commas while preserving URLs inside strings', () => {
    const raw = `{
      // line comment
      "url": "https://staging.aiapp.run/path/*not-a-comment*/",
      /* block comment
         across lines */
      "list": ["a", "b",],
    }`;
    const cleaned = stripJsoncCommentsAndTrailingCommas(raw);
    expect(JSON.parse(cleaned)).toEqual({
      url: 'https://staging.aiapp.run/path/*not-a-comment*/',
      list: ['a', 'b'],
    });

    expect(() => parseJsonc('{ /* unterminated')).toThrow(ContractError);
    expect(() => parseJsonc('{ bad json }')).toThrow(ContractError);
  });
});

test.describe('staging-config: fail-closed D1, R2, vars, and runtime env validation', () => {
  test('accepts a fully provisioned staging config and runtime env', () => {
    const config = parseWranglerStagingConfig(makeProvisionedConfig());
    expect(config.accountIdIsPlaceholder).toBe(false);
    expect(config.d1Databases[0].databaseIdIsPlaceholder).toBe(false);

    const preflight = evaluateStagingDeployPreflight({
      configInput: makeProvisionedConfig(),
      envInput: makeValidDeployEnv(),
      mode: 'deploy',
    });
    expect(preflight.kind).toBe('ready');
    if (preflight.kind === 'ready') {
      expect(preflight.config.name).toBe('aiapp-core-staging');
      expect(preflight.env.CLOUDFLARE_ACCOUNT_ID).toBe(VALID_ACCOUNT_ID);
    }

    const withExtraSecret = makeProvisionedConfig({
      secrets: {
        required: [...REQUIRED_STAGING_SECRET_ENV_KEYS, 'DOMON_OIDC_CLIENT_SECRET'],
      },
    });
    const missingExtra = evaluateStagingDeployPreflight({
      configInput: withExtraSecret,
      envInput: makeValidDeployEnv(),
    });
    expect(missingExtra.kind).toBe('blocked');

    const withExtraPresent = evaluateStagingDeployPreflight({
      configInput: withExtraSecret,
      envInput: makeValidDeployEnv({
        DOMON_OIDC_CLIENT_SECRET: 'oidc-client-secret-0123456789',
      }),
    });
    expect(withExtraPresent.kind).toBe('ready');
    if (withExtraPresent.kind === 'ready') {
      expect(withExtraPresent.env.extraSecrets['DOMON_OIDC_CLIENT_SECRET']).toBe(
        'oidc-client-secret-0123456789',
      );
    }
  });

  test('fails closed on invalid Worker metadata, D1 bindings, R2 bindings, and vars boundaries', () => {
    expect(safeParseWranglerStagingConfig(null).ok).toBe(false);
    expect(() => parseWranglerStagingConfig(makeProvisionedConfig({ name: 'aiapp-core-prod' }))).toThrow(
      /include "staging"/i,
    );
    expect(() =>
      parseWranglerStagingConfig(makeProvisionedConfig({ compatibility_date: '2026-02-30' })),
    ).toThrow(ContractError);
    expect(() => parseWranglerStagingConfig(makeProvisionedConfig({ workers_dev: true }))).toThrow(
      ContractError,
    );
    expect(() =>
      parseWranglerStagingConfig(
        makeProvisionedConfig({ observability: { enabled: true, traces: { enabled: false } } }),
      ),
    ).toThrow(ContractError);

    expect(() => parseWranglerStagingConfig(makeProvisionedConfig({ d1_databases: [] }))).toThrow(
      ContractError,
    );
    expect(() =>
      parseWranglerStagingConfig(
        makeProvisionedConfig({
          d1_databases: [
            {
              binding: 'OTHER_DB',
              database_name: 'aiapp-other',
              database_id: VALID_D1_UUID,
              migrations_dir: 'db/migrations',
            },
          ],
        }),
      ),
    ).toThrow(/missing required D1 binding "CATALOG_DB"/i);
    expect(() =>
      parseWranglerStagingConfig(
        makeProvisionedConfig({
          d1_databases: [
            {
              binding: 'CATALOG_DB',
              database_name: 'aiapp-core-catalog-staging',
              database_id: '00000000-0000-0000-0000-000000000000',
              migrations_dir: 'db/migrations',
            },
          ],
        }),
      ),
    ).toThrow(/placeholder/i);
    expect(() =>
      parseWranglerStagingConfig(
        makeProvisionedConfig({
          d1_databases: [
            {
              binding: 'CATALOG_DB',
              database_name: 'aiapp-core-catalog-staging',
              database_id: VALID_D1_UUID,
              migrations_dir: '../outside',
            },
          ],
        }),
      ),
    ).toThrow(ContractError);

    expect(() => parseWranglerStagingConfig(makeProvisionedConfig({ r2_buckets: [] }))).toThrow(
      ContractError,
    );
    expect(() =>
      parseWranglerStagingConfig(
        makeProvisionedConfig({
          r2_buckets: [
            {
              binding: 'WRONG_BUCKET',
              bucket_name: 'aiapp-core-artifacts-staging',
            },
          ],
        }),
      ),
    ).toThrow(/missing required R2 binding "ARTIFACTS_BUCKET"/i);
    expect(() =>
      parseWranglerStagingConfig(
        makeProvisionedConfig({
          r2_buckets: [
            {
              binding: 'ARTIFACTS_BUCKET',
              bucket_name: 'Bad_Bucket_Name',
            },
          ],
        }),
      ),
    ).toThrow(ContractError);
    expect(() =>
      parseWranglerStagingConfig(
        makeProvisionedConfig({
          r2_buckets: [
            { binding: 'CATALOG_DB', bucket_name: 'aiapp-core-artifacts-staging' },
            { binding: 'ARTIFACTS_BUCKET', bucket_name: 'aiapp-core-artifacts-staging-2' },
          ],
        }),
      ),
    ).toThrow(/collides with a D1 binding/i);

    expect(() =>
      parseWranglerStagingConfig(
        makeProvisionedConfig({
          vars: {
            AIAPP_ENV: 'production',
            AIAPP_ALLOWED_ORIGINS: 'https://staging.aiapp.run',
            AIAPP_RELEASE_CATALOG_MODE: 'read-only',
            AIAPP_SSO_ISSUER: 'https://staging-auth.aiapp.run/api/auth',
          },
        }),
      ),
    ).toThrow(ContractError);
    expect(() =>
      parseWranglerStagingConfig(
        makeProvisionedConfig({
          vars: {
            AIAPP_ENV: 'staging',
            AIAPP_ALLOWED_ORIGINS: 'http://127.0.0.1:8787',
            AIAPP_RELEASE_CATALOG_MODE: 'read-only',
            AIAPP_SSO_ISSUER: 'https://staging-auth.aiapp.run/api/auth',
          },
        }),
      ),
    ).toThrow(/non-loopback https origin/i);
    expect(() =>
      parseWranglerStagingConfig(
        makeProvisionedConfig({
          vars: {
            AIAPP_ENV: 'staging',
            AIAPP_ALLOWED_ORIGINS: 'https://staging.aiapp.run',
            AIAPP_RELEASE_CATALOG_MODE: 'read-only',
            AIAPP_SSO_ISSUER: 'https://staging-auth.aiapp.run/api/auth',
            STORE_PUBLISH_TOKEN: 'leaked-plaintext-secret',
          },
        }),
      ),
    ).toThrow(/secret-like key/i);
    expect(() =>
      parseWranglerStagingConfig(
        makeProvisionedConfig({
          secrets: { required: ['AIAPP_SESSION_SECRET'] },
        }),
      ),
    ).toThrow(/missing mandatory secret declaration/i);
  });

  test('fails closed on missing, placeholder, weak, or mismatched runtime environment variables', () => {
    expect(() => parseStagingRuntimeEnv(null)).toThrow(ContractError);
    expect(() =>
      parseStagingRuntimeEnv(makeValidDeployEnv({ CLOUDFLARE_API_TOKEN: undefined })),
    ).toThrow(/CLOUDFLARE_API_TOKEN/i);
    expect(() =>
      parseStagingRuntimeEnv(makeValidDeployEnv({ AIAPP_SESSION_SECRET: 'short' })),
    ).toThrow(/at least 16 characters/i);
    expect(() =>
      parseStagingRuntimeEnv(
        makeValidDeployEnv({ STORE_PUBLISH_TOKEN: 'REPLACE_WITH_REAL_TOKEN' }),
      ),
    ).toThrow(/placeholder/i);
    expect(() =>
      parseStagingRuntimeEnv(makeValidDeployEnv({ CLOUDFLARE_ACCOUNT_ID: 'not-a-hex-id' })),
    ).toThrow(ContractError);
    expect(() =>
      parseStagingRuntimeEnv(makeValidDeployEnv(), {
        expectedAccountId: 'fedcba9876543210fedcba9876543210',
      }),
    ).toThrow(/does not match wrangler account_id/i);
  });
});
