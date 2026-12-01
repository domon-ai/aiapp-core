import * as React from 'react';

const globalObj = globalThis as { React?: typeof React };
if (globalObj.React === undefined) {
  globalObj.React = React;
}
