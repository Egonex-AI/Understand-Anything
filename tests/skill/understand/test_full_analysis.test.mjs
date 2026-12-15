import { afterEach, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const skill = resolve('understand-anything-plugin/skills/understand');
const roots = [];
const save = (path, value) => writeFileSync(path, JSON.stringify(value));
const read = path => JSON.parse(readFileSync(path, 'utf8'));
function saveRun(inter, runId = 'analysis-run') {
  save(join(inter, 'analysis-run.json'), { runId, manifestDigest: createHash('sha256').update(readFileSync(join(inter, 'batches.json'))).digest('hex') });
}
const node = path => ({ id: `file:${path}`, type: 'file', name: path, filePath: path, summary: `Module ${path}`, tags: [], complexity: 'simple' });
const run = (script, ...args) => spawnSync(process.execPath, [join(skill, script), ...args], { encoding: 'utf8' });
const merge = root => spawnSync('python3', [join(skill, 'merge-batch-graphs.py'), root], { encoding: 'utf8' });

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'ua-full-contract-'));
  roots.push(root);
  const ua = join(root, '.ua');
  const inter = join(ua, 'intermediate');
  mkdirSync(inter, { recursive: true });
  writeFileSync(join(root, 'a.ts'), 'export const a = 1;\n');
  writeFileSync(join(root, 'b.ts'), 'export const b = 2;\n');
  const result = run('scan-project.mjs', root, join(inter, 'scan-result.json'), '--exclude-analysis-data');
  expect(result.status, result.stderr).toBe(0);
  const scan = read(join(inter, 'scan-result.json'));
  const manifest = {
    totalBatches: 2,
    batches: [{ batchIndex: 1, files: [scan.files.find(file => file.path === 'a.ts')] }, { batchIndex: 2, files: [scan.files.find(file => file.path === 'b.ts')] }],
  };
  save(join(inter, 'batches.json'), manifest);
  saveRun(inter);
  const graph = {
    version: '1.0.0', kind: 'codebase',
    project: { name: 'fixture', languages: ['typescript'], frameworks: [], description: 'Fixture', analyzedAt: '2026-01-01', gitCommitHash: '' },
    nodes: [node('a.ts'), node('b.ts')], edges: [], layers: [], tour: [],
  };
  for (const [index, path] of [[1, 'a.ts'], [2, 'b.ts']]) {
    save(join(inter, `batch-${index}.json`), { nodes: [node(path)], edges: [] });
    const completed = run('complete-batch.mjs', root, String(index), '1');
    expect(completed.status, completed.stderr).toBe(0);
  }
  save(join(inter, 'assembled-graph.json'), graph);
  for (const name of ['knowledge-graph.json', 'fingerprints.json', 'meta.json']) save(join(ua, name), { previous: name });
  return { root, ua, inter, graph, manifest, scan };
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function expectUnpublished(fixture) {
  const result = run('finalize-full.mjs', fixture.root);
  expect(result.status, result.stdout).not.toBe(0);
  for (const name of ['knowledge-graph.json', 'fingerprints.json', 'meta.json']) expect(read(join(fixture.ua, name))).toEqual({ previous: name });
  return result;
}

describe('full analysis publication contract', { timeout: 30_000 }, () => {
  it('rejects a completely missing batch at merge and publication', () => {
    const f = fixture();
    rmSync(join(f.inter, 'batch-2.json'));
    const result = merge(f.root);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('batch 2: output parts: missing');
    expectUnpublished(f);
  });

  it('requires a completion receipt even when file nodes are present', () => {
    const f = fixture();
    rmSync(join(f.inter, 'batch-2.complete.json'));
    expectUnpublished(f);
  });

  it('rejects receipts from an earlier run', () => {
    const f = fixture();
    saveRun(f.inter, 'next-analysis');
    expect(expectUnpublished(f).stderr).toContain('different run');
  });

  it('rejects changed output after the completion receipt', () => {
    const f = fixture();
    save(join(f.inter, 'batch-2.json'), { nodes: [node('b.ts')], edges: [], modified: true });
    expect(expectUnpublished(f).stderr).toContain('output changed after completion');
  });

  it('rejects a missing last part even when its whole-file node is in the first part', () => {
    const f = fixture();
    rmSync(join(f.inter, 'batch-1.json'));
    save(join(f.inter, 'batch-1-part-1.json'), { nodes: [node('a.ts')], edges: [] });
    const completion = run('complete-batch.mjs', f.root, '1', '2');
    expect(completion.status).not.toBe(0);
    expect(completion.stderr).toContain('output parts: missing');
    expectUnpublished(f);
  });

  it('checks the expected inventory independently of existing batch outputs', () => {
    const f = fixture();
    f.manifest.batches.pop();
    f.manifest.totalBatches = 1;
    save(join(f.inter, 'batches.json'), f.manifest);
    saveRun(f.inter);
    expect(expectUnpublished(f).stderr).toContain('Batch manifest inventory: missing [b.ts]');
  });

  it('rejects a whole-file omission introduced after merge', () => {
    const f = fixture();
    f.graph.nodes.pop();
    save(join(f.inter, 'assembled-graph.json'), f.graph);
    expect(expectUnpublished(f).stderr).toContain('whole-file coverage: missing [b.ts]');
  });

  it('rejects graph validation data loss before publication', () => {
    const f = fixture();
    f.graph.edges.push({ source: 'file:a.ts', target: 'missing', type: 'imports', direction: 'forward', weight: 1 });
    save(join(f.inter, 'assembled-graph.json'), f.graph);
    expect(expectUnpublished(f).stderr).toContain('Graph validation failed');
  });

  it.each(['edit', 'add', 'delete'])('rejects source inventory %s after analysis', operation => {
    const f = fixture();
    if (operation === 'edit') writeFileSync(join(f.root, 'a.ts'), 'export const a = 99;\n');
    if (operation === 'add') writeFileSync(join(f.root, 'c.ts'), 'export const c = 3;\n');
    if (operation === 'delete') rmSync(join(f.root, 'b.ts'));
    expect(expectUnpublished(f).stderr).toContain('Source inventory changed');
  });

  it('publishes a complete validated graph and matching baseline', () => {
    const f = fixture();
    expect(merge(f.root).status).toBe(0);
    const assembled = read(join(f.inter, 'assembled-graph.json'));
    save(join(f.inter, 'assembled-graph.json'), { ...f.graph, ...assembled });
    const result = run('finalize-full.mjs', f.root);
    expect(result.status, result.stderr).toBe(0);
    expect(read(join(f.ua, 'knowledge-graph.json')).nodes).toEqual(f.graph.nodes);
    expect(Object.keys(read(join(f.ua, 'fingerprints.json')).files).sort()).toEqual(['a.ts', 'b.ts']);
    expect(read(join(f.ua, 'meta.json')).analyzedFiles).toBe(2);
  });

  it('runs real batching through completion, merge, and publication', () => {
    const f = fixture();
    save(join(f.inter, 'incremental-plan.json'), { action: 'PARTIAL_UPDATE' });
    save(join(f.inter, 'batch-existing.json'), { nodes: [node('stale.ts')], edges: [] });
    const batched = run('compute-batches.mjs', f.root);
    expect(batched.status, batched.stderr).toBe(0);
    for (const batch of read(join(f.inter, 'batches.json')).batches) {
      save(join(f.inter, `batch-${batch.batchIndex}.json`), { nodes: batch.files.map(file => node(file.path)), edges: [] });
      expect(run('complete-batch.mjs', f.root, String(batch.batchIndex), '1').status).toBe(0);
    }
    expect(merge(f.root).status).toBe(0);
    save(join(f.inter, 'assembled-graph.json'), { ...f.graph, ...read(join(f.inter, 'assembled-graph.json')) });
    const result = run('finalize-full.mjs', f.root);
    expect(result.status, result.stderr).toBe(0);
  });

  it('publishes a reviewed graph against the saved baseline without batch receipts', () => {
    const f = fixture();
    const initial = run('finalize-full.mjs', f.root);
    expect(initial.status, initial.stderr).toBe(0);
    const baseline = readFileSync(join(f.ua, 'fingerprints.json'), 'utf8');
    const meta = readFileSync(join(f.ua, 'meta.json'), 'utf8');
    const reviewed = read(join(f.ua, 'knowledge-graph.json'));
    reviewed.nodes[0].summary = 'Reviewed module';
    save(join(f.inter, 'assembled-graph.json'), reviewed);
    rmSync(join(f.inter, 'batch-1.complete.json'));
    const result = run('finalize-review.mjs', f.root);
    expect(result.status, result.stderr).toBe(0);
    expect(read(join(f.ua, 'knowledge-graph.json')).nodes[0].summary).toBe('Reviewed module');
    expect(readFileSync(join(f.ua, 'fingerprints.json'), 'utf8')).toBe(baseline);
    expect(readFileSync(join(f.ua, 'meta.json'), 'utf8')).toBe(meta);
  });

  it('rejects review publication after source changes', () => {
    const f = fixture();
    expect(run('finalize-full.mjs', f.root).status).toBe(0);
    const published = readFileSync(join(f.ua, 'knowledge-graph.json'), 'utf8');
    writeFileSync(join(f.root, 'a.ts'), 'export const a = 100;\n');
    const result = run('finalize-review.mjs', f.root);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('Source inventory changed');
    expect(readFileSync(join(f.ua, 'knowledge-graph.json'), 'utf8')).toBe(published);
  });
});
