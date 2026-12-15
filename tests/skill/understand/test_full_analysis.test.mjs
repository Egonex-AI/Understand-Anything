import { afterEach, describe, expect, it } from 'vitest';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, watch, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const skill = resolve('understand-anything-plugin/skills/understand');
const roots = [];
const save = (path, value) => writeFileSync(path, JSON.stringify(value));
const read = path => JSON.parse(readFileSync(path, 'utf8'));
function git(root, ...args) {
  const result = spawnSync('git', args, { cwd: root, encoding: 'utf8' });
  if (result.status !== 0) throw new Error(result.stderr);
  return result.stdout.trim();
}
function trackFixture(f) {
  git(f.root, 'init', '-b', 'main');
  git(f.root, 'config', 'user.email', 'test@example.com');
  git(f.root, 'config', 'user.name', 'Test');
  git(f.root, 'config', 'core.autocrlf', 'false');
  git(f.root, 'add', 'a.ts', 'b.ts');
  git(f.root, 'commit', '-m', 'source baseline');
  f.graph.project.gitCommitHash = git(f.root, 'rev-parse', 'HEAD');
  save(join(f.inter, 'assembled-graph.json'), f.graph);
}
function saveRun(inter, runId = 'analysis-run') {
  save(join(inter, 'analysis-run.json'), { runId, manifestDigest: createHash('sha256').update(readFileSync(join(inter, 'batches.json'))).digest('hex') });
}
const node = path => ({ id: `file:${path}`, type: 'file', name: path, filePath: path, summary: `Module ${path}`, tags: [], complexity: 'simple' });
const run = (script, ...args) => spawnSync(process.execPath, [join(skill, script), ...args], { encoding: 'utf8' });
const python = ['python3', 'python', 'py'].find(command => {
  const probe = spawnSync(command, ['--version'], { encoding: 'utf8' });
  return probe.status === 0 && /^Python 3\./.test(probe.stdout || probe.stderr);
});
if (!python) throw new Error('Python 3 is required for full analysis merge tests');
const merge = root => {
  const result = spawnSync(python, [join(skill, 'merge-batch-graphs.py'), root], { encoding: 'utf8' });
  if (result.error) throw result.error;
  if (result.signal) throw new Error(`Merger terminated by ${result.signal}`);
  return result;
};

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

afterEach(async () => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  await new Promise(resolve => setImmediate(resolve));
});

function expectUnpublished(fixture) {
  const result = run('finalize-full.mjs', fixture.root);
  expect(result.status, result.stdout).not.toBe(0);
  for (const name of ['knowledge-graph.json', 'fingerprints.json', 'meta.json']) expect(read(join(fixture.ua, name))).toEqual({ previous: name });
  return result;
}

function failSecondBatch(f) {
  rmSync(join(f.inter, 'batch-2.json'));
  const failurePath = join(f.inter, 'failures.json');
  save(failurePath, [{ stage: 'file-analysis', filePath: 'b.ts', message: 'Agent failed after two attempts' }]);
  const receipt = run('complete-batch.mjs', f.root, '2', '0', failurePath);
  expect(receipt.status, receipt.stderr).toBe(0);
  f.graph.nodes = [node('a.ts')];
  save(join(f.inter, 'assembled-graph.json'), f.graph);
}

describe('full analysis publication contract', { timeout: 30_000 }, () => {
  it('rejects a stable dirty source snapshot as a Git baseline', () => {
    const f = fixture();
    trackFixture(f);
    writeFileSync(join(f.root, 'a.ts'), 'export const a = 99;\n');
    expect(run('scan-project.mjs', f.root, join(f.inter, 'scan-result.json'), '--exclude-analysis-data').status).toBe(0);
    expect(expectUnpublished(f).stderr).toContain('Working tree has relevant uncommitted changes');
  });

  it('rechecks the source after the initial publication scan', async () => {
    const f = fixture();
    let changed = false;
    const watcher = watch(f.inter, (_event, name) => {
      if (String(name) === 'publication-scan.json' && !changed) {
        changed = true;
        writeFileSync(join(f.root, 'a.ts'), 'export const a = 99;\n');
      }
    });
    const result = await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [join(skill, 'finalize-full.mjs'), f.root]);
      let stderr = '';
      child.stderr.on('data', chunk => { stderr += chunk; });
      child.on('error', reject);
      child.on('close', status => { watcher.close(); resolve({ status, stderr }); });
    });
    expect(changed).toBe(true);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('Source inventory changed');
    for (const name of ['knowledge-graph.json', 'fingerprints.json', 'meta.json']) expect(read(join(f.ua, name))).toEqual({ previous: name });
  });

  it('reviews an unchanged source baseline after a generated-artifact-only commit', () => {
    const f = fixture();
    trackFixture(f);
    for (const phase of ['architecture', 'tour']) expect(run('record-phase-failure.mjs', f.root, phase, 'Phase unavailable').status).toBe(0);
    expect(run('finalize-full.mjs', f.root).status).toBe(0);
    const baseline = readFileSync(join(f.ua, 'fingerprints.json'), 'utf8');
    const meta = readFileSync(join(f.ua, 'meta.json'), 'utf8');
    git(f.root, 'add', '.ua/knowledge-graph.json');
    git(f.root, 'commit', '-m', 'publish graph');
    const candidate = read(join(f.ua, 'knowledge-graph.json'));
    candidate.nodes[0].summary = 'Reviewed source';
    save(join(f.inter, 'assembled-graph.json'), candidate);
    const validated = run('validate-review.mjs', f.root, 'published');
    expect(validated.status, validated.stderr).toBe(0);
    const result = run('finalize-review.mjs', f.root);
    expect(result.status, result.stderr).toBe(0);
    expect(read(join(f.ua, 'knowledge-graph.json')).project.gitCommitHash).toBe(f.graph.project.gitCommitHash);
    expect(readFileSync(join(f.ua, 'fingerprints.json'), 'utf8')).toBe(baseline);
    expect(readFileSync(join(f.ua, 'meta.json'), 'utf8')).toBe(meta);
  });

  it('validates accounted omissions and publishes after a failed optional reviewer without review.json', () => {
    const f = fixture();
    failSecondBatch(f);
    for (const phase of ['architecture', 'tour', 'review']) {
      expect(run('record-phase-failure.mjs', f.root, phase, 'Agent failed after two attempts').status).toBe(0);
    }
    const validated = run('validate-review.mjs', f.root, 'full');
    expect(validated.status, validated.stderr).toBe(0);
    expect(read(join(f.inter, 'review-validation.json'))).toMatchObject({ runId: 'analysis-run', issues: [], analysis: { status: 'partial', completedFiles: ['a.ts'] } });
    expect(run('finalize-full.mjs', f.root).status).toBe(0);
    save(join(f.inter, 'assembled-graph.json'), read(join(f.ua, 'knowledge-graph.json')));
    expect(run('validate-review.mjs', f.root, 'published').status).toBe(0);
    expect(run('finalize-review.mjs', f.root, '--failure', 'Reviewer unavailable').status).toBe(0);
    expect(read(join(f.ua, 'knowledge-graph.json')).analysis.failures.map(failure => failure.stage)).toEqual(['file-analysis', 'architecture', 'tour', 'review']);
  });

  it('rejects unrecorded, stale, and forged review completeness exemptions', () => {
    const f = fixture();
    expect(run('validate-review.mjs', f.root, 'full').stderr).toContain('without a recorded failure');
    for (const phase of ['architecture', 'tour']) expect(run('record-phase-failure.mjs', f.root, phase, 'Failed phase').status).toBe(0);
    const phases = read(join(f.inter, 'phase-failures.json'));
    save(join(f.inter, 'phase-failures.json'), { ...phases, runId: 'stale-run' });
    expect(run('validate-review.mjs', f.root, 'full').stderr).toContain('different analysis run');
    save(join(f.inter, 'phase-failures.json'), phases);
    expect(run('finalize-full.mjs', f.root).status).toBe(0);
    const candidate = read(join(f.ua, 'knowledge-graph.json'));
    candidate.analysis.failures.push({ stage: 'review', message: 'Forged exemption' });
    save(join(f.inter, 'assembled-graph.json'), candidate);
    expect(run('validate-review.mjs', f.root, 'published').stderr).toContain('preserve the published commit and analysis report');
  });

  it('requires explicit failure coverage for reported import parser errors', () => {
    const f = fixture();
    f.scan.importFailures = [{ path: 'b.ts', stage: 'file-analyze', message: 'Import parser failed' }];
    save(join(f.inter, 'scan-result.json'), f.scan);
    expect(run('validate-full-analysis.mjs', f.root).stderr).toContain('import parser failures require explicit failed-file coverage');
    failSecondBatch(f);
    expect(run('validate-full-analysis.mjs', f.root).stderr).toContain('original structure error');
    const failuresPath = join(f.inter, 'failures.json');
    save(failuresPath, [{ stage: 'structure', filePath: 'b.ts', message: 'Another reason' }]);
    expect(run('complete-batch.mjs', f.root, '2', '0', failuresPath).status).toBe(0);
    expect(run('validate-full-analysis.mjs', f.root).stderr).toContain('original structure error');
    save(failuresPath, [{ stage: 'structure', filePath: 'b.ts', message: 'Import parser failed' }]);
    expect(run('complete-batch.mjs', f.root, '2', '0', failuresPath).status).toBe(0);
    const result = run('finalize-full.mjs', f.root);
    expect(result.status, result.stderr).toBe(0);
    expect(read(join(f.ua, 'knowledge-graph.json')).analysis).toMatchObject({ status: 'partial', expectedFiles: ['a.ts', 'b.ts'], completedFiles: ['a.ts'] });
    expect(read(join(f.ua, 'knowledge-graph.json')).analysis.failures).toEqual([{ stage: 'structure', filePath: 'b.ts', message: 'Import parser failed' }]);
  });

  it('retains successful files within a partially failed batch', () => {
    const f = fixture();
    f.manifest.batches[0].files.push(...f.manifest.batches[1].files);
    f.manifest.batches.pop();
    f.manifest.totalBatches = 1;
    save(join(f.inter, 'batches.json'), f.manifest);
    saveRun(f.inter);
    rmSync(join(f.inter, 'batch-2.json'));
    rmSync(join(f.inter, 'batch-2.complete.json'));
    save(join(f.inter, 'failures.json'), [{ stage: 'structure', filePath: 'b.ts', message: 'Parser failed' }]);
    expect(run('complete-batch.mjs', f.root, '1', '1', join(f.inter, 'failures.json')).status).toBe(0);
    f.graph.nodes = [node('a.ts')];
    save(join(f.inter, 'assembled-graph.json'), f.graph);
    expect(run('finalize-full.mjs', f.root).status).toBe(0);
    expect(read(join(f.ua, 'knowledge-graph.json')).analysis.completedFiles).toEqual(['a.ts']);
  });

  it('persists a failed review and clears only the review failure after recovery', () => {
    const f = fixture();
    failSecondBatch(f);
    expect(run('finalize-full.mjs', f.root).status).toBe(0);
    const before = read(join(f.ua, 'knowledge-graph.json'));
    const baseline = readFileSync(join(f.ua, 'fingerprints.json'), 'utf8');
    save(join(f.inter, 'assembled-graph.json'), { nodes: 'invalid review output' });
    const failed = run('finalize-review.mjs', f.root, '--failure', '  Reviewer timed out\n');
    expect(failed.status, failed.stderr).toBe(0);
    const reviewed = read(join(f.ua, 'knowledge-graph.json'));
    expect(reviewed.nodes).toEqual(before.nodes);
    expect(reviewed.analysis.failures.map(item => item.stage)).toEqual(['file-analysis', 'review']);
    expect(reviewed.analysis.failures.at(-1).message).toBe('Reviewer timed out');
    save(join(f.inter, 'assembled-graph.json'), reviewed);
    expect(run('finalize-review.mjs', f.root).status).toBe(0);
    expect(read(join(f.ua, 'knowledge-graph.json')).analysis).toEqual(before.analysis);
    expect(readFileSync(join(f.ua, 'fingerprints.json'), 'utf8')).toBe(baseline);
  });

  it('publishes successful batches with durable failures and fingerprints only for completed files', () => {
    const f = fixture();
    failSecondBatch(f);
    const merged = merge(f.root);
    expect(merged.status, merged.stderr).toBe(0);
    save(join(f.inter, 'assembled-graph.json'), { ...f.graph, ...read(join(f.inter, 'assembled-graph.json')) });
    const result = run('finalize-full.mjs', f.root);
    expect(result.status, result.stderr).toBe(0);
    const published = read(join(f.ua, 'knowledge-graph.json'));
    expect(published.analysis).toMatchObject({ status: 'partial', expectedFiles: ['a.ts', 'b.ts'], completedFiles: ['a.ts'] });
    expect(published.analysis.failures[0]).toMatchObject({ filePath: 'b.ts', message: 'Agent failed after two attempts' });
    expect(Object.keys(read(join(f.ua, 'fingerprints.json')).files)).toEqual(['a.ts']);
    expect(read(join(f.ua, 'meta.json')).analyzedFiles).toBe(1);
    save(join(f.inter, 'assembled-graph.json'), published);
    expect(run('finalize-review.mjs', f.root).status).toBe(0);
    delete published.analysis;
    save(join(f.inter, 'assembled-graph.json'), published);
    expect(run('finalize-review.mjs', f.root).stderr).toContain('preserve the published analysis report');
  });

  it('requires explicit failure coverage and rejects stale outputs for failed files', () => {
    const f = fixture();
    const path = join(f.inter, 'failures.json');
    save(path, [{ stage: 'file-analysis', filePath: 'foreign.ts', message: 'Failed' }]);
    expect(run('complete-batch.mjs', f.root, '2', '0', path).stderr).toContain('assigned file');
    save(path, [{ stage: 'file-analysis', filePath: 'b.ts', message: 'Failed' }]);
    expect(run('complete-batch.mjs', f.root, '2', '1', path).status).not.toBe(0);
    failSecondBatch(f);
    f.graph.nodes.push(node('b.ts'));
    save(join(f.inter, 'assembled-graph.json'), f.graph);
    expectUnpublished(f);
  });

  it('publishes available file results when architecture and tour fail', () => {
    const f = fixture();
    for (const phase of ['architecture', 'tour']) {
      const recorded = run('record-phase-failure.mjs', f.root, phase, 'Agent timed out after two attempts');
      expect(recorded.status, recorded.stderr).toBe(0);
    }
    const result = run('finalize-full.mjs', f.root);
    expect(result.status, result.stderr).toBe(0);
    const graph = read(join(f.ua, 'knowledge-graph.json'));
    expect(graph.analysis.status).toBe('partial');
    expect(graph.analysis.completedFiles).toHaveLength(2);
    expect(graph.analysis.failures.map(item => item.stage)).toEqual(['architecture', 'tour']);
    expect(graph.layers).toEqual([]);
    expect(graph.tour).toEqual([]);
  });

  it('does not replace the published graph when every batch failed', () => {
    const f = fixture();
    failSecondBatch(f);
    rmSync(join(f.inter, 'batch-1.json'));
    save(join(f.inter, 'failures.json'), [{ stage: 'structure', filePath: 'a.ts', message: 'Parser failed' }]);
    expect(run('complete-batch.mjs', f.root, '1', '0', join(f.inter, 'failures.json')).status).toBe(0);
    f.graph.nodes = [];
    save(join(f.inter, 'assembled-graph.json'), f.graph);
    expect(expectUnpublished(f).stderr).toContain('No files completed analysis');
  });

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

  it.each(['batch-01.json', 'batch-01-part-2.json', 'batch-1-part-02.json', 'batch-1-part-0.json', 'batch-01.complete.json'])('rejects unreceipted noncanonical output %s', name => {
    const f = fixture();
    save(join(f.inter, name), { nodes: [{ ...node('a.ts'), summary: 'Unverified output' }], edges: [] });
    const result = merge(f.root);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain(`Unexpected batch output: ${name}`);
    expect(expectUnpublished(f).stderr).toContain(`Unexpected batch output: ${name}`);
  });

  it('rejects an omitted scan path even when the original content digest is retained', () => {
    const f = fixture();
    f.scan.files = f.scan.files.filter(file => file.path !== 'b.ts');
    f.scan.totalFiles = 1;
    save(join(f.inter, 'scan-result.json'), f.scan);
    f.manifest.batches.pop();
    f.manifest.totalBatches = 1;
    save(join(f.inter, 'batches.json'), f.manifest);
    saveRun(f.inter);
    rmSync(join(f.inter, 'batch-2.json'));
    rmSync(join(f.inter, 'batch-2.complete.json'));
    f.graph.nodes.pop();
    save(join(f.inter, 'assembled-graph.json'), f.graph);
    expect(expectUnpublished(f).stderr).toContain('Scan inventory: missing [b.ts]');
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
    writeFileSync(join(f.inter, 'assembled-graph.json'), published);
    writeFileSync(join(f.root, 'a.ts'), 'export const a = 100;\n');
    const result = run('finalize-review.mjs', f.root);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('Source inventory changed');
    expect(readFileSync(join(f.ua, 'knowledge-graph.json'), 'utf8')).toBe(published);
  });
});
