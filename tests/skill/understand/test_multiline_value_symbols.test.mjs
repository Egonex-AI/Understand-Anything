import { beforeAll, describe, expect, it } from 'vitest';
import { TreeSitterPlugin, builtinLanguageConfigs } from '../../../understand-anything-plugin/packages/core/dist/index.js';
import { compareFileSymbols } from '../../../understand-anything-plugin/skills/understand/validate-incremental-symbols.mjs';

let parser;
beforeAll(async () => {
  parser = new TreeSitterPlugin(builtinLanguageConfigs.filter(config => config.treeSitter));
  await parser.init();
});

describe('value function declaration ranges', () => {
  it.each(['ts', 'tsx', 'js', 'jsx'])('preserves multiline functions during %s incremental validation', extension => {
    for (const expression of ['(value) => value', 'function (value) { return value; }', '(a) => (b) => a + b']) {
      for (const prefix of ['const', 'export const', 'var']) {
        const filePath = `src/example.${extension}`;
        const before = parser.analyzeFileStrict(filePath, `${prefix} keep = ${expression};`);
        const after = parser.analyzeFileStrict(filePath, `${prefix} keep =\n  ${expression};`);
        expect(before.status).toBe('succeeded');
        expect(after.status).toBe('succeeded');
        expect(after.symbolEvidence.functions).toEqual([
          { name: 'keep', scope: { kind: 'file' }, lineRange: [1, 2] },
        ]);
        expect(after.symbolEvidence.coverage.gaps).toEqual([]);
        const previous = { filePath, nodes: [{ id: `function:${filePath}:keep`, type: 'function', name: 'keep', filePath }], edges: [] };
        const current = { ...previous, nodes: [] };
        expect(compareFileSymbols(previous, current, before, after).missing[0].status).toBe('still-present');
        expect(compareFileSymbols(previous, previous, before, after).missing).toEqual([]);
      }
    }
  });

  it('matches every declarator in a multiline declaration', () => {
    const result = parser.analyzeFileStrict('example.ts', 'export const first =\n  () => 1,\n  second =\n  function () { return 2; };');
    expect(result.status).toBe('succeeded');
    expect(result.symbolEvidence.functions).toEqual([
      { name: 'first', scope: { kind: 'file' }, lineRange: [1, 4] },
      { name: 'second', scope: { kind: 'file' }, lineRange: [1, 4] },
    ]);
    expect(result.symbolEvidence.coverage.gaps).toEqual([]);
  });
});
