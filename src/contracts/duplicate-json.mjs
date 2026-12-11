const JSON_WHITESPACE = new Set([' ', '\t', '\n', '\r']);

export class DuplicateJsonObjectKeyError extends SyntaxError {
  constructor(key) {
    super(`duplicate JSON object key ${JSON.stringify(key)}`);
    this.name = 'DuplicateJsonObjectKeyError';
    this.key = key;
  }
}

export function parseJsonRejectingDuplicateKeys(text) {
  if (typeof text !== 'string') throw new TypeError('JSON input must be a string');

  let offset = 0;
  let rootValue;
  let hasRootValue = false;
  const frames = [];

  const fail = () => {
    throw new SyntaxError(`invalid JSON at offset ${String(offset)}`);
  };

  const skipWhitespace = () => {
    while (offset < text.length && JSON_WHITESPACE.has(text[offset] ?? '')) offset += 1;
  };

  const readString = () => {
    if (text[offset] !== '"') fail();
    offset += 1;
    let decoded = '';
    while (offset < text.length) {
      const character = text[offset] ?? '';
      offset += 1;
      if (character === '"') return decoded;
      if (character === '\\') {
        const escaped = text[offset] ?? '';
        offset += 1;
        switch (escaped) {
          case '"': decoded += '"'; break;
          case '\\': decoded += '\\'; break;
          case '/': decoded += '/'; break;
          case 'b': decoded += '\b'; break;
          case 'f': decoded += '\f'; break;
          case 'n': decoded += '\n'; break;
          case 'r': decoded += '\r'; break;
          case 't': decoded += '\t'; break;
          case 'u': {
            const hex = text.slice(offset, offset + 4);
            if (!/^[0-9A-Fa-f]{4}$/.test(hex)) fail();
            decoded += String.fromCharCode(Number.parseInt(hex, 16));
            offset += 4;
            break;
          }
          default:
            fail();
        }
        continue;
      }
      if (character.charCodeAt(0) < 0x20) fail();
      decoded += character;
    }
    fail();
  };

  const readNumber = () => {
    const start = offset;
    if (text[offset] === '-') offset += 1;
    if (text[offset] === '0') {
      offset += 1;
      if (/^[0-9]$/.test(text[offset] ?? '')) fail();
    } else if (/^[1-9]$/.test(text[offset] ?? '')) {
      offset += 1;
      while (/^[0-9]$/.test(text[offset] ?? '')) offset += 1;
    } else {
      fail();
    }
    if (text[offset] === '.') {
      offset += 1;
      if (!/^[0-9]$/.test(text[offset] ?? '')) fail();
      while (/^[0-9]$/.test(text[offset] ?? '')) offset += 1;
    }
    if (text[offset] === 'e' || text[offset] === 'E') {
      offset += 1;
      if (text[offset] === '+' || text[offset] === '-') offset += 1;
      if (!/^[0-9]$/.test(text[offset] ?? '')) fail();
      while (/^[0-9]$/.test(text[offset] ?? '')) offset += 1;
    }
    return Number(text.slice(start, offset));
  };

  const acceptValue = (value) => {
    const parent = frames.at(-1);
    if (parent === undefined) {
      if (hasRootValue) fail();
      rootValue = value;
      hasRootValue = true;
      return;
    }
    if (parent.kind === 'array') {
      if (parent.phase !== 'value-or-end' && parent.phase !== 'value-required') fail();
      parent.value.push(value);
    } else {
      if (parent.phase !== 'value') fail();
      Object.defineProperty(parent.value, parent.pendingKey, {
        value,
        enumerable: true,
        configurable: true,
        writable: true,
      });
      parent.pendingKey = undefined;
    }
    parent.phase = 'comma-or-end';
  };

  const parseValue = () => {
    skipWhitespace();
    const next = text[offset];
    if (next === '{') {
      offset += 1;
      const value = {};
      acceptValue(value);
      frames.push({ kind: 'object', value, keys: new Set(), phase: 'key-or-end', pendingKey: undefined });
      return;
    }
    if (next === '[') {
      offset += 1;
      const value = [];
      acceptValue(value);
      frames.push({ kind: 'array', value, phase: 'value-or-end' });
      return;
    }
    if (next === '"') {
      acceptValue(readString());
      return;
    }
    if (text.startsWith('true', offset)) {
      offset += 4;
      acceptValue(true);
      return;
    }
    if (text.startsWith('false', offset)) {
      offset += 5;
      acceptValue(false);
      return;
    }
    if (text.startsWith('null', offset)) {
      offset += 4;
      acceptValue(null);
      return;
    }
    if (next === '-' || /^[0-9]$/.test(next ?? '')) {
      acceptValue(readNumber());
      return;
    }
    fail();
  };

  parseValue();
  while (frames.length > 0) {
    const frame = frames.at(-1);
    if (frame === undefined) fail();
    skipWhitespace();
    if (frame.kind === 'object') {
      if (frame.phase === 'key-or-end' && text[offset] === '}') {
        offset += 1;
        frames.pop();
        continue;
      }
      if (frame.phase === 'key-or-end' || frame.phase === 'key-required') {
        const key = readString();
        if (frame.keys.has(key)) throw new DuplicateJsonObjectKeyError(key);
        frame.keys.add(key);
        frame.pendingKey = key;
        frame.phase = 'colon';
        continue;
      }
      if (frame.phase === 'colon') {
        if (text[offset] !== ':') fail();
        offset += 1;
        frame.phase = 'value';
        continue;
      }
      if (frame.phase === 'value') {
        parseValue();
        continue;
      }
      if (frame.phase === 'comma-or-end') {
        if (text[offset] === '}') {
          offset += 1;
          frames.pop();
          continue;
        }
        if (text[offset] !== ',') fail();
        offset += 1;
        frame.phase = 'key-required';
        continue;
      }
      fail();
    }
    if (frame.phase === 'value-or-end' && text[offset] === ']') {
      offset += 1;
      frames.pop();
      continue;
    }
    if (frame.phase === 'value-or-end' || frame.phase === 'value-required') {
      parseValue();
      continue;
    }
    if (frame.phase === 'comma-or-end') {
      if (text[offset] === ']') {
        offset += 1;
        frames.pop();
        continue;
      }
      if (text[offset] !== ',') fail();
      offset += 1;
      frame.phase = 'value-required';
      continue;
    }
    fail();
  }

  skipWhitespace();
  if (offset !== text.length || !hasRootValue) fail();
  return rootValue;
}
