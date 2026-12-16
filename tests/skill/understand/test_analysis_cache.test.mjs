import { afterEach, describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { AnalysisRuntime } from '../../../understand-anything-plugin/scripts/lib/analysis-runtime.mjs';
import { extractStructure } from '../../../understand-anything-plugin/skills/understand/extract-structure.mjs';
import { materializeAnalysis } from '../../../understand-anything-plugin/scripts/lib/materialize-analysis.mjs';

const scriptRoot = resolve('understand-anything-plugin/skills/understand');
const roots = [];
function fixture(files) {
  const base = resolve('.private/analysis-cache-tests');
  mkdirSync(base, { recursive: true });
  const root = mkdtempSync(join(base, 'project-'));
  roots.push(root);
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  }
  return root;
}
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
const file = (path) => ({ path, language: path.endsWith('.js') ? 'javascript' : 'typescript', fileCategory: 'code', sizeLines: 1 });
function imports(root, paths, analysisPaths = ['src/main.ts']) {
  const input = join(root, 'input.json');
  const output = join(root, 'output.json');
  writeFileSync(input, JSON.stringify({ projectRoot: root, files: paths.map(file), analysisPaths }));
  const result = spawnSync(process.execPath, [join(scriptRoot, 'extract-import-map.mjs'), input, output], { encoding: 'utf8' });
  expect(result.status, result.stderr).toBe(0);
  return { ...JSON.parse(readFileSync(output, 'utf8')), stderr: result.stderr };
}

describe('shared analysis cache', { timeout: 30_000 }, () => {
  it('reuses imports extraction in structure extraction and invalidates equal-length source changes', async () => {
    const source = 'export function first() { return 1; }\n';
    const root = fixture({ 'src/main.ts': source });
    imports(root, ['src/main.ts']);
    const runtime = new AnalysisRuntime(root);
    const cached = await runtime.analyze(file('src/main.ts'), source);
    expect(runtime.stats).toEqual({ hits: 1, misses: 0, parsed: 0 });
    expect(cached.analysis.functions[0].name).toBe('first');
    const changed = source.replace('first', 'other');
    writeFileSync(join(root, 'src/main.ts'), changed);
    const next = await runtime.analyze(file('src/main.ts'), changed);
    expect(next.analysis.functions[0].name).toBe('other');
    expect(runtime.stats).toEqual({ hits: 1, misses: 1, parsed: 1 });
    const extraction = await extractStructure({ projectRoot: root, batchFiles: [file('src/main.ts')], batchImportData: {} });
    expect(extraction.results[0].functions[0].name).toBe('other');
    expect(extraction.sourceHashes['src/main.ts']).toBe(createHash('sha256').update(changed).digest('hex'));
  });

  it('invalidates missing import probes when a higher-priority candidate appears and retains unrelated resolutions', () => {
    const root = fixture({ 'src/main.ts': "import { value } from './target';\n", 'src/target.js': 'export const value = 1;\n' });
    const paths = ['src/main.ts', 'src/target.js'];
    expect(imports(root, paths).importMap['src/main.ts']).toEqual(['src/target.js']);
    writeFileSync(join(root, 'src/unrelated.ts'), 'export const other = 1;\n');
    const warm = imports(root, [...paths, 'src/unrelated.ts']);
    expect(warm.stderr).toContain('resolution-cache: {"hits":1,"misses":0}');
    writeFileSync(join(root, 'src/target.ts'), 'export const value = 2;\n');
    const changed = imports(root, [...paths, 'src/target.ts', 'src/unrelated.ts']);
    expect(changed.importMap['src/main.ts']).toEqual(['src/target.ts']);
    expect(changed.stderr).toContain('resolution-cache: {"hits":0,"misses":1}');
    rmSync(join(root, 'src/target.ts'));
    expect(imports(root, paths).importMap['src/main.ts']).toEqual(['src/target.js']);
  });

  it('invalidates nested tsconfig path mappings without source edits', () => {
    const root = fixture({ 'src/main.ts': "import { value } from '@/value';\n", 'src/one/value.ts': 'export const value=1;\n',
      'src/two/value.ts': 'export const value=2;\n', 'tsconfig.json': '{"compilerOptions":{"paths":{"@/*":["src/one/*"]}}}' });
    const paths = ['src/main.ts', 'src/one/value.ts', 'src/two/value.ts', 'tsconfig.json'];
    expect(imports(root, paths).importMap['src/main.ts']).toEqual(['src/one/value.ts']);
    writeFileSync(join(root, 'tsconfig.json'), '{"compilerOptions":{"paths":{"@/*":["src/two/*"]}}}');
    expect(imports(root, paths).importMap['src/main.ts']).toEqual(['src/two/value.ts']);
  });

  it('materializes structural fields and refuses changed source or structural overrides', async () => {
    const root = fixture({ 'src/main.ts': 'export function calculate() { return 7; }\n' });
    const extraction = await extractStructure({ projectRoot: root, batchFiles: [file('src/main.ts')] });
    const annotations = { nodes: [
      { id: 'file:src/main.ts', summary: 'Calculation module', tags: [], complexity: 'simple' },
      { id: 'function:src/main.ts:calculate', summary: 'Returns seven', tags: [], complexity: 'simple' },
    ], edges: [] };
    const result = materializeAnalysis(root, extraction, annotations);
    expect(result.nodes[1]).toMatchObject({ name: 'calculate', filePath: 'src/main.ts', lineRange: [1, 1] });
    expect(result.edges).toEqual([{ source: 'file:src/main.ts', target: 'function:src/main.ts:calculate', type: 'contains', direction: 'forward', weight: 1 }]);
    expect(() => materializeAnalysis(root, extraction, { ...annotations, nodes: annotations.nodes.slice(1) })).toThrow('Missing whole-file');
    expect(() => materializeAnalysis(root, extraction, { ...annotations, nodes: [annotations.nodes[0], { ...annotations.nodes[1], lineRange: [1, 2] }] })).toThrow('structural lineRange');
    writeFileSync(join(root, 'src/main.ts'), 'export function calculate() { return 8; }\n');
    expect(() => materializeAnalysis(root, extraction, annotations)).toThrow('Source changed');
  });

  it('prepares real batches with reusable workers and records the run identity and dispatch order', () => {
    const root = fixture({ 'a.ts': 'export function a() { return 1; }\n', 'b.ts': 'export function b() { return a(); }\n' });
    const directory = join(root, '.ua', 'intermediate');
    mkdirSync(directory, { recursive: true });
    const manifest = JSON.stringify({ batches: [1, 2].map((batchIndex) => ({ batchIndex, files: [file(batchIndex === 1 ? 'a.ts' : 'b.ts')], batchImportData: {}, neighborMap: {} })) });
    const manifestDigest = createHash('sha256').update(manifest).digest('hex');
    writeFileSync(join(directory, 'batches.json'), manifest);
    writeFileSync(join(directory, 'analysis-run.json'), JSON.stringify({ runId: 'worker-test', manifestDigest }));
    const result = spawnSync(process.execPath, [join(scriptRoot, 'prepare-structure.mjs'), root, '2'], { encoding: 'utf8' });
    expect(result.status, result.stderr).toBe(0);
    const schedule = JSON.parse(readFileSync(join(directory, 'analysis-schedule.json'), 'utf8'));
    expect(schedule).toMatchObject({ runId: 'worker-test', manifestDigest });
    expect(schedule.batches).toHaveLength(2);
    expect(schedule.batches[0].inputBytes).toBeGreaterThanOrEqual(schedule.batches[1].inputBytes);
    for (const entry of schedule.batches) {
      const structure = JSON.parse(readFileSync(join(directory, entry.structurePath), 'utf8'));
      expect(structure).toMatchObject({ runId: 'worker-test', batchIndex: entry.batchIndex, analysisStatus: 'complete' });
      expect(structure.results[0].functions).toHaveLength(1);
    }
  });

  it('materializes infrastructure and data subtypes from compact semantic annotations', async () => {
    const root = fixture({ '.github/workflows/ci.yml': 'name: CI\non: push\njobs:\n  test:\n    runs-on: ubuntu-latest\n    steps:\n      - run: npm test\n',
      'users.sql': 'CREATE TABLE users (id INTEGER PRIMARY KEY);\n' });
    const extraction = await extractStructure({ projectRoot: root, batchFiles: [
      { path: '.github/workflows/ci.yml', language: 'yaml', fileCategory: 'infra' },
      { path: 'users.sql', language: 'sql', fileCategory: 'data' },
    ] });
    expect(extraction.analysisStatus).toBe('complete');
    expect(extraction.results).toHaveLength(2);
    const result = materializeAnalysis(root, extraction, { nodes: [
      { id: 'pipeline:.github/workflows/ci.yml', summary: 'Runs tests on pushes', tags: [], complexity: 'simple' },
      { id: 'table:users.sql', summary: 'Creates the users table', tags: [], complexity: 'simple' },
    ], edges: [] });
    expect(result.nodes.map(({ type, name, filePath }) => ({ type, name, filePath }))).toEqual([
      { type: 'pipeline', name: 'ci.yml', filePath: '.github/workflows/ci.yml' },
      { type: 'table', name: 'users.sql', filePath: 'users.sql' },
    ]);
  });

  it('retains successful files and reports semantic failures through the materialization CLI', async () => {
    const root = fixture({ 'a.ts': 'export const a = 1;\n', 'b.ts': 'export const b = 2;\n' });
    const extraction = await extractStructure({ projectRoot: root, batchFiles: [file('a.ts'), file('b.ts')] });
    const failures = [{ stage: 'file-analysis', filePath: 'b.ts', message: 'Semantic analysis interrupted' }];
    const annotations = { nodes: [{ id: 'file:a.ts', summary: 'Exports a', tags: [], complexity: 'simple' }], edges: [], failures };
    const result = materializeAnalysis(root, extraction, annotations);
    expect(result.nodes.map((node) => node.filePath)).toEqual(['a.ts']);
    expect(result.failures).toEqual(failures);
    expect(() => materializeAnalysis(root, extraction, { ...annotations, nodes: [
      ...annotations.nodes, { id: 'file:b.ts', summary: 'Exports b', tags: [], complexity: 'simple' },
    ] })).toThrow('outside successful extraction');
    expect(() => materializeAnalysis(root, extraction, { ...annotations, failures: [{ ...failures[0], filePath: 'missing.ts' }] })).toThrow('selected file');
    const extractionPath = join(root, 'structure.json');
    const annotationsPath = join(root, 'annotations.json');
    const outputPath = join(root, 'batch-1.json');
    writeFileSync(extractionPath, JSON.stringify(extraction));
    writeFileSync(annotationsPath, JSON.stringify(annotations));
    const run = () => spawnSync(process.execPath, [join(scriptRoot, 'materialize-batch.mjs'), root, extractionPath, annotationsPath, outputPath], { encoding: 'utf8' });
    const partial = run();
    expect(partial.status, partial.stderr).toBe(0);
    expect(JSON.parse(partial.stdout)).toEqual({ partCount: 1, parts: [outputPath], failures });
    expect(JSON.parse(readFileSync(outputPath, 'utf8')).nodes).toHaveLength(1);
    const allFailures = [...failures, { stage: 'file-analysis', filePath: 'a.ts', message: 'Semantic analysis interrupted' }];
    writeFileSync(annotationsPath, JSON.stringify({ nodes: [], edges: [], failures: allFailures }));
    const failed = run();
    expect(failed.status, failed.stderr).toBe(0);
    expect(JSON.parse(failed.stdout)).toEqual({ partCount: 0, parts: [], failures: allFailures });
    expect(existsSync(outputPath)).toBe(false);
  });
});
