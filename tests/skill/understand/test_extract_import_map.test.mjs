import { describe, it, expect, afterEach } from 'vitest';

import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

// This synchronous subprocess suite can exceed 60 seconds on Windows. Yield
// between cases so Vitest can service onTaskUpdate replies while tests run.
afterEach(async () => {
  await new Promise(resolve => setImmediate(resolve));
});

const __dirname = dirname(fileURLToPath(import.meta.url));
const SCRIPT = resolve(__dirname, '../../../understand-anything-plugin/skills/understand/extract-import-map.mjs');

/**
 * Helper: write a source tree from a `files` object: { 'a/b.ts': '...', ... }.
 * Creates parent dirs as needed. Returns the temp project root.
 */
function setupTree(files) {
  const root = mkdtempSync(join(tmpdir(), 'ua-eim-test-'));
  for (const [relPath, contents] of Object.entries(files)) {
    const abs = join(root, relPath);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, contents, 'utf-8');
  }
  return root;
}

/**
 * Run the extract-import-map.mjs script. Returns
 * { status, stdout, stderr, output } where `output` is the parsed JSON
 * written by the script (or null on failure to read).
 *
 * `extraNodeArgs` is prepended to the node argv before the script path, so
 * tests can pass `--import` loader hooks to force specific failure modes.
 */
function runScript(projectRoot, input, extraNodeArgs = [], env = process.env) {
  const inputPath = join(projectRoot, 'ua-eim-input.json');
  const outputPath = join(projectRoot, 'ua-eim-output.json');
  writeFileSync(inputPath, JSON.stringify(input), 'utf-8');
  const result = spawnSync(
    'node',
    [...extraNodeArgs, SCRIPT, inputPath, outputPath],
    { encoding: 'utf-8', env },
  );
  let output = null;
  try {
    output = JSON.parse(readFileSync(outputPath, 'utf-8'));
  } catch {
    /* output missing on hard failure */
  }
  return {
    status: result.status,
    stdout: result.stdout,
    stderr: result.stderr,
    output,
    outputText: output ? readFileSync(outputPath, 'utf-8') : null,
  };
}

describe('extract-import-map.mjs — TypeScript / JavaScript resolver', () => {
  it.each(['export { value } from', 'export * from', 'export * as api from', 'import { value } from'])('decodes escaped module paths in %s', statement => {
    const source = {
      'client.ts': `${statement} './\\u0068\\u{0065}lper.js';`,
      'helper.js': 'export const value = 42;',
    };
    projectRoot = setupTree(source);
    const result = runScript(projectRoot, { projectRoot, files: Object.keys(source).map(path => ({ path, language: 'typescript', fileCategory: 'code' })) });
    expect(result.status, result.stderr).toBe(0);
    expect(result.output.failures).toEqual([]);
    expect(result.output.importMap['client.ts']).toEqual(['helper.js']);
  });

  it.each(['import', 'require'])('decodes Unicode code point escapes in literal %s calls', callee => {
    const source = {
      'client.ts': `${callee}('./\\u{0068}elper.cjs');`,
      'helper.cjs': 'module.exports = 42;',
    };
    projectRoot = setupTree(source);
    const result = runScript(projectRoot, { projectRoot, files: Object.keys(source).map(path => ({ path, language: 'typescript', fileCategory: 'code' })) });
    expect(result.status, result.stderr).toBe(0);
    expect(result.output.failures).toEqual([]);
    expect(result.output.importMap['client.ts']).toEqual(['helper.cjs']);
  });

  it.each(['import helper', 'export import helper'])('resolves %s = require()', declaration => {
    const source = {
      'client.cts': `${declaration} = require('./\\u0068elper.cjs');`,
      'helper.cjs': 'module.exports = 42;',
    };
    projectRoot = setupTree(source);
    const result = runScript(projectRoot, { projectRoot, files: Object.keys(source).map(path => ({ path, language: 'typescript', fileCategory: 'code' })) });
    expect(result.status, result.stderr).toBe(0);
    expect(result.output.failures).toEqual([]);
    expect(result.output.importMap['client.cts']).toEqual(['helper.cjs']);
  });

  it.each([false, true])('selects tsconfig before parsing a superseded jsconfig (reverse=%s)', (reverse) => {
    const source = {
      'tsconfig.json': JSON.stringify({ compilerOptions: { paths: { '@/*': ['./src/*'] } } }),
      'jsconfig.json': '{ invalid',
      'src/index.js': "import '@/helper';",
      'src/helper.js': 'export const helper = 1;',
    };
    projectRoot = setupTree(source);
    const files = Object.keys(source).map(path => ({ path, language: path.endsWith('.json') ? 'json' : 'javascript', fileCategory: path.endsWith('.json') ? 'config' : 'code' }));
    const result = runScript(projectRoot, { projectRoot, files: reverse ? files.reverse() : files });
    expect(result.status, result.stderr).toBe(0);
    expect(result.output.importMap['src/index.js']).toEqual(['src/helper.js']);
  });

  let projectRoot;

  afterEach(() => {
    if (projectRoot) {
      rmSync(projectRoot, { recursive: true, force: true });
      projectRoot = null;
    }
  });

  it('resolves PHP includes in nested expressions without treating dynamic paths as imports', () => {
    const sources = {
      'public/index.php': `<?php\nrequire_once (__DIR__ . '/../bootstrap.php');\nfunction load() { if (true) { $loaded = include __DIR__ . '/lib/util.php'; } }\ninclude $path;\ninclude "lib/$path.php";\ninclude __DIR__ . '/index.php';`,
      'bootstrap.php': '<?php function boot() {}',
      'public/lib/util.php': '<?php function util() {}',
      'public/lib/$path.php': '<?php function wrong() {}',
    };
    projectRoot = setupTree(sources);
    const result = runScript(projectRoot, { projectRoot, files: Object.keys(sources).map(path => ({ path, language: 'php', fileCategory: 'code' })) });
    expect(result.status, result.stderr).toBe(0);
    expect(result.output.importMap['public/index.php']).toEqual(['bootstrap.php', 'public/lib/util.php']);
  });

  it('resolves Vue script blocks and external scripts through the registered language', () => {
    const sources = {
      'src/App.vue': `<template><div>hello</div></template>\n<!-- <script>import './fake';</script> -->\n<script lang="ts">\nimport './normal';\n</script>\n<script setup lang="ts">\nimport Child from './Child.vue';\nimport './setup';\n</script>`,
      'src/Child.vue': '<script src="./external.ts"></script><template><div/></template>',
      'src/external.ts': 'export {};',
      'src/normal.ts': 'export {};',
      'src/setup.ts': 'export {};',
      'src/fake.ts': 'export {};',
    };
    projectRoot = setupTree(sources);
    const result = runScript(projectRoot, {
      projectRoot,
      files: Object.keys(sources).map(path => ({ path, language: path.endsWith('.vue') ? 'vue' : 'typescript', fileCategory: 'code' })),
    });
    expect(result.status, result.stderr).toBe(0);
    expect(result.output.importMap['src/App.vue']).toEqual(['src/Child.vue', 'src/normal.ts', 'src/setup.ts']);
    expect(result.output.importMap['src/Child.vue']).toEqual(['src/external.ts']);
  });

  it.each(['export const value = 1', 'export const value = 1 // module scope'])('resolves independent same-line Vue script imports after %s', moduleSource => {
    const sources = {
      'src/Compact.vue': `<script>${moduleSource}</script><script setup>import { helper } from './helper'; helper();</script><template><div/></template>`,
      'src/helper.ts': 'export function helper() {}',
    };
    projectRoot = setupTree(sources);
    const result = runScript(projectRoot, {
      projectRoot,
      files: Object.keys(sources).map(path => ({ path, language: path.endsWith('.vue') ? 'vue' : 'typescript', fileCategory: 'code' })),
    });
    expect(result.status, result.stderr).toBe(0);
    expect(result.output.failures).toEqual([]);
    expect(result.output.importMap['src/Compact.vue']).toEqual(['src/helper.ts']);
  });

  it('resolves typescript relative imports with extension probes', () => {
    projectRoot = setupTree({
      'src/index.ts': `import { foo } from './utils';\nimport cfg from './config';\nfoo(cfg);\n`,
      'src/utils.ts': `export function foo(x: unknown) { return x; }\n`,
      'src/config.ts': `export default { debug: true };\n`,
      'README.md': '# project\n',
    });

    const result = runScript(projectRoot, {
      projectRoot,
      files: [
        { path: 'src/index.ts', language: 'typescript', fileCategory: 'code' },
        { path: 'src/utils.ts', language: 'typescript', fileCategory: 'code' },
        { path: 'src/config.ts', language: 'typescript', fileCategory: 'code' },
        { path: 'README.md', language: 'markdown', fileCategory: 'docs' },
      ],
    });

    expect(result.status).toBe(0);
    expect(result.output.scriptCompleted).toBe(true);
    expect(result.output.importMap['src/index.ts']).toEqual([
      'src/config.ts',
      'src/utils.ts',
    ]);
    expect(result.output.importMap['src/utils.ts']).toEqual([]);
    // Non-code file gets empty array
    expect(result.output.importMap['README.md']).toEqual([]);

    expect(result.output.stats.filesScanned).toBe(4);
    expect(result.output.stats.filesWithImports).toBe(1);
    expect(result.output.stats.totalEdges).toBe(2);
    expect(result.output.stats.csharp).toBeUndefined();
  });

  it('uses the full inventory for resolution while emitting only analysisPaths', () => {
    projectRoot = setupTree({
      'src/changed.ts': `import { stable } from './stable';\nexport const changed = stable;\n`,
      'src/stable.ts': `export const stable = 1;\n`,
      'src/untouched.ts': `import './stable';\n`,
    });

    const result = runScript(projectRoot, {
      projectRoot,
      files: [
        { path: 'src/changed.ts', language: 'typescript', fileCategory: 'code' },
        { path: 'src/stable.ts', language: 'typescript', fileCategory: 'code' },
        { path: 'src/untouched.ts', language: 'typescript', fileCategory: 'code' },
      ],
      analysisPaths: [process.platform === 'win32' ? 'src\\changed.ts' : 'src/changed.ts'],
    });

    expect(result.status, result.stderr).toBe(0);
    expect(result.output.importMap).toEqual({
      'src/changed.ts': ['src/stable.ts'],
    });
    expect(result.output.stats).toEqual({
      filesScanned: 1,
      filesWithImports: 1,
      totalEdges: 1,
    });
  });

  it('rejects analysisPaths that are absent from the current inventory', () => {
    projectRoot = setupTree({
      'src/index.ts': 'export const value = 1;\n',
    });

    const result = runScript(projectRoot, {
      projectRoot,
      files: [
        { path: 'src/index.ts', language: 'typescript', fileCategory: 'code' },
      ],
      analysisPaths: ['src/missing.ts'],
    });

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('analysisPaths entry is not present in files');
  });

  it('supports an empty analysisPaths list without emitting full-scan entries', () => {
    projectRoot = setupTree({
      'src/index.ts': 'export const value = 1;\n',
    });

    const result = runScript(projectRoot, {
      projectRoot,
      files: [
        { path: 'src/index.ts', language: 'typescript', fileCategory: 'code' },
      ],
      analysisPaths: [],
    });

    expect(result.status, result.stderr).toBe(0);
    expect(result.output.importMap).toEqual({});
    expect(result.output.stats.filesScanned).toBe(0);
  });

  it.skipIf(process.platform === 'win32')(
    'preserves literal backslashes in POSIX filenames',
    () => {
      projectRoot = setupTree({
        'src/foo\\bar.js': 'module.exports = 1;\n',
      });

      const result = runScript(projectRoot, {
        projectRoot,
        files: [
          { path: 'src/foo\\bar.js', language: 'javascript', fileCategory: 'code' },
        ],
        analysisPaths: ['src/foo\\bar.js'],
      });

      expect(result.status, result.stderr).toBe(0);
      expect(result.output.importMap).toEqual({ 'src/foo\\bar.js': [] });
    },
  );

  it.skipIf(process.platform === 'win32')(
    'accepts Windows-looking paths as project-relative POSIX filenames',
    () => {
      projectRoot = setupTree({
        'C:/drive-slash.js': 'module.exports = 1;\n',
        'C:\\drive-backslash.js': 'module.exports = 2;\n',
        '\\root-backslash.js': 'module.exports = 3;\n',
      });

      const paths = [
        'C:/drive-slash.js',
        'C:\\drive-backslash.js',
        '\\root-backslash.js',
      ];
      const result = runScript(projectRoot, {
        projectRoot,
        files: paths.map(path => ({
          path,
          language: 'javascript',
          fileCategory: 'code',
        })),
        analysisPaths: paths,
      });

      expect(result.status, result.stderr).toBe(0);
      expect(result.output.importMap).toEqual(Object.fromEntries(
        paths.map(path => [path, []]),
      ));
    },
  );

  it('rejects host-absolute analysis paths', () => {
    projectRoot = setupTree({
      'src/index.ts': 'export const value = 1;\n',
    });
    const absolutePath = process.platform === 'win32'
      ? 'C:\\outside\\index.ts'
      : '/outside/index.ts';

    const result = runScript(projectRoot, {
      projectRoot,
      files: [
        { path: 'src/index.ts', language: 'typescript', fileCategory: 'code' },
      ],
      analysisPaths: [absolutePath],
    });

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('analysisPaths entry must be project-relative');
  });

  it('orders Unicode import targets by locale-independent UTF-16 code units', () => {
    projectRoot = setupTree({
      'src/index.ts': `import './ä';\nimport './Z';\nimport './a';\n`,
      'src/ä.ts': 'export const umlaut = true;\n',
      'src/Z.ts': 'export const upper = true;\n',
      'src/a.ts': 'export const lower = true;\n',
    });
    const input = {
      projectRoot,
      files: [
        { path: 'src/ä.ts', language: 'typescript', fileCategory: 'code' },
        { path: 'src/index.ts', language: 'typescript', fileCategory: 'code' },
        { path: 'src/a.ts', language: 'typescript', fileCategory: 'code' },
        { path: 'src/Z.ts', language: 'typescript', fileCategory: 'code' },
      ],
    };

    const cLocale = runScript(projectRoot, input, [], {
      ...process.env,
      LANG: 'C',
      LC_ALL: 'C',
    });
    const swedishLocale = runScript(projectRoot, input, [], {
      ...process.env,
      LANG: 'sv_SE.UTF-8',
      LC_ALL: 'sv_SE.UTF-8',
    });

    expect(cLocale.status, cLocale.stderr).toBe(0);
    expect(swedishLocale.status, swedishLocale.stderr).toBe(0);
    expect(cLocale.output.importMap['src/index.ts']).toEqual([
      'src/Z.ts',
      'src/a.ts',
      'src/ä.ts',
    ]);
    expect(swedishLocale.outputText).toBe(cLocale.outputText);
  });

  it('resolves tsconfig paths aliases', () => {
    projectRoot = setupTree({
      'tsconfig.json': JSON.stringify({
        compilerOptions: {
          baseUrl: '.',
          paths: {
            '@/*': ['src/*'],
            '~lib/*': ['src/lib/*'],
          },
        },
      }),
      'src/index.ts': `import { greet } from '@/utils/greet';\nimport { add } from '~lib/math';\n`,
      'src/utils/greet.ts': `export function greet(name: string) { return 'hi ' + name; }\n`,
      'src/lib/math.ts': `export const add = (a: number, b: number) => a + b;\n`,
    });

    const result = runScript(projectRoot, {
      projectRoot,
      files: [
        { path: 'tsconfig.json', language: 'json', fileCategory: 'config' },
        { path: 'src/index.ts', language: 'typescript', fileCategory: 'code' },
        { path: 'src/utils/greet.ts', language: 'typescript', fileCategory: 'code' },
        { path: 'src/lib/math.ts', language: 'typescript', fileCategory: 'code' },
      ],
    });

    expect(result.status).toBe(0);
    expect(result.output.importMap['src/index.ts']).toEqual([
      'src/lib/math.ts',
      'src/utils/greet.ts',
    ]);
  });

  it('resolves /index.ts barrel imports', () => {
    projectRoot = setupTree({
      'src/index.ts': `import { thing } from './stuff';\n`,
      'src/stuff/index.ts': `export const thing = 1;\n`,
    });

    const result = runScript(projectRoot, {
      projectRoot,
      files: [
        { path: 'src/index.ts', language: 'typescript', fileCategory: 'code' },
        { path: 'src/stuff/index.ts', language: 'typescript', fileCategory: 'code' },
      ],
    });

    expect(result.status).toBe(0);
    expect(result.output.importMap['src/index.ts']).toEqual(['src/stuff/index.ts']);
  });

  it('drops external package imports', () => {
    projectRoot = setupTree({
      'src/index.ts': `import express from 'express';\nimport { z } from 'zod';\nimport { foo } from './local';\n`,
      'src/local.ts': `export const foo = 1;\n`,
    });

    const result = runScript(projectRoot, {
      projectRoot,
      files: [
        { path: 'src/index.ts', language: 'typescript', fileCategory: 'code' },
        { path: 'src/local.ts', language: 'typescript', fileCategory: 'code' },
      ],
    });

    expect(result.status).toBe(0);
    // Only the local import survives; express/zod are external.
    expect(result.output.importMap['src/index.ts']).toEqual(['src/local.ts']);
  });

  it('resolves javascript require() calls', () => {
    projectRoot = setupTree({
      'src/index.js': `const cfg = require('./config');\nconst utils = require('../shared/utils');\n`,
      'src/config.js': `module.exports = { x: 1 };\n`,
      'shared/utils.js': `module.exports = { y: 2 };\n`,
    });

    const result = runScript(projectRoot, {
      projectRoot,
      files: [
        { path: 'src/index.js', language: 'javascript', fileCategory: 'code' },
        { path: 'src/config.js', language: 'javascript', fileCategory: 'code' },
        { path: 'shared/utils.js', language: 'javascript', fileCategory: 'code' },
      ],
    });

    expect(result.status).toBe(0);
    expect(result.output.importMap['src/index.js']).toEqual([
      'shared/utils.js',
      'src/config.js',
    ]);
  });

  it.each(['js', 'ts', 'cjs', 'mjs', 'cts', 'mts'])('resolves executable literals without scanning string contents in %s', extension => {
    const importer = `src/main.${extension}`;
    const sources = {
      [importer]: String.raw`const url = "https://example.com"; require('./real');
const marker = "/*"; require(/* module */ './other');
const docs = "require('./fake')";
const pattern = /require\('.\/fake'\)/;
const template = "import('./fake')";
loader.require('./fake');
loader.import('./fake');
import(/* chunk */ './l\u0061zy', { with: { type: 'json' } });
require(name);
import('./' + name);`,
      'src/real.ts': 'export {};',
      'src/other.ts': 'export {};',
      'src/lazy.ts': 'export {};',
      'src/fake.ts': 'export {};',
    };
    projectRoot = setupTree(sources);
    const result = runScript(projectRoot, {
      projectRoot,
      files: Object.keys(sources).map(path => ({ path, language: /\.(?:c|m)?js$/.test(path) ? 'javascript' : 'typescript', fileCategory: 'code' })),
    });
    expect(result.status, result.stderr).toBe(0);
    expect(result.output.importMap[importer]).toEqual(['src/lazy.ts', 'src/other.ts', 'src/real.ts']);
  });

  it('resolves dynamic import() calls in value and type positions', () => {
    projectRoot = setupTree({
      'src/main.ts': [
        "import { local } from './local';",
        "export const load = () => import('./lazy');",
        "export type Shape = import('./types').Shape;",
        "export let q: typeof import('./query');",
        'export const all = [local];',
        "// import('./commented') is not a dependency",
      ].join('\n'),
      'src/local.ts': 'export const local = 1;',
      'src/lazy.ts': 'export default 1;',
      'src/types.ts': 'export type Shape = {};',
      'src/query.ts': 'export type Query = {};',
    });

    const result = runScript(projectRoot, {
      projectRoot,
      files: [
        'src/main.ts',
        'src/local.ts',
        'src/lazy.ts',
        'src/types.ts',
        'src/query.ts',
      ].map(path => ({
        path,
        language: 'typescript',
        fileCategory: 'code',
      })),
    });

    expect(result.status).toBe(0);
    expect(result.output.importMap['src/main.ts']).toEqual([
      'src/lazy.ts',
      'src/local.ts',
      'src/query.ts',
      'src/types.ts',
    ]);
  });

  it('ignores import() text inside strings and template literals', () => {
    projectRoot = setupTree({
      'src/main.ts': [
        'export const example = "import(\'./lazy\')";',
        'export const template = `import(\'./lazy\')`;',
        'export const docs = "call import(\'./lazy\') to load it";',
      ].join('\n'),
      // A dynamic import inside `${...}` is code again and remains an edge.
      'src/interp.ts': 'export const load = () => `${import(\'./lazy\')}`;',
      'src/lazy.ts': 'export default 1;',
    });

    const result = runScript(projectRoot, {
      projectRoot,
      files: ['src/main.ts', 'src/interp.ts', 'src/lazy.ts'].map(path => ({
        path,
        language: 'typescript',
        fileCategory: 'code',
      })),
    });

    expect(result.status).toBe(0);
    expect(result.output.importMap['src/main.ts']).toEqual([]);
    expect(result.output.importMap['src/interp.ts']).toEqual(['src/lazy.ts']);
  });

  it('resolves per-package tsconfig paths in a monorepo without cross-package leakage', () => {
    // Two pnpm-workspace packages, each carrying its own tsconfig with its
    // own `paths`. The resolver MUST dispatch per-importer to the nearest
    // tsconfig — and aliases from one package must NOT resolve files in
    // another package (each tsconfig anchors its baseUrl at its own dir).
    projectRoot = setupTree({
      'packages/foo/tsconfig.json': JSON.stringify({
        compilerOptions: {
          baseUrl: '.',
          paths: { '@foo/*': ['src/*'] },
        },
      }),
      'packages/foo/src/x.ts': `import { y } from '@foo/y';\nexport const x = y;\n`,
      'packages/foo/src/y.ts': `export const y = 1;\n`,
      'packages/bar/tsconfig.json': JSON.stringify({
        compilerOptions: {
          baseUrl: '.',
          paths: { '@bar/*': ['src/*'] },
        },
      }),
      'packages/bar/src/x.ts':
        `import { y } from '@bar/y';\n` +
        `import { fy } from '@foo/y';\n` +   // must NOT resolve from bar
        `export const x = y;\n`,
      'packages/bar/src/y.ts': `export const y = 2;\n`,
    });

    const result = runScript(projectRoot, {
      projectRoot,
      files: [
        { path: 'packages/foo/tsconfig.json', language: 'json', fileCategory: 'config' },
        { path: 'packages/foo/src/x.ts', language: 'typescript', fileCategory: 'code' },
        { path: 'packages/foo/src/y.ts', language: 'typescript', fileCategory: 'code' },
        { path: 'packages/bar/tsconfig.json', language: 'json', fileCategory: 'config' },
        { path: 'packages/bar/src/x.ts', language: 'typescript', fileCategory: 'code' },
        { path: 'packages/bar/src/y.ts', language: 'typescript', fileCategory: 'code' },
      ],
    });

    expect(result.status).toBe(0);
    // foo/x sees its own @foo/y -> foo/src/y.ts only.
    expect(result.output.importMap['packages/foo/src/x.ts']).toEqual([
      'packages/foo/src/y.ts',
    ]);
    // bar/x sees its own @bar/y -> bar/src/y.ts. The cross-package @foo/y
    // import does NOT resolve because bar's tsconfig has no @foo/* alias.
    expect(result.output.importMap['packages/bar/src/x.ts']).toEqual([
      'packages/bar/src/y.ts',
    ]);
    expect(result.output.importMap['packages/bar/src/x.ts']).not.toContain(
      'packages/foo/src/y.ts',
    );
  });

  // ── Issue #214: tsconfig path-alias targets with leading "./" ───────────
  // create-next-app ships `"@/*": ["./*"]` as the default. With a root
  // tsconfig the candidate would stay as "./lib/thing" while ctx.fileSet
  // stores normalized "lib/thing", silently dropping every cross-module
  // import edge. Three originally broken cases plus one regression guard
  // for the already working `["*"]` form.

  it('resolves tsconfig paths with leading "./" target and no baseUrl (#214)', () => {
    projectRoot = setupTree({
      'tsconfig.json': JSON.stringify({
        compilerOptions: {
          paths: { '@/*': ['./*'] },
        },
      }),
      'src/app.ts': `import { x } from '@/lib/thing';\nconst _ = x;\n`,
      'lib/thing.ts': `export const x = 1;\n`,
    });

    const result = runScript(projectRoot, {
      projectRoot,
      files: [
        { path: 'tsconfig.json', language: 'json', fileCategory: 'config' },
        { path: 'src/app.ts', language: 'typescript', fileCategory: 'code' },
        { path: 'lib/thing.ts', language: 'typescript', fileCategory: 'code' },
      ],
    });

    expect(result.status).toBe(0);
    expect(result.output.importMap['src/app.ts']).toContain('lib/thing.ts');
  });

  it('resolves tsconfig paths with leading "./" target and baseUrl "." (#214)', () => {
    projectRoot = setupTree({
      'tsconfig.json': JSON.stringify({
        compilerOptions: {
          baseUrl: '.',
          paths: { '@/*': ['./*'] },
        },
      }),
      'src/app.ts': `import { x } from '@/lib/thing';\nconst _ = x;\n`,
      'lib/thing.ts': `export const x = 1;\n`,
    });

    const result = runScript(projectRoot, {
      projectRoot,
      files: [
        { path: 'tsconfig.json', language: 'json', fileCategory: 'config' },
        { path: 'src/app.ts', language: 'typescript', fileCategory: 'code' },
        { path: 'lib/thing.ts', language: 'typescript', fileCategory: 'code' },
      ],
    });

    expect(result.status).toBe(0);
    expect(result.output.importMap['src/app.ts']).toContain('lib/thing.ts');
  });

  it('resolves tsconfig paths with leading "./" target and baseUrl "src" (#214)', () => {
    projectRoot = setupTree({
      'tsconfig.json': JSON.stringify({
        compilerOptions: {
          baseUrl: 'src',
          paths: { '@/*': ['./*'] },
        },
      }),
      'src/app.ts': `import { x } from '@/thing';\nconst _ = x;\n`,
      'src/thing.ts': `export const x = 1;\n`,
    });

    const result = runScript(projectRoot, {
      projectRoot,
      files: [
        { path: 'tsconfig.json', language: 'json', fileCategory: 'config' },
        { path: 'src/app.ts', language: 'typescript', fileCategory: 'code' },
        { path: 'src/thing.ts', language: 'typescript', fileCategory: 'code' },
      ],
    });

    expect(result.status).toBe(0);
    expect(result.output.importMap['src/app.ts']).toContain('src/thing.ts');
  });

  it('keeps resolving tsconfig paths with bare "*" target (#214 regression guard)', () => {
    projectRoot = setupTree({
      'tsconfig.json': JSON.stringify({
        compilerOptions: {
          paths: { '@/*': ['*'] },
        },
      }),
      'src/app.ts': `import { x } from '@/lib/thing';\nconst _ = x;\n`,
      'lib/thing.ts': `export const x = 1;\n`,
    });

    const result = runScript(projectRoot, {
      projectRoot,
      files: [
        { path: 'tsconfig.json', language: 'json', fileCategory: 'config' },
        { path: 'src/app.ts', language: 'typescript', fileCategory: 'code' },
        { path: 'lib/thing.ts', language: 'typescript', fileCategory: 'code' },
      ],
    });

    expect(result.status).toBe(0);
    expect(result.output.importMap['src/app.ts']).toContain('lib/thing.ts');
  });

  it('resolves re-export sources of barrel files', () => {
    projectRoot = setupTree({
      'src/index.ts':
        `export * from './2024.01.01.init.migration';\n` +
        `export * as math from './math';\n` +
        `export { greet } from './greet';\n`,
      'src/2024.01.01.init.migration.ts': `export class Init {}\n`,
      'src/math.ts': `export const add = (a: number, b: number) => a + b;\n`,
      'src/greet.ts': `export const greet = () => 'hi';\n`,
    });

    const result = runScript(projectRoot, {
      projectRoot,
      files: [
        { path: 'src/index.ts', language: 'typescript', fileCategory: 'code' },
        { path: 'src/2024.01.01.init.migration.ts', language: 'typescript', fileCategory: 'code' },
        { path: 'src/math.ts', language: 'typescript', fileCategory: 'code' },
        { path: 'src/greet.ts', language: 'typescript', fileCategory: 'code' },
      ],
    });

    expect(result.status).toBe(0);
    expect(result.output.importMap['src/index.ts']).toEqual([
      'src/2024.01.01.init.migration.ts',
      'src/greet.ts',
      'src/math.ts',
    ]);
  });

  it('applies paths inherited through tsconfig extends (Nx-style base config)', () => {
    // Nx keeps every alias in a root tsconfig.base.json; package tsconfigs
    // only `extends` it. Inherited targets anchor at the base config's dir.
    projectRoot = setupTree({
      'tsconfig.base.json': JSON.stringify({
        compilerOptions: {
          paths: { '@acme/ui/*': ['./libs/ui/src/lib/*/index.ts'] },
        },
      }),
      'apps/web/tsconfig.json': JSON.stringify({
        extends: '../../tsconfig.base.json',
        compilerOptions: { jsx: 'react-jsx' },
      }),
      'apps/web/src/page.tsx': `import { Button } from '@acme/ui/button';\nexport const Page = Button;\n`,
      'libs/ui/src/lib/button/index.ts': `export const Button = 1;\n`,
    });

    const result = runScript(projectRoot, {
      projectRoot,
      files: [
        { path: 'tsconfig.base.json', language: 'json', fileCategory: 'config' },
        { path: 'apps/web/tsconfig.json', language: 'json', fileCategory: 'config' },
        { path: 'apps/web/src/page.tsx', language: 'typescript', fileCategory: 'code' },
        { path: 'libs/ui/src/lib/button/index.ts', language: 'typescript', fileCategory: 'code' },
      ],
    });

    expect(result.status).toBe(0);
    expect(result.output.importMap['apps/web/src/page.tsx']).toEqual([
      'libs/ui/src/lib/button/index.ts',
    ]);
  });

  it('lets a child tsconfig replace inherited paths and honours an inherited baseUrl', () => {
    projectRoot = setupTree({
      'tsconfig.base.json': JSON.stringify({
        compilerOptions: { baseUrl: 'src', paths: { '@old/*': ['old/*'] } },
      }),
      'tsconfig.json': JSON.stringify({
        extends: './tsconfig.base',
        compilerOptions: { paths: { '@new/*': ['new/*'] } },
      }),
      'src/app.ts': `import { a } from '@new/a';\nimport { b } from '@old/b';\nexport const c = a + b;\n`,
      'src/new/a.ts': `export const a = 1;\n`,
      'src/old/b.ts': `export const b = 2;\n`,
    });

    const result = runScript(projectRoot, {
      projectRoot,
      files: [
        { path: 'tsconfig.json', language: 'json', fileCategory: 'config' },
        { path: 'src/app.ts', language: 'typescript', fileCategory: 'code' },
        { path: 'src/new/a.ts', language: 'typescript', fileCategory: 'code' },
        { path: 'src/old/b.ts', language: 'typescript', fileCategory: 'code' },
      ],
    });

    expect(result.status).toBe(0);
    // Child `paths` replace the base's wholesale; targets resolve against the
    // base's `baseUrl` ("src", anchored at the base config's directory).
    expect(result.output.importMap['src/app.ts']).toEqual(['src/new/a.ts']);
  });

  it('resolves inherited aliases from a base config above the scanned package', () => {
    // Scanning one package of a monorepo: the alias base lives outside the
    // project root but its targets point back into the package.
    const repoRoot = setupTree({
      'tsconfig.base.json': JSON.stringify({
        compilerOptions: {
          paths: {
            '@acme/ui/*': ['./packages/ui/src/*'],
            '@acme/other': ['./packages/other/src/index.ts'],
          },
        },
      }),
      'packages/ui/tsconfig.json': JSON.stringify({ extends: '../../tsconfig.base.json' }),
      'packages/ui/src/app.ts':
        `import { x } from '@acme/ui/x';\nimport { o } from '@acme/other';\nexport const y = x + o;\n`,
      'packages/ui/src/x.ts': `export const x = 1;\n`,
      'packages/other/src/index.ts': `export const o = 2;\n`,
    });
    projectRoot = repoRoot;
    const packageRoot = join(repoRoot, 'packages/ui');

    const result = runScript(packageRoot, {
      projectRoot: packageRoot,
      files: [
        { path: 'tsconfig.json', language: 'json', fileCategory: 'config' },
        { path: 'src/app.ts', language: 'typescript', fileCategory: 'code' },
        { path: 'src/x.ts', language: 'typescript', fileCategory: 'code' },
      ],
    });

    expect(result.status).toBe(0);
    // The sibling package is outside the project root and stays external.
    expect(result.output.importMap['src/app.ts']).toEqual(['src/x.ts']);
  });

  it('resolves package and array extends with declaration-relative aliases', () => {
    const sources = {
      'node_modules/@shared/config/package.json': JSON.stringify({ name: '@shared/config', tsconfig: 'base.json' }),
      'node_modules/@shared/config/base.json': JSON.stringify({ compilerOptions: { paths: { '@pkg/*': ['../../../shared/*'] } } }),
      'config/aliases.json': JSON.stringify({ compilerOptions: { paths: { '@/*': ['../wrong/*'], '@/deep/*': ['../deep/*'], '@/exact': ['../exact.ts'] } } }),
      'tsconfig.json': JSON.stringify({ extends: ['@shared/config', './config/aliases.json'] }),
      'src/main.ts': "import '@/deep/value'; import '@/exact'; import '@pkg/value';",
      'wrong/deep/value.ts': 'export {};',
      'wrong/exact.ts': 'export {};',
      'deep/value.ts': 'export {};',
      'exact.ts': 'export {};',
      'shared/value.ts': 'export {};',
    };
    projectRoot = setupTree(sources);
    const input = { projectRoot, files: Object.keys(sources).filter(path => !path.startsWith('node_modules/')).map(path => ({ path, language: path.endsWith('.ts') ? 'typescript' : 'json', fileCategory: path.endsWith('.ts') ? 'code' : 'config' })) };
    const result = runScript(projectRoot, input);
    expect(result.status, result.stderr).toBe(0);
    expect(result.output.importMap['src/main.ts']).toEqual(['deep/value.ts', 'exact.ts']);
    writeFileSync(join(projectRoot, 'tsconfig.json'), JSON.stringify({ extends: '@shared/config' }));
    const inherited = runScript(projectRoot, input);
    expect(inherited.status, inherited.stderr).toBe(0);
    expect(inherited.output.importMap['src/main.ts']).toEqual(['shared/value.ts']);
  });

  it('resolves package-inherited aliases through a filesystem alias for the project root', () => {
    projectRoot = setupTree({
      'project/node_modules/@shared/config/package.json': JSON.stringify({ name: '@shared/config', tsconfig: 'base.json' }),
      'project/node_modules/@shared/config/base.json': JSON.stringify({ compilerOptions: { paths: { '@pkg/*': ['../../../shared/*'] } } }),
      'project/tsconfig.json': JSON.stringify({ extends: '@shared/config' }),
      'project/src/main.ts': "import '@pkg/value';",
      'project/shared/value.ts': 'export {};',
    });
    const alias = join(projectRoot, 'alias');
    symlinkSync(join(projectRoot, 'project'), alias, 'junction');
    const result = runScript(alias, { projectRoot: alias, files: [
      { path: 'tsconfig.json', language: 'json', fileCategory: 'config' },
      { path: 'src/main.ts', language: 'typescript', fileCategory: 'code' },
      { path: 'shared/value.ts', language: 'typescript', fileCategory: 'code' },
    ] });
    expect(result.status, result.stderr).toBe(0);
    expect(result.output.importMap['src/main.ts']).toEqual(['shared/value.ts']);
  });

  it('rejects malformed inherited configuration', () => {
    projectRoot = setupTree({
      'tsconfig.json': JSON.stringify({ extends: './base.json' }),
      'base.json': '{"compilerOptions": {"paths":',
      'src/main.ts': 'export {};',
    });
    const result = runScript(projectRoot, { projectRoot, files: [
      { path: 'tsconfig.json', language: 'json', fileCategory: 'config' },
      { path: 'src/main.ts', language: 'typescript', fileCategory: 'code' },
    ] });
    expect(result.status).not.toBe(0);
    expect(result.output).toBeNull();
  });

  it('rejects missing extends targets before publishing an import map', () => {
    projectRoot = setupTree({
      'tsconfig.json': JSON.stringify({
        extends: './missing.json',
        compilerOptions: { paths: { '@/*': ['src/*'] } },
      }),
      'src/app.ts': `import { a } from '@/a';\nexport const b = a;\n`,
      'src/a.ts': `export const a = 1;\n`,
    });

    const result = runScript(projectRoot, {
      projectRoot,
      files: [
        { path: 'tsconfig.json', language: 'json', fileCategory: 'config' },
        { path: 'src/app.ts', language: 'typescript', fileCategory: 'code' },
        { path: 'src/a.ts', language: 'typescript', fileCategory: 'code' },
      ],
    });

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('missing.json');
    expect(result.output).toBeNull();
  });

  it('rejects cyclic extends before publishing an import map', () => {
    projectRoot = setupTree({
      'tsconfig.json': JSON.stringify({ extends: './tsconfig.base.json' }),
      'tsconfig.base.json': JSON.stringify({
        extends: './tsconfig.json',
        compilerOptions: { paths: { '@/*': ['src/*'] } },
      }),
      'src/app.ts': `import { a } from '@/a';\nexport const b = a;\n`,
      'src/a.ts': `export const a = 1;\n`,
    });

    const result = runScript(projectRoot, {
      projectRoot,
      files: [
        { path: 'tsconfig.json', language: 'json', fileCategory: 'config' },
        { path: 'src/app.ts', language: 'typescript', fileCategory: 'code' },
        { path: 'src/a.ts', language: 'typescript', fileCategory: 'code' },
      ],
    });

    expect(result.status).not.toBe(0);
    expect(result.stderr).toMatch(/[Cc]ircular/);
    expect(result.output).toBeNull();
  });

  it.each(['jsconfig.json', 'tsconfig.json'])('resolves declaration-relative inherited aliases in %s', configName => {
    projectRoot = setupTree({
      'config/base.json': JSON.stringify({ compilerOptions: { paths: { '@/*': ['../lib/*'] } } }),
      [configName]: JSON.stringify({ extends: './config/base.json' }),
      'app/page.js': "import { value } from '@/thing.js'; export { value };",
      'lib/thing.js': 'export const value = 1;',
    });
    const result = runScript(projectRoot, { projectRoot, files: [
      { path: configName, language: 'json', fileCategory: 'config' },
      { path: 'app/page.js', language: 'javascript', fileCategory: 'code' },
      { path: 'lib/thing.js', language: 'javascript', fileCategory: 'code' },
    ] });
    expect(result.status, result.stderr).toBe(0);
    expect(result.output.importMap['app/page.js']).toEqual(['lib/thing.js']);
  });

  it('resolves jsconfig.json paths aliases in a JS-only project', () => {
    projectRoot = setupTree({
      'jsconfig.json': JSON.stringify({ compilerOptions: { baseUrl: '.', paths: { '@/*': ['./*'] } } }),
      'app/page.js': "import { value } from '@/lib/thing.js'; export { value };",
      'lib/thing.js': 'export const value = 1;',
    });
    const result = runScript(projectRoot, { projectRoot, files: [
      { path: 'jsconfig.json', language: 'json', fileCategory: 'config' },
      { path: 'app/page.js', language: 'javascript', fileCategory: 'code' },
      { path: 'lib/thing.js', language: 'javascript', fileCategory: 'code' },
    ] });
    expect(result.status, result.stderr).toBe(0);
    expect(result.output.importMap['app/page.js']).toContain('lib/thing.js');
  });

  it('prefers tsconfig.json over jsconfig.json when a directory holds both', () => {
    projectRoot = setupTree({
      'tsconfig.json': JSON.stringify({ compilerOptions: { paths: { '@ts/*': ['./lib/*'] } } }),
      'jsconfig.json': JSON.stringify({ compilerOptions: { paths: { '@js/*': ['./lib/*'] } } }),
      'src/app.ts': "import { value } from '@ts/thing'; import { other } from '@js/other'; export { value, other };",
      'lib/thing.ts': 'export const value = 1;',
      'lib/other.ts': 'export const other = 2;',
    });
    const result = runScript(projectRoot, { projectRoot, files: [
      { path: 'tsconfig.json', language: 'json', fileCategory: 'config' },
      { path: 'jsconfig.json', language: 'json', fileCategory: 'config' },
      { path: 'src/app.ts', language: 'typescript', fileCategory: 'code' },
      { path: 'lib/thing.ts', language: 'typescript', fileCategory: 'code' },
      { path: 'lib/other.ts', language: 'typescript', fileCategory: 'code' },
    ] });
    expect(result.status, result.stderr).toBe(0);
    expect(result.output.importMap['src/app.ts']).toEqual(['lib/thing.ts']);
  });

  // ── #294: NodeNext / ESM TypeScript `.js → .ts` rewrite ────────────────
  //
  // Under `moduleResolution: NodeNext`, TypeScript does NOT rewrite import
  // specifiers during compilation — what you write in the .ts source is
  // emitted verbatim. Because Node's ESM loader requires explicit file
  // extensions at runtime, the TS source must already spell the import with
  // the `.js` extension that will only be correct AFTER compilation:
  //
  //   import { x } from './config.js';   // on disk: config.ts
  //
  // Before the fix, every such import resolved to null, leaving ESM-TS
  // projects with a near-edgeless knowledge graph.

  it('resolves NodeNext .js → .ts relative imports (the main #294 case)', () => {
    projectRoot = setupTree({
      'src/index.ts': `import { resolveBackend } from './llm-backend-selector.js';\nimport { loadConfig } from './config.js';\n`,
      'src/llm-backend-selector.ts': `export function resolveBackend() {}\n`,
      'src/config.ts': `export function loadConfig() {}\n`,
    });

    const result = runScript(projectRoot, {
      projectRoot,
      files: [
        { path: 'src/index.ts', language: 'typescript', fileCategory: 'code' },
        { path: 'src/llm-backend-selector.ts', language: 'typescript', fileCategory: 'code' },
        { path: 'src/config.ts', language: 'typescript', fileCategory: 'code' },
      ],
    });

    expect(result.status).toBe(0);
    expect(result.output.importMap['src/index.ts']).toEqual([
      'src/config.ts',
      'src/llm-backend-selector.ts',
    ]);
  });

  it('resolves NodeNext .jsx → .tsx and .mjs → .mts rewrites', () => {
    projectRoot = setupTree({
      'src/index.ts': `import Comp from './Comp.jsx';\nimport { fn } from './worker.mjs';\n`,
      'src/Comp.tsx': `export default function Comp() {}\n`,
      'src/worker.mts': `export function fn() {}\n`,
    });

    const result = runScript(projectRoot, {
      projectRoot,
      files: [
        { path: 'src/index.ts', language: 'typescript', fileCategory: 'code' },
        { path: 'src/Comp.tsx', language: 'typescript', fileCategory: 'code' },
        { path: 'src/worker.mts', language: 'typescript', fileCategory: 'code' },
      ],
    });

    expect(result.status).toBe(0);
    expect(result.output.importMap['src/index.ts']).toEqual([
      'src/Comp.tsx',
      'src/worker.mts',
    ]);
  });

  it('resolves to the .js when both .ts and .js exist on disk', () => {
    // Rare but possible during a partial migration: both `config.ts` and
    // `config.js` exist. An `import './config.js'` is an exact-disk match
    // and should resolve to that exact file — the NodeNext rewrite only
    // kicks in when the .js *doesn't* exist on disk. We assert this to
    // pin the disambiguation and avoid future regressions where the rewrite
    // accidentally prefers `.ts` over an existing `.js`.
    projectRoot = setupTree({
      'src/index.ts': `import { x } from './config.js';\n`,
      'src/config.ts': `export const x = 1;\n`,
      'src/config.js': `export const x = 1;\n`,
    });

    const result = runScript(projectRoot, {
      projectRoot,
      files: [
        { path: 'src/index.ts', language: 'typescript', fileCategory: 'code' },
        { path: 'src/config.ts', language: 'typescript', fileCategory: 'code' },
        { path: 'src/config.js', language: 'javascript', fileCategory: 'code' },
      ],
    });

    expect(result.status).toBe(0);
    expect(result.output.importMap['src/index.ts']).toEqual(['src/config.js']);
  });

  it('still resolves traditional .js → .js imports unchanged', () => {
    // The rewrite must not break the case where `.js` IS the real file on
    // disk (pure JavaScript projects, untyped libraries).
    projectRoot = setupTree({
      'src/index.js': `import { x } from './util.js';\n`,
      'src/util.js': `export const x = 1;\n`,
    });

    const result = runScript(projectRoot, {
      projectRoot,
      files: [
        { path: 'src/index.js', language: 'javascript', fileCategory: 'code' },
        { path: 'src/util.js', language: 'javascript', fileCategory: 'code' },
      ],
    });

    expect(result.status).toBe(0);
    expect(result.output.importMap['src/index.js']).toEqual(['src/util.js']);
  });

  it('leaves the historical "no extension" probe behaviour intact', () => {
    // An import like `./utils` (no extension) must still go through the
    // append-extensions loop and resolve to `./utils.ts` — the new rewrite
    // path is only triggered when the import already ends with a compiled
    // extension.
    projectRoot = setupTree({
      'src/index.ts': `import { foo } from './utils';\n`,
      'src/utils.ts': `export function foo() {}\n`,
    });

    const result = runScript(projectRoot, {
      projectRoot,
      files: [
        { path: 'src/index.ts', language: 'typescript', fileCategory: 'code' },
        { path: 'src/utils.ts', language: 'typescript', fileCategory: 'code' },
      ],
    });

    expect(result.status).toBe(0);
    expect(result.output.importMap['src/index.ts']).toEqual(['src/utils.ts']);
  });

  it('returns null (no resolution) for a .js import whose .ts source is missing', () => {
    // The rewrite must NOT silently invent a target when neither the .js nor
    // the .ts file exists. The old behaviour would also return null for this
    // case — we're verifying the rewrite path doesn't regress it.
    projectRoot = setupTree({
      'src/index.ts': `import './completely-missing.js';\n`,
    });

    const result = runScript(projectRoot, {
      projectRoot,
      files: [{ path: 'src/index.ts', language: 'typescript', fileCategory: 'code' }],
    });

    expect(result.status).toBe(0);
    expect(result.output.importMap['src/index.ts']).toEqual([]);
  });
});

describe('extract-import-map.mjs — TypeScript workspace packages (#589)', () => {
  it.each(['import helper', 'export import helper'])('uses require conditions for %s = require()', declaration => {
    const result = runFixture({
      'package.json': '{"workspaces":["packages/*"]}',
      'client.ts': `${declaration} = require('dual');`,
      'packages/dual/package.json': JSON.stringify({ name: 'dual', exports: { import: './import.js', require: './require.cjs' } }),
      'packages/dual/import.js': 'export const value = 1;',
      'packages/dual/require.cjs': 'module.exports = 2;',
    });
    expect(result.status, result.stderr).toBe(0);
    expect(result.output.importMap['client.ts']).toEqual(['packages/dual/require.cjs']);
  });

  it.each([
    ['bundler', 'preserve', [], 'browser.js'],
    ['bundler', 'preserve', ['node'], 'node.js'],
    ['bundler', 'preserve', ['development'], 'development.js'],
    ['nodenext', 'nodenext', [], 'node.js'],
  ])('uses %s resolution with custom conditions %j', (moduleResolution, module, customConditions, expected) => {
    const conditions = { development: './development.js', node: './node.js', import: './browser.js', require: './common.cjs' };
    const result = runFixture({
      'package.json': JSON.stringify({ workspaces: ['packages/*'] }),
      'tsconfig.json': JSON.stringify({ compilerOptions: { moduleResolution, module, customConditions } }),
      'packages/dual/package.json': JSON.stringify({ name: 'dual', type: 'module', exports: { '.': conditions, './sub': conditions } }),
      'client.mts': "import 'dual'; import 'dual/sub';",
      'packages/dual/node.js': 'export const value = 1;',
      'packages/dual/browser.js': 'export const value = 2;',
      'packages/dual/development.js': 'export const value = 3;',
      'packages/dual/common.cjs': 'module.exports = 4;',
    });
    expect(result.status, result.stderr).toBe(0);
    expect(result.output.importMap['client.mts']).toEqual([`packages/dual/${expected}`]);
  });

  let projectRoot;

  afterEach(() => {
    if (projectRoot) {
      rmSync(projectRoot, { recursive: true, force: true });
      projectRoot = null;
    }
  });

  // Build the fixture tree and derive the input file list from it, so every
  // fixture keeps its manifests (package.json / pnpm-workspace.yaml) in the
  // inventory — the workspace loader only consults scanned files.
  function runFixture(tree, extraNodeArgs = []) {
    projectRoot = setupTree(tree);
    const files = Object.keys(tree).map(path => ({
      path,
      language: path.endsWith('.json') ? 'json' : (path.endsWith('.yaml') ? 'yaml' : 'typescript'),
      fileCategory: path.endsWith('.json') || path.endsWith('.yaml') ? 'config' : 'code',
    }));
    return runScript(projectRoot, { projectRoot, files }, extraNodeArgs);
  }

  it('resolves a workspace package name to its source entry point', () => {
    // Minimal repro from #589: no tsconfig at all, because workspaces do not
    // need one. `main` points at a gitignored `dist/` file that the scan does
    // not contain, so resolution has to fall back to `src/index.ts`.
    const result = runFixture({
      'package.json': JSON.stringify({ private: true, workspaces: ['packages/*', 'apps/*'] }),
      'packages/shared/package.json': JSON.stringify({ name: '@acme/shared', main: 'dist/index.js' }),
      'packages/shared/src/index.ts': 'export const VERSION = 1;\n',
      'apps/web/package.json': JSON.stringify({ name: '@acme/web' }),
      'apps/web/src/helper.ts': 'export const helper = () => 1;\n',
      'apps/web/src/main.ts':
        "import { VERSION } from '@acme/shared';\n" +
        "import { helper } from './helper';\n" +
        "import react from 'react';\n" +
        'export const main = () => helper() + VERSION + react;\n',
    });

    expect(result.status, result.stderr).toBe(0);
    expect(result.output.importMap['apps/web/src/main.ts']).toEqual([
      'apps/web/src/helper.ts',
      'packages/shared/src/index.ts',
    ]);
    // The bare `react` specifier stays external: totalEdges only counts the
    // relative control edge plus the workspace edge.
    expect(result.output.stats.totalEdges).toBe(2);
  });

  it('uses YAML aliases and standard glob character classes for workspace selection', () => {
    const result = runFixture({
      'package.json': '{"private":true}',
      'pnpm-workspace.yaml': 'selection: &members ["packages/lib-[ab]", "apps/?eb"]\npackages: *members\n',
      'packages/lib-a/package.json': '{"name":"selected"}',
      'packages/lib-a/src/index.ts': 'export {};',
      'packages/lib-z/package.json': '{"name":"unselected"}',
      'packages/lib-z/src/index.ts': 'export {};',
      'apps/web/package.json': '{"name":"web"}',
      'apps/web/src/main.ts': "import 'selected'; import 'unselected';",
    });
    expect(result.status, result.stderr).toBe(0);
    expect(result.output.importMap['apps/web/src/main.ts']).toEqual(['packages/lib-a/src/index.ts']);
  });

  it('accepts YAML null for a root-only pnpm workspace package list', () => {
    for (const value of ['null', 'Null', 'NULL', '~', '"null"']) {
      const result = runFixture({
        'package.json': '{"name":"app","private":true}',
        'pnpm-workspace.yaml': `packages: ${value} # no member globs\n`,
        'src/main.ts': "import './helper'; import 'unlisted';",
        'src/helper.ts': 'export const helper = 1;',
        'packages/unlisted/package.json': '{"name":"unlisted","main":"index.js"}',
        'packages/unlisted/index.js': 'module.exports = 1;',
      });
      if (value === '"null"') {
        expect(result.status).not.toBe(0);
        expect(result.stderr).toContain('packages must be an array of strings');
        expect(result.output).toBeNull();
      } else {
        expect(result.status, result.stderr).toBe(0);
        expect(result.output.importMap['src/main.ts']).toEqual(['src/helper.ts']);
        expect(result.stderr).not.toMatch(/pnpm workspace manifest at .* failed to parse/);
        expect(result.output.failures ?? []).toEqual([]);
      }
    }
  });

  it('reads multiline pnpm flow sequences with comments and quoted commas', () => {
    const r = runFixture({
      'package.json': '{"private":true}',
      'pnpm-workspace.yaml': "packages: [\n  'packages/{shared,utils}', # libraries\n  'apps/*',\n]\ncatalog: {}\n",
      'packages/shared/package.json': '{"name":"@acme/shared","main":"index.js"}',
      'packages/shared/index.js': 'export const value = 1;',
      'packages/utils/package.json': '{"name":"@acme/utils","main":"index.js"}',
      'packages/utils/index.js': 'export const value = 2;',
      'apps/web/package.json': '{"name":"@acme/web"}',
      'apps/web/index.ts': "import '@acme/shared'; import '@acme/utils';",
    });
    expect(r.status, r.stderr).toBe(0);
    expect(r.output.importMap['apps/web/index.ts']).toEqual([
      'packages/shared/index.js', 'packages/utils/index.js',
    ]);
  });

  it('resolves a legacy package main pointing at its own directory', () => {
    for (const main of ['.', './']) {
      const result = runFixture({
        'package.json': '{"workspaces":["packages/*"]}',
        'packages/shared/package.json': JSON.stringify({ name: 'shared', main }),
        'packages/shared/index.js': 'module.exports = "entry";',
        'packages/shared/src/index.js': 'module.exports = "source fallback";',
        'packages/shared.js': 'module.exports = "sibling";',
        'src/index.cjs': "require('shared');",
      });
      expect(result.status, result.stderr).toBe(0);
      expect(result.output.importMap['src/index.cjs']).toEqual(['packages/shared/index.js']);
    }
  });

  it('normalizes a trailing slash in a legacy package main before probing', () => {
    const r = runFixture({
      'package.json': '{"workspaces":["packages/*"]}',
      'packages/shared/package.json': '{"name":"shared","main":"./lib/"}',
      'packages/shared/lib/index.js': 'module.exports = 1;',
      'packages/shared/src/index.js': 'module.exports = 2;',
      'packages/other/package.json': '{"name":"other","main":"./lib/"}',
      'packages/other/lib.js': 'module.exports = 3;',
      'packages/other/lib/index.js': 'module.exports = 4;',
      'src/index.cjs': "require('shared');",
      'src/other.cjs': "require('other');",
    });
    expect(r.status, r.stderr).toBe(0);
    expect(r.output.importMap['src/index.cjs']).toEqual(['packages/shared/lib/index.js']);
    expect(r.output.importMap['src/other.cjs']).toEqual(['packages/other/lib.js']);
  });

  it('accepts a BOM in both root and member workspace package manifests', () => {
    const r = runFixture({
      'package.json': '\uFEFF{"workspaces":["packages/*"]}',
      'packages/shared/package.json': '\uFEFF{"name":"@acme/shared","main":"src/index.js"}',
      'packages/shared/src/index.ts': 'export const value = 1;',
      'src/index.ts': "import { value } from '@acme/shared';",
    });
    expect(r.status, r.stderr).toBe(0);
    expect(r.output.importMap['src/index.ts']).toEqual(['packages/shared/src/index.ts']);
  });

  it('infers names for unnamed npm workspace members including scoped directories', () => {
    const r = runFixture({
      'package.json': '{"workspaces":["packages/shared","packages/@acme/*"]}',
      'packages/shared/package.json': '{"private":true,"main":"src/index.js"}',
      'packages/shared/src/index.ts': 'export const value = 1;',
      'packages/@acme/extra/package.json': '{"private":true,"main":"index.js"}',
      'packages/@acme/extra/index.js': 'export const value = 2;',
      'src/shared.ts': "import { value } from 'shared';",
      'src/extra.ts': "import { value } from '@acme/extra';",
    });
    expect(r.status, r.stderr).toBe(0);
    expect(r.output.importMap['src/shared.ts']).toEqual(['packages/shared/src/index.ts']);
    expect(r.output.importMap['src/extra.ts']).toEqual(['packages/@acme/extra/index.js']);
  });

  it('resolves CommonJS directory slashes without treating them as file probes', () => {
    const r = runFixture({
      'package.json': '{"workspaces":["packages/*"]}',
      'packages/shared/package.json': '{"name":"shared","main":"src/index.js"}',
      'packages/shared/src/index.js': 'module.exports = 1;',
      'packages/shared/lib.js': 'module.exports = 2;',
      'packages/shared/lib/index.js': 'module.exports = 3;',
      'src/root.cjs': "require('shared/');",
      'src/lib.cjs': "require('shared/lib/');",
      'src/esm.mjs': "import 'shared/lib/';",
    });
    expect(r.status, r.stderr).toBe(0);
    expect(r.output.importMap['src/root.cjs']).toEqual(['packages/shared/src/index.js']);
    expect(r.output.importMap['src/lib.cjs']).toEqual(['packages/shared/lib/index.js']);
    expect(r.output.importMap['src/esm.mjs']).toEqual([]);
  });

  it('resolves explicit CommonJS TypeScript workspace imports to the require target', () => {
    const r = runFixture({
      'package.json': '{"workspaces":["packages/*"]}',
      'tsconfig.json': '{"compilerOptions":{"module":"commonjs"}}',
      'esm/tsconfig.json': '{"compilerOptions":{"module":"esnext"}}',
      'packages/shared/package.json': '{"name":"@acme/shared","exports":{"import":"./src/esm.ts","require":"./src/cjs.ts"}}',
      'packages/shared/src/esm.ts': 'export const value = 1;',
      'packages/shared/src/cjs.ts': 'export const value = 2;',
      'src/index.ts': "import { value } from '@acme/shared';",
      'esm/index.ts': "import { value } from '@acme/shared';",
    });
    expect(r.status, r.stderr).toBe(0);
    expect(r.output.importMap['src/index.ts']).toEqual(['packages/shared/src/cjs.ts']);
    expect(r.output.importMap['esm/index.ts']).toEqual(['packages/shared/src/esm.ts']);
  });

  it('selects workspace export conditions for static, dynamic and require imports', () => {
    const result = runFixture({
      'package.json': '{"workspaces":["packages/*"]}',
      'tsconfig.json': '{"compilerOptions":{"module":"nodenext"}}',
      'compiled/tsconfig.json': '{"compilerOptions":{"module":"commonjs"}}',
      'packages/shared/package.json': '{"name":"shared","exports":{"import":"./esm.ts","require":"./cjs.ts"}}',
      'packages/shared/esm.ts': 'export const value = 1;',
      'packages/shared/cjs.ts': 'export const value = 2;',
      'src/dynamic.cts': "const loaded = import('shared');",
      'src/dynamic.cjs': "const loaded = import('shared');",
      'src/static.cts': "import { value } from 'shared';",
      'src/static.ts': "import { value } from 'shared';",
      'src/dynamic.ts': "const loaded = import('shared');",
      'esm/package.json': '{"type":"module"}',
      'esm/static.ts': "import { value } from 'shared';",
      'src/mixed.cjs': "const loaded = import('shared'); const sync = require('shared');",
      'compiled/dynamic.ts': "const loaded = import('shared');",
    });
    expect(result.status, result.stderr).toBe(0);
    expect(result.output.importMap['src/dynamic.cts']).toEqual(['packages/shared/esm.ts']);
    expect(result.output.importMap['src/dynamic.cjs']).toEqual(['packages/shared/esm.ts']);
    expect(result.output.importMap['src/static.cts']).toEqual(['packages/shared/cjs.ts']);
    expect(result.output.importMap['src/static.ts']).toEqual(['packages/shared/cjs.ts']);
    expect(result.output.importMap['src/dynamic.ts']).toEqual(['packages/shared/esm.ts']);
    expect(result.output.importMap['esm/static.ts']).toEqual(['packages/shared/esm.ts']);
    expect(result.output.importMap['src/mixed.cjs']).toEqual(['packages/shared/cjs.ts', 'packages/shared/esm.ts']);
    expect(result.output.importMap['compiled/dynamic.ts']).toEqual(['packages/shared/cjs.ts']);
  });

  it('does not connect workspace imports blocked by the export map', () => {
    const result = runFixture({
      'package.json': '{"workspaces":["packages/*"]}',
      'packages/shared/package.json': '{"name":"shared","exports":{".":null,"./public":"./public.ts","./blocked":null,"./conditional":{"require":"./private.ts"}}}',
      'packages/shared/src/index.ts': 'export {};',
      'packages/shared/public.ts': 'export {};',
      'packages/shared/private.ts': 'export {};',
      'packages/shared/blocked.ts': 'export {};',
      'packages/shared/conditional.ts': 'export {};',
      'packages/root-only/package.json': '{"name":"root-only","exports":"./index.ts"}',
      'packages/root-only/index.ts': 'export {};',
      'packages/root-only/private.ts': 'export {};',
      'src/main.ts': "import 'shared'; import 'shared/public'; import 'shared/private'; import 'shared/blocked'; import 'shared/conditional'; import 'root-only/private';",
    });
    expect(result.status, result.stderr).toBe(0);
    expect(result.output.importMap['src/main.ts']).toEqual(['packages/shared/public.ts']);
  });

  it('respects null conditional exports without selecting later defaults', () => {
    const result = runFixture({
      'package.json': '{"workspaces":["packages/*"]}',
      'packages/blocked/package.json': '{"name":"blocked","exports":{"node":{"require":null},"default":"./index.js"}}',
      'packages/blocked/index.js': 'module.exports = 1;',
      'src/main.cjs': "require('blocked');",
    });
    expect(result.status, result.stderr).toBe(0);
    expect(result.output.importMap['src/main.cjs']).toEqual([]);
    const nativeRequire = createRequire(join(projectRoot, 'packages/blocked/consumer.cjs'));
    expect(() => nativeRequire.resolve('blocked')).toThrow(expect.objectContaining({ code: 'ERR_PACKAGE_PATH_NOT_EXPORTED' }));
  });

  it('uses a runtime default before a nested type-only workspace target', () => {
    const r = runFixture({
      'package.json': '{"workspaces":["packages/*"]}',
      'packages/shared/package.json': '{"name":"@acme/shared","exports":{"node":{"types":"./node.d.ts"},"default":"./runtime.ts"}}',
      'packages/shared/node.d.ts': 'export declare const value: number;',
      'packages/shared/runtime.ts': 'export const value = 2;',
      'src/index.ts': "import { value } from '@acme/shared';",
    });
    expect(r.status, r.stderr).toBe(0);
    expect(r.output.importMap['src/index.ts']).toEqual(['packages/shared/runtime.ts']);
  });

  it('reads only manifests selected by the root workspace declaration', () => {
    const hook = [
      "import fs from 'node:fs/promises';",
      "import { syncBuiltinESMExports } from 'node:module';",
      "import { basename, dirname } from 'node:path';",
      'const original = fs.readFile;',
      'fs.readFile = function(path, ...args) {',
      "  if (typeof path === 'string' && basename(path) === 'package.json' && basename(dirname(path)) === 'outside') {",
      "    process.stderr.write('unexpected non-member manifest read\\n');",
      '  }',
      '  return original.call(this, path, ...args);',
      '};',
      'syncBuiltinESMExports();',
    ].join('\n');
    const r = runFixture({
      'package.json': '{"workspaces":["packages/*"]}',
      'packages/shared/package.json': '{"name":"@acme/shared","main":"src/index.ts"}',
      'packages/shared/src/index.ts': 'export const value = 1;',
      'fixtures/outside/package.json': '{"name":"outside"}',
      'src/index.ts': "import { value } from '@acme/shared';",
    }, ['--import', 'data:text/javascript;base64,' + Buffer.from(hook).toString('base64')]);
    expect(r.status, r.stderr).toBe(0);
    expect(r.output.importMap['src/index.ts']).toEqual(['packages/shared/src/index.ts']);
    expect(r.stderr).not.toContain('unexpected non-member manifest read');
  });

  it('keeps a quoted brace glob together in a pnpm flow sequence', () => {
    const r = runFixture({
      'package.json': '{"private":true}',
      'pnpm-workspace.yaml': "packages: ['packages/{shared,utils}', \"apps/*\"]\n",
      'packages/shared/package.json': '{"name":"@acme/shared","main":"src/index.ts"}',
      'packages/shared/src/index.ts': 'export const shared = 1;',
      'packages/utils/package.json': '{"name":"@acme/utils","main":"src/index.ts"}',
      'packages/utils/src/index.ts': 'export const utils = 2;',
      'apps/web/package.json': '{"name":"@acme/web"}',
      'apps/web/index.ts': "import { shared } from '@acme/shared';\nimport { utils } from '@acme/utils';",
    });
    expect(r.status, r.stderr).toBe(0);
    expect(r.output.importMap['apps/web/index.ts']).toEqual([
      'packages/shared/src/index.ts', 'packages/utils/src/index.ts',
    ]);
  });

  it('uses the most specific wildcard exports before conventional paths', () => {
    const r = runFixture({
      'package.json': '{"workspaces":["packages/*"]}',
      'packages/shared/package.json': JSON.stringify({
        name: '@acme/shared',
        exports: {
          './*': './src/general/*.ts',
          './features/*': { import: './src/internal/*.ts' },
          './features/exact': './src/exact.ts',
        },
      }),
      'packages/shared/src/general/features/example.ts': 'export const value = 0;',
      'packages/shared/src/internal/example.ts': 'export const value = 1;',
      'packages/shared/src/features/example.ts': 'export const value = 2;',
      'packages/shared/src/internal/exact.ts': 'export const value = 3;',
      'packages/shared/src/exact.ts': 'export const value = 4;',
      'src/wild.ts': "import { value } from '@acme/shared/features/example';",
      'src/exact.ts': "import { value } from '@acme/shared/features/exact';",
    });
    expect(r.status, r.stderr).toBe(0);
    expect(r.output.importMap['src/wild.ts']).toEqual(['packages/shared/src/internal/example.ts']);
    expect(r.output.importMap['src/exact.ts']).toEqual(['packages/shared/src/exact.ts']);
  });

  it('resolves deep imports through the matched package exports map', () => {
    // Reviewer follow-up on #589: `./sub` can point anywhere inside the
    // package, so joining the subpath onto the package directory is not
    // enough — the exports map has to be consulted.
    const result = runFixture({
      'package.json': JSON.stringify({ private: true, workspaces: ['packages/*', 'apps/*'] }),
      'packages/shared/package.json': JSON.stringify({
        name: '@acme/shared',
        exports: {
          '.': './src/index.ts',
          './sub': './src/features/sub.ts',
        },
      }),
      'packages/shared/src/index.ts': 'export const VERSION = 1;\n',
      'packages/shared/src/features/sub.ts': 'export const sub = 2;\n',
      'apps/web/src/main.ts':
        "import { VERSION } from '@acme/shared';\n" +
        "import { sub } from '@acme/shared/sub';\n",
    });

    expect(result.status, result.stderr).toBe(0);
    expect(result.output.importMap['apps/web/src/main.ts']).toEqual([
      'packages/shared/src/features/sub.ts',
      'packages/shared/src/index.ts',
    ]);
  });

  it('treats a top-level conditional exports object as the package root export', () => {
    // Node allows the whole `exports` object to be a condition map for the
    // root subpath (no "." key). Ignoring that shape used to make resolution
    // fall through to the conventional src/index.ts fallback, i.e. the decoy.
    const result = runFixture({
      'package.json': JSON.stringify({ private: true, workspaces: ['packages/*'] }),
      'packages/shared/package.json': JSON.stringify({
        name: '@acme/shared',
        exports: {
          import: './src/public.ts',
          default: './src/other.ts',
        },
      }),
      'packages/shared/src/public.ts': 'export const VERSION = 1;\n',
      'packages/shared/src/other.ts': 'export const VERSION = 2;\n',
      'packages/shared/src/index.ts': 'export const VERSION = 3;\n',
      'apps/web/src/main.ts': "import { VERSION } from '@acme/shared';\n",
    });

    expect(result.status, result.stderr).toBe(0);
    // `import` outranks `default`; both targets exist in the inventory, so a
    // resolver that dropped the condition map would pick src/index.ts instead.
    expect(result.output.importMap['apps/web/src/main.ts']).toEqual([
      'packages/shared/src/public.ts',
    ]);
  });

  it('falls back to dir/ and dir/src/ probes for deep imports without an exports map', () => {
    // Yarn-style `{ packages: [] }` workspaces object; the deep subpath has no
    // `exports` entry, so the resolver tries `dir/<subpath>` then
    // `dir/src/<subpath>`.
    const result = runFixture({
      'package.json': JSON.stringify({ private: true, workspaces: { packages: ['packages/*'] } }),
      'packages/kit/package.json': JSON.stringify({ name: '@acme/kit', main: 'dist/index.js' }),
      'packages/kit/src/features/thing.ts': 'export const thing = 3;\n',
      'apps/web/src/main.ts': "import { thing } from '@acme/kit/features/thing';\n",
    });

    expect(result.status, result.stderr).toBe(0);
    expect(result.output.importMap['apps/web/src/main.ts']).toEqual([
      'packages/kit/src/features/thing.ts',
    ]);
  });

  it('reads a leading BOM in the root pnpm workspace manifest', () => {
    const result = runFixture({
      'package.json': '{"name":"root","private":true}',
      'pnpm-workspace.yaml': '\uFEFFpackages:\n  - packages/*\n',
      'packages/shared/package.json': '{"name":"shared","main":"index.js"}',
      'packages/shared/index.js': 'export const value = 1;',
      'src/index.mjs': "import 'shared';",
    });
    expect(result.status, result.stderr).toBe(0);
    expect(result.output.failures).toEqual([]);
    expect(result.output.importMap['src/index.mjs']).toEqual(['packages/shared/index.js']);
  });

  it('skips hidden directories unless the workspace glob selects them explicitly', () => {
    for (const patterns of [['packages/*', 'packages/.named'], ['packages/**', 'packages/.named']]) {
      const result = runFixture({
        'package.json': JSON.stringify({ workspaces: patterns }),
        'packages/.fixtures/package.json': '{ malformed',
        'packages/nested/.fixtures/package.json': '{ malformed',
        'packages/.fixtures/nested/package.json': '{ malformed',
        'packages/public/package.json': '{"name":"public","main":"index.js"}',
        'packages/public/index.js': 'export const value = 1;',
        'packages/.named/package.json': '{"name":"explicit","main":"index.js"}',
        'packages/.named/index.js': 'export const value = 2;',
        'src/index.mjs': "import 'public'; import 'explicit';",
      });
      expect(result.status, result.stderr).toBe(0);
      expect(result.output.failures).toEqual([]);
      expect(result.output.importMap['src/index.mjs']).toEqual([
        'packages/.named/index.js', 'packages/public/index.js',
      ]);
    }
  });

  it('honors npm workspace exclusions and later re-inclusions', () => {
    const cases = [
      // A later literal entry removes the preceding matching ignore but not
      // unrelated ignores. Name inference uses the same membership decision.
      [['packages/*', '!packages/legacy', '!packages/retired', 'packages/legacy'], ['legacy']],
      [['packages/*', 'packages/legacy', '!packages/legacy', '!packages/retired'], []],
      // npm removes the whole matching negated glob, not just the later path.
      [['packages/*', '!packages/{legacy,retired}', 'packages/legacy'], ['legacy', 'retired']],
    ];
    for (const [workspaces, selected] of cases) {
      const result = runFixture({
        'package.json': JSON.stringify({ workspaces }),
        'packages/legacy/package.json': '{"main":"index.js"}',
        'packages/legacy/index.js': 'export const value = 1;',
        'packages/retired/package.json': '{"name":"retired","main":"index.js"}',
        'packages/retired/index.js': 'export const value = 2;',
        'src/index.mjs': "import 'legacy'; import 'retired';",
      });
      expect(result.status, result.stderr).toBe(0);
      expect(result.output.importMap['src/index.mjs']).toEqual(
        selected.map(name => `packages/${name}/index.js`),
      );
    }
  });

  it('keeps npm and pnpm workspace exclusions scoped to their own manifests', () => {
    const result = runFixture({
      'package.json': '{"workspaces":["packages/*","!packages/pnpm-only"]}',
      'pnpm-workspace.yaml': "packages: ['packages/*', '!packages/npm-only']\n",
      'packages/npm-only/package.json': '{"main":"index.js"}',
      'packages/npm-only/index.js': 'export const value = 1;',
      'packages/pnpm-only/package.json': '{"name":"pnpm-only","main":"index.js"}',
      'packages/pnpm-only/index.js': 'export const value = 2;',
      'src/index.mjs': "import 'npm-only'; import 'pnpm-only';",
    });
    expect(result.status, result.stderr).toBe(0);
    expect(result.output.importMap['src/index.mjs']).toEqual([
      'packages/npm-only/index.js',
      'packages/pnpm-only/index.js',
    ]);
  });

  it('discovers pnpm workspace globs and prefers the import export condition', () => {
    const result = runFixture({
      'package.json': JSON.stringify({ private: true }),
      'pnpm-workspace.yaml': "packages:\n  - 'packages/*'\n  - \"apps/*\"\n\nallowBuilds:\n  esbuild: true\n",
      'packages/utils/package.json': JSON.stringify({
        name: 'utils',
        exports: {
          import: { types: './types.d.ts', default: './src/public.ts' },
          default: './dist/index.js',
        },
      }),
      'packages/utils/src/public.ts': 'export const u = 1;\n',
      // Decoy: the conventional fallback would resolve here if condition
      // targets were ignored, so the expected edge proves the exports map won.
      'packages/utils/src/index.ts': 'export const u = 1;\n',
      'packages/utils/dist/index.js': 'export const u = 1;\n',
      'packages/utils/types.d.ts': 'export declare const u: number;\n',
      'apps/web/src/main.ts': "import { u } from 'utils';\n",
    });

    expect(result.status, result.stderr).toBe(0);
    // The top-level `import` condition wins over `default`, and its nested
    // `default` target wins over `types`. The target is deliberately different
    // from src/index.ts so the assertion distinguishes the exports path from
    // the conventional src/index fallback.
    expect(result.output.importMap['apps/web/src/main.ts']).toEqual([
      'packages/utils/src/public.ts',
    ]);
    expect(result.output.importMap['apps/web/src/main.ts']).not.toContain(
      'packages/utils/src/index.ts',
    );
  });

  it('expands brace alternations in workspace globs', () => {
    // npm documents workspace entries as globs, so `packages/{shared,utils}`
    // selects both directories. Treating the braces as literals matched
    // neither, leaving the package index empty and dropping both imports.
    const result = runFixture({
      'package.json': JSON.stringify({
        private: true,
        workspaces: ['packages/{shared,utils}'],
      }),
      'packages/shared/package.json': JSON.stringify({ name: '@acme/shared' }),
      'packages/shared/src/index.ts': 'export const shared = 1;\n',
      'packages/utils/package.json': JSON.stringify({ name: '@acme/utils' }),
      'packages/utils/src/index.ts': 'export const utils = 2;\n',
      'apps/web/src/main.ts':
        "import { shared } from '@acme/shared';\n" +
        "import { utils } from '@acme/utils';\n",
    });

    expect(result.status, result.stderr).toBe(0);
    expect(result.output.importMap['apps/web/src/main.ts']).toEqual([
      'packages/shared/src/index.ts',
      'packages/utils/src/index.ts',
    ]);
  });

  it('indexes the pnpm workspace root as an importable package', () => {
    // pnpm lists the root project in `pnpm ls -r`, so a named root package is
    // importable by children that depend on it through workspace:*. The root
    // manifest must enter the package index and its empty package directory
    // ("") must pass the target-containment probe for exports targets.
    const result = runFixture({
      'package.json': JSON.stringify({
        name: '@acme/root',
        private: true,
        exports: {
          '.': './src/root.ts',
          './shared': './src/shared.ts',
        },
      }),
      'pnpm-workspace.yaml': "packages:\n  - 'packages/*'\n",
      'src/root.ts': 'export const root = 1;\n',
      'src/shared.ts': 'export const shared = 2;\n',
      // Decoy: the conventional fallback would resolve here if the root
      // package's exports targets were rejected by containment.
      'src/index.ts': 'export const decoy = 3;\n',
      'packages/child/package.json': JSON.stringify({
        name: '@acme/child',
        dependencies: { '@acme/root': 'workspace:*' },
      }),
      'packages/child/src/index.ts':
        "import { root } from '@acme/root';\n" +
        "import { shared } from '@acme/root/shared';\n",
    });

    expect(result.status, result.stderr).toBe(0);
    expect(result.output.importMap['packages/child/src/index.ts']).toEqual([
      'src/root.ts',
      'src/shared.ts',
    ]);
  });

  it('ignores nested pnpm-workspace.yaml manifests outside the project root', () => {
    // This repo ships understand-anything-plugin/pnpm-workspace.yaml for
    // standalone plugin development. pnpm only honors the workspace manifest
    // at the workspace root, so the nested glob must not turn
    // understand-anything-plugin/packages/shared into a root workspace member.
    const result = runFixture({
      'package.json': JSON.stringify({ private: true }),
      'understand-anything-plugin/pnpm-workspace.yaml': "packages:\n  - 'packages/*'\n",
      'understand-anything-plugin/packages/shared/package.json': JSON.stringify({
        name: '@acme/shared',
        main: 'src/index.ts',
      }),
      'understand-anything-plugin/packages/shared/src/index.ts': 'export const VERSION = 1;\n',
      'apps/web/src/main.ts': "import { VERSION } from '@acme/shared';\n",
    });

    expect(result.status, result.stderr).toBe(0);
    expect(result.output.importMap['apps/web/src/main.ts']).toEqual([]);
  });

  it('ignores package.json read/parse failures outside workspace globs', () => {
    // The incremental pipeline aborts on extraction failures, so an unrelated
    // broken manifest (fixtures, vendored examples) must not fail the scan when
    // there are no workspaces to apply (#748 review).
    const result = runFixture({
      'package.json': JSON.stringify({ private: true }),
      'fixtures/broken/package.json': '{ "name": "broken", ',
      'src/index.ts': "import { local } from './local';\n",
      'src/local.ts': 'export const local = 1;\n',
    });

    expect(result.status, result.stderr).toBe(0);
    expect(result.output.failures).toEqual([]);
    expect(result.stderr).not.toMatch(/workspace (package\.json|manifest)/);
    expect(result.output.importMap['src/index.ts']).toEqual(['src/local.ts']);
  });

  it('records failures only for package.json files selected by workspace globs', () => {
    const result = runFixture({
      'package.json': JSON.stringify({ private: true, workspaces: ['packages/*'] }),
      'packages/ok/package.json': JSON.stringify({ name: '@acme/ok', main: 'src/index.ts' }),
      'packages/ok/src/index.ts': 'export const ok = 1;\n',
      'packages/broken/package.json': '{ "name": "@acme/broken", ',
      'fixtures/other/package.json': '{ "name": "@acme/other", ',
      'apps/web/src/main.ts': "import { ok } from '@acme/ok';\n",
    });

    expect(result.status, result.stderr).toBe(0);
    // The broken member manifest sits inside `packages/*`: report it.
    expect(result.output.failures).toEqual([
      expect.objectContaining({
        path: 'packages/broken/package.json',
        stage: 'resolver-config-parse',
      }),
    ]);
    expect(result.stderr.replaceAll('\\', '/')).toMatch(
      /workspace package\.json at .*packages\/broken\/package\.json failed to parse/,
    );
    // The broken manifest outside the workspace globs stays silent.
    expect(result.stderr.replaceAll('\\', '/')).not.toContain('fixtures/other/package.json');
    expect(result.output.importMap['apps/web/src/main.ts']).toEqual([
      'packages/ok/src/index.ts',
    ]);
  });

  it('still reports a broken root package.json', () => {
    // The root manifest defines the workspace itself, so its failure stays
    // actionable even when no member globs can be recovered from it.
    const result = runFixture({
      'package.json': '{ "private": true, ',
      'src/index.ts': "import { local } from './local';\n",
      'src/local.ts': 'export const local = 1;\n',
    });

    expect(result.status, result.stderr).toBe(0);
    expect(result.output.failures).toEqual([
      expect.objectContaining({ path: 'package.json', stage: 'resolver-config-parse' }),
    ]);
    expect(result.stderr).toMatch(/workspace package\.json at .*package\.json failed to parse/);
    expect(result.output.importMap['src/index.ts']).toEqual(['src/local.ts']);
  });

  it('uses require conditions for CJS require() sources and import conditions for ESM imports', () => {
    // A dual package can point `import` and `require` at different files. Both
    // consumers name the same package, so only the source kind can decide
    // between the ESM and CJS targets (`node`/`default` must not win over
    // `require` for require() sources).
    const result = runFixture({
      'package.json': JSON.stringify({ private: true, workspaces: ['packages/*', 'apps/*'] }),
      'packages/shared/package.json': JSON.stringify({
        name: '@acme/shared',
        exports: {
          '.': {
            import: './src/esm.ts',
            require: './src/cjs.ts',
            node: './src/node.ts',
            default: './src/fallback.ts',
          },
          './sub': {
            import: './src/sub-esm.ts',
            require: './src/sub-cjs.ts',
          },
        },
      }),
      'packages/shared/src/esm.ts': 'export const VERSION = 1;\n',
      'packages/shared/src/cjs.ts': 'exports.VERSION = 1;\n',
      'packages/shared/src/node.ts': 'exports.VERSION = 2;\n',
      'packages/shared/src/fallback.ts': 'exports.VERSION = 3;\n',
      'packages/shared/src/sub-esm.ts': 'export const sub = 1;\n',
      'packages/shared/src/sub-cjs.ts': 'exports.sub = 1;\n',
      'apps/web/src/main.mjs':
        "import { VERSION } from '@acme/shared';\n" +
        "import { sub } from '@acme/shared/sub';\n",
      'apps/web/src/consumer.cjs':
        "const { VERSION } = require('@acme/shared');\n" +
        "const { sub } = require('@acme/shared/sub');\n",
    });

    expect(result.status, result.stderr).toBe(0);
    // ESM importer: the `import` condition wins for entry and deep subpath.
    expect(result.output.importMap['apps/web/src/main.mjs']).toEqual([
      'packages/shared/src/esm.ts',
      'packages/shared/src/sub-esm.ts',
    ]);
    // CJS consumer: the `require` condition wins, not import/node/default.
    expect(result.output.importMap['apps/web/src/consumer.cjs']).toEqual([
      'packages/shared/src/cjs.ts',
      'packages/shared/src/sub-cjs.ts',
    ]);
  });

  it('honors the node condition for ESM imports', () => {
    // Node ESM consumers get the `node` condition. Without it, a package like
    // { "node": { "import": "./src/node.mjs" }, "default": "./src/browser.mjs" }
    // falls through to the browser target.
    const result = runFixture({
      'package.json': JSON.stringify({ private: true, workspaces: ['packages/*'] }),
      'packages/shared/package.json': JSON.stringify({
        name: '@acme/shared',
        exports: {
          node: { import: './src/node.mjs' },
          default: './src/browser.mjs',
        },
      }),
      'packages/shared/src/node.mjs': 'export const VERSION = 1;\n',
      'packages/shared/src/browser.mjs': 'export const VERSION = 2;\n',
      'apps/web/src/main.mjs': "import { VERSION } from '@acme/shared';\n",
    });

    expect(result.status, result.stderr).toBe(0);
    // `node` outranks `default`, and its nested `import` condition resolves
    // inside it; resolving to browser.mjs would mean the node branch was skipped.
    expect(result.output.importMap['apps/web/src/main.mjs']).toEqual([
      'packages/shared/src/node.mjs',
    ]);
  });

  function dualConditionFixture(exports) {
    return {
      'package.json': JSON.stringify({ private: true, workspaces: ['packages/*'] }),
      'packages/shared/package.json': JSON.stringify({ name: '@acme/shared', exports }),
      'packages/shared/src/node.mjs': 'export const VERSION = 1;\n',
      'packages/shared/src/esm.mjs': 'export const VERSION = 2;\n',
      'apps/web/src/main.mjs': "import { VERSION } from '@acme/shared';\n",
    };
  }

  it('uses Node addon and module-sync exports for import and require', () => {
    const result = runFixture({
      'package.json': '{"workspaces":["packages/*"]}',
      'packages/shared/package.json': JSON.stringify({
        name: '@acme/shared',
        exports: {
          '.': { 'node-addons': './native.cjs', default: './fallback.cjs' },
          './sync': { 'module-sync': './sync.cjs', default: './fallback.cjs' },
        },
      }),
      'packages/shared/native.cjs': 'module.exports = 1;',
      'packages/shared/sync.cjs': 'module.exports = 2;',
      'packages/shared/fallback.cjs': 'module.exports = 3;',
      'src/importer.mjs': "import '@acme/shared'; import '@acme/shared/sync';",
      'src/consumer.cjs': "require('@acme/shared'); require('@acme/shared/sync');",
    });
    expect(result.status, result.stderr).toBe(0);
    const expected = [
      'packages/shared/native.cjs',
      process.features.require_module ? 'packages/shared/sync.cjs' : 'packages/shared/fallback.cjs',
    ].sort();
    expect(result.output.importMap['src/importer.mjs']).toEqual(expected);
    expect(result.output.importMap['src/consumer.cjs']).toEqual(expected);
  });

  it('evaluates active export conditions in manifest declaration order', () => {
    // Node walks condition keys in object order, so `node` declared before
    // `import` must select node.mjs; the old fixed ranking always picked
    // import and attributed the edge to the wrong implementation.
    const result = runFixture(dualConditionFixture({
      node: './src/node.mjs',
      import: './src/esm.mjs',
    }));

    expect(result.status, result.stderr).toBe(0);
    expect(result.output.importMap['apps/web/src/main.mjs']).toEqual([
      'packages/shared/src/node.mjs',
    ]);
  });

  it('selects the import target when it is declared before node', () => {
    // Control for the test above: the winner is manifest order, not a fixed
    // condition ranking, so reversing the keys reverses the resolved file.
    const result = runFixture(dualConditionFixture({
      import: './src/esm.mjs',
      node: './src/node.mjs',
    }));

    expect(result.status, result.stderr).toBe(0);
    expect(result.output.importMap['apps/web/src/main.mjs']).toEqual([
      'packages/shared/src/esm.mjs',
    ]);
  });

  it('prefers main over module for require() on packages without exports', () => {
    // Legacy dual-entry packages have no `exports`: `module` is the ESM entry
    // and `main` the CommonJS one. A require() consumer must get main, while
    // an ESM import keeps the historical source→module→main order.
    const result = runFixture({
      'package.json': JSON.stringify({ private: true, workspaces: ['packages/*', 'apps/*'] }),
      'packages/shared/package.json': JSON.stringify({
        name: '@acme/shared',
        module: './src/esm.mjs',
        main: './src/cjs.cjs',
      }),
      'packages/shared/src/esm.mjs': 'export const VERSION = 1;\n',
      'packages/shared/src/cjs.cjs': 'exports.VERSION = 1;\n',
      'apps/web/src/main.mjs': "import { VERSION } from '@acme/shared';\n",
      'apps/web/src/consumer.cjs': "const { VERSION } = require('@acme/shared');\n",
    });

    expect(result.status, result.stderr).toBe(0);
    expect(result.output.importMap['apps/web/src/main.mjs']).toEqual([
      'packages/shared/src/esm.mjs',
    ]);
    // require() prefers main (CJS) before module (ESM).
    expect(result.output.importMap['apps/web/src/consumer.cjs']).toEqual([
      'packages/shared/src/cjs.cjs',
    ]);
  });

  it('treats an array root exports list as the package root export', () => {
    // An array is a fallback target list for the root export; dropping it made
    // resolution fall through to the conventional src/index.ts (the decoy).
    const result = runFixture({
      'package.json': JSON.stringify({ private: true, workspaces: ['packages/*'] }),
      'packages/shared/package.json': JSON.stringify({
        name: '@acme/shared',
        exports: ['./src/public.ts', './src/other.ts'],
      }),
      'packages/shared/src/public.ts': 'export const VERSION = 1;\n',
      'packages/shared/src/other.ts': 'export const VERSION = 2;\n',
      'packages/shared/src/index.ts': 'export const VERSION = 3;\n',
      'apps/web/src/main.ts': "import { VERSION } from '@acme/shared';\n",
    });

    expect(result.status, result.stderr).toBe(0);
    // First array entry wins over later entries and the src/index decoy.
    expect(result.output.importMap['apps/web/src/main.ts']).toEqual([
      'packages/shared/src/public.ts',
    ]);
  });

  it('never resolves Node builtin modules to same-named workspace packages', () => {
    // Builtins always win over node_modules in Node, so a local workspace
    // package named `util` must not capture import 'util' (or builtin subpaths
    // such as 'util/types' / the node: prefix).
    const result = runFixture({
      'package.json': JSON.stringify({ private: true, workspaces: ['packages/*', 'apps/*'] }),
      'packages/util/package.json': JSON.stringify({ name: 'util', main: 'src/index.ts' }),
      'packages/util/src/index.ts': 'export const util = 1;\n',
      'packages/kit/package.json': JSON.stringify({ name: '@acme/kit', main: 'src/index.ts' }),
      'packages/kit/src/index.ts': 'export const kit = 1;\n',
      'apps/web/src/main.ts':
        "import util from 'util';\n" +
        "import { types } from 'util/types';\n" +
        "import fs from 'node:fs';\n" +
        "import { kit } from '@acme/kit';\n",
    });

    expect(result.status, result.stderr).toBe(0);
    // Only the real workspace package resolves; every builtin stays external.
    expect(result.output.importMap['apps/web/src/main.ts']).toEqual([
      'packages/kit/src/index.ts',
    ]);
  });

  it('still drops bare external imports when no workspace manifests exist', () => {
    // Regression guard: the workspace branch is consulted for every bare
    // specifier, so a project without workspace manifests must keep dropping
    // external packages instead of resolving them somewhere unexpected.
    const result = runFixture({
      'src/index.ts':
        "import express from 'express';\n" +
        "import { local } from './local';\n",
      'src/local.ts': 'export const local = 1;\n',
    });

    expect(result.status, result.stderr).toBe(0);
    expect(result.output.importMap['src/index.ts']).toEqual(['src/local.ts']);
    expect(result.output.stats.totalEdges).toBe(1);
  });
});

describe('extract-import-map.mjs — Python resolver', () => {
  it('resolves namespace package submodules in src layouts without creating package nodes', () => {
    const source = {
      'tests/test_namespace.py': 'from namespace_pkg import helper\nfrom namespace_pkg.deep import child\nfrom namespace_pkg import absent\n',
      'src/namespace_pkg/helper.py': 'VALUE = 42\n',
      'src/namespace_pkg/deep/child.py': 'VALUE = 43\n',
      'src/namespace_pkg/other.py': 'VALUE = 44\n',
    };
    projectRoot = setupTree(source);
    const result = runScript(projectRoot, { projectRoot, files: Object.keys(source).map(path => ({ path, language: 'python', fileCategory: 'code' })) });
    expect(result.status, result.stderr).toBe(0);
    expect(result.output.importMap['tests/test_namespace.py']).toEqual(['src/namespace_pkg/deep/child.py', 'src/namespace_pkg/helper.py']);
  });

  it('excludes relative self imports and stops at the first absolute module', async () => {
    const { resolvePythonImport } = await import(pathToFileURL(SCRIPT).href);
    const context = { fileSet: new Set(['src/main.py', 'main.py', 'src/helper.py']) };
    const importer = { path: 'src/main.py' };
    expect(resolvePythonImport('main', [], importer, context)).toEqual([]);
    expect(resolvePythonImport('.', ['main', 'helper'], importer, context)).toEqual(['src/helper.py']);
    expect(resolvePythonImport('.main', [], importer, context)).toEqual([]);
  });

  let projectRoot;

  afterEach(() => {
    if (projectRoot) {
      rmSync(projectRoot, { recursive: true, force: true });
      projectRoot = null;
    }
  });

  it('resolves python relative imports', () => {
    projectRoot = setupTree({
      'src/app.py': `from . import helpers\nfrom .utils import shout\nfrom ..core import boot\n`,
      'src/helpers.py': `def help(): pass\n`,
      'src/utils.py': `def shout(): pass\n`,
      'core.py': `def boot(): pass\n`,
    });

    const result = runScript(projectRoot, {
      projectRoot,
      files: [
        { path: 'src/app.py', language: 'python', fileCategory: 'code' },
        { path: 'src/helpers.py', language: 'python', fileCategory: 'code' },
        { path: 'src/utils.py', language: 'python', fileCategory: 'code' },
        { path: 'core.py', language: 'python', fileCategory: 'code' },
      ],
    });

    expect(result.status).toBe(0);
    // `from . import helpers` resolves `helpers` as a sibling submodule
    // (`src/helpers.py`) even though `src/__init__.py` is absent — PEP 328
    // implicit namespace packages don't require it. `from .utils import shout`
    // resolves to `src/utils.py`. `from ..core import boot` -> `core.py`.
    expect(result.output.importMap['src/app.py']).toEqual([
      'core.py',
      'src/helpers.py',
      'src/utils.py',
    ]);
  });

  it('resolves the submodule of `from pkg import submodule as alias` (#806)', () => {
    projectRoot = setupTree({
      'app/__init__.py': '',
      'app/routes/__init__.py': `from . import desk\n`,
      'app/routes/desk.py': `def handler():\n    return 1\n`,
      'app/routes/feed.py': `def handler():\n    return 2\n`,
      'main.py': `from app.routes import desk as desk_routes\n`,
      'app/routes/both.py': `from . import desk as d, feed\n`,
    });

    const result = runScript(projectRoot, {
      projectRoot,
      files: [
        'app/__init__.py',
        'app/routes/__init__.py',
        'app/routes/desk.py',
        'app/routes/feed.py',
        'main.py',
        'app/routes/both.py',
      ].map(path => ({ path, language: 'python', fileCategory: 'code' })),
    });

    expect(result.status).toBe(0);
    // The `as` clause only renames the binding: the edge still goes to the
    // submodule, exactly as `from app.routes import desk` resolves.
    expect(result.output.importMap['main.py']).toEqual([
      'app/routes/__init__.py',
      'app/routes/desk.py',
    ]);
    expect(result.output.importMap['app/routes/both.py']).toEqual([
      'app/routes/desk.py',
      'app/routes/feed.py',
    ]);
  });

  it('falls back to the package __init__.py for `from . import NAME` / `from .. import NAME` (#727)', () => {
    projectRoot = setupTree({
      'pkg/__init__.py': `class BaseAnalyzer:\n    pass\n`,
      'pkg/stats/__init__.py': `LIMIT = 10\n`,
      'pkg/core/__init__.py': `def boot():\n    return 1\n`,
      'pkg/stats/regression.py':
        `from .. import BaseAnalyzer\nfrom . import LIMIT\nfrom ..core import boot\n`,
      'pkg/stats/other.py': `from . import regression, LIMIT, MORE\n`,
      'lone/__init__.py': `from . import NAME\n`,
      'pkg/core/star.py': `from .. import *\n`,
    });

    const result = runScript(projectRoot, {
      projectRoot,
      files: [
        'pkg/__init__.py',
        'pkg/stats/__init__.py',
        'pkg/core/__init__.py',
        'pkg/stats/regression.py',
        'pkg/stats/other.py',
        'lone/__init__.py',
        'pkg/core/star.py',
      ].map(path => ({ path, language: 'python', fileCategory: 'code' })),
    });

    expect(result.status).toBe(0);
    // `from .. import *` binds from the parent package's __init__.py.
    expect(result.output.importMap['pkg/core/star.py']).toEqual(['pkg/__init__.py']);
    // The importer is its own package `__init__.py`: no self-edge.
    expect(result.output.importMap['lone/__init__.py'] ?? []).toEqual([]);
    expect(result.output.importMap['pkg/stats/regression.py']).toEqual([
      'pkg/__init__.py',
      'pkg/core/__init__.py',
      'pkg/stats/__init__.py',
    ]);
    // A submodule match still wins; the unresolved names collapse to one
    // edge to the package __init__.py.
    expect(result.output.importMap['pkg/stats/other.py']).toEqual([
      'pkg/stats/__init__.py',
      'pkg/stats/regression.py',
    ]);
  });

  // Regression for Codex review #2 on PR #204: `from . import x` was
  // dropped when no `__init__.py` was present at the importer's package
  // dir, because resolvePythonProbe gated specifier probing on the package
  // marker. Modern Python (PEP 420 namespace packages) commonly omits it.
  it('resolves `from . import x` for namespace packages (no __init__.py)', () => {
    projectRoot = setupTree({
      'src/svc/main.py':
        `from . import helpers, util\nfrom . import nested\n`,
      'src/svc/helpers.py': `def help(): pass\n`,
      'src/svc/util.py': `def u(): pass\n`,
      'src/svc/nested/__init__.py': `# package\n`,
      // Crucially: NO src/svc/__init__.py — namespace package
    });

    const result = runScript(projectRoot, {
      projectRoot,
      files: [
        { path: 'src/svc/main.py', language: 'python', fileCategory: 'code' },
        { path: 'src/svc/helpers.py', language: 'python', fileCategory: 'code' },
        { path: 'src/svc/util.py', language: 'python', fileCategory: 'code' },
        { path: 'src/svc/nested/__init__.py', language: 'python', fileCategory: 'code' },
      ],
    });

    expect(result.status).toBe(0);
    // All three siblings should resolve — helpers.py + util.py as direct
    // .py modules, nested/ as a package via its __init__.py.
    expect(result.output.importMap['src/svc/main.py']).toEqual([
      'src/svc/helpers.py',
      'src/svc/nested/__init__.py',
      'src/svc/util.py',
    ]);
  });

  it('resolves python absolute imports and __init__.py matching', () => {
    projectRoot = setupTree({
      'main.py': `import src.utils.formatter\nfrom src.utils import formatter\nfrom src import config\n`,
      'src/__init__.py': '',
      'src/utils/__init__.py': '',
      'src/utils/formatter.py': `def fmt(): pass\n`,
      'src/config.py': `DEBUG = True\n`,
    });

    const result = runScript(projectRoot, {
      projectRoot,
      files: [
        { path: 'main.py', language: 'python', fileCategory: 'code' },
        { path: 'src/__init__.py', language: 'python', fileCategory: 'code' },
        { path: 'src/utils/__init__.py', language: 'python', fileCategory: 'code' },
        { path: 'src/utils/formatter.py', language: 'python', fileCategory: 'code' },
        { path: 'src/config.py', language: 'python', fileCategory: 'code' },
      ],
    });

    expect(result.status).toBe(0);
    // `import src.utils.formatter` -> src/utils/formatter.py
    // `from src.utils import formatter` -> src/utils/__init__.py + src/utils/formatter.py
    // `from src import config` -> src/__init__.py + src/config.py
    expect(result.output.importMap['main.py']).toEqual([
      'src/__init__.py',
      'src/config.py',
      'src/utils/__init__.py',
      'src/utils/formatter.py',
    ]);
  });

  it('drops python external package imports', () => {
    projectRoot = setupTree({
      'app.py': `import os\nimport sys\nimport requests\nfrom datetime import datetime\nfrom .local import thing\n`,
      'local.py': `thing = 1\n`,
    });

    const result = runScript(projectRoot, {
      projectRoot,
      files: [
        { path: 'app.py', language: 'python', fileCategory: 'code' },
        { path: 'local.py', language: 'python', fileCategory: 'code' },
      ],
    });

    expect(result.status).toBe(0);
    // os/sys/requests/datetime are external; only ./local resolves.
    expect(result.output.importMap['app.py']).toEqual(['local.py']);
  });

  // Regression for #621: the absolute-import walk-up offered every ancestor
  // directory as a candidate sys.path root, including directories that hold
  // an `__init__.py`. Those are packages, and Python puts a package's PARENT
  // on sys.path — never the package itself. Offering one let a module inside
  // the package shadow the stdlib module of the same name, and let a module
  // resolve to itself.
  it('does not treat a package directory as a sys.path root', () => {
    projectRoot = setupTree({
      'service/app/__init__.py': `# package\n`,
      // `service/app/logging.py` shadows the stdlib `logging` module by name.
      'service/app/logging.py': `import logging\n`,
      // `service/` has no __init__.py -> legitimately a sys.path root, so
      // `from app.logging import ...` is still a real in-tree edge.
      'service/app/main.py': `from app.logging import get_logger\n`,
    });

    const result = runScript(projectRoot, {
      projectRoot,
      files: [
        { path: 'service/app/__init__.py', language: 'python', fileCategory: 'code' },
        { path: 'service/app/logging.py', language: 'python', fileCategory: 'code' },
        { path: 'service/app/main.py', language: 'python', fileCategory: 'code' },
      ],
    });

    expect(result.status).toBe(0);
    // `import logging` inside the package is the stdlib module: the in-tree
    // `service/app/logging.py` is not on sys.path, so there is no edge — and
    // above all no self-edge.
    expect(result.output.importMap['service/app/logging.py']).toEqual([]);
    // The genuine edge survives: `service/` is still a candidate root.
    expect(result.output.importMap['service/app/main.py']).toEqual([
      'service/app/logging.py',
    ]);
  });

  it('never resolves a python import to the importing file', () => {
    projectRoot = setupTree({
      // No __init__.py anywhere — PEP 420 namespace packages throughout.
      'src/svc/main.py': `import svc.main\nimport helpers\n`,
      'src/svc/helpers.py': `def help(): pass\n`,
    });

    const result = runScript(projectRoot, {
      projectRoot,
      files: [
        { path: 'src/svc/main.py', language: 'python', fileCategory: 'code' },
        { path: 'src/svc/helpers.py', language: 'python', fileCategory: 'code' },
      ],
    });

    expect(result.status).toBe(0);
    // `import svc.main` from `src/svc/main.py` resolves to itself under the
    // `src/` root; a module is never its own import target. `import helpers`
    // is the real sibling edge and must be kept.
    expect(result.output.importMap['src/svc/main.py']).toEqual([
      'src/svc/helpers.py',
    ]);
  });

  it('resolves absolute imports against the importers per-service root in multi-service repos', () => {
    // Mirrors microservices-demo: each service ships its own sibling files
    // under src/<service>/, and uses bare `import helpers` to reach them.
    // The probe MUST walk up from the importer's dir (not just probe
    // projectRoot). The same module name in two services must NOT cross-
    // resolve — importer-dir scope wins.
    projectRoot = setupTree({
      'src/svc_a/main.py':
        `import helpers\nfrom helpers import shout\n`,
      'src/svc_a/helpers.py':
        `def shout(): pass\n`,
      'src/svc_b/main.py':
        `import helpers\nfrom helpers import shout\n`,
      'src/svc_b/helpers.py':
        `def shout(): pass\n`,
    });

    const result = runScript(projectRoot, {
      projectRoot,
      files: [
        { path: 'src/svc_a/main.py', language: 'python', fileCategory: 'code' },
        { path: 'src/svc_a/helpers.py', language: 'python', fileCategory: 'code' },
        { path: 'src/svc_b/main.py', language: 'python', fileCategory: 'code' },
        { path: 'src/svc_b/helpers.py', language: 'python', fileCategory: 'code' },
      ],
    });

    expect(result.status).toBe(0);
    // Each service's main.py resolves to its OWN helpers.py — no cross-link.
    expect(result.output.importMap['src/svc_a/main.py']).toEqual([
      'src/svc_a/helpers.py',
    ]);
    expect(result.output.importMap['src/svc_a/main.py']).not.toContain(
      'src/svc_b/helpers.py',
    );
    expect(result.output.importMap['src/svc_b/main.py']).toEqual([
      'src/svc_b/helpers.py',
    ]);
    expect(result.output.importMap['src/svc_b/main.py']).not.toContain(
      'src/svc_a/helpers.py',
    );
  });

  it('resolves absolute imports from tests/ across Python src-layout roots (#816)', () => {
    projectRoot = setupTree({
      'pkg/src/mymod/__init__.py': '',
      'pkg/src/mymod/core.py': `def answer():\n    return 42\n`,
      'pkg/src/mymod/other.py': `from mymod.core import answer\n`,
      'pkg/tests/test_core.py': `from mymod.core import answer\n`,
      'pkg/tests/conftest.py': `from mymod import core\n`,
      'other_pkg/src/mymod/__init__.py': '',
      'other_pkg/src/mymod/core.py': `def answer():\n    return 99\n`,
      'other_pkg/tests/unit/test_core.py': `from mymod.core import answer\n`,
      // Project directory itself named `src` containing its own `src/` layout root.
      'components/src/src/mymod/__init__.py': '',
      'components/src/src/mymod/core.py': `def answer():\n    return 7\n`,
      'components/src/tests/test_core.py': `from mymod.core import answer\n`,
    });

    const result = runScript(projectRoot, {
      projectRoot,
      files: [
        'pkg/src/mymod/__init__.py',
        'pkg/src/mymod/core.py',
        'pkg/src/mymod/other.py',
        'pkg/tests/test_core.py',
        'pkg/tests/conftest.py',
        'other_pkg/src/mymod/__init__.py',
        'other_pkg/src/mymod/core.py',
        'other_pkg/tests/unit/test_core.py',
        'components/src/src/mymod/__init__.py',
        'components/src/src/mymod/core.py',
        'components/src/tests/test_core.py',
      ].map(path => ({ path, language: 'python', fileCategory: 'code' })),
    });

    expect(result.status).toBe(0);
    expect(result.output.importMap['pkg/src/mymod/other.py']).toEqual([
      'pkg/src/mymod/core.py',
    ]);
    expect(result.output.importMap['pkg/tests/test_core.py']).toEqual([
      'pkg/src/mymod/core.py',
    ]);
    expect(result.output.importMap['pkg/tests/conftest.py']).toEqual([
      'pkg/src/mymod/__init__.py',
      'pkg/src/mymod/core.py',
    ]);
    // Importer-scope precedence: each sub-package resolves to its own sibling
    // src/ root rather than leaking across packages.
    expect(result.output.importMap['other_pkg/tests/unit/test_core.py']).toEqual([
      'other_pkg/src/mymod/core.py',
    ]);
    expect(result.output.importMap['components/src/tests/test_core.py']).toEqual([
      'components/src/src/mymod/core.py',
    ]);
  });

  it('keeps direct ancestor precedence ahead of sibling src/ (#816)', () => {
    projectRoot = setupTree({
      'svc/helper.py': `VALUE = "direct"\n`,
      'svc/src/helper.py': `VALUE = "src"\n`,
      'svc/tests/test_precedence.py': `import helper\n`,
    });

    const result = runScript(projectRoot, {
      projectRoot,
      files: [
        'svc/helper.py',
        'svc/src/helper.py',
        'svc/tests/test_precedence.py',
      ].map(path => ({ path, language: 'python', fileCategory: 'code' })),
    });

    expect(result.status).toBe(0);
    // Direct ancestor `svc/helper.py` wins over sibling `svc/src/helper.py`.
    expect(result.output.importMap['svc/tests/test_precedence.py']).toEqual([
      'svc/helper.py',
    ]);
  });

  it('does not treat a Python package directory named src/ (with __init__.py) as a src-layout root (#816)', () => {
    projectRoot = setupTree({
      'src/__init__.py': '',
      'src/config.py': `DEBUG = True\n`,
      'tests/test_external.py': `import config\n`,
    });

    const result = runScript(projectRoot, {
      projectRoot,
      files: [
        'src/__init__.py',
        'src/config.py',
        'tests/test_external.py',
      ].map(path => ({ path, language: 'python', fileCategory: 'code' })),
    });

    expect(result.status).toBe(0);
    expect(result.output.importMap['tests/test_external.py']).toEqual([]);
  });
});

describe('extract-import-map.mjs — Go resolver', () => {
  let projectRoot;

  afterEach(() => {
    if (projectRoot) {
      rmSync(projectRoot, { recursive: true, force: true });
      projectRoot = null;
    }
  });

  it('resolves go imports by stripping the go.mod module prefix', () => {
    projectRoot = setupTree({
      'go.mod': `module github.com/foo/bar\n\ngo 1.21\n`,
      'main.go': `package main\n\nimport (\n\t"fmt"\n\t"github.com/foo/bar/util"\n\t"github.com/foo/bar/db"\n)\n\nfunc main() {\n\tfmt.Println(util.Hi())\n\tdb.Connect()\n}\n`,
      'util/hello.go': `package util\n\nfunc Hi() string { return "hi" }\n`,
      'util/world.go': `package util\n\nfunc World() string { return "world" }\n`,
      'db/db.go': `package db\n\nfunc Connect() {}\n`,
    });

    const result = runScript(projectRoot, {
      projectRoot,
      files: [
        { path: 'go.mod', language: 'config', fileCategory: 'config' },
        { path: 'main.go', language: 'go', fileCategory: 'code' },
        { path: 'util/hello.go', language: 'go', fileCategory: 'code' },
        { path: 'util/world.go', language: 'go', fileCategory: 'code' },
        { path: 'db/db.go', language: 'go', fileCategory: 'code' },
      ],
    });

    expect(result.status).toBe(0);
    // `github.com/foo/bar/util` -> all .go files under util/
    // `github.com/foo/bar/db` -> all .go files under db/
    // `fmt` is stdlib (no module prefix match) -> dropped
    expect(result.output.importMap['main.go']).toEqual([
      'db/db.go',
      'util/hello.go',
      'util/world.go',
    ]);
  });

  it('resolves per-service imports in a multi-go.mod monorepo', () => {
    // Mirrors Google's microservices-demo layout: every service ships its
    // own go.mod, so the resolver MUST dispatch per-importer to the nearest
    // ancestor module. Imports of a SIBLING module (a's file importing b's
    // package) must be classified as external — from a's perspective, b is
    // a third-party dependency.
    projectRoot = setupTree({
      'src/a/go.mod': `module github.com/org/a\n\ngo 1.21\n`,
      'src/a/main.go':
        `package main\n\nimport (\n\t"github.com/org/a/sub"\n\t"github.com/org/b/sub"\n)\n\nfunc main() { sub.X() }\n`,
      'src/a/sub/sub.go':
        `package sub\n\nfunc X() {}\n`,
      'src/b/go.mod': `module github.com/org/b\n\ngo 1.21\n`,
      'src/b/main.go':
        `package main\n\nimport (\n\t"github.com/org/b/sub"\n)\n\nfunc main() { sub.Y() }\n`,
      'src/b/sub/sub.go':
        `package sub\n\nfunc Y() {}\n`,
    });

    const result = runScript(projectRoot, {
      projectRoot,
      files: [
        { path: 'src/a/go.mod', language: 'config', fileCategory: 'config' },
        { path: 'src/a/main.go', language: 'go', fileCategory: 'code' },
        { path: 'src/a/sub/sub.go', language: 'go', fileCategory: 'code' },
        { path: 'src/b/go.mod', language: 'config', fileCategory: 'config' },
        { path: 'src/b/main.go', language: 'go', fileCategory: 'code' },
        { path: 'src/b/sub/sub.go', language: 'go', fileCategory: 'code' },
      ],
    });

    expect(result.status).toBe(0);
    // a/main resolves its own a/sub but NOT b/sub (b is external from a's
    // module's perspective — different go.mod).
    expect(result.output.importMap['src/a/main.go']).toEqual([
      'src/a/sub/sub.go',
    ]);
    // b/main resolves its own b/sub.
    expect(result.output.importMap['src/b/main.go']).toEqual([
      'src/b/sub/sub.go',
    ]);
  });

  it('emits a one-time Warning: when a .go file has no ancestor go.mod', () => {
    // A .go file outside any module. Multiple module-prefix imports should
    // produce ONE warning (deduped by importer path), and the importMap
    // entry stays empty.
    projectRoot = setupTree({
      'orphan/main.go':
        `package main\n\nimport (\n\t"github.com/foo/bar/util"\n\t"github.com/foo/bar/db"\n)\n\nfunc main() {}\n`,
    });

    const result = runScript(projectRoot, {
      projectRoot,
      files: [
        { path: 'orphan/main.go', language: 'go', fileCategory: 'code' },
      ],
    });

    expect(result.status).toBe(0);
    expect(result.output.importMap['orphan/main.go']).toEqual([]);
    const goModWarnings = result.stderr
      .split('\n')
      .filter(l => l.includes('no ancestor go.mod'));
    expect(goModWarnings).toHaveLength(1);
    expect(goModWarnings[0]).toMatch(
      /Warning: extract-import-map: Go file orphan\/main\.go has no ancestor go\.mod/,
    );
    expect(goModWarnings[0]).toMatch(/module-prefix imports skipped/);
  });
});

describe('extract-import-map.mjs — Java resolver', () => {
  let projectRoot;

  afterEach(() => {
    if (projectRoot) {
      rmSync(projectRoot, { recursive: true, force: true });
      projectRoot = null;
    }
  });

  it('resolves java dotted imports via suffix probe', () => {
    projectRoot = setupTree({
      'src/main/java/com/example/App.java':
        `package com.example;\n\nimport com.example.foo.Bar;\nimport com.example.util.Helper;\n\npublic class App { }\n`,
      'src/main/java/com/example/foo/Bar.java':
        `package com.example.foo;\n\npublic class Bar { }\n`,
      'src/main/java/com/example/util/Helper.java':
        `package com.example.util;\n\npublic class Helper { }\n`,
    });

    const result = runScript(projectRoot, {
      projectRoot,
      files: [
        { path: 'src/main/java/com/example/App.java', language: 'java', fileCategory: 'code' },
        { path: 'src/main/java/com/example/foo/Bar.java', language: 'java', fileCategory: 'code' },
        { path: 'src/main/java/com/example/util/Helper.java', language: 'java', fileCategory: 'code' },
      ],
    });

    expect(result.status).toBe(0);
    expect(result.output.importMap['src/main/java/com/example/App.java']).toEqual([
      'src/main/java/com/example/foo/Bar.java',
      'src/main/java/com/example/util/Helper.java',
    ]);
  });

  it('drops java external imports (java.util, etc.)', () => {
    projectRoot = setupTree({
      'src/x/App.java':
        `package x;\nimport java.util.List;\nimport java.io.IOException;\nimport x.Local;\npublic class App { }\n`,
      'src/x/Local.java':
        `package x;\npublic class Local { }\n`,
    });

    const result = runScript(projectRoot, {
      projectRoot,
      files: [
        { path: 'src/x/App.java', language: 'java', fileCategory: 'code' },
        { path: 'src/x/Local.java', language: 'java', fileCategory: 'code' },
      ],
    });

    expect(result.status).toBe(0);
    // java.util/java.io are external (no project file matches the suffix);
    // x.Local maps via suffix to src/x/Local.java.
    expect(result.output.importMap['src/x/App.java']).toEqual(['src/x/Local.java']);
  });

  it('resolves static-member and nested-class imports to their enclosing file', () => {
    projectRoot = setupTree({
      'src/main/java/com/example/App.java':
        `package com.example;\n\nimport static com.example.util.Util.helper;\nimport com.example.model.Outer.Inner;\n\npublic class App { }\n`,
      'src/main/java/com/example/util/Util.java':
        `package com.example.util;\n\npublic final class Util { public static void helper() {} }\n`,
      'src/main/java/com/example/model/Outer.java':
        `package com.example.model;\n\npublic class Outer { public static class Inner {} }\n`,
    });

    const result = runScript(projectRoot, {
      projectRoot,
      files: [
        { path: 'src/main/java/com/example/App.java', language: 'java', fileCategory: 'code' },
        { path: 'src/main/java/com/example/util/Util.java', language: 'java', fileCategory: 'code' },
        { path: 'src/main/java/com/example/model/Outer.java', language: 'java', fileCategory: 'code' },
      ],
    });

    expect(result.status).toBe(0);
    // `...Util.helper` and `...Outer.Inner` name a member / nested type rather
    // than a file; the dependency belongs to the enclosing top-level class.
    expect([...result.output.importMap['src/main/java/com/example/App.java']].sort()).toEqual([
      'src/main/java/com/example/model/Outer.java',
      'src/main/java/com/example/util/Util.java',
    ]);
  });
});

describe('extract-import-map.mjs — Kotlin resolver', () => {
  let projectRoot;

  afterEach(() => {
    if (projectRoot) {
      rmSync(projectRoot, { recursive: true, force: true });
      projectRoot = null;
    }
  });

  it('resolves kotlin dotted imports via suffix probe', () => {
    projectRoot = setupTree({
      'src/main/kotlin/com/example/Main.kt':
        `package com.example\n\nimport com.example.foo.Bar\nimport com.example.util.Helper\n\nfun main() { }\n`,
      'src/main/kotlin/com/example/foo/Bar.kt':
        `package com.example.foo\n\nclass Bar\n`,
      'src/main/kotlin/com/example/util/Helper.kt':
        `package com.example.util\n\nobject Helper\n`,
    });

    const result = runScript(projectRoot, {
      projectRoot,
      files: [
        { path: 'src/main/kotlin/com/example/Main.kt', language: 'kotlin', fileCategory: 'code' },
        { path: 'src/main/kotlin/com/example/foo/Bar.kt', language: 'kotlin', fileCategory: 'code' },
        { path: 'src/main/kotlin/com/example/util/Helper.kt', language: 'kotlin', fileCategory: 'code' },
      ],
    });

    expect(result.status).toBe(0);
    expect(result.output.importMap['src/main/kotlin/com/example/Main.kt']).toEqual([
      'src/main/kotlin/com/example/foo/Bar.kt',
      'src/main/kotlin/com/example/util/Helper.kt',
    ]);
  });
});

describe('extract-import-map.mjs — Scala resolver', () => {
  let projectRoot;

  afterEach(() => {
    if (projectRoot) {
      rmSync(projectRoot, { recursive: true, force: true });
      projectRoot = null;
    }
  });

  it('resolves plain, selector-list, and package-object imports', () => {
    projectRoot = setupTree({
      'src/main/scala/com/example/Main.scala':
        `package com.example\n\nimport com.example.foo.Bar\nimport com.example.util.{Helper, Other}\nimport com.example.model._\n\nobject Main\n`,
      'src/main/scala/com/example/foo/Bar.scala':
        `package com.example.foo\n\nclass Bar\n`,
      'src/main/scala/com/example/util/Helper.scala':
        `package com.example.util\n\nobject Helper\n`,
      'src/main/scala/com/example/util/Other.scala':
        `package com.example.util\n\nobject Other\n`,
      'src/main/scala/com/example/model/package.scala':
        `package com.example\n\npackage object model\n`,
      'src/main/scala/com/example/model/User.scala':
        `package com.example.model\n\ncase class User(id: Long)\n`,
      'src/main/scala/com/example/model/Order.scala':
        `package com.example.model\n\ncase class Order(id: Long)\n`,
    });

    const files = [
      { path: 'src/main/scala/com/example/Main.scala', language: 'scala', fileCategory: 'code' },
      { path: 'src/main/scala/com/example/foo/Bar.scala', language: 'scala', fileCategory: 'code' },
      { path: 'src/main/scala/com/example/util/Helper.scala', language: 'scala', fileCategory: 'code' },
      { path: 'src/main/scala/com/example/util/Other.scala', language: 'scala', fileCategory: 'code' },
      { path: 'src/main/scala/com/example/model/package.scala', language: 'scala', fileCategory: 'code' },
      { path: 'src/main/scala/com/example/model/User.scala', language: 'scala', fileCategory: 'code' },
      { path: 'src/main/scala/com/example/model/Order.scala', language: 'scala', fileCategory: 'code' },
    ];

    const result = runScript(projectRoot, { projectRoot, files });

    expect(result.status).toBe(0);
    expect(result.output.importMap['src/main/scala/com/example/Main.scala']).toEqual([
      'src/main/scala/com/example/foo/Bar.scala',
      'src/main/scala/com/example/model/Order.scala',
      'src/main/scala/com/example/model/User.scala',
      'src/main/scala/com/example/model/package.scala',
      'src/main/scala/com/example/util/Helper.scala',
      'src/main/scala/com/example/util/Other.scala',
    ]);
  });

  it('resolves renamed selector imports by original source names', () => {
    projectRoot = setupTree({
      'src/main/scala/com/example/Main.scala':
        `package com.example\n\nimport com.example.util.{Helper => H, Other as O}\n\nobject Main\n`,
      'src/main/scala/com/example/util/Helper.scala':
        `package com.example.util\n\nobject Helper\n`,
      'src/main/scala/com/example/util/Other.scala':
        `package com.example.util\n\nobject Other\n`,
    });

    const result = runScript(projectRoot, {
      projectRoot,
      files: [
        { path: 'src/main/scala/com/example/Main.scala', language: 'scala', fileCategory: 'code' },
        { path: 'src/main/scala/com/example/util/Helper.scala', language: 'scala', fileCategory: 'code' },
        { path: 'src/main/scala/com/example/util/Other.scala', language: 'scala', fileCategory: 'code' },
      ],
    });

    expect(result.status).toBe(0);
    expect(result.output.importMap['src/main/scala/com/example/Main.scala']).toEqual([
      'src/main/scala/com/example/util/Helper.scala',
      'src/main/scala/com/example/util/Other.scala',
    ]);
  });

  it('does not add package.scala when a plain import resolves directly', () => {
    projectRoot = setupTree({
      'src/main/scala/com/example/Main.scala':
        `package com.example\n\nimport com.example.pkg.Bar\n\nobject Main\n`,
      'src/main/scala/com/example/pkg/Bar.scala':
        `package com.example.pkg\n\nclass Bar\n`,
      'src/main/scala/com/example/pkg/package.scala':
        `package com.example\n\npackage object pkg { val defaultTimeout = 30 }\n`,
    });

    const result = runScript(projectRoot, {
      projectRoot,
      files: [
        { path: 'src/main/scala/com/example/Main.scala', language: 'scala', fileCategory: 'code' },
        { path: 'src/main/scala/com/example/pkg/Bar.scala', language: 'scala', fileCategory: 'code' },
        { path: 'src/main/scala/com/example/pkg/package.scala', language: 'scala', fileCategory: 'code' },
      ],
    });

    expect(result.status).toBe(0);
    expect(result.output.importMap['src/main/scala/com/example/Main.scala']).toEqual([
      'src/main/scala/com/example/pkg/Bar.scala',
    ]);
  });

  it('resolves imports to .sc Scala script targets', () => {
    projectRoot = setupTree({
      'src/main/scala/com/example/Main.scala':
        `package com.example\n\nimport com.example.scripts.Task\n\nobject Main\n`,
      'src/main/scala/com/example/scripts/Task.sc':
        `package com.example.scripts\n\nobject Task\n`,
    });

    const result = runScript(projectRoot, {
      projectRoot,
      files: [
        { path: 'src/main/scala/com/example/Main.scala', language: 'scala', fileCategory: 'code' },
        { path: 'src/main/scala/com/example/scripts/Task.sc', language: 'scala', fileCategory: 'code' },
      ],
    });

    expect(result.status).toBe(0);
    expect(result.output.importMap['src/main/scala/com/example/Main.scala']).toEqual([
      'src/main/scala/com/example/scripts/Task.sc',
    ]);
  });

  it('drops scala external imports (cats.effect, scala.concurrent, etc.)', () => {
    projectRoot = setupTree({
      'src/app/App.scala':
        `package app\n\nimport cats.effect.IO\nimport scala.concurrent.Future\nimport app.Local\n\nobject App\n`,
      'src/app/Local.scala':
        `package app\n\nclass Local\n`,
    });

    const result = runScript(projectRoot, {
      projectRoot,
      files: [
        { path: 'src/app/App.scala', language: 'scala', fileCategory: 'code' },
        { path: 'src/app/Local.scala', language: 'scala', fileCategory: 'code' },
      ],
    });

    expect(result.status).toBe(0);
    // cats.effect/scala.concurrent are external (no project file matches);
    // app.Local maps via suffix to src/app/Local.scala.
    expect(result.output.importMap['src/app/App.scala']).toEqual(['src/app/Local.scala']);
  });
});

describe('extract-import-map.mjs — C# resolver', () => {
  let projectRoot;

  afterEach(() => {
    if (projectRoot) {
      rmSync(projectRoot, { recursive: true, force: true });
      projectRoot = null;
    }
  });

  it('resolves C# dependencies from unambiguous declared type references', () => {
    projectRoot = setupTree({
      'Program.cs':
        `using MyApp.Services;\nusing MyApp.Repositories;\n\nnamespace MyApp.Controllers;\npublic class Program(IFooService service) : BaseProgram {\n  private readonly IRepository _repository;\n  public void Run(IRepository repository) { }\n}\n`,
      'Services/IFooService.cs':
        `namespace MyApp.Services; public interface IFooService { void Run(); }\n`,
      'Repositories/IRepository.cs':
        `namespace MyApp.Repositories; public interface IRepository { void Save(); }\n`,
      'BaseProgram.cs':
        `namespace MyApp.Controllers; public class BaseProgram { }\n`,
      'Services/Unused.cs':
        `namespace MyApp.Services; public class Unused { }\n`,
    });

    const result = runScript(projectRoot, {
      projectRoot,
      files: [
        { path: 'Program.cs', language: 'csharp', fileCategory: 'code' },
        { path: 'Services/IFooService.cs', language: 'csharp', fileCategory: 'code' },
        { path: 'Repositories/IRepository.cs', language: 'csharp', fileCategory: 'code' },
        { path: 'BaseProgram.cs', language: 'csharp', fileCategory: 'code' },
        { path: 'Services/Unused.cs', language: 'csharp', fileCategory: 'code' },
      ],
    });

    expect(result.status).toBe(0);
    expect(result.output.importMap['Program.cs']).toEqual([
      'BaseProgram.cs',
      'Repositories/IRepository.cs',
      'Services/IFooService.cs',
    ]);
    expect(result.output.importMap['Program.cs']).not.toContain('Services/Unused.cs');
  });

  it('resolves AST type references across declarations, generics, aliases, and local expressions', () => {
    const sources = {
      'Consumer.cs': `using Models;\nusing Alias = Models.Payload;\nnamespace App;\n[Audit]\npublic class Consumer<T> {\npublic List<Payload> Items { get; set; }\npublic Result Run(Alias value) { var local = new Created(); return default(Result); }\npublic Outer.Inner Nested { get; set; }\npublic T Generic { get; set; }\npublic Choice State { get; set; }\nstring text = "Unrelated /* never */";\n}`,
      'Models.cs': 'namespace Models; public class Payload {} public class Result {} public class Created {} public class Outer { public class Inner {} } public enum Choice { First }',
      'Attributes.cs': 'namespace App; public class AuditAttribute : System.Attribute {}',
      'Unrelated.cs': 'namespace Models; public class Unrelated {} public class T {} public class List {}',
    };
    projectRoot = setupTree(sources);
    const result = runScript(projectRoot, { projectRoot, files: Object.keys(sources).map(path => ({ path, language: 'csharp', fileCategory: 'code' })) });
    expect(result.status, result.stderr).toBe(0);
    expect(result.output.importMap['Consumer.cs']).toEqual(['Attributes.cs', 'Models.cs']);
  });

  it('uses the nearest namespace and resolves all parts of a partial declaration', () => {
    const sources = {
      'Consumer.cs': 'using Imported; namespace App.Inner; public class Consumer { public Shared Value { get; set; } public Part Data { get; set; } }',
      'Near.cs': 'namespace App; public class Shared {}',
      'Far.cs': 'namespace Imported; public class Shared {}',
      'Part1.cs': 'namespace App; public partial class Part {}',
      'Part2.cs': 'namespace App; public partial class Part {}',
    };
    projectRoot = setupTree(sources);
    const result = runScript(projectRoot, { projectRoot, files: Object.keys(sources).map(path => ({ path, language: 'csharp', fileCategory: 'code' })) });
    expect(result.status, result.stderr).toBe(0);
    expect(result.output.importMap['Consumer.cs']).toEqual(['Near.cs', 'Part1.cs', 'Part2.cs']);
  });

  it('keeps reopened namespace using directives scoped and distinguishes generic arity', () => {
    const sources = {
      'Consumer.cs': 'namespace App {\nusing Models;\nclass First { Payload value; }\n}\nnamespace App {\nclass Second { Payload missing; global::Models.Box<global::Models.Payload> box; }\n}',
      'Payload.cs': 'namespace Models; public class Payload {}',
      'Generic.cs': 'namespace Models; public class Box<T> {}',
      'Plain.cs': 'namespace Models; public class Box {}',
      'Hidden.cs': 'namespace App.Models; public class Payload {}',
      'Second.cs': 'namespace App { public class Second { Payload missing; } }',
    };
    projectRoot = setupTree(sources);
    const result = runScript(projectRoot, { projectRoot, files: Object.keys(sources).map(path => ({ path, language: 'csharp', fileCategory: 'code' })) });
    expect(result.status, result.stderr).toBe(0);
    expect(result.output.importMap['Consumer.cs']).toEqual(['Generic.cs', 'Hidden.cs', 'Payload.cs']);
    expect(result.output.importMap['Second.cs']).toEqual([]);
  });

  it('does not resolve ordinary C# namespace using directives by fan-out or file probing', () => {
    projectRoot = setupTree({
      'Program.cs':
        `using MyApp.Services;\n\nnamespace MyApp.Controllers;\npublic class Program { }\n`,
      'Services/Foo.cs':
        `namespace MyApp.Services; public class Foo { }\n`,
      'Services/Bar.cs':
        `namespace MyApp.Services; public class Bar { }\n`,
    });

    const result = runScript(projectRoot, {
      projectRoot,
      files: [
        { path: 'Program.cs', language: 'csharp', fileCategory: 'code' },
        { path: 'Services/Foo.cs', language: 'csharp', fileCategory: 'code' },
        { path: 'Services/Bar.cs', language: 'csharp', fileCategory: 'code' },
      ],
    });

    expect(result.status).toBe(0);
    expect(result.output.importMap['Program.cs']).toEqual([]);
  });

  it('skips ambiguous C# type references', () => {
    projectRoot = setupTree({
      'Program.cs':
        `using A;\nusing B;\n\nnamespace App;\npublic class Program(IFoo foo) { }\n`,
      'A/IFoo.cs':
        `namespace A; public interface IFoo { }\n`,
      'B/IFoo.cs':
        `namespace B; public interface IFoo { }\n`,
    });

    const result = runScript(projectRoot, {
      projectRoot,
      files: [
        { path: 'Program.cs', language: 'csharp', fileCategory: 'code' },
        { path: 'A/IFoo.cs', language: 'csharp', fileCategory: 'code' },
        { path: 'B/IFoo.cs', language: 'csharp', fileCategory: 'code' },
      ],
    });

    expect(result.status).toBe(0);
    expect(result.output.importMap['Program.cs']).toEqual([]);
  });

  it('does not treat C# alias or static using directives as namespace imports', () => {
    projectRoot = setupTree({
      'Services/Service.cs':
        `using static System.Math;\nusing Repo = App.Repositories;\n\nnamespace App.Services;\npublic class Service(IRepository repository) { }\n`,
      'Repositories/IRepository.cs':
        `namespace App.Repositories; public interface IRepository { }\n`,
    });

    const result = runScript(projectRoot, {
      projectRoot,
      files: [
        { path: 'Services/Service.cs', language: 'csharp', fileCategory: 'code' },
        { path: 'Repositories/IRepository.cs', language: 'csharp', fileCategory: 'code' },
      ],
    });

    expect(result.status).toBe(0);
    expect(result.output.importMap['Services/Service.cs']).toEqual([]);
  });

  it('resolves C# dependencies from using directives inside block namespaces', () => {
    projectRoot = setupTree({
      'Services/Service.cs':
        `namespace App.Services {\n  using App.Repositories;\n  public class Service(IRepository repository) { }\n}\n`,
      'Repositories/IRepository.cs':
        `namespace App.Repositories; public interface IRepository { }\n`,
    });

    const result = runScript(projectRoot, {
      projectRoot,
      files: [
        { path: 'Services/Service.cs', language: 'csharp', fileCategory: 'code' },
        { path: 'Repositories/IRepository.cs', language: 'csharp', fileCategory: 'code' },
      ],
    });

    expect(result.status).toBe(0);
    expect(result.output.importMap['Services/Service.cs']).toEqual([
      'Repositories/IRepository.cs',
    ]);
  });

  it('applies C# global using directives across files', () => {
    projectRoot = setupTree({
      'GlobalUsings.cs':
        `global using App.Repositories;\nglobal using static System.Math;\n`,
      'Services/Service.cs':
        `namespace App.Services;\npublic class Service(IRepository repository) { }\n`,
      'Repositories/IRepository.cs':
        `namespace App.Repositories; public interface IRepository { }\n`,
    });

    const result = runScript(projectRoot, {
      projectRoot,
      files: [
        { path: 'GlobalUsings.cs', language: 'csharp', fileCategory: 'code' },
        { path: 'Services/Service.cs', language: 'csharp', fileCategory: 'code' },
        { path: 'Repositories/IRepository.cs', language: 'csharp', fileCategory: 'code' },
      ],
    });

    expect(result.status).toBe(0);
    expect(result.output.importMap['Services/Service.cs']).toEqual([
      'Repositories/IRepository.cs',
    ]);
  });

  it('scopes C# global using directives to their .csproj project', () => {
    projectRoot = setupTree({
      'ProjectA/ProjectA.csproj': '<Project Sdk="Microsoft.NET.Sdk" />\n',
      'ProjectA/GlobalUsings.cs':
        `global using ProjectA.Repositories;\n`,
      'ProjectA/Services/Service.cs':
        `namespace ProjectA.Services;\npublic class Service(IRepository repository) { }\n`,
      'ProjectA/Repositories/IRepository.cs':
        `namespace ProjectA.Repositories; public interface IRepository { }\n`,
      'ProjectB/ProjectB.csproj': '<Project Sdk="Microsoft.NET.Sdk" />\n',
      'ProjectB/Services/Service.cs':
        `namespace ProjectB.Services;\npublic class Service(IRepository repository) { }\n`,
    });

    const result = runScript(projectRoot, {
      projectRoot,
      files: [
        { path: 'ProjectA/ProjectA.csproj', language: 'xml', fileCategory: 'config' },
        { path: 'ProjectA/GlobalUsings.cs', language: 'csharp', fileCategory: 'code' },
        { path: 'ProjectA/Services/Service.cs', language: 'csharp', fileCategory: 'code' },
        { path: 'ProjectA/Repositories/IRepository.cs', language: 'csharp', fileCategory: 'code' },
        { path: 'ProjectB/ProjectB.csproj', language: 'xml', fileCategory: 'config' },
        { path: 'ProjectB/Services/Service.cs', language: 'csharp', fileCategory: 'code' },
      ],
    });

    expect(result.status).toBe(0);
    expect(result.output.importMap['ProjectA/Services/Service.cs']).toEqual([
      'ProjectA/Repositories/IRepository.cs',
    ]);
    expect(result.output.importMap['ProjectB/Services/Service.cs']).toEqual([]);
  });
});

describe('extract-import-map.mjs — Ruby resolver', () => {
  let projectRoot;

  afterEach(() => {
    if (projectRoot) {
      rmSync(projectRoot, { recursive: true, force: true });
      projectRoot = null;
    }
  });

  it('resolves ruby require_relative + require load-path probes', () => {
    projectRoot = setupTree({
      'app/controllers/users_controller.rb':
        `require_relative '../helpers/auth'\nrequire 'shared/logger'\nrequire 'json'\n\nclass UsersController\nend\n`,
      'app/helpers/auth.rb':
        `module Auth\nend\n`,
      'lib/shared/logger.rb':
        `module Shared\n  module Logger\n  end\nend\n`,
    });

    const result = runScript(projectRoot, {
      projectRoot,
      files: [
        { path: 'app/controllers/users_controller.rb', language: 'ruby', fileCategory: 'code' },
        { path: 'app/helpers/auth.rb', language: 'ruby', fileCategory: 'code' },
        { path: 'lib/shared/logger.rb', language: 'ruby', fileCategory: 'code' },
      ],
    });

    expect(result.status).toBe(0);
    // require_relative '../helpers/auth' -> app/helpers/auth.rb
    // require 'shared/logger' -> lib/shared/logger.rb (load-path probe)
    // require 'json' -> external (no project file)
    expect(result.output.importMap['app/controllers/users_controller.rb']).toEqual([
      'app/helpers/auth.rb',
      'lib/shared/logger.rb',
    ]);
  });
});

describe('extract-import-map.mjs — PHP resolver', () => {
  let projectRoot;

  afterEach(() => {
    if (projectRoot) {
      rmSync(projectRoot, { recursive: true, force: true });
      projectRoot = null;
    }
  });

  it('resolves php use directives via composer.json PSR-4 autoload', () => {
    projectRoot = setupTree({
      'composer.json': JSON.stringify({
        autoload: {
          'psr-4': {
            'App\\': 'src/',
            'App\\Tests\\': 'tests/',
          },
        },
      }),
      'src/Http/Controller.php':
        `<?php\nnamespace App\\Http;\n\nuse App\\Models\\User;\nuse App\\Util\\Logger;\nuse Symfony\\Component\\HttpFoundation\\Request;\n\nclass Controller { }\n`,
      'src/Models/User.php':
        `<?php\nnamespace App\\Models;\nclass User { }\n`,
      'src/Util/Logger.php':
        `<?php\nnamespace App\\Util;\nclass Logger { }\n`,
    });

    const result = runScript(projectRoot, {
      projectRoot,
      files: [
        { path: 'composer.json', language: 'json', fileCategory: 'config' },
        { path: 'src/Http/Controller.php', language: 'php', fileCategory: 'code' },
        { path: 'src/Models/User.php', language: 'php', fileCategory: 'code' },
        { path: 'src/Util/Logger.php', language: 'php', fileCategory: 'code' },
      ],
    });

    expect(result.status).toBe(0);
    // App\Models\User -> src/Models/User.php (App\ -> src/)
    // App\Util\Logger -> src/Util/Logger.php
    // Symfony\... -> external (no autoload entry)
    expect(result.output.importMap['src/Http/Controller.php']).toEqual([
      'src/Models/User.php',
      'src/Util/Logger.php',
    ]);
  });

  it('resolves per-package composer.json PSR-4 without cross-package leakage', () => {
    // Multi-package Composer layout (think: Symfony or Laravel-style mono
    // with package-scoped autoload). Each package's composer.json declares
    // its own PSR-4 namespace. Cross-package `use` should NOT resolve via
    // a sibling's autoload — that's exactly the silent miscompile the
    // single-root assumption would introduce.
    projectRoot = setupTree({
      'packages/foo/composer.json': JSON.stringify({
        autoload: { 'psr-4': { 'App\\Foo\\': 'src/' } },
      }),
      'packages/foo/src/X.php':
        `<?php\nnamespace App\\Foo;\n\nuse App\\Foo\\Y;\n` +
        `use App\\Bar\\Z;\n` + // must NOT resolve from foo
        `class X { }\n`,
      'packages/foo/src/Y.php':
        `<?php\nnamespace App\\Foo;\nclass Y { }\n`,
      'packages/bar/composer.json': JSON.stringify({
        autoload: { 'psr-4': { 'App\\Bar\\': 'src/' } },
      }),
      'packages/bar/src/Z.php':
        `<?php\nnamespace App\\Bar;\nclass Z { }\n`,
    });

    const result = runScript(projectRoot, {
      projectRoot,
      files: [
        { path: 'packages/foo/composer.json', language: 'json', fileCategory: 'config' },
        { path: 'packages/foo/src/X.php', language: 'php', fileCategory: 'code' },
        { path: 'packages/foo/src/Y.php', language: 'php', fileCategory: 'code' },
        { path: 'packages/bar/composer.json', language: 'json', fileCategory: 'config' },
        { path: 'packages/bar/src/Z.php', language: 'php', fileCategory: 'code' },
      ],
    });

    expect(result.status).toBe(0);
    // foo/src/X.php resolves App\Foo\Y -> packages/foo/src/Y.php only.
    // The App\Bar\Z `use` is unresolvable from foo's perspective (foo's
    // composer.json has no App\Bar entry).
    expect(result.output.importMap['packages/foo/src/X.php']).toEqual([
      'packages/foo/src/Y.php',
    ]);
    expect(result.output.importMap['packages/foo/src/X.php']).not.toContain(
      'packages/bar/src/Z.php',
    );
  });

  // Regression: Composer's fallback autoload mapping `"psr-4": {"": "src/"}`
  // means "any namespace resolves under src/". Earlier code appended `\` to
  // every prefix (so `""` became `"\\"`, matching nothing) AND the
  // longest-prefix loop initialized bestPrefix to `''` and required
  // strict `>` — so even when the empty prefix WAS preserved it could
  // never win. Both fixes are required for this test to pass. Caught by
  // Codex review on PR #204.
  it('resolves PSR-4 empty-prefix fallback ("": "src/")', () => {
    projectRoot = setupTree({
      'composer.json': JSON.stringify({
        autoload: {
          'psr-4': { '': 'src/' },
        },
      }),
      'src/Foo/Bar.php':
        `<?php\nnamespace Foo;\n\nuse Foo\\Baz;\n\nclass Bar { }\n`,
      'src/Foo/Baz.php':
        `<?php\nnamespace Foo;\nclass Baz { }\n`,
    });

    const result = runScript(projectRoot, {
      projectRoot,
      files: [
        { path: 'composer.json', language: 'json', fileCategory: 'config' },
        { path: 'src/Foo/Bar.php', language: 'php', fileCategory: 'code' },
        { path: 'src/Foo/Baz.php', language: 'php', fileCategory: 'code' },
      ],
    });

    expect(result.status).toBe(0);
    // Empty prefix means `Foo\Baz` -> `src/Foo/Baz.php` directly.
    expect(result.output.importMap['src/Foo/Bar.php']).toEqual([
      'src/Foo/Baz.php',
    ]);
  });
});

describe('extract-import-map.mjs — Rust resolver', () => {
  let projectRoot;

  afterEach(() => {
    if (projectRoot) {
      rmSync(projectRoot, { recursive: true, force: true });
      projectRoot = null;
    }
  });

  it('resolves rust use crate:: and mod declarations', () => {
    projectRoot = setupTree({
      'Cargo.toml': `[package]\nname = "demo"\nversion = "0.1.0"\nedition = "2021"\n`,
      'src/lib.rs':
        `pub mod auth;\npub mod db;\n\nuse crate::auth::login;\nuse crate::db::query;\n\nfn boot() { login(); query(); }\n`,
      'src/auth.rs':
        `pub fn login() { }\n`,
      'src/db.rs':
        `pub fn query() { }\n`,
    });

    const result = runScript(projectRoot, {
      projectRoot,
      files: [
        { path: 'Cargo.toml', language: 'toml', fileCategory: 'config' },
        { path: 'src/lib.rs', language: 'rust', fileCategory: 'code' },
        { path: 'src/auth.rs', language: 'rust', fileCategory: 'code' },
        { path: 'src/db.rs', language: 'rust', fileCategory: 'code' },
      ],
    });

    expect(result.status).toBe(0);
    // `pub mod auth;` and `pub mod db;` declare submodules in the same dir.
    // `use crate::auth::login;` and `use crate::db::query;` resolve via crate src.
    expect(result.output.importMap['src/lib.rs']).toEqual([
      'src/auth.rs',
      'src/db.rs',
    ]);
  });

  it('resolves rust super:: walking up one directory', () => {
    projectRoot = setupTree({
      'Cargo.toml': `[package]\nname = "demo"\nversion = "0.1.0"\n`,
      'src/lib.rs': `pub mod inner;\npub mod sibling;\n`,
      'src/sibling.rs': `pub fn hi() { }\n`,
      'src/inner/mod.rs': `use super::sibling::hi;\nfn boot() { hi(); }\n`,
    });

    const result = runScript(projectRoot, {
      projectRoot,
      files: [
        { path: 'Cargo.toml', language: 'toml', fileCategory: 'config' },
        { path: 'src/lib.rs', language: 'rust', fileCategory: 'code' },
        { path: 'src/sibling.rs', language: 'rust', fileCategory: 'code' },
        { path: 'src/inner/mod.rs', language: 'rust', fileCategory: 'code' },
      ],
    });

    expect(result.status).toBe(0);
    expect(result.output.importMap['src/inner/mod.rs']).toEqual(['src/sibling.rs']);
  });
});

describe('extract-import-map.mjs — C/C++ resolver', () => {
  let projectRoot;

  afterEach(() => {
    if (projectRoot) {
      rmSync(projectRoot, { recursive: true, force: true });
      projectRoot = null;
    }
  });

  it('resolves c/c++ #include probes (relative + include/ + src/)', () => {
    projectRoot = setupTree({
      'src/main.cpp':
        `#include <iostream>\n#include "util.h"\n#include "helpers/log.h"\n\nint main() { return 0; }\n`,
      'src/util.h':
        `#ifndef UTIL_H\n#define UTIL_H\nvoid util();\n#endif\n`,
      'src/helpers/log.h':
        `#pragma once\nvoid log_msg(const char*);\n`,
    });

    const result = runScript(projectRoot, {
      projectRoot,
      files: [
        { path: 'src/main.cpp', language: 'cpp', fileCategory: 'code' },
        { path: 'src/util.h', language: 'cpp', fileCategory: 'code' },
        { path: 'src/helpers/log.h', language: 'cpp', fileCategory: 'code' },
      ],
    });

    expect(result.status).toBe(0);
    // iostream is external; util.h resolves relative to importer dir;
    // helpers/log.h also relative.
    expect(result.output.importMap['src/main.cpp']).toEqual([
      'src/helpers/log.h',
      'src/util.h',
    ]);
  });

  it('resolves c #include via project-level include/ fallback', () => {
    projectRoot = setupTree({
      'src/app.c':
        `#include "config.h"\n#include "shared.h"\n\nint main() { return 0; }\n`,
      'include/config.h': `#pragma once\n`,
      'src/shared.h': `#pragma once\n`,
    });

    const result = runScript(projectRoot, {
      projectRoot,
      files: [
        { path: 'src/app.c', language: 'c', fileCategory: 'code' },
        { path: 'include/config.h', language: 'c', fileCategory: 'code' },
        { path: 'src/shared.h', language: 'c', fileCategory: 'code' },
      ],
    });

    expect(result.status).toBe(0);
    expect(result.output.importMap['src/app.c']).toEqual([
      'include/config.h',
      'src/shared.h',
    ]);
  });
});

describe('extract-import-map.mjs — Swift resolver', () => {
  let projectRoot;

  afterEach(() => {
    if (projectRoot) {
      rmSync(projectRoot, { recursive: true, force: true });
      projectRoot = null;
    }
  });

  it('resolves SwiftPM target imports to all files in the imported module', () => {
    projectRoot = setupTree({
      'Sources/App/App.swift': `public struct AppRoot {}\n`,
      'Sources/App/Feature.swift': `public struct Feature {}\n`,
      'Tests/AppTests/AppTests.swift':
        `import XCTest\n` +
        `@testable import App\n` +
        `final class AppTests: XCTestCase {}\n`,
    });

    const result = runScript(projectRoot, {
      projectRoot,
      files: [
        { path: 'Sources/App/App.swift', language: 'swift', fileCategory: 'code' },
        { path: 'Sources/App/Feature.swift', language: 'swift', fileCategory: 'code' },
        { path: 'Tests/AppTests/AppTests.swift', language: 'swift', fileCategory: 'code' },
      ],
    });

    expect(result.status).toBe(0);
    expect(result.output.importMap['Tests/AppTests/AppTests.swift']).toEqual([
      'Sources/App/App.swift',
      'Sources/App/Feature.swift',
    ]);
    expect(result.output.importMap['Sources/App/App.swift']).toEqual([]);
    expect(result.output.importMap['Sources/App/Feature.swift']).toEqual([]);
    expect(result.output.stats.filesWithImports).toBe(1);
    expect(result.output.stats.totalEdges).toBe(2);
  }, 10000);

  it('uses Package.swift custom target paths when module name differs from directory name', () => {
    projectRoot = setupTree({
      'Package.swift':
        `// swift-tools-version: 5.9\n` +
        `import PackageDescription\n` +
        `let package = Package(\n` +
        `  name: "Workspace",\n` +
        `  targets: [\n` +
        `    .target(name: "Domain", path: "Core/Model"),\n` +
        `    .executableTarget(name: "App", path: "Clients/App")\n` +
        `  ]\n` +
        `)\n`,
      'Core/Model/User.swift': `public struct User {}\n`,
      'Clients/App/main.swift': `import Foundation\nimport Domain\nprint(User.self)\n`,
    });

    const result = runScript(projectRoot, {
      projectRoot,
      files: [
        { path: 'Package.swift', language: 'swift', fileCategory: 'code' },
        { path: 'Core/Model/User.swift', language: 'swift', fileCategory: 'code' },
        { path: 'Clients/App/main.swift', language: 'swift', fileCategory: 'code' },
      ],
    });

    expect(result.status).toBe(0);
    expect(result.output.importMap['Clients/App/main.swift']).toEqual([
      'Core/Model/User.swift',
    ]);
    expect(result.output.importMap['Package.swift']).toEqual([]);
  }, 10000);

  it('drops Swift SDK imports when no project module matches', () => {
    projectRoot = setupTree({
      'Sources/App/View.swift': `import SwiftUI\nimport Foundation\nstruct RootView {}\n`,
    });

    const result = runScript(projectRoot, {
      projectRoot,
      files: [
        { path: 'Sources/App/View.swift', language: 'swift', fileCategory: 'code' },
      ],
    });

    expect(result.status).toBe(0);
    expect(result.output.importMap['Sources/App/View.swift']).toEqual([]);
    expect(result.output.stats.totalEdges).toBe(0);
  }, 10000);
});

describe('extract-import-map.mjs — Dart resolver', { timeout: 20_000 }, () => {
  let projectRoot;

  afterEach(() => {
    if (projectRoot) {
      rmSync(projectRoot, { recursive: true, force: true });
      projectRoot = null;
    }
  });

  it('resolves relative Dart imports against the importer directory', () => {
    projectRoot = setupTree({
      'lib/screens/home_screen.dart':
        `import 'dart:async';\n` +
        `import 'package:flutter/material.dart';\n` +
        `import '../app_state.dart';\n` +
        `import '../widgets/chip.dart';\n` +
        `import 'detail_screen.dart';\n\n` +
        `class HomeScreen {}\n`,
      'lib/screens/detail_screen.dart': `class DetailScreen {}\n`,
      'lib/widgets/chip.dart': `class Chip {}\n`,
      'lib/app_state.dart': `class AppState {}\n`,
    });

    const result = runScript(projectRoot, {
      projectRoot,
      files: [
        { path: 'lib/screens/home_screen.dart', language: 'dart', fileCategory: 'code' },
        { path: 'lib/screens/detail_screen.dart', language: 'dart', fileCategory: 'code' },
        { path: 'lib/widgets/chip.dart', language: 'dart', fileCategory: 'code' },
        { path: 'lib/app_state.dart', language: 'dart', fileCategory: 'code' },
      ],
    });

    expect(result.status).toBe(0);
    // `dart:` and `package:` URIs are external and stay unresolved.
    expect(result.output.importMap['lib/screens/home_screen.dart']).toEqual([
      'lib/app_state.dart',
      'lib/screens/detail_screen.dart',
      'lib/widgets/chip.dart',
    ]);
  });
});

describe('extract-import-map.mjs — per-file failure resilience', () => {
  let projectRoot;

  afterEach(() => {
    if (projectRoot) {
      rmSync(projectRoot, { recursive: true, force: true });
      projectRoot = null;
    }
  });

  it('continues processing when a file is missing from disk', () => {
    // Build a project with one real file and one declared-but-missing file.
    // The missing file is still in the input list (the project-scanner
    // discovered it before something deleted it), so the resolver must
    // emit a Warning: line and set importMap[<missing>] = [] without
    // aborting the whole script.
    projectRoot = setupTree({
      'src/real.ts': `import { thing } from './other';\nexport const x = 1;\n`,
      'src/other.ts': `export const thing = 1;\n`,
    });

    const result = runScript(projectRoot, {
      projectRoot,
      files: [
        { path: 'src/real.ts', language: 'typescript', fileCategory: 'code' },
        { path: 'src/other.ts', language: 'typescript', fileCategory: 'code' },
        // Declared but does not exist on disk
        { path: 'src/missing.ts', language: 'typescript', fileCategory: 'code' },
      ],
    });

    expect(result.status).toBe(0);
    // Script completed cleanly
    expect(result.output.scriptCompleted).toBe(true);
    // Real files resolved
    expect(result.output.importMap['src/real.ts']).toEqual(['src/other.ts']);
    expect(result.output.importMap['src/other.ts']).toEqual([]);
    // Missing file is in importMap with []
    expect(result.output.importMap['src/missing.ts']).toEqual([]);
    expect(result.output.failures).toEqual([
      expect.objectContaining({ path: 'src/missing.ts', stage: 'file-read' }),
    ]);
    // A warning was emitted on stderr for the missing file
    expect(result.stderr).toMatch(/Warning: extract-import-map: import resolution failed for src\/missing\.ts/);
    expect(result.stderr).toMatch(/importMap\[src\/missing\.ts\]=\[\]/);
  });

  it('emits a stats summary on stderr', () => {
    projectRoot = setupTree({
      'a.ts': `import { b } from './b';\n`,
      'b.ts': `export const b = 1;\n`,
    });

    const result = runScript(projectRoot, {
      projectRoot,
      files: [
        { path: 'a.ts', language: 'typescript', fileCategory: 'code' },
        { path: 'b.ts', language: 'typescript', fileCategory: 'code' },
      ],
    });

    expect(result.status).toBe(0);
    expect(result.stderr).toMatch(
      /extract-import-map: filesScanned=2 filesWithImports=1 totalEdges=1/,
    );
  });
});

describe('extract-import-map.mjs — output schema invariants', () => {
  let projectRoot;

  afterEach(() => {
    if (projectRoot) {
      rmSync(projectRoot, { recursive: true, force: true });
      projectRoot = null;
    }
  });

  it('every input file appears in importMap (even with zero imports)', () => {
    projectRoot = setupTree({
      'a.ts': `// no imports\nexport const a = 1;\n`,
      'README.md': '# x\n',
      'Dockerfile': 'FROM node:22\n',
      'package.json': '{}\n',
    });

    const result = runScript(projectRoot, {
      projectRoot,
      files: [
        { path: 'a.ts', language: 'typescript', fileCategory: 'code' },
        { path: 'README.md', language: 'markdown', fileCategory: 'docs' },
        { path: 'Dockerfile', language: 'dockerfile', fileCategory: 'infra' },
        { path: 'package.json', language: 'json', fileCategory: 'config' },
      ],
    });

    expect(result.status).toBe(0);
    expect(result.output.failures).toEqual([]);
    expect(Object.keys(result.output.importMap).sort()).toEqual([
      'Dockerfile', 'README.md', 'a.ts', 'package.json',
    ]);
    for (const arr of Object.values(result.output.importMap)) {
      expect(Array.isArray(arr)).toBe(true);
    }
  });

  it('produces deterministic output across runs', () => {
    projectRoot = setupTree({
      'src/a.ts': `import { b } from './b';\nimport { c } from './c';\n`,
      'src/b.ts': `export const b = 1;\n`,
      'src/c.ts': `export const c = 2;\n`,
    });

    const input = {
      projectRoot,
      files: [
        { path: 'src/a.ts', language: 'typescript', fileCategory: 'code' },
        { path: 'src/b.ts', language: 'typescript', fileCategory: 'code' },
        { path: 'src/c.ts', language: 'typescript', fileCategory: 'code' },
      ],
    };

    const r1 = runScript(projectRoot, input);
    const r2 = runScript(projectRoot, input);
    expect(r1.status).toBe(0);
    expect(r2.status).toBe(0);
    expect(JSON.stringify(r1.output)).toBe(JSON.stringify(r2.output));
  });
});

// ===========================================================================
// Hardening regression tests
//
// These tests cover the failure modes called out in code review:
//   - graceful tree-sitter init failure (IMPORTANT 1)
//   - tsconfig parse resilience (IMPORTANT 2)
//   - comment-aware import regexes for JS/Ruby/Rust (MINOR 4)
//   - tighter Kotlin import grammar (MINOR 5)
//   - multi-match Gradle/Maven dotted-FQN behavior (MINOR 6)
//   - composer.json malformed warning (MINOR 7)
//   - Rust 'use crate::' with no crate root — one-time warning (MINOR 9)
// ===========================================================================

describe('extract-import-map.mjs — regex comment-strip resilience', () => {
  let projectRoot;

  afterEach(() => {
    if (projectRoot) {
      rmSync(projectRoot, { recursive: true, force: true });
      projectRoot = null;
    }
  });

  it('JS require() inside a // line comment is NOT picked up', () => {
    projectRoot = setupTree({
      'src/index.js':
        `// require('./fake');  <- commented out, must be ignored\n` +
        `/* require('./alsofake'); also commented */\n` +
        `const real = require('./real');\n`,
      'src/real.js': `module.exports = { x: 1 };\n`,
      'src/fake.js': `module.exports = { fake: true };\n`,
      'src/alsofake.js': `module.exports = { fake: true };\n`,
    });

    const result = runScript(projectRoot, {
      projectRoot,
      files: [
        { path: 'src/index.js', language: 'javascript', fileCategory: 'code' },
        { path: 'src/real.js', language: 'javascript', fileCategory: 'code' },
        { path: 'src/fake.js', language: 'javascript', fileCategory: 'code' },
        { path: 'src/alsofake.js', language: 'javascript', fileCategory: 'code' },
      ],
    });

    expect(result.status).toBe(0);
    // Only the real require survives; both commented-out requires are dropped.
    expect(result.output.importMap['src/index.js']).toEqual(['src/real.js']);
    expect(result.output.importMap['src/index.js']).not.toContain('src/fake.js');
    expect(result.output.importMap['src/index.js']).not.toContain('src/alsofake.js');
  });

  it('Ruby require inside a # line comment is NOT picked up', () => {
    projectRoot = setupTree({
      'app.rb':
        `# require 'fake'  -- commented out, must be ignored\n` +
        `require 'real'\n`,
      'lib/real.rb': `module Real; end\n`,
      'lib/fake.rb': `module Fake; end\n`,
    });

    const result = runScript(projectRoot, {
      projectRoot,
      files: [
        { path: 'app.rb', language: 'ruby', fileCategory: 'code' },
        { path: 'lib/real.rb', language: 'ruby', fileCategory: 'code' },
        { path: 'lib/fake.rb', language: 'ruby', fileCategory: 'code' },
      ],
    });

    expect(result.status).toBe(0);
    expect(result.output.importMap['app.rb']).toEqual(['lib/real.rb']);
    expect(result.output.importMap['app.rb']).not.toContain('lib/fake.rb');
  });

  it('Rust mod declarations inside // and /* */ comments are NOT picked up', () => {
    projectRoot = setupTree({
      'Cargo.toml': `[package]\nname = "demo"\nversion = "0.1.0"\n`,
      'src/lib.rs':
        `// mod fake_line;  <- commented out\n` +
        `/* mod fake_block; */\n` +
        `pub mod real;\n`,
      'src/real.rs': `pub fn r() { }\n`,
      'src/fake_line.rs': `pub fn f() { }\n`,
      'src/fake_block.rs': `pub fn f() { }\n`,
    });

    const result = runScript(projectRoot, {
      projectRoot,
      files: [
        { path: 'Cargo.toml', language: 'toml', fileCategory: 'config' },
        { path: 'src/lib.rs', language: 'rust', fileCategory: 'code' },
        { path: 'src/real.rs', language: 'rust', fileCategory: 'code' },
        { path: 'src/fake_line.rs', language: 'rust', fileCategory: 'code' },
        { path: 'src/fake_block.rs', language: 'rust', fileCategory: 'code' },
      ],
    });

    expect(result.status).toBe(0);
    expect(result.output.importMap['src/lib.rs']).toEqual(['src/real.rs']);
    expect(result.output.importMap['src/lib.rs']).not.toContain('src/fake_line.rs');
    expect(result.output.importMap['src/lib.rs']).not.toContain('src/fake_block.rs');
  });
});

describe('extract-import-map.mjs — Kotlin import grammar', () => {
  let projectRoot;

  afterEach(() => {
    if (projectRoot) {
      rmSync(projectRoot, { recursive: true, force: true });
      projectRoot = null;
    }
  });

  it('does NOT phantom-resolve `import ...` or `import .foo`', () => {
    // Pathological inputs the tightened regex should reject. If they slipped
    // through, the dotted resolver would turn '...' into '/.../<ext>' lookups
    // or '.foo' into '/foo.kt' — both bogus.
    projectRoot = setupTree({
      'src/Main.kt':
        `package com.example\n\n` +
        `import ...\n` +              // garbage line
        `import .foo\n` +              // leading-dot garbage line
        `import com.example.real.Bar\n`,
      'src/com/example/real/Bar.kt':
        `package com.example.real\nclass Bar\n`,
    });

    const result = runScript(projectRoot, {
      projectRoot,
      files: [
        { path: 'src/Main.kt', language: 'kotlin', fileCategory: 'code' },
        { path: 'src/com/example/real/Bar.kt', language: 'kotlin', fileCategory: 'code' },
      ],
    });

    expect(result.status).toBe(0);
    // Only the valid import resolves. The garbage lines must not produce
    // phantom entries.
    expect(result.output.importMap['src/Main.kt']).toEqual([
      'src/com/example/real/Bar.kt',
    ]);
  });
});

describe('extract-import-map.mjs — multi-source-root dotted FQN (Gradle/Maven)', () => {
  let projectRoot;

  afterEach(() => {
    if (projectRoot) {
      rmSync(projectRoot, { recursive: true, force: true });
      projectRoot = null;
    }
  });

  it('returns BOTH matches when a Java FQN suffix exists in two source roots', () => {
    // Multi-module Gradle layout: two `Bar.java` files both at .../com/foo/Bar.java
    // but rooted in different source trees. The resolver intentionally returns
    // both so the structural graph reflects every plausible target.
    projectRoot = setupTree({
      'src/main/java/com/example/App.java':
        `package com.example;\nimport com.foo.Bar;\npublic class App { }\n`,
      'src/main/java/com/foo/Bar.java':
        `package com.foo;\npublic class Bar { }\n`,
      'lib/src/main/java/com/foo/Bar.java':
        `package com.foo;\npublic class Bar { }\n`,
    });

    const result = runScript(projectRoot, {
      projectRoot,
      files: [
        { path: 'src/main/java/com/example/App.java', language: 'java', fileCategory: 'code' },
        { path: 'src/main/java/com/foo/Bar.java', language: 'java', fileCategory: 'code' },
        { path: 'lib/src/main/java/com/foo/Bar.java', language: 'java', fileCategory: 'code' },
      ],
    });

    expect(result.status).toBe(0);
    // Both source-root candidates appear, sorted via localeCompare.
    expect(result.output.importMap['src/main/java/com/example/App.java']).toEqual([
      'lib/src/main/java/com/foo/Bar.java',
      'src/main/java/com/foo/Bar.java',
    ]);
  });
});

describe('extract-import-map.mjs — composer.json malformed', () => {
  let projectRoot;

  afterEach(() => {
    if (projectRoot) {
      rmSync(projectRoot, { recursive: true, force: true });
      projectRoot = null;
    }
  });

  it('emits a Warning: and PHP imports fall back to empty when composer.json is broken', () => {
    projectRoot = setupTree({
      'composer.json': '{ "autoload": { "psr-4": { "App\\\\": "src/" }, ', // unterminated
      'src/Http/Controller.php':
        `<?php\nnamespace App\\Http;\n\nuse App\\Models\\User;\n\nclass Controller { }\n`,
      'src/Models/User.php':
        `<?php\nnamespace App\\Models;\nclass User { }\n`,
    });

    const result = runScript(projectRoot, {
      projectRoot,
      files: [
        { path: 'composer.json', language: 'json', fileCategory: 'config' },
        { path: 'src/Http/Controller.php', language: 'php', fileCategory: 'code' },
        { path: 'src/Models/User.php', language: 'php', fileCategory: 'code' },
      ],
    });

    expect(result.status).toBe(0);
    // Warning fired on stderr (with the parse error context).
    expect(result.stderr).toMatch(
      /Warning: extract-import-map: composer\.json at .* failed to parse/,
    );
    expect(result.stderr).toMatch(/PSR-4 namespace mapping unavailable/);
    // Resolver returns empty for PHP imports — the autoload map is empty.
    expect(result.output.importMap['src/Http/Controller.php']).toEqual([]);
  });
});

describe('extract-import-map.mjs — tsconfig parse resilience', () => {
  let projectRoot;

  afterEach(() => {
    if (projectRoot) {
      rmSync(projectRoot, { recursive: true, force: true });
      projectRoot = null;
    }
  });

  it('rejects malformed tsconfig without publishing an incomplete import map', () => {
    projectRoot = setupTree({
      'tsconfig.json': '{ "compilerOptions": { "baseUrl": ".", ', // unterminated
      'src/index.ts':
        `import { foo } from '@/utils';\nimport { bar } from './sibling';\n`,
      'src/sibling.ts': `export const bar = 1;\n`,
      'src/utils.ts': `export const foo = 1;\n`,
    });

    const result = runScript(projectRoot, {
      projectRoot,
      files: [
        { path: 'tsconfig.json', language: 'json', fileCategory: 'config' },
        { path: 'src/index.ts', language: 'typescript', fileCategory: 'code' },
        { path: 'src/sibling.ts', language: 'typescript', fileCategory: 'code' },
        { path: 'src/utils.ts', language: 'typescript', fileCategory: 'code' },
      ],
    });

    expect(result.status).not.toBe(0);
    expect(result.stderr).toMatch(/tsconfig\.json: .* at offset/);
    expect(result.output).toBeNull();
  });

  it.each(['\n', '\r', '\r\n'])('resolves JSONC aliases with newline %j', newline => {
    projectRoot = setupTree({
      'tsconfig.json': `{
        // aliases may point at URL-like strings without losing // in quotes
        "compilerOptions": {
          "baseUrl": ".",
          "paths": {
            "@/*": ["src/*",],
            "@url/*": ["https://example.test/*",],
          },
        },
      }`.replace(/\n/g, newline),
      'src/index.ts': `import { value } from '@/value';\n`,
      'src/value.ts': 'export const value = 1;\n',
    });

    const result = runScript(projectRoot, {
      projectRoot,
      files: [
        { path: 'tsconfig.json', language: 'json', fileCategory: 'config' },
        { path: 'src/index.ts', language: 'typescript', fileCategory: 'code' },
        { path: 'src/value.ts', language: 'typescript', fileCategory: 'code' },
      ],
    });

    expect(result.status, result.stderr).toBe(0);
    expect(result.output.failures).toEqual([]);
    expect(result.output.importMap['src/index.ts']).toEqual(['src/value.ts']);
  });

  it('preserves double slashes in path aliases', () => {
    const tsconfigRaw = `{
  "compilerOptions": {
    "baseUrl": ".",
    "paths": {
      "@scheme//foo/*": ["src/foo/*"]
    }
  }
}
`;
    projectRoot = setupTree({
      'tsconfig.json': tsconfigRaw,
      'src/index.ts': `import { x } from '@scheme//foo/bar';\n`,
      'src/foo/bar.ts': `export const x = 1;\n`,
    });

    const result = runScript(projectRoot, {
      projectRoot,
      files: [
        { path: 'tsconfig.json', language: 'json', fileCategory: 'config' },
        { path: 'src/index.ts', language: 'typescript', fileCategory: 'code' },
        { path: 'src/foo/bar.ts', language: 'typescript', fileCategory: 'code' },
      ],
    });

    expect(result.status).toBe(0);
    // Either path: the stripper damages the string but the raw retry rescues,
    // OR the stripper happens not to damage it. Either way, no warning fires
    // and the alias must resolve.
    expect(result.stderr).not.toMatch(/tsconfig\.json .* failed to parse/);
    expect(result.output.importMap['src/index.ts']).toEqual(['src/foo/bar.ts']);
  });
});

describe('extract-import-map.mjs — Rust crate root missing', () => {
  let projectRoot;

  afterEach(() => {
    if (projectRoot) {
      rmSync(projectRoot, { recursive: true, force: true });
      projectRoot = null;
    }
  });

  it('emits a one-time Warning: per file when use crate:: has no crate root', () => {
    // A Rust file that uses `crate::` but has neither src/lib.rs nor
    // src/main.rs anywhere up its tree. Two `use crate::` statements should
    // produce ONE warning, not two.
    projectRoot = setupTree({
      'Cargo.toml': `[package]\nname = "demo"\nversion = "0.1.0"\n`,
      // No src/lib.rs and no src/main.rs — but two `use crate::` calls.
      'app/something.rs':
        `use crate::auth::login;\nuse crate::db::query;\nfn boot() { }\n`,
    });

    const result = runScript(projectRoot, {
      projectRoot,
      files: [
        { path: 'Cargo.toml', language: 'toml', fileCategory: 'config' },
        { path: 'app/something.rs', language: 'rust', fileCategory: 'code' },
      ],
    });

    expect(result.status).toBe(0);
    // Importer file gets the warning exactly once even though there are two
    // unresolvable `use crate::` statements.
    const crateRootWarnings = result.stderr
      .split('\n')
      .filter(l => l.includes('no crate root'));
    expect(crateRootWarnings).toHaveLength(1);
    expect(crateRootWarnings[0]).toMatch(
      /Warning: extract-import-map: Rust file app\/something\.rs has 'use crate::' but no crate root/,
    );
    // And the importMap stays empty for that file.
    expect(result.output.importMap['app/something.rs']).toEqual([]);
  });
});

describe('extract-import-map.mjs — tree-sitter init graceful failure', () => {
  let projectRoot;

  afterEach(() => {
    if (projectRoot) {
      rmSync(projectRoot, { recursive: true, force: true });
      projectRoot = null;
    }
  });

  it('emits a Warning: and produces empty importMap entries when tree-sitter init throws', () => {
    // Force tree-sitter init to fail by intercepting the `web-tree-sitter`
    // module load with an ESM loader hook. This simulates the real-world
    // failure mode where the WASM grammar binaries are missing or
    // inaccessible (cache eviction, restricted sandbox, etc.).
    projectRoot = setupTree({
      'src/index.ts': `import { x } from './lib';\nexport const y = x;\n`,
      'src/lib.ts': `export const x = 1;\n`,
    });

    // Write the loader hook + register module to the temp project root.
    const hookPath = join(projectRoot, 'ua-eim-fail-hook.mjs');
    const loaderPath = join(projectRoot, 'ua-eim-fail-loader.mjs');
    writeFileSync(
      hookPath,
      `export async function resolve(specifier, ctx, nextResolve) {\n` +
      `  if (specifier === 'web-tree-sitter') {\n` +
      `    throw new Error('synthetic: web-tree-sitter unavailable in test');\n` +
      `  }\n` +
      `  return nextResolve(specifier, ctx);\n` +
      `}\n`,
      'utf-8',
    );
    writeFileSync(
      loaderPath,
      `import { register } from 'node:module';\n` +
      `import { pathToFileURL } from 'node:url';\n` +
      `register(pathToFileURL(${JSON.stringify(hookPath)}).href);\n`,
      'utf-8',
    );

    const result = runScript(
      projectRoot,
      {
        projectRoot,
        files: [
          { path: 'src/index.ts', language: 'typescript', fileCategory: 'code' },
          { path: 'src/lib.ts', language: 'typescript', fileCategory: 'code' },
        ],
      },
      ['--import', pathToFileURL(loaderPath).href],
    );

    expect(result.status).toBe(0);
    // Script completed cleanly with the documented degraded output.
    expect(result.output.scriptCompleted).toBe(true);
    expect(result.stderr).toMatch(
      /Warning: extract-import-map: tree-sitter init failed/,
    );
    expect(result.stderr).toMatch(/structural graph will have no import edges/);
    // Both code files get empty importMap entries.
    expect(result.output.importMap['src/index.ts']).toEqual([]);
    expect(result.output.importMap['src/lib.ts']).toEqual([]);
    // Stats reflect the degraded run: no edges, no files with imports.
    expect(result.output.stats.filesScanned).toBe(2);
    expect(result.output.stats.filesWithImports).toBe(0);
    expect(result.output.stats.totalEdges).toBe(0);
    expect(result.output.failures).toEqual([
      expect.objectContaining({ path: null, stage: 'tree-sitter-init' }),
    ]);
  });
});

describe('extract-import-map.mjs — deterministic stderr ordering across loaders', () => {
  let projectRoot;

  afterEach(() => {
    if (projectRoot) {
      rmSync(projectRoot, { recursive: true, force: true });
      projectRoot = null;
    }
  });

  it('stops on malformed tsconfig while other resolver loaders run', () => {
    projectRoot = setupTree({
      'tsconfig.json': '{ "compilerOptions": { "baseUrl": ".", ', // unterminated
      'composer.json': '{ "autoload": { "psr-4": { "App\\\\": "src/" }, ', // unterminated
      'src/index.ts': `import { foo } from './foo';\n`,
      'src/foo.ts': `export const foo = 1;\n`,
      'src/Http/Controller.php':
        `<?php\nnamespace App\\Http;\n\nuse App\\Models\\User;\n\nclass Controller { }\n`,
      'src/Models/User.php':
        `<?php\nnamespace App\\Models;\nclass User { }\n`,
    });

    const result = runScript(projectRoot, {
      projectRoot,
      files: [
        { path: 'tsconfig.json', language: 'json', fileCategory: 'config' },
        { path: 'composer.json', language: 'json', fileCategory: 'config' },
        { path: 'src/index.ts', language: 'typescript', fileCategory: 'code' },
        { path: 'src/foo.ts', language: 'typescript', fileCategory: 'code' },
        { path: 'src/Http/Controller.php', language: 'php', fileCategory: 'code' },
        { path: 'src/Models/User.php', language: 'php', fileCategory: 'code' },
      ],
    });

    expect(result.status).not.toBe(0);
    expect(result.stderr).toMatch(/tsconfig\.json: .* at offset/);
    expect(result.output).toBeNull();
  });
});
