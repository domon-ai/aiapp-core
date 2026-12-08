import { expect, test } from '@playwright/test';

import { redactDiagnosticMessage } from '../src/runtime/redact-diagnostic.js';
import { InvalidContentLengthError } from '../src/runtime/server.js';

test('redactDiagnosticMessage scrubs paths, secrets, credentialed URLs, control chars, and caps length', () => {
  const rendered = redactDiagnosticMessage(
    'open /srv/internal/key.pem C:\\Users\\a\\k Bearer tok_abcdef123 sk-ant-abcdef123456 ghp_abcdefghijk1 https://u:pw@h.internal/x\r\ninjected\u202e',
  );
  expect(rendered).not.toMatch(/\/srv\/internal|C:\\Users|tok_abcdef|sk-ant-|ghp_abc|u:pw|[\r\n\u202e]/);
  expect(rendered).toContain('<redacted-path>');
  expect(rendered).toContain('[redacted]');
  expect(redactDiagnosticMessage('x'.repeat(5000)).length).toBeLessThanOrEqual(259);
});

test('reflected invalid content-length diagnostics cannot carry secrets or unbounded text', () => {
  const err = new InvalidContentLengthError(`Bearer secrettoken123 ${'9'.repeat(4000)}`);
  const rendered = redactDiagnosticMessage(err.message);
  expect(rendered).not.toContain('secrettoken123');
  expect(rendered.length).toBeLessThanOrEqual(259);
});
