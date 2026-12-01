import * as React from 'react';

// Core's esbuild view bundler uses classic JSX (`React.createElement`), whereas
// the verbatim upstream `ui-renderer` (`scoped-slots.tsx`) relies on `react-jsx`
// without importing `React` directly. Expose `React` on `globalThis` before
// any upstream renderer module evaluates.
(globalThis as { React?: typeof React }).React ??= React;
