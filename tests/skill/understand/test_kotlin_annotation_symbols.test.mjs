import { beforeAll, expect, it } from 'vitest';
import { TreeSitterPlugin, builtinLanguageConfigs } from '../../../understand-anything-plugin/packages/core/dist/index.js';
import { compareFileSymbols } from '../../../understand-anything-plugin/skills/understand/validate-incremental-symbols.mjs';

let parser;
beforeAll(async () => {
  parser = new TreeSitterPlugin(builtinLanguageConfigs.filter(config => config.id === 'kotlin'));
  await parser.init();
});

it.each(['\n', '\r\n'])('preserves annotated Kotlin source ranges with %j newlines', newline => {
  const source = ['// 中文 😀', '@Preview(name = "中文 😀")', '@Composable', 'private fun PreviewCard() {',
    '    RenderCard()', '}', '', 'fun next() {}'].join(newline);
  const filePath = 'Preview.kt';
  const full = parser.analyzeFileFull(filePath, source);
  expect(full.structure.functions.map(fn => [fn.name, fn.lineRange])).toEqual([['PreviewCard', [2, 6]], ['next', [8, 8]]]);
  expect(full.callGraph).toContainEqual({ caller: 'PreviewCard', callee: 'RenderCard', lineNumber: 5 });
  const strict = parser.analyzeFileStrict(filePath, source);
  expect(strict.status).toBe('succeeded');
  expect(strict.symbolEvidence.functions).toContainEqual({ name: 'PreviewCard', scope: { kind: 'file' }, lineRange: [2, 6] });
  const previous = { filePath, nodes: [{ id: 'function:Preview.kt:PreviewCard', type: 'function', name: 'PreviewCard', filePath }], edges: [] };
  expect(compareFileSymbols(previous, { ...previous, nodes: [] }, strict, strict).missing[0].status).toBe('still-present');
  expect(parser.analyzeFileStrict(filePath, source + '\nfun broken( {').status).toBe('failed');
});
