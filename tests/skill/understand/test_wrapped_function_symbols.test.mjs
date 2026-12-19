import { beforeAll, describe, expect, it } from 'vitest';
import { TreeSitterPlugin, builtinLanguageConfigs } from '../../../understand-anything-plugin/packages/core/dist/index.js';
import { compareFileSymbols } from '../../../understand-anything-plugin/skills/understand/validate-incremental-symbols.mjs';

let parser;
beforeAll(async () => {
  parser = new TreeSitterPlugin(builtinLanguageConfigs.filter(config => config.treeSitter));
  await parser.init();
});

describe('wrapped and container functions', () => {
  it.each(['ts', 'tsx', 'js', 'jsx'])('shares function identities across extraction and incremental validation in %s', extension => {
    const filePath = `example.${extension}`;
    const source = `export const Card =
  React.memo(React.forwardRef((props, ref) => render(props, ref)), (a, b) => equal(a, b));
const columns = [{ cell: row => format(row), header() { return title(); } }, { cell: () => other() }];
const slice = createSlice({ reducers: { add(state) { update(state); }, remove: state => erase(state) } });
const client = new Client({ retry: () => retryRequest() });
const callbacks = [,, () => third()];
const handlers = { first: () => one(), second: function () { two(); } };`;
    const names = ['Card', 'Card.arguments[1]', 'columns[0].cell', 'columns[0].header', 'columns[1].cell',
      'slice.reducers.add', 'slice.reducers.remove', 'client.retry', 'callbacks[2]', 'handlers.first', 'handlers.second'];
    const full = parser.analyzeFileFull(filePath, source);
    expect(full.structure.functions.map(fn => fn.name)).toEqual(names);
    expect(full.structure.functions.find(fn => fn.name === 'columns[0].cell').params).toEqual(['row']);
    expect(full.callGraph.map(call => [call.caller, call.callee])).toEqual([
      ['<file>', 'React.memo'], ['<file>', 'React.forwardRef'],
      ['Card', 'render'], ['Card.arguments[1]', 'equal'], ['columns[0].cell', 'format'], ['columns[0].header', 'title'],
      ['columns[1].cell', 'other'], ['<file>', 'createSlice'], ['slice.reducers.add', 'update'], ['slice.reducers.remove', 'erase'],
      ['client.retry', 'retryRequest'], ['callbacks[2]', 'third'], ['handlers.first', 'one'], ['handlers.second', 'two'],
    ]);
    const strict = parser.analyzeFileStrict(filePath, source);
    expect(strict.status).toBe('succeeded');
    expect(strict.symbolEvidence.functions.map(fn => fn.name)).toEqual(names);
    expect(strict.symbolEvidence.functions.every(fn => fn.scope.kind === 'file')).toBe(true);
    const previous = { filePath, nodes: names.map(name => ({ id: `function:${filePath}:${name}`, type: 'function', name, filePath })), edges: [] };
    expect(compareFileSymbols(previous, { ...previous, nodes: [] }, strict, strict).missing.map(item => item.status))
      .toEqual(names.map(() => 'still-present'));
  });

  it('finds callbacks after large configuration literals and deep wrapper chains', () => {
    const fields = Array.from({ length: 2200 }, (_, i) => `field${i}: ${i}`).join(',');
    const wrapped = 'memo('.repeat(12) + '() => render()' + ')'.repeat(12);
    const result = parser.analyzeFileFull('example.ts', `const config = { ${fields}, callback: () => tail() }; const Card = ${wrapped};`);
    expect(result.structure.functions.map(fn => fn.name)).toEqual(['config.callback', 'Card']);
    expect(result.callGraph.map(call => [call.caller, call.callee])).toEqual([
      ['config.callback', 'tail'], ...Array.from({ length: 12 }, () => ['<file>', 'memo']), ['Card', 'render'],
    ]);
  });

  it('keeps object values and function bodies outside the callable inventory', () => {
    const result = parser.analyzeFile('example.ts', `const settings = { value: 1 }; const Factory = memo(() => { const hidden = () => 1; return hidden; }); const instance = new (class { method() {} })();`);
    expect(result.functions.map(fn => fn.name)).toEqual(['Factory']);
  });
});
