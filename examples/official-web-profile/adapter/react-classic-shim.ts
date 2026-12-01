import * as React from 'react';

// Classic-JSX bundle compatibility: upstream .tsx modules may emit
// React.createElement / React.Fragment calls that expect globalThis.React.
const globalObj = globalThis as unknown as { React?: typeof React };
globalObj.React ??= React;
