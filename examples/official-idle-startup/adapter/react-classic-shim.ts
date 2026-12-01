import * as React from 'react';

// Classic-JSX bundleView compatibility: verbatim upstream .tsx files may emit
// React.createElement / React.Fragment calls that expect globalThis.React.
const globalObj = globalThis as { React?: typeof React };
globalObj.React ??= React;
