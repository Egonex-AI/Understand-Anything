import { describe, it, expect, afterEach } from 'vitest';

import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';

// This synchronous subprocess suite can exceed 60 seconds on Windows. Yield
// between cases so Vitest can service onTaskUpdate replies while tests run.
afterEach(async () => {
  await new Promise(resolve => setImmediate(resolve));
});

const __dirname = dirname(fileURLToPath(import.meta.url));
const SCRIPT = resolve(__dirname, '../../../understand-anything-plugin/skills/understand/extract-structure.mjs');

/** Write a source tree from a `files` object: { 'a/b.ts': '...', ... }. */
function setupTree(files) {
  const root = mkdtempSync(join(tmpdir(), 'ua-xstruct-test-'));
  for (const [relPath, contents] of Object.entries(files)) {
    const abs = join(root, relPath);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, contents, 'utf-8');
  }
  return root;
}

/**
 * Run extract-structure.mjs. Returns { status, stderr, output } where `output`
 * is the parsed JSON written by the script (or null when unreadable).
 */
function runScript(input) {
  const scratch = mkdtempSync(join(tmpdir(), 'ua-xstruct-run-'));
  const inputPath = join(scratch, 'input.json');
  const outputPath = join(scratch, 'output.json');
  writeFileSync(inputPath, JSON.stringify(input), 'utf-8');
  const result = spawnSync('node', [SCRIPT, inputPath, outputPath], { encoding: 'utf-8' });
  let output = null;
  try {
    output = JSON.parse(readFileSync(outputPath, 'utf-8'));
  } catch {
    /* output missing on hard failure */
  }
  return { status: result.status, stderr: result.stderr, output, scratch };
}

const batchFile = (path, language = 'typescript') => ({
  path,
  language,
  fileCategory: 'code',
});

describe('extract-structure.mjs — unreadable files vs. files with no parser', () => {
  let projectRoot;
  const scratchDirs = [];

  afterEach(() => {
    if (projectRoot) {
      rmSync(projectRoot, { recursive: true, force: true });
      projectRoot = null;
    }
    for (const dir of scratchDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('preserves PHP file caller identities through the extraction CLI', () => {
    projectRoot = setupTree({ 'index.php': '<?php bootstrap(); function handle() { service(); }' });
    const run = runScript({ projectRoot, batchFiles: [batchFile('index.php', 'php')], batchImportData: {} });
    scratchDirs.push(run.scratch);
    expect(run.status, run.stderr).toBe(0);
    expect(run.output.results[0].callGraph).toEqual(expect.arrayContaining([
      expect.objectContaining({ caller: '<file>', callerId: 'file:index.php', callee: 'bootstrap' }),
      expect.objectContaining({ caller: 'handle', callee: 'service' }),
    ]));
  });

  it('keeps PHP closures and arrows outside the file caller', () => {
    const path = 'index.php';
    projectRoot = setupTree({ [path]: '<?php\nbootstrap();\n$handler = function () { delayed(); };\n$arrow = fn() => deferred();\nregister(function () { callback(); });\n' });
    const run = runScript({ projectRoot, batchFiles: [batchFile(path, 'php')], batchImportData: {} });
    scratchDirs.push(run.scratch);
    expect(run.status, run.stderr).toBe(0);
    const calls = run.output.results[0].callGraph;
    for (const callee of ['bootstrap', 'register']) {
      expect(calls).toContainEqual(expect.objectContaining({ caller: '<file>', callerId: 'file:index.php', callee }));
    }
    expect(calls).toContainEqual(expect.objectContaining({ caller: '$handler', callee: 'delayed' }));
    expect(calls).toContainEqual(expect.objectContaining({ caller: '$arrow', callee: 'deferred' }));
    expect(calls.find(call => call.callee === 'callback').caller).not.toBe('<file>');
  });

  it.each([
    ['src/main.ts', 'typescript', "bootstrap();\nrouter.get('/', () => deferred());\nfunction handler() { service(); }"],
    ['src/main.py', 'python', 'bootstrap()\ncallback = lambda: deferred()\ndef handler():\n    service()\n'],
  ])('uses a file node caller for executable top-level calls in %s', (path, language, source) => {
    projectRoot = setupTree({ [path]: source });
    const run = runScript({ projectRoot, batchFiles: [batchFile(path, language)], batchImportData: {} });
    scratchDirs.push(run.scratch);
    expect(run.status, run.stderr).toBe(0);
    const result = run.output.results[0];
    expect(result.callGraph).toEqual(expect.arrayContaining([
      expect.objectContaining({ caller: '<file>', callerId: `file:${path}`, callee: 'bootstrap' }),
      expect.objectContaining({ caller: 'handler', callee: 'service' }),
    ]));
    const deferred = result.callGraph.find(call => call.callee === 'deferred');
    expect(deferred).toBeDefined();
    expect(deferred.caller).not.toBe('<file>');
    expect(deferred.callerId).not.toBe(`file:${path}`);
    expect(result.functions.some(fn => fn.name === '<file>')).toBe(false);
  });

  it('separates instance initialization from static and computed class expressions', () => {
    const path = 'main.ts';
    projectRoot = setupTree({ [path]: 'class Widget {\n value = delayed();\n static ready = initialize();\n [computed()] = later();\n}\nregister(() => callback());\n' });
    const run = runScript({ projectRoot, batchFiles: [batchFile(path, 'typescript')], batchImportData: {} });
    scratchDirs.push(run.scratch);
    expect(run.status, run.stderr).toBe(0);
    const calls = run.output.results[0].callGraph;
    for (const callee of ['delayed', 'later']) {
      expect(calls).toContainEqual(expect.objectContaining({ caller: 'Widget.<instance_initializer>', callee }));
    }
    for (const callee of ['initialize', 'computed', 'register']) {
      expect(calls).toContainEqual(expect.objectContaining({ caller: '<file>', callerId: 'file:main.ts', callee }));
    }
    expect(calls.find(call => call.callee === 'callback').caller).not.toBe('<file>');
  });

  it('attributes Python defaults to definition scope and lambda bodies to the lambda', () => {
    const path = 'main.py';
    projectRoot = setupTree({ [path]: 'handler = lambda value=initial(): delayed()\ndef initialized(value=default_value()):\n    body()\ndef outer():\n    def inner(value=nested_default()):\n        nested_body()\n' });
    const run = runScript({ projectRoot, batchFiles: [batchFile(path, 'python')], batchImportData: {} });
    scratchDirs.push(run.scratch);
    expect(run.status, run.stderr).toBe(0);
    const calls = run.output.results[0].callGraph;
    for (const [caller, callee] of [['<file>', 'initial'], ['<file>', 'default_value'], ['handler', 'delayed'], ['initialized', 'body'], ['outer', 'nested_default'], ['inner', 'nested_body']]) {
      expect(calls).toContainEqual(expect.objectContaining({ caller, callee }));
    }
  });

  it('fails before publishing output when any assigned file cannot be read', () => {
    projectRoot = setupTree({
      'src/readable.ts': 'export function alpha(x) { return x + 1; }\n',
      'src/unsupported.xyz': 'no parser handles this\n',
    });

    const run = runScript({
      projectRoot,
      batchFiles: [batchFile('src/readable.ts'), batchFile('src/missing.ts'), batchFile('src/unsupported.xyz', 'unknown')],
      batchImportData: {},
    });
    scratchDirs.push(run.scratch);

    expect(run.status).not.toBe(0);
    expect(run.output).toBeNull();
    expect(run.stderr).toContain('missing.ts');
    expect(run.stderr).toContain('ENOENT');
  });

  it('fails loudly when no file in the batch could be read', () => {
    // The reported scenario: a projectRoot that does not resolve, so every
    // join(projectRoot, file.path) misses.
    projectRoot = setupTree({
      'src/alpha.ts': 'export function alpha(x) { return x + 1; }\n',
      'src/beta.ts': 'export function beta(y) { return y * 2; }\n',
    });

    const run = runScript({
      projectRoot: join(projectRoot, 'wrong-root'),
      batchFiles: [batchFile('src/alpha.ts'), batchFile('src/beta.ts')],
      batchImportData: {},
    });
    scratchDirs.push(run.scratch);

    // Non-zero so the caller aborts instead of accepting stub nodes.
    expect(run.status).not.toBe(0);
    expect(run.stderr).toContain('wrong-root');
    expect(run.output).toBeNull();
  });

  it('reports the parser error and preserves successful file results', () => {
    projectRoot = setupTree({ 'config.json': '{ "broken": }', 'valid.json': '{ "name": "test" }' });
    const run = runScript({ projectRoot, batchFiles: ['config.json', 'valid.json'].map(path => ({ path, language: 'json', fileCategory: 'config' })), batchImportData: {} });
    scratchDirs.push(run.scratch);
    expect(run.status, run.stderr).toBe(0);
    expect(run.output.analysisStatus).toBe('partial');
    expect(run.output.failures).toEqual([{ stage: 'structure', filePath: 'config.json', message: 'config.json: ValueExpected at offset 12' }]);
    expect(run.output.results.map(result => result.path)).toEqual(['valid.json']);
    expect(run.output.filesSkipped).toEqual([]);
  });

  it('records a readable file with no registered parser as unsupported', () => {
    projectRoot = setupTree({ 'source.xyz': 'unsupported format\n' });
    const run = runScript({ projectRoot, batchFiles: [batchFile('source.xyz', 'unknown')], batchImportData: {} });
    scratchDirs.push(run.scratch);
    expect(run.status).toBe(0);
    expect(run.output.filesSkipped).toEqual(['source.xyz']);
    expect(run.output.filesUnreadable).toEqual([]);
  });

  it('does not fail a batch that contains no files', () => {
    projectRoot = setupTree({});

    const run = runScript({ projectRoot, batchFiles: [], batchImportData: {} });
    scratchDirs.push(run.scratch);

    expect(run.status).toBe(0);
    expect(run.output.filesAnalyzed).toBe(0);
    expect(run.output.filesUnreadable).toEqual([]);
    expect(run.output.filesSkipped).toEqual([]);
  });

  it.each(['standalone', 'prepared'])('links %s C# extraction artifacts without binding shadowed receivers to fields', mode => {
    const sources = {
      'Consumer.cs': 'using Alias = Models.Service;\nnamespace App;\npublic class Consumer(Alias service) {\n public void Run() { service.Save(); }\n public void Shadow() { var service = new Other(); service.Save(); }\n}\npublic class Other { public void Save() {} }',
      'Service.cs': 'namespace Models;\npublic class Service {\n public void Save() {}\n}',
    };
    projectRoot = setupTree(sources);
    const run = runScript({ projectRoot, batchFiles: Object.keys(sources).map(path => batchFile(path, 'csharp')), batchImportData: {} });
    scratchDirs.push(run.scratch);
    expect(run.status, run.stderr).toBe(0);
    expect(run.output.analysisStatus).toBe('complete');
    const artifacts = join(projectRoot, 'artifacts');
    mkdirSync(artifacts);
    writeFileSync(join(artifacts, 'ua-file-extract-results-1.json'), JSON.stringify(run.output));
    if (mode === 'prepared') {
      const intermediate = join(projectRoot, '.ua', 'intermediate');
      mkdirSync(intermediate, { recursive: true });
      const manifest = JSON.stringify({ batches: [{ batchIndex: 1, files: Object.keys(sources).map(path => ({ ...batchFile(path, 'csharp'), sizeLines: sources[path].split('\n').length })), batchImportData: {} }] });
      writeFileSync(join(intermediate, 'batches.json'), manifest);
      writeFileSync(join(intermediate, 'analysis-run.json'), JSON.stringify({ runId: 'csharp-flow', manifestDigest: createHash('sha256').update(manifest).digest('hex') }));
      const prepared = spawnSync(process.execPath, [resolve(dirname(SCRIPT), 'prepare-structure.mjs'), projectRoot, '1'], { encoding: 'utf-8' });
      expect(prepared.status, prepared.stderr).toBe(0);
      writeFileSync(join(artifacts, 'ua-file-extract-results-1.json'), 'outdated standalone artifact');
    }
    const graph = { nodes: Object.keys(sources).map(path => ({ id: `file:${path}`, type: 'file', name: path, filePath: path })), edges: [] };
    const graphPath = join(projectRoot, 'graph.json');
    writeFileSync(graphPath, JSON.stringify(graph));
    const mergeScript = resolve(dirname(SCRIPT), 'merge-batch-graphs.py');
    const program = [
      'import importlib.util, json, sys',
      'from pathlib import Path',
      'spec = importlib.util.spec_from_file_location("merge_graph", sys.argv[1])',
      'module = importlib.util.module_from_spec(spec)',
      'spec.loader.exec_module(module)',
      'graph = json.loads(Path(sys.argv[2]).read_text())',
      'module.link_csharp_deterministic_edges(graph, Path(sys.argv[3]), Path(sys.argv[4]))',
      'print(json.dumps(graph))',
    ].join('\n');
    const result = spawnSync(process.platform === 'win32' ? 'python' : 'python3', ['-c', program, mergeScript, graphPath, artifacts, projectRoot], { encoding: 'utf-8' });
    expect(result.status, result.stderr).toBe(0);
    const linked = JSON.parse(result.stdout);
    expect(linked.edges).toEqual(expect.arrayContaining([
      expect.objectContaining({ source: 'class:Consumer.cs:Consumer', target: 'class:Service.cs:Service', type: 'depends_on' }),
      expect.objectContaining({ source: 'function:Consumer.cs:Run', target: 'function:Service.cs:Save', type: 'calls' }),
    ]));
    expect(linked.edges.some(edge => edge.source === 'function:Consumer.cs:Shadow' && edge.target === 'function:Service.cs:Save')).toBe(false);
  });

  it('keeps both buckets empty for a fully readable batch', () => {
    projectRoot = setupTree({
      'src/alpha.ts': 'export function alpha(x) { return x + 1; }\n',
      'src/beta.ts': 'export function beta(y) { return y * 2; }\n',
    });

    const run = runScript({
      projectRoot,
      batchFiles: [batchFile('src/alpha.ts'), batchFile('src/beta.ts')],
      batchImportData: {},
    });
    scratchDirs.push(run.scratch);

    expect(run.status).toBe(0);
    expect(run.output.filesAnalyzed).toBe(2);
    expect(run.output.filesUnreadable).toEqual([]);
    expect(run.output.filesSkipped).toEqual([]);
    expect(run.stderr).toBe('');
  });
});
