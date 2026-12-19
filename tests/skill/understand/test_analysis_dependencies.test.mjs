import { afterEach, describe, expect, it } from 'vitest';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';

const plugin = resolve('understand-anything-plugin');
const roots = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function installation() {
  const base = resolve('.private/analysis-dependency-tests');
  mkdirSync(base, { recursive: true });
  const root = mkdtempSync(join(base, 'installation-'));
  roots.push(root);
  const coreDestination = join(root, 'packages/core');
  for (const path of ['packages/core/dist', 'packages/core/package.json', 'scripts/lib/analysis-runtime.mjs',
    'skills/understand/extract-structure-result.mjs', 'skills/understand/extract-structure.mjs']) {
    const destination = join(root, path);
    mkdirSync(dirname(destination), { recursive: true });
    cpSync(join(plugin, path), destination, { recursive: true });
  }
  const dependencies = JSON.parse(readFileSync(join(plugin, 'packages/core/package.json'), 'utf8')).dependencies;
  const requiredGrammars = new Set(['tree-sitter-typescript', 'tree-sitter-bash',
    '@tree-sitter-grammars/tree-sitter-hcl', 'tree-sitter-wasm']);
  for (const name of Object.keys(dependencies)) {
    if (!requiredGrammars.has(name) && /^(tree-sitter-|@tree-sitter-|@understand-anything\/)/.test(name)) continue;
    const source = realpathSync(join(plugin, 'packages/core/node_modules', name));
    const destination = join(coreDestination, 'node_modules', name);
    mkdirSync(dirname(destination), { recursive: true });
    if (name === 'tree-sitter-typescript') cpSync(source, destination, { recursive: true, dereference: true });
    else symlinkSync(source, destination, 'junction');
  }
  const grammarDirectory = realpathSync(join(coreDestination, 'node_modules/tree-sitter-typescript'));
  expect(relative(root, grammarDirectory).startsWith('..')).toBe(false);
  const project = join(root, 'project');
  mkdirSync(project);
  writeFileSync(join(project, 'main.ts'), 'export function calculate() { return 7; }\n');
  return { root, project, grammarDirectory };
}

function analyze(f) {
  const entry = pathToFileURL(join(f.root, 'scripts/lib/analysis-runtime.mjs')).href;
  const code = `import { AnalysisRuntime } from ${JSON.stringify(entry)};
    const runtime = new AnalysisRuntime(process.argv[1]);
    const file = { path: 'main.ts', language: 'typescript', fileCategory: 'code' };
    const result = await runtime.analyze(file, 'export function calculate() { return 7; }\\n');
    console.log(JSON.stringify({ result, stats: runtime.stats, revision: runtime.revision(file) }));`;
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', code, f.project], {
    encoding: 'utf8', env: { ...process.env, NODE_PATH: '' },
  });
  expect(result.status, result.stderr).toBe(0);
  return JSON.parse(result.stdout.trim().split('\n').at(-1));
}

describe('analysis parser dependencies', () => {
  it.each(['tree-sitter-tsx.wasm', 'tree-sitter-typescript.wasm'])(
    'handles an absent %s and invalidates cached results when it is restored', grammar => {
      const f = installation();
      const available = analyze(f);
      expect(available.result.analysis.functions[0].name).toBe('calculate');
      expect(analyze(f).stats.hits).toBe(1);
      rmSync(join(f.grammarDirectory, grammar));
      const missing = analyze(f);
      expect(missing.revision).not.toBe(available.revision);
      expect(missing.stats.misses).toBe(1);
      expect(missing.result.analysis.functions).toHaveLength(grammar === 'tree-sitter-tsx.wasm' ? 1 : 0);
      expect(analyze(f).stats.hits).toBe(1);
      cpSync(join(plugin, 'packages/core/node_modules/tree-sitter-typescript', grammar), join(f.grammarDirectory, grammar));
      const restored = analyze(f);
      expect(restored.revision).toBe(available.revision);
      expect(restored.stats.misses).toBe(1);
      expect(restored.result.analysis.functions[0].name).toBe('calculate');
    },
  );
});
