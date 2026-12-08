import { expect, test } from '@playwright/test';

import { describeCaught } from '../src/control/host-conformance/types.js';

test('describeCaught redacts Unix/Windows host paths and Bearer/API secrets', () => {
  const err = new Error(
    'Failed to read /srv/internal/secrets.json and C:\\Users\\admin\\keys.txt with Bearer tok_secret_123456 and sk-ant-abcdef123456',
  );
  const rendered = describeCaught(err);
  expect(rendered).not.toContain('/srv/internal/secrets.json');
  expect(rendered).not.toContain('C:\\Users\\admin\\keys.txt');
  expect(rendered).not.toContain('tok_secret_123456');
  expect(rendered).not.toContain('sk-ant-abcdef123456');
  expect(rendered).toContain('<redacted-path>');
  expect(rendered).toContain('[redacted]');
});
