import { expect, test } from '@playwright/test';

import {
  ContractError,
  canonicalJson,
  digestOf,
  digestOfJson,
  parseAppDeclaration,
  parseCompositionLock,
} from '../../src/contracts/index.js';
import type { AppDeclaration, CompositionLock } from '../../src/contracts/index.js';

const SHELL_HTML = '<!doctype html><html><body><h1>Shell</h1></body></html>';
const INDEX_HTML = '<!doctype html><html><body><h1>Index</h1></body></html>';
const GUIDE_START_HTML =
  '<!doctype html><html><body><h1>Getting Started</h1><p>Guide content.</p></body></html>';
const GUIDE_FAQ_HTML = '<!doctype html><html><body><h1>FAQ</h1><p>Answers.</p></body></html>';
const DETAIL_HTML = '<!doctype html><html><body><h1>Detail</h1></body></html>';

const SHELL_DIGEST = digestOf(SHELL_HTML);
const INDEX_DIGEST = digestOf(INDEX_HTML);
const GUIDE_START_DIGEST = digestOf(GUIDE_START_HTML);
const GUIDE_FAQ_DIGEST = digestOf(GUIDE_FAQ_HTML);
const DETAIL_DIGEST = digestOf(DETAIL_HTML);

test.describe('published-guide-contract-r10', () => {
  test('parseAppDeclaration accepts assembledExports with asRole "public-page" and artifactDigest mapped via publicPages', () => {
    const raw = {
      schemaVersion: 1,
      id: 'guide-assembled-app',
      name: 'Guide Assembled App',
      environment: 'local',
      domains: ['http://127.0.0.1:4100'],
      plugins: [],
      publicPages: [
        { path: '/guide/start', exportName: 'guide-start' },
        { path: '/guide/faq', exportName: 'guide-faq' },
      ],
      assembledExports: [
        {
          packageId: 'guide-pkg',
          version: '1.0.0',
          exportName: 'shell',
          asRole: 'shell',
          artifactDigest: SHELL_DIGEST,
        },
        {
          packageId: 'guide-pkg',
          version: '1.0.0',
          exportName: 'guide-start',
          asRole: 'public-page',
          artifactDigest: GUIDE_START_DIGEST,
        },
        {
          packageId: 'guide-pkg',
          version: '1.0.0',
          exportName: 'guide-faq',
          asRole: 'public-page',
          artifactDigest: GUIDE_FAQ_DIGEST,
        },
        {
          packageId: 'guide-pkg',
          version: '1.0.0',
          exportName: 'detail',
          asRole: 'public-detail',
          artifactDigest: DETAIL_DIGEST,
        },
      ],
    };

    const parsed: AppDeclaration = parseAppDeclaration(raw);
    expect(parsed.publicPages).toEqual([
      { path: '/guide/start', exportName: 'guide-start' },
      { path: '/guide/faq', exportName: 'guide-faq' },
    ]);
    expect(parsed.assembledExports).toEqual([
      {
        packageId: 'guide-pkg',
        version: '1.0.0',
        exportName: 'shell',
        asRole: 'shell',
        artifactDigest: SHELL_DIGEST,
      },
      {
        packageId: 'guide-pkg',
        version: '1.0.0',
        exportName: 'guide-start',
        asRole: 'public-page',
        artifactDigest: GUIDE_START_DIGEST,
      },
      {
        packageId: 'guide-pkg',
        version: '1.0.0',
        exportName: 'guide-faq',
        asRole: 'public-page',
        artifactDigest: GUIDE_FAQ_DIGEST,
      },
      {
        packageId: 'guide-pkg',
        version: '1.0.0',
        exportName: 'detail',
        asRole: 'public-detail',
        artifactDigest: DETAIL_DIGEST,
      },
    ]);
  });

  test('legacy assembledExports without artifactDigest remains byte-for-byte identical', () => {
    const legacyRaw = {
      schemaVersion: 1,
      id: 'legacy-assembled-app',
      name: 'Legacy Assembled App',
      environment: 'local',
      domains: ['http://127.0.0.1:4101'],
      plugins: [],
      assembledExports: [
        {
          packageId: 'legacy-shell-pkg',
          version: '1.0.0',
          exportName: 'shell',
          asRole: 'shell',
        },
        {
          packageId: 'legacy-view-pkg',
          version: '1.0.0',
          exportName: 'main-view',
          asRole: 'view',
          viewId: 'main',
          viewLabel: 'Main',
        },
      ],
    };

    const parsed = parseAppDeclaration(legacyRaw);
    expect(canonicalJson(parsed)).toBe(canonicalJson(legacyRaw));
    for (const ref of parsed.assembledExports ?? []) {
      expect('artifactDigest' in ref).toBe(false);
    }
  });

  test('rejects invalid artifactDigest format in assembledExports', () => {
    const makeWithDigest = (artifactDigest: unknown) => ({
      schemaVersion: 1,
      id: 'bad-digest-app',
      name: 'Bad Digest App',
      environment: 'local',
      domains: ['http://127.0.0.1:4102'],
      plugins: [],
      assembledExports: [
        {
          packageId: 'guide-pkg',
          version: '1.0.0',
          exportName: 'shell',
          asRole: 'shell',
        },
        {
          packageId: 'guide-pkg',
          version: '1.0.0',
          exportName: 'guide-start',
          asRole: 'public-page',
          artifactDigest,
        },
      ],
    });

    expect(() => parseAppDeclaration(makeWithDigest('not-a-sha256-digest'))).toThrow(ContractError);
    expect(() => parseAppDeclaration(makeWithDigest('sha256:1234abcd'))).toThrow(ContractError);
    expect(() => parseAppDeclaration(makeWithDigest(12345))).toThrow(ContractError);
  });

  test('rejects invalid asRole in assembledExports', () => {
    const raw = {
      schemaVersion: 1,
      id: 'bad-role-app',
      name: 'Bad Role App',
      environment: 'local',
      domains: ['http://127.0.0.1:4103'],
      plugins: [],
      assembledExports: [
        {
          packageId: 'guide-pkg',
          version: '1.0.0',
          exportName: 'shell',
          asRole: 'shell',
        },
        {
          packageId: 'guide-pkg',
          version: '1.0.0',
          exportName: 'lib',
          asRole: 'library',
        },
      ],
    };

    expect(() => parseAppDeclaration(raw)).toThrow(ContractError);
  });

  test('rejects viewId and viewLabel on asRole "public-page"', () => {
    const withViewId = {
      schemaVersion: 1,
      id: 'bad-viewid-app',
      name: 'Bad ViewId App',
      environment: 'local',
      domains: ['http://127.0.0.1:4104'],
      plugins: [],
      assembledExports: [
        {
          packageId: 'guide-pkg',
          version: '1.0.0',
          exportName: 'shell',
          asRole: 'shell',
        },
        {
          packageId: 'guide-pkg',
          version: '1.0.0',
          exportName: 'guide-start',
          asRole: 'public-page',
          artifactDigest: GUIDE_START_DIGEST,
          viewId: 'guide',
        },
      ],
    };

    const withViewLabel = {
      schemaVersion: 1,
      id: 'bad-viewlabel-app',
      name: 'Bad ViewLabel App',
      environment: 'local',
      domains: ['http://127.0.0.1:4105'],
      plugins: [],
      assembledExports: [
        {
          packageId: 'guide-pkg',
          version: '1.0.0',
          exportName: 'shell',
          asRole: 'shell',
        },
        {
          packageId: 'guide-pkg',
          version: '1.0.0',
          exportName: 'guide-start',
          asRole: 'public-page',
          artifactDigest: GUIDE_START_DIGEST,
          viewLabel: 'Guide',
        },
      ],
    };

    expect(() => parseAppDeclaration(withViewId)).toThrow(ContractError);
    expect(() => parseAppDeclaration(withViewLabel)).toThrow(ContractError);
  });

  test('parseCompositionLock round-trips publicPages together with exportDeps (public-detail, static, artifactDigest)', () => {
    const lockInput: CompositionLock = {
      schemaVersion: 1,
      kernel: { name: 'aiapp-core', version: '0.1.0' },
      app: {
        id: 'guide-assembled-app',
        environment: 'local',
        domains: ['http://127.0.0.1:4100'],
      },
      plugins: [
        {
          id: 'guide-pkg',
          version: '1.0.0',
          source: { kind: 'local' },
          selectedExports: ['shell', 'guide-start', 'guide-faq'],
        },
      ],
      hostInterfaceVersion: null,
      artifacts: [
        {
          role: 'shell-source',
          digest: SHELL_DIGEST,
          mediaType: 'text/html',
          byteSize: Buffer.byteLength(SHELL_HTML),
        },
        {
          role: 'index-html',
          digest: INDEX_DIGEST,
          mediaType: 'text/html',
          byteSize: Buffer.byteLength(INDEX_HTML),
        },
        {
          role: 'public-page:/guide/start',
          digest: GUIDE_START_DIGEST,
          mediaType: 'text/html',
          byteSize: Buffer.byteLength(GUIDE_START_HTML),
        },
        {
          role: 'public-page:/guide/faq',
          digest: GUIDE_FAQ_DIGEST,
          mediaType: 'text/html',
          byteSize: Buffer.byteLength(GUIDE_FAQ_HTML),
        },
      ],
      publicPages: [
        {
          path: '/guide/start',
          artifactDigest: GUIDE_START_DIGEST,
          role: 'public-page:/guide/start',
        },
        {
          path: '/guide/faq',
          artifactDigest: GUIDE_FAQ_DIGEST,
        },
      ],
      exportDeps: [
        {
          sourceKind: 'local',
          packageId: 'guide-pkg',
          version: '1.0.0',
          exportName: 'guide-start',
          exportKind: 'public-detail',
          scope: 'static',
          artifactDigest: GUIDE_START_DIGEST,
          direct: true,
        },
        {
          sourceKind: 'local',
          packageId: 'guide-pkg',
          version: '1.0.0',
          exportName: 'guide-faq',
          exportKind: 'public-detail',
          scope: 'static',
          artifactDigest: GUIDE_FAQ_DIGEST,
          direct: true,
        },
      ],
    };

    const parsed1 = parseCompositionLock(lockInput);
    expect(parsed1.publicPages).toEqual([
      {
        path: '/guide/start',
        artifactDigest: GUIDE_START_DIGEST,
        role: 'public-page:/guide/start',
      },
      {
        path: '/guide/faq',
        artifactDigest: GUIDE_FAQ_DIGEST,
      },
    ]);
    expect(parsed1.exportDeps).toEqual(lockInput.exportDeps);

    const serialized = canonicalJson(parsed1);
    const parsed2 = parseCompositionLock(JSON.parse(serialized));
    expect(canonicalJson(parsed2)).toBe(serialized);
    expect(digestOfJson(parsed2)).toBe(digestOfJson(parsed1));
  });
});
