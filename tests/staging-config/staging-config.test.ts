import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { expect, test } from '@playwright/test';

import { ContractError } from '../../src/contracts/errors.js';
import {
  DEFAULT_STAGING_TOPOLOGY,
  MANAGED_OAUTH_FAMILIES,
  REQUIRED_STAGING_D1_BINDINGS,
  REQUIRED_STAGING_R2_BINDINGS,
  REQUIRED_STAGING_SECRET_ENV_KEYS,
  STAGING_REPO_IDS,
  auditRepoConfigAgainstTopology,
  buildStagingTopologyArtifact,
  computeStagingTopologyDigest,
  evaluateStagingDeployPreflight,
  isOAuthClientId,
  isStagingDomain,
  loadWranglerStagingConfigFile,
  parseJsonc,
  parseStagingRuntimeEnv,
  parseStagingTopology,
  parseWranglerStagingConfig,
  safeParseStagingTopology,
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

test.describe('staging-config: 6-repo unified staging topology contract', () => {
  test('validates DEFAULT_STAGING_TOPOLOGY, deterministic digest, committed core config, and sync artifact', () => {
    expect(Object.keys(DEFAULT_STAGING_TOPOLOGY.repos)).toEqual([...STAGING_REPO_IDS]);
    expect(DEFAULT_STAGING_TOPOLOGY.baseDomain).toBe('aiapp.run');
    expect(DEFAULT_STAGING_TOPOLOGY.ssoIssuerOrigin).toBe('https://staging-auth.aiapp.run');
    expect(DEFAULT_STAGING_TOPOLOGY.ssoIssuerUrl).toBe('https://staging-auth.aiapp.run/api/auth');

    expect(isStagingDomain('staging.aiapp.run')).toBe(true);
    expect(isStagingDomain('staging-git.aiapp.run')).toBe(true);
    expect(isStagingDomain('store.aiapp.run')).toBe(false);
    expect(isStagingDomain('staging-dsh.dsh.invalid')).toBe(false);
    expect(isOAuthClientId('store_domon-store')).toBe(true);
    expect(isOAuthClientId('gitcell_domon-git')).toBe(true);
    expect(isOAuthClientId('unknown_client')).toBe(false);

    const artifact = buildStagingTopologyArtifact(DEFAULT_STAGING_TOPOLOGY);
    const roundTripped = parseStagingTopology(JSON.parse(JSON.stringify(artifact)));
    expect(computeStagingTopologyDigest(roundTripped)).toBe(artifact.topologyDigest);

    expect(() =>
      parseStagingTopology({
        ...artifact,
        topologyDigest: 'sha256:0000000000000000000000000000000000000000000000000000000000000000',
      }),
    ).toThrow(/topologyDigest/i);

    const domonOAuth = DEFAULT_STAGING_TOPOLOGY.repos.domon.oauth;
    expect(domonOAuth.kind).toBe('issuer');
    if (domonOAuth.kind === 'issuer') {
      expect(Object.keys(domonOAuth.registeredFamilies)).toEqual([...MANAGED_OAUTH_FAMILIES]);
      expect(domonOAuth.registeredFamilies.gitcell.redirectUris).toEqual([
        'https://staging-git.aiapp.run/user/oauth2/domon-git/callback',
      ]);
    }

    const coreRaw = parseJsonc(readFileSync(STAGING_CONFIG_PATH, 'utf8'), STAGING_CONFIG_PATH);
    expect(
      auditRepoConfigAgainstTopology({
        repoId: 'core',
        configInput: coreRaw,
        mode: 'template',
      }),
    ).toEqual({
      kind: 'aligned',
      repoId: 'core',
      workerName: 'aiapp-core-staging',
      origin: 'https://staging.aiapp.run',
    });

    expect(existsSync(path.join(REPO_ROOT, 'docs', 'STAGING_TOPOLOGY.md'))).toBe(true);

    const syncArtifactPath = '/tmp/aiapp-6repo-sync/staging-topology.json';
    if (existsSync(syncArtifactPath)) {
      const parsedArtifact = parseStagingTopology(
        JSON.parse(readFileSync(syncArtifactPath, 'utf8')),
        syncArtifactPath,
      );
      expect(computeStagingTopologyDigest(parsedArtifact)).toBe(artifact.topologyDigest);
    }
  });

  test('fails closed on cross-repo domain, OAuth redirect, CORS, binding, and secret drift', () => {
    expect(safeParseStagingTopology(null).ok).toBe(false);

    expect(() =>
      parseStagingTopology({
        ...DEFAULT_STAGING_TOPOLOGY,
        repos: {
          ...DEFAULT_STAGING_TOPOLOGY.repos,
          extra: DEFAULT_STAGING_TOPOLOGY.repos.core,
        },
      }),
    ).toThrow(/unknown repoId/i);

    expect(() =>
      parseStagingTopology({
        ...DEFAULT_STAGING_TOPOLOGY,
        repos: {
          ...DEFAULT_STAGING_TOPOLOGY.repos,
          store: {
            ...DEFAULT_STAGING_TOPOLOGY.repos.store,
            primaryDomain: 'store.aiapp.run',
            domains: ['store.aiapp.run'],
            origins: ['https://store.aiapp.run'],
          },
        },
      }),
    ).toThrow(/expected staging domain/i);

    expect(() =>
      parseStagingTopology({
        ...DEFAULT_STAGING_TOPOLOGY,
        repos: {
          ...DEFAULT_STAGING_TOPOLOGY.repos,
          dsh: {
            ...DEFAULT_STAGING_TOPOLOGY.repos.dsh,
            primaryDomain: 'staging.aiapp.run',
            primaryOrigin: 'https://staging.aiapp.run',
            domains: ['staging.aiapp.run'],
            origins: ['https://staging.aiapp.run'],
            workers: [
              {
                ...DEFAULT_STAGING_TOPOLOGY.repos.dsh.workers[0],
                domain: 'staging.aiapp.run',
                origin: 'https://staging.aiapp.run',
              },
            ],
            oauth: {
              ...DEFAULT_STAGING_TOPOLOGY.repos.dsh.oauth,
              redirectUris: ['https://staging.aiapp.run/auth/callback'],
            },
            cors: {
              ...DEFAULT_STAGING_TOPOLOGY.repos.dsh.cors,
              allowedOrigins: ['https://staging.aiapp.run'],
            },
          },
        },
      }),
    ).toThrow(/already owned by "core"/i);

    expect(() =>
      parseStagingTopology({
        ...DEFAULT_STAGING_TOPOLOGY,
        repos: {
          ...DEFAULT_STAGING_TOPOLOGY.repos,
          comfyui: {
            ...DEFAULT_STAGING_TOPOLOGY.repos.comfyui,
            workers: [
              {
                ...DEFAULT_STAGING_TOPOLOGY.repos.comfyui.workers[0],
                name: 'aiapp-core-staging',
              },
            ],
          },
        },
      }),
    ).toThrow(/worker "aiapp-core-staging" already owned by "core"/i);

    expect(() =>
      parseStagingTopology({
        ...DEFAULT_STAGING_TOPOLOGY,
        repos: {
          ...DEFAULT_STAGING_TOPOLOGY.repos,
          gitcell: {
            ...DEFAULT_STAGING_TOPOLOGY.repos.gitcell,
            oauth: {
              ...DEFAULT_STAGING_TOPOLOGY.repos.gitcell.oauth,
              redirectUris: ['https://staging-git.aiapp.run/unregistered/callback'],
            },
          },
        },
      }),
    ).toThrow(/not registered on domon issuer/i);

    expect(() =>
      parseStagingTopology({
        ...DEFAULT_STAGING_TOPOLOGY,
        repos: {
          ...DEFAULT_STAGING_TOPOLOGY.repos,
          store: {
            ...DEFAULT_STAGING_TOPOLOGY.repos.store,
            oauth: {
              ...DEFAULT_STAGING_TOPOLOGY.repos.store.oauth,
              redirectUris: ['https://staging-dsh.aiapp.run/auth/callback'],
            },
          },
        },
      }),
    ).toThrow(/not owned by repo "store"/i);

    expect(() =>
      parseStagingTopology({
        ...DEFAULT_STAGING_TOPOLOGY,
        repos: {
          ...DEFAULT_STAGING_TOPOLOGY.repos,
          comfyui: {
            ...DEFAULT_STAGING_TOPOLOGY.repos.comfyui,
            cors: {
              kind: 'strict-allowlist',
              allowedOrigins: [
                'https://staging-comfyui.aiapp.run',
                'https://staging-unknown.aiapp.run',
              ],
              allowCredentials: true,
            },
          },
        },
      }),
    ).toThrow(/unknown staging origin/i);

    expect(() =>
      parseStagingTopology({
        ...DEFAULT_STAGING_TOPOLOGY,
        repos: {
          ...DEFAULT_STAGING_TOPOLOGY.repos,
          gitcell: {
            ...DEFAULT_STAGING_TOPOLOGY.repos.gitcell,
            bindings: {
              ...DEFAULT_STAGING_TOPOLOGY.repos.gitcell.bindings,
              r2: [
                {
                  binding: 'DB',
                  bucketName: 'gitcell-packs-staging',
                  required: true,
                },
              ],
            },
          },
        },
      }),
    ).toThrow(/duplicate binding "DB"/i);

    expect(() =>
      parseStagingTopology({
        ...DEFAULT_STAGING_TOPOLOGY,
        repos: {
          ...DEFAULT_STAGING_TOPOLOGY.repos,
          store: {
            ...DEFAULT_STAGING_TOPOLOGY.repos.store,
            requiredVars: {
              ...DEFAULT_STAGING_TOPOLOGY.repos.store.requiredVars,
              STORE_SSO_CLIENT_SECRET: 'leaked',
            },
          },
        },
      }),
    ).toThrow(/secret or forbidden key/i);
  });

  test('audits all 6 repositories staging configs and detects missing bindings, placeholders, and leaks', () => {
    const validKvId = '0123456789abcdef0123456789abcdef';

    const alignedConfigs: readonly {
      readonly repoId: (typeof STAGING_REPO_IDS)[number];
      readonly configInput: Record<string, unknown>;
      readonly expectedWorker: string;
      readonly expectedOrigin: string;
    }[] = [
      {
        repoId: 'core',
        configInput: makeProvisionedConfig(),
        expectedWorker: 'aiapp-core-staging',
        expectedOrigin: 'https://staging.aiapp.run',
      },
      {
        repoId: 'store',
        configInput: {
          name: 'aiapp-store-worker-staging',
          d1_databases: [
            { binding: 'DATABASE', database_name: 'aiapp-store-db-staging', database_id: VALID_D1_UUID },
          ],
          vars: {
            SSO_ISSUER: 'https://staging-auth.aiapp.run/api/auth',
            STORE_SSO_CLIENT_ID: 'store_domon-store',
          },
        },
        expectedWorker: 'aiapp-store-worker-staging',
        expectedOrigin: 'https://staging-store.aiapp.run',
      },
      {
        repoId: 'dsh',
        configInput: {
          name: 'aiapp-dsh-staging',
          kv_namespaces: [{ binding: 'DSH_DRAFTS_KV', id: validKvId }],
          vars: {
            DSH_ENVIRONMENT: 'staging',
            DSH_APP_ID: 'aiapp-dsh',
            DSH_SSO_VERIFY_URL: 'https://staging-auth.aiapp.run/api/auth/get-session',
            DSH_ALLOWED_ORIGINS: 'https://staging-dsh.aiapp.run',
          },
        },
        expectedWorker: 'aiapp-dsh-staging',
        expectedOrigin: 'https://staging-dsh.aiapp.run',
      },
      {
        repoId: 'domon',
        configInput: {
          name: 'domon-auth-worker-staging',
          d1_databases: [
            { binding: 'DATABASE', database_name: 'domon-auth-db-staging', database_id: VALID_D1_UUID },
          ],
          kv_namespaces: [{ binding: 'KV', id: validKvId }],
          vars: {
            PUBLIC_BASE_URL: 'https://staging-auth.aiapp.run',
            APP_SSO_ENABLED: '1',
            STORE_OAUTH_CALLBACKS: 'https://staging-store.aiapp.run/auth/callback',
            DSH_OAUTH_CALLBACKS:
              'https://staging-dsh.aiapp.run/auth/callback,https://staging-domon.aiapp.run/auth/callback',
            GITCELL_OAUTH_CALLBACKS: 'https://staging-git.aiapp.run/user/oauth2/domon-git/callback',
            COMFYUI_OAUTH_CALLBACKS: 'https://staging-comfyui.aiapp.run/auth/callback',
          },
        },
        expectedWorker: 'domon-auth-worker-staging',
        expectedOrigin: 'https://staging-auth.aiapp.run',
      },
      {
        repoId: 'domon',
        configInput: {
          name: 'domon-site-staging',
          vars: {
            APP_ID: 'domon-site',
            ENVIRONMENT: 'staging',
            PUBLIC_BASE_URL: 'https://staging-domon.aiapp.run',
            DOMON_AUTH_ISSUER: 'https://staging-auth.aiapp.run',
          },
        },
        expectedWorker: 'domon-site-staging',
        expectedOrigin: 'https://staging-domon.aiapp.run',
      },
      {
        repoId: 'gitcell',
        configInput: {
          name: 'aiapp-gitcell-staging',
          d1_databases: [
            { binding: 'DB', database_name: 'gitcell-db-staging', database_id: VALID_D1_UUID },
          ],
          r2_buckets: [{ binding: 'REPO_PACKS', bucket_name: 'gitcell-packs-staging' }],
          durable_objects: {
            bindings: [
              { name: 'REPO', class_name: 'RepoCell' },
              { name: 'REGISTRY', class_name: 'Registry' },
            ],
          },
          vars: {
            GITCELL_APP_URL: 'https://staging-git.aiapp.run',
            DOMON_ISSUER_ORIGIN: 'https://staging-auth.aiapp.run',
            GITCELL_OAUTH_CALLBACKS: 'https://staging-git.aiapp.run/user/oauth2/domon-git/callback',
            GITCELL_LOCAL_DEV: 'false',
          },
        },
        expectedWorker: 'aiapp-gitcell-staging',
        expectedOrigin: 'https://staging-git.aiapp.run',
      },
      {
        repoId: 'comfyui',
        configInput: {
          name: 'aiapp-comfyui-worker-staging',
          d1_databases: [
            { binding: 'DATABASE', database_name: 'aiapp-comfyui-db-staging', database_id: VALID_D1_UUID },
          ],
          r2_buckets: [{ binding: 'STORAGE', bucket_name: 'aiapp-comfyui-storage-staging' }],
          vars: {
            DOMON_SSO_ISSUER: 'https://staging-auth.aiapp.run',
            COMFYUI_SSO_CLIENT_ID: 'comfyui_domon-comfyui',
            COMFYUI_SSO_ALLOW_LOOPBACK_ISSUER: '0',
          },
        },
        expectedWorker: 'aiapp-comfyui-worker-staging',
        expectedOrigin: 'https://staging-comfyui.aiapp.run',
      },
    ];

    for (const item of alignedConfigs) {
      expect(
        auditRepoConfigAgainstTopology({
          repoId: item.repoId,
          configInput: item.configInput,
          mode: 'deploy',
        }),
      ).toEqual({
        kind: 'aligned',
        repoId: item.repoId,
        workerName: item.expectedWorker,
        origin: item.expectedOrigin,
      });
    }

    const driftedStore = auditRepoConfigAgainstTopology({
      repoId: 'store',
      configInput: {
        name: 'aiapp-store-worker-staging',
        d1_databases: [],
        vars: {
          SSO_ISSUER: 'https://domon.ai/api/auth',
          STORE_SSO_CLIENT_ID: 'store_wrong',
          DOMON_SSO_CLIENT_SECRET: 'retired-leak',
        },
      },
      mode: 'deploy',
    });
    expect(driftedStore.kind).toBe('drifted');
    if (driftedStore.kind === 'drifted') {
      const kinds = driftedStore.issues.map((issue) => issue.kind);
      expect(kinds).toContain('missing-binding');
      expect(kinds).toContain('forbidden-plaintext-var');
      expect(kinds).toContain('oauth-mismatch');
    }

    const driftedDsh = auditRepoConfigAgainstTopology({
      repoId: 'dsh',
      configInput: {
        name: 'aiapp-dsh-staging',
        kv_namespaces: [{ binding: 'DSH_DRAFTS_KV', id: '00000000000000000000000000000000' }],
        vars: {
          DSH_SSO_VERIFY_URL: 'https://sso-staging.dsh.invalid/verify',
          DSH_ALLOWED_ORIGINS: 'https://dsh-staging.dsh.invalid',
        },
      },
      mode: 'deploy',
    });
    expect(driftedDsh.kind).toBe('drifted');
    if (driftedDsh.kind === 'drifted') {
      const kinds = driftedDsh.issues.map((issue) => issue.kind);
      expect(kinds).toContain('invalid-config');
      expect(kinds).toContain('origin-mismatch');
      expect(kinds).toContain('oauth-mismatch');
    }

    const driftedGitcell = auditRepoConfigAgainstTopology({
      repoId: 'gitcell',
      configInput: {
        name: 'aiapp-gitcell-staging',
        d1_databases: [
          { binding: 'DB', database_name: 'gitcell-db-staging', database_id: VALID_D1_UUID },
        ],
        r2_buckets: [],
        durable_objects: { bindings: [] },
        vars: {
          GITCELL_APP_URL: 'http://127.0.0.1:19620',
          DOMON_ISSUER_ORIGIN: 'http://127.0.0.1:19740',
          GITCELL_OAUTH_CALLBACKS: 'http://127.0.0.1:19620/user/oauth2/domon-git/callback',
          GITCELL_LOCAL_DEV: 'true',
        },
      },
      mode: 'deploy',
    });
    expect(driftedGitcell.kind).toBe('drifted');
    if (driftedGitcell.kind === 'drifted') {
      expect(
        driftedGitcell.issues.some(
          (issue) => issue.kind === 'missing-binding' && issue.resourceType === 'r2',
        ),
      ).toBe(true);
      expect(
        driftedGitcell.issues.some(
          (issue) => issue.kind === 'missing-binding' && issue.resourceType === 'durable-object',
        ),
      ).toBe(true);
    }

    const driftedComfy = auditRepoConfigAgainstTopology({
      repoId: 'comfyui',
      configInput: {
        name: 'aiapp-comfyui-worker-staging',
        d1_databases: [
          { binding: 'DATABASE', database_name: 'aiapp-comfyui-db-staging', database_id: VALID_D1_UUID },
        ],
        r2_buckets: [{ binding: 'STORAGE', bucket_name: 'aiapp-comfyui-storage-staging' }],
        vars: {
          DOMON_SSO_ISSUER: 'https://staging-auth.aiapp.run',
          COMFYUI_SSO_CLIENT_ID: 'comfyui_domon-comfyui',
          COMFYUI_SSO_ALLOW_LOOPBACK_ISSUER: '1',
          SYNTHETIC_AUTH_SECRET: 'forbidden-in-staging',
        },
      },
      mode: 'deploy',
    });
    expect(driftedComfy.kind).toBe('drifted');
    if (driftedComfy.kind === 'drifted') {
      const kinds = driftedComfy.issues.map((issue) => issue.kind);
      expect(kinds).toContain('forbidden-plaintext-var');
      expect(kinds).toContain('oauth-mismatch');
    }
  });
});
