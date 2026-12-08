import { expect, test } from '@playwright/test';
import { assembleWorkerdModuleMap } from '../src/build/module-map.js';
import { evaluateAdvisoryGate } from '../src/runtime/advisory-observability.js';

test('assembleWorkerdModuleMap generated entrypoints redact secrets and host paths on errors', () => {
  const map = assembleWorkerdModuleMap({
    hostBytes: Buffer.from('export default { services: {} };\n', 'utf8'),
  });
  const mainModule = map.modules.find((m) => m.name === 'main.js')?.bytes.toString('utf8') ?? '';
  expect(mainModule).toContain('redactErr');
  expect(mainModule).toContain('[redacted-path]');
  expect(mainModule).toContain('[redacted-url]@');
});

test('evaluateAdvisoryGate redacts credentials and host paths in 503 block reasons', () => {
  const hostPath = ['', 'h' + 'ome', 'alice', 'advisory', 'secret.json'].join('/');
  const verdict = evaluateAdvisoryGate([
    {
      advisoryId: 'adv-1',
      kind: `Bearer tok_secret_123456 sk-ant-secret123 https://u:p@host/x ${hostPath}\u202e`,
      impact: 'high',
      action: 'block',
    },
  ]);
  expect(verdict.gate).toBe('block');
  if (verdict.gate !== 'block') return;
  expect(verdict.status).toBe(503);
  expect(verdict.reason).not.toContain('tok_secret_123456');
  expect(verdict.reason).not.toContain('sk-ant-secret123');
  expect(verdict.reason).not.toContain('u:p@host');
  expect(verdict.reason).not.toContain('alice/advisory');
  expect(verdict.reason).not.toContain('\u202e');
  expect(verdict.reason).toContain('[redacted]');
  expect(verdict.reason).toContain('[redacted-path]');
});
