// P19 Seat 1 — pickPort in-band unique allocation (scenario9 flake root fix).
//
// Base-point defect (P18⑥ disclosure, reproduced): two sequential pickPort()
// calls can return the SAME port because each call bind-probes and closes
// before returning (TOCTOU) with a random start offset — scenario9 then fails
// with "LaunchError: aiapp-core launcher: duplicate requested port".
//
// Contract under test:
//   1. (RED at base) inside a band of `span` ports, any `span` consecutive
//      allocations are pairwise distinct while their owners stay closed;
//   2. a single-port band keeps returning that one port (recycle fallback);
//   3. `exclude` and the 1975x reservation keep their exact semantics;
//   4. releasePorts(ports) returns ports to the allocator immediately;
//   5. concurrent Promise.all allocations never collide (in-flight marking).
import { expect, test } from '@playwright/test';

import { isReserved1975xPort, pickPort, releasePorts } from './helpers/pickPort.js';

const P19_BAND_MIN = 19900;
const UNIQUE_WINDOW_BAND = { min: P19_BAND_MIN, max: P19_BAND_MIN + 2 };
const CONCURRENT_BAND = { min: P19_BAND_MIN + 3, max: P19_BAND_MIN + 9 };
const SINGLE_PORT_BAND = { min: P19_BAND_MIN + 9, max: P19_BAND_MIN + 9 };

test('R1: any span consecutive pickPort calls in a span-sized band stay pairwise distinct', async () => {
  const span = UNIQUE_WINDOW_BAND.max - UNIQUE_WINDOW_BAND.min + 1;
  const picks: number[] = [];
  for (let i = 0; i < 60; i += 1) {
    picks.push(await pickPort({ min: UNIQUE_WINDOW_BAND.min, max: UNIQUE_WINDOW_BAND.max }));
  }
  for (let i = span; i <= picks.length; i += 1) {
    const window = picks.slice(i - span, i);
    expect(new Set(window).size, `window ${i - span}..${i - 1} must be distinct, got ${window.join(',')}`).toBe(span);
  }
});

test('G2: a single-port band keeps returning that port on every call', async () => {
  const first = await pickPort({ min: SINGLE_PORT_BAND.min, max: SINGLE_PORT_BAND.max });
  expect(first).toBe(SINGLE_PORT_BAND.min);
  const second = await pickPort({ min: SINGLE_PORT_BAND.min, max: SINGLE_PORT_BAND.max });
  expect(second).toBe(SINGLE_PORT_BAND.min);
});

test('G3: exclude and the 1975x reservation keep their semantics', async () => {
  const excluded = new Set([CONCURRENT_BAND.min]);
  for (let i = 0; i < 12; i += 1) {
    const port = await pickPort({ min: CONCURRENT_BAND.min, max: CONCURRENT_BAND.max, exclude: excluded });
    expect(port).not.toBe(CONCURRENT_BAND.min);
    expect(isReserved1975xPort(port)).toBe(false);
  }
});

test('G4: releasePorts returns a port to the allocator immediately', async () => {
  const pairBand = { min: P19_BAND_MIN + 3, max: P19_BAND_MIN + 4 };
  const first = await pickPort({ min: pairBand.min, max: pairBand.max });
  const second = await pickPort({ min: pairBand.min, max: pairBand.max });
  expect(new Set([first, second]).size).toBe(2);
  releasePorts([first, second]);
  const reissued = await pickPort({ min: pairBand.min, max: pairBand.max });
  expect([first, second]).toContain(reissued);
  releasePorts([reissued]);
});

test('G5: concurrent Promise.all allocations never collide', async () => {
  const ports = await Promise.all([
    pickPort({ min: CONCURRENT_BAND.min, max: CONCURRENT_BAND.max }),
    pickPort({ min: CONCURRENT_BAND.min, max: CONCURRENT_BAND.max }),
    pickPort({ min: CONCURRENT_BAND.min, max: CONCURRENT_BAND.max }),
    pickPort({ min: CONCURRENT_BAND.min, max: CONCURRENT_BAND.max }),
  ]);
  expect(new Set(ports).size, `concurrent picks must differ, got ${ports.join(',')}`).toBe(4);
  releasePorts(ports);
});
