import { IncomingMessage } from 'node:http';
import { Socket } from 'node:net';
import { expect, test } from '@playwright/test';
import { isValidForwardedHost, malformedForwardedHeaderName } from '../src/runtime/server.js';

function makeRawHeaderRequest(rawHeaders: string[]): IncomingMessage {
  const req = new IncomingMessage(new Socket());
  req.rawHeaders = rawHeaders;
  return req;
}

test('isValidForwardedHost rejects non-DNS smuggling strings and accepts valid DNS/IPv4/IPv6 hosts', () => {
  expect(isValidForwardedHost('app.example.com')).toBe(true);
  expect(isValidForwardedHost('app.example.com:8443')).toBe(true);
  expect(isValidForwardedHost('127.0.0.1:8787')).toBe(true);
  expect(isValidForwardedHost('[::1]:8787')).toBe(true);
  expect(isValidForwardedHost('localhost')).toBe(true);

  for (const badHost of [
    '<script>',
    'evil.example;foo=bar',
    'foo..bar.com',
    '-leading-dash.com',
    'trailing-dash-.com',
    'foo!bar.com',
    'a'.repeat(254),
    'evil.com:99999',
  ]) {
    expect(isValidForwardedHost(badHost), `expected ${badHost} to be rejected`).toBe(false);
  }
});

test('malformedForwardedHeaderName rejects malformed x-forwarded-host and empty/control-char Forwarded headers', () => {
  expect(
    malformedForwardedHeaderName(makeRawHeaderRequest(['X-Forwarded-Host', 'evil.example;foo=bar'])),
  ).toBe('x-forwarded-host');

  expect(malformedForwardedHeaderName(makeRawHeaderRequest(['Forwarded', '   ']))).toBe('forwarded');
  expect(malformedForwardedHeaderName(makeRawHeaderRequest(['Forwarded', 'for=127.0.0.1\x00']))).toBe(
    'forwarded',
  );
  expect(
    malformedForwardedHeaderName(
      makeRawHeaderRequest(['X-Forwarded-Host', 'app.example.com:443', 'Forwarded', 'for=127.0.0.1;proto=https']),
    ),
  ).toBeNull();
});
