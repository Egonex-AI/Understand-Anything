import { beforeAll, expect, it } from 'vitest';
import { TreeSitterPlugin, builtinLanguageConfigs } from '../../../understand-anything-plugin/packages/core/dist/index.js';
import { compareFileSymbols } from '../../../understand-anything-plugin/skills/understand/validate-incremental-symbols.mjs';

let parser;
beforeAll(async () => {
  parser = new TreeSitterPlugin(builtinLanguageConfigs.filter(config => config.treeSitter));
  await parser.init();
});

it.each(['ts', 'tsx', 'js', 'jsx'])('extracts generator identities, exports, calls and evidence in %s', extension => {
  for (const prefix of ['', 'async ']) {
    for (const [source, name] of [
      [`export ${prefix}function* run() { yield helper(); }`, 'run'],
      [`export const run =\n  ${prefix}function* inner() { yield helper(); };`, 'run'],
      [`export default ${prefix}function* () { yield helper(); }`, 'default'],
    ]) {
      const filePath = `example.${extension}`;
      const result = parser.analyzeFileFull(filePath, source);
      expect(result.structure.functions.map(fn => fn.name)).toEqual([name]);
      expect(result.structure.exports.map(entry => entry.name)).toEqual([name]);
      expect(result.callGraph).toEqual([{ caller: name, callee: 'helper', lineNumber: source.split('\n').length }]);
      const strict = parser.analyzeFileStrict(filePath, source);
      expect(strict.status).toBe('succeeded');
      expect(strict.symbolEvidence.functions).toEqual([{ name, scope: { kind: 'file' }, lineRange: [1, source.split('\n').length] }]);
      const previous = { filePath, nodes: [{ id: `function:${filePath}:${name}`, type: 'function', name, filePath }], edges: [] };
      expect(compareFileSymbols(previous, { ...previous, nodes: [] }, strict, strict).missing[0].status).toBe('still-present');
    }
  }
});
