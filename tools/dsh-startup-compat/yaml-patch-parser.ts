/**
 * Zero-dependency, bounded YAML parser for DSH `cordis.patch.yml` files.
 *
 * Scope: supports the exact subset of YAML used by `packages/bundle/{base,web-app}/cordis.patch.yml`:
 * - Top-level sequence (`- ...`) of patch items (`insert:` or `id:` override maps)
 * - Nested sequences and mappings via indentation
 * - Quoted strings (`'...'`, `"..."`), booleans, numbers, `null`, inline flow arrays (`[a, b]`)
 * - Block scalars (`|`, `>-`)
 * - Custom `!!js` scalar tag preserved strictly as `{ __jsExpr: string }` (NEVER evaluated via eval/Function)
 *
 * Rejects unsupported constructs loudly rather than silently misparsing.
 */

import type { CordisEntryRow, CordisPatchOp, JsExprNode } from './types.js';

interface Line {
  readonly lineNo: number;
  readonly indent: number;
  readonly text: string;
  readonly raw: string;
}

function preprocessLines(yamlText: string): Line[] {
  const rawLines = yamlText.replace(/\r\n/g, '\n').split('\n');
  const out: Line[] = [];
  for (let i = 0; i < rawLines.length; i += 1) {
    const raw = rawLines[i]!;
    const trimmed = raw.trim();
    if (trimmed.length === 0 || trimmed.startsWith('#')) {
      continue;
    }
    let indent = 0;
    while (indent < raw.length && raw[indent] === ' ') {
      indent += 1;
    }
    if (raw[indent] === '\t') {
      throw new Error(`YAML line ${i + 1}: tabs are not permitted for indentation`);
    }
    out.push({ lineNo: i + 1, indent, text: raw.slice(indent), raw });
  }
  return out;
}

function stripInlineComment(text: string): string {
  let inSingle = false;
  let inDouble = false;
  let escaped = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!;
    if (escaped) {
      escaped = false;
      continue;
    }
    if (inDouble && ch === '\\') {
      escaped = true;
      continue;
    }
    if (!inDouble && ch === "'") {
      inSingle = !inSingle;
      continue;
    }
    if (!inSingle && ch === '"') {
      inDouble = !inDouble;
      continue;
    }
    if (!inSingle && !inDouble && ch === '#' && (i === 0 || text[i - 1] === ' ')) {
      return text.slice(0, i).trimEnd();
    }
  }
  return text.trimEnd();
}

function unquoteString(raw: string): string {
  if (raw.startsWith("'") && raw.endsWith("'") && raw.length >= 2) {
    return raw.slice(1, -1).replace(/''/g, "'");
  }
  if (raw.startsWith('"') && raw.endsWith('"') && raw.length >= 2) {
    return JSON.parse(raw) as string;
  }
  return raw;
}

function parseScalar(rawValue: string): unknown {
  const cleaned = stripInlineComment(rawValue).trim();
  if (cleaned === '') return null;

  if (cleaned.startsWith('!!js ')) {
    const exprRaw = cleaned.slice('!!js '.length).trim();
    const node: JsExprNode = { __jsExpr: unquoteString(exprRaw) };
    return node;
  }
  if (cleaned === '!!js') {
    throw new Error('YAML !!js tag must be followed by an expression scalar');
  }

  if (cleaned === 'true') return true;
  if (cleaned === 'false') return false;
  if (cleaned === 'null' || cleaned === '~') return null;

  if (
    (cleaned.startsWith("'") && cleaned.endsWith("'") && cleaned.length >= 2) ||
    (cleaned.startsWith('"') && cleaned.endsWith('"') && cleaned.length >= 2)
  ) {
    return unquoteString(cleaned);
  }

  if (cleaned.startsWith('[') && cleaned.endsWith(']')) {
    const inner = cleaned.slice(1, -1).trim();
    if (inner === '') return [];
    const parts: string[] = [];
    let current = '';
    let inSingle = false;
    let inDouble = false;
    for (let i = 0; i < inner.length; i += 1) {
      const ch = inner[i]!;
      if (!inDouble && ch === "'") inSingle = !inSingle;
      else if (!inSingle && ch === '"') inDouble = !inDouble;
      if (!inSingle && !inDouble && ch === ',') {
        parts.push(current.trim());
        current = '';
      } else {
        current += ch;
      }
    }
    if (current.trim().length > 0) parts.push(current.trim());
    return parts.map((p) => parseScalar(p));
  }

  if (/^-?\d+(?:\.\d+)?$/.test(cleaned)) {
    return Number(cleaned);
  }

  return cleaned;
}

function splitKeyValue(text: string): { key: string; valuePart: string } | null {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!;
    if (!inDouble && ch === "'") inSingle = !inSingle;
    else if (!inSingle && ch === '"') inDouble = !inDouble;
    if (!inSingle && !inDouble && ch === ':') {
      const next = text[i + 1];
      if (next === undefined || next === ' ') {
        const key = unquoteString(text.slice(0, i).trim());
        const valuePart = text.slice(i + 1).trim();
        return { key, valuePart };
      }
    }
  }
  return null;
}

class Parser {
  private readonly rawLines: string[];
  private readonly lines: Line[];
  private index = 0;

  constructor(yamlText: string) {
    this.rawLines = yamlText.replace(/\r\n/g, '\n').split('\n');
    this.lines = preprocessLines(yamlText);
  }

  parseDocument(): unknown {
    if (this.lines.length === 0) return [];
    const first = this.lines[0]!;
    return this.parseNode(first.indent);
  }

  private peek(): Line | undefined {
    return this.lines[this.index];
  }

  private parseBlockScalar(headerLine: Line, style: '|' | '>-'): string {
    const startRawIndex = headerLine.lineNo; // 1-based lineNo -> next line is rawLines[lineNo]
    let blockIndent: number | null = null;
    const collected: string[] = [];
    let rawIdx = startRawIndex;

    while (rawIdx < this.rawLines.length) {
      const raw = this.rawLines[rawIdx]!;
      const trimmed = raw.trim();
      if (trimmed.length === 0) {
        collected.push('');
        rawIdx += 1;
        continue;
      }
      let ind = 0;
      while (ind < raw.length && raw[ind] === ' ') ind += 1;
      if (ind <= headerLine.indent) {
        break;
      }
      if (blockIndent === null) {
        blockIndent = ind;
      }
      collected.push(raw.slice(Math.min(ind, blockIndent)));
      rawIdx += 1;
    }

    // Advance preprocessed index past any lines consumed inside the block scalar.
    while (this.index < this.lines.length && this.lines[this.index]!.lineNo <= rawIdx) {
      this.index += 1;
    }

    // Trim trailing blank lines.
    while (collected.length > 0 && collected[collected.length - 1] === '') {
      collected.pop();
    }

    if (style === '|') {
      return collected.join('\n') + (collected.length > 0 ? '\n' : '');
    }
    // Folded strip (`>-`): join adjacent non-empty lines with a space.
    return collected
      .map((line) => line.trim())
      .filter((line) => line.length > 0)
      .join(' ');
  }

  private parseNode(minIndent: number): unknown {
    const current = this.peek();
    if (!current || current.indent < minIndent) return null;
    if (current.text === '-' || current.text.startsWith('- ')) {
      return this.parseSequence(current.indent);
    }
    if (splitKeyValue(current.text) !== null) {
      return this.parseMapping(current.indent);
    }
    this.index += 1;
    return parseScalar(current.text);
  }

  private parseSequence(seqIndent: number): unknown[] {
    const result: unknown[] = [];
    while (true) {
      const line = this.peek();
      if (!line || line.indent !== seqIndent) break;
      if (!(line.text === '-' || line.text.startsWith('- '))) break;

      const afterDash = line.text.length > 1 ? line.text.slice(2) : '';
      const itemIndent = seqIndent + 2;
      this.index += 1;

      if (afterDash.trim().length === 0) {
        const next = this.peek();
        if (next && next.indent > seqIndent) {
          result.push(this.parseNode(next.indent));
        } else {
          result.push(null);
        }
        continue;
      }

      const kv = splitKeyValue(afterDash);
      if (kv !== null) {
        const obj: Record<string, unknown> = {};
        obj[kv.key] = this.parseKeyValueBody(line, itemIndent, kv.valuePart);
        this.fillMappingEntries(obj, itemIndent);
        result.push(obj);
        continue;
      }

      result.push(parseScalar(afterDash));
    }
    return result;
  }

  private parseMapping(mapIndent: number): Record<string, unknown> {
    const obj: Record<string, unknown> = {};
    this.fillMappingEntries(obj, mapIndent);
    return obj;
  }

  private fillMappingEntries(obj: Record<string, unknown>, mapIndent: number): void {
    while (true) {
      const line = this.peek();
      if (!line || line.indent !== mapIndent) break;
      if (line.text === '-' || line.text.startsWith('- ')) break;

      const kv = splitKeyValue(line.text);
      if (kv === null) {
        throw new Error(`YAML line ${line.lineNo}: expected mapping entry, got ${JSON.stringify(line.text)}`);
      }
      this.index += 1;
      obj[kv.key] = this.parseKeyValueBody(line, mapIndent, kv.valuePart);
    }
  }

  private parseKeyValueBody(headerLine: Line, ownerIndent: number, valuePart: string): unknown {
    const cleaned = stripInlineComment(valuePart).trim();
    if (cleaned === '|' || cleaned === '>-') {
      return this.parseBlockScalar(headerLine, cleaned);
    }
    if (cleaned.length > 0) {
      return parseScalar(cleaned);
    }
    const next = this.peek();
    if (!next || next.indent <= ownerIndent) {
      return null;
    }
    return this.parseNode(next.indent);
  }
}

/**
 * Parse a `cordis.patch.yml` document into typed patch operations without
 * evaluating any `!!js` expressions.
 */
export function parseCordisPatchYaml(yamlText: string): CordisPatchOp[] {
  const doc = new Parser(yamlText).parseDocument();
  if (!Array.isArray(doc)) {
    throw new Error('cordis.patch.yml root document must be a YAML sequence');
  }
  const ops: CordisPatchOp[] = [];
  for (let i = 0; i < doc.length; i += 1) {
    const raw = doc[i];
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
      throw new Error(`cordis.patch.yml item #${i} must be an object`);
    }
    const op = raw as Record<string, unknown>;
    if ('insert' in op) {
      if (!Array.isArray(op['insert'])) {
        throw new Error(`cordis.patch.yml item #${i} "insert" must be an array`);
      }
      const rows: CordisEntryRow[] = op['insert'].map((entry, rowIdx) => {
        if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
          throw new Error(`cordis.patch.yml item #${i} insert[${rowIdx}] must be an object`);
        }
        const row = entry as Record<string, unknown>;
        if (typeof row['id'] !== 'string' || typeof row['name'] !== 'string') {
          throw new Error(`cordis.patch.yml item #${i} insert[${rowIdx}] requires string id and name`);
        }
        return {
          id: row['id'],
          name: row['name'],
          ...(Object.hasOwn(row, 'disabled') ? { disabled: row['disabled'] as CordisEntryRow['disabled'] } : {}),
          ...(Object.hasOwn(row, 'inject') ? { inject: row['inject'] as CordisEntryRow['inject'] } : {}),
          ...(Object.hasOwn(row, 'group') ? { group: row['group'] as CordisEntryRow['group'] } : {}),
          ...(Object.hasOwn(row, 'config') ? { config: row['config'] } : {}),
        };
      });
      ops.push({
        ...(typeof op['id'] === 'string' ? { id: op['id'] } : {}),
        insert: rows,
      });
    } else {
      if (typeof op['id'] !== 'string') {
        throw new Error(`cordis.patch.yml non-insert item #${i} requires string id`);
      }
      ops.push({
        id: op['id'],
        ...(typeof op['name'] === 'string' ? { name: op['name'] } : {}),
        ...(Object.hasOwn(op, 'disabled') ? { disabled: op['disabled'] as CordisPatchOp['disabled'] } : {}),
        ...(Object.hasOwn(op, 'inject') ? { inject: op['inject'] as CordisPatchOp['inject'] } : {}),
        ...(Object.hasOwn(op, 'group') ? { group: op['group'] as CordisPatchOp['group'] } : {}),
        ...(Object.hasOwn(op, 'config') ? { config: op['config'] } : {}),
      });
    }
  }
  return ops;
}
