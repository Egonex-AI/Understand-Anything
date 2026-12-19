import { describe, it, expect, afterEach } from 'vitest';

import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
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
