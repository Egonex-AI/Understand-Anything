import { afterEach, describe, expect, it } from 'vitest';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DIRECTION_ALIASES, validateGraph } from '../../../understand-anything-plugin/packages/core/dist/schema.js';
import { loadGraph, stageAnalysisPublication } from '../../../understand-anything-plugin/packages/core/dist/index.js';

const repo = fileURLToPath(new URL('../../../', import.meta.url));
const script = join(repo, 'understand-anything-plugin/skills/understand/merge-subdomain-graphs.py');
const python = process.env.PYTHON ?? (process.platform === 'win32' ? 'python' : 'python3');
const roots = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function project() {
  const scratch = join(repo, '.private', 'subdomain-cli-tests');
  mkdirSync(scratch, { recursive: true });
  const root = mkdtempSync(join(scratch, 'project-'));
  roots.push(root);
  mkdirSync(join(root, '.ua'));
  return root;
}

function writeJson(path, value) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(value));
}

function graph(ids, edges = []) {
  return {
    version: '1.0.0',
    project: {
      name: 'domain-fixture', description: 'Directional subdomain relationships',
      languages: [], frameworks: [], analyzedAt: '2026-12-16T00:00:00Z', gitCommitHash: 'abc123',
    },
    nodes: ids.map(id => ({ id, type: 'domain', name: id, summary: 'Domain', tags: [], complexity: 'simple' })),
    edges,
    layers: [],
    tour: [],
  };
}

function edge(direction, weight = 0.8) {
  return { source: 'domain:auth', target: 'domain:billing', type: 'cross_domain', direction, weight };
}

function run(root) {
  const result = spawnSync(python, [script, root], { cwd: root, encoding: 'utf8', timeout: 20_000 });
  if (result.error) throw result.error;
  return result;
}

function readJson(root, name) {
  return JSON.parse(readFileSync(join(root, '.ua', name), 'utf8'));
}

function stageSubdomainPublication(root, replaced = 0) {
  const next = {
    'knowledge-graph.json': graph(['domain:auth', 'domain:billing'], [edge('backward')]),
    'merge-report.json': { droppedEdges: [], recoveredStructuralEdges: 1 },
  };
  const code = [
    'import json,runpy,sys',
    'from pathlib import Path',
    'module = runpy.run_path(sys.argv[1])',
    'directory = Path(sys.argv[2])',
    'previous = {name: module["read_artifact"](directory / name) for name in module["PUBLICATION_NAMES"]}',
    'journal = module["stage_publication"](directory, previous, json.loads(sys.argv[3]))',
    'for name in module["PUBLICATION_NAMES"][:int(sys.argv[4])]:',
    '    module["atomic_write"](directory / name, journal["next"][name])',
  ].join('\n');
  const result = spawnSync(python, ['-c', code, script, join(root, '.ua'), JSON.stringify(next), String(replaced)], { encoding: 'utf8' });
  expect(result.status, result.stderr).toBe(0);
  return next;
}

function recover(root) {
  return spawnSync(process.execPath, [join(repo, 'understand-anything-plugin/skills/understand/recover-publication.mjs'), root], { encoding: 'utf8' });
}

describe('subdomain merge publication', () => {
  it.each(['publication.json', 'knowledge-graph.json', 'merge-report.json'])(
    'both recovery commands reject a dangling link at %s', name => {
      const root = project();
      writeJson(join(root, '.ua', 'knowledge-graph.json'), graph(['domain:auth']));
      writeJson(join(root, '.ua', 'merge-report.json'), { droppedEdges: [] });
      stageSubdomainPublication(root);
      const directory = join(root, '.ua');
      const target = join(directory, name);
      const original = Object.fromEntries(['knowledge-graph.json', 'merge-report.json']
        .map(artifact => [artifact, readFileSync(join(directory, artifact), 'utf8')]));
      rmSync(target);
      symlinkSync(join(directory, 'missing-directory'), target, process.platform === 'win32' ? 'junction' : 'dir');
      expect(recover(root).status).not.toBe(0);
      expect(spawnSync(python, [script, root, '--recover'], { encoding: 'utf8' }).status).not.toBe(0);
      expect(run(root).status).not.toBe(0);
      expect(lstatSync(target).isSymbolicLink()).toBe(true);
      for (const [artifact, content] of Object.entries(original)) {
        if (artifact !== name) expect(readFileSync(join(directory, artifact), 'utf8')).toBe(content);
      }
      expect(existsSync(join(directory, 'missing-directory'))).toBe(false);
    },
  );

  it.each([0, 1, 2])('core readers reject an interrupted publication and core recovery restores phase %i', replaced => {
    const root = project();
    const previous = graph(['domain:auth']);
    const report = { droppedEdges: [edge('backward')] };
    writeJson(join(root, '.ua', 'knowledge-graph.json'), previous);
    writeJson(join(root, '.ua', 'merge-report.json'), report);
    stageSubdomainPublication(root, replaced);
    expect(() => loadGraph(root)).toThrow('publication is incomplete');
    const result = recover(root);
    expect(result.status, result.stderr).toBe(0);
    expect(readJson(root, 'knowledge-graph.json')).toEqual(previous);
    expect(readJson(root, 'merge-report.json')).toEqual(report);
    expect(existsSync(join(root, '.ua', 'publication.json'))).toBe(false);
    expect(loadGraph(root)).toEqual(previous);
  });

  it('core recovery removes newly created artifacts while retaining unrelated files', () => {
    const root = project();
    writeJson(join(root, '.ua', 'meta.json'), { untouched: true });
    stageSubdomainPublication(root, 2);
    const result = recover(root);
    expect(result.status, result.stderr).toBe(0);
    expect(existsSync(join(root, '.ua', 'knowledge-graph.json'))).toBe(false);
    expect(existsSync(join(root, '.ua', 'merge-report.json'))).toBe(false);
    expect(readJson(root, 'meta.json')).toEqual({ untouched: true });
  });

  it('core recovery preserves edits made after a partial publication', () => {
    const root = project();
    writeJson(join(root, '.ua', 'knowledge-graph.json'), graph(['domain:auth']));
    writeJson(join(root, '.ua', 'merge-report.json'), { droppedEdges: [edge('backward')] });
    const next = stageSubdomainPublication(root, 1);
    const edited = graph(['domain:edited']);
    writeJson(join(root, '.ua', 'knowledge-graph.json'), edited);
    const journal = readFileSync(join(root, '.ua', 'publication.json'), 'utf8');
    const result = recover(root);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('Concurrent edit');
    expect(readJson(root, 'knowledge-graph.json')).toEqual(edited);
    expect(readJson(root, 'merge-report.json')).toEqual(next['merge-report.json']);
    expect(readFileSync(join(root, '.ua', 'publication.json'), 'utf8')).toBe(journal);
  });

  it.each(['wrong-kind', 'extra-artifact', 'invalid-graph', 'invalid-report', 'overflow-number', 'overflow-integer', 'non-json-number'])(
    'rejects a damaged subdomain journal in both recovery entry points: %s', corruption => {
      const root = project();
      const previous = graph(['domain:auth']);
      writeJson(join(root, '.ua', 'knowledge-graph.json'), previous);
      stageSubdomainPublication(root);
      const journal = readJson(root, 'publication.json');
      if (corruption === 'wrong-kind') journal.kind = 'foreign-transaction';
      if (corruption === 'extra-artifact') {
        journal.previous['meta.json'] = null;
        journal.next['meta.json'] = '{}';
      }
      if (corruption === 'invalid-graph') journal.next['knowledge-graph.json'] = '{"nodes":[null],"edges":[]}';
      if (corruption === 'invalid-report') journal.previous['merge-report.json'] = '{invalid';
      if (corruption === 'overflow-number') journal.next['knowledge-graph.json'] = '{"nodes":[],"edges":[],"value":1e999}';
      if (corruption === 'overflow-integer') journal.next['knowledge-graph.json'] = `{"nodes":[],"edges":[],"value":${'9'.repeat(400)}}`;
      if (corruption === 'non-json-number') journal.next['merge-report.json'] = '{"droppedEdges":[],"value":NaN}';
      writeJson(join(root, '.ua', 'publication.json'), journal);
      expect(recover(root).status).not.toBe(0);
      const pythonRecovery = spawnSync(python, [script, root, '--recover'], { encoding: 'utf8' });
      expect(pythonRecovery.status).not.toBe(0);
      expect(readJson(root, 'knowledge-graph.json')).toEqual(previous);
      expect(readJson(root, 'publication.json')).toEqual(journal);
      expect(existsSync(join(root, '.ua', 'meta.json'))).toBe(false);
    },
  );

  it('keeps an existing analysis transaction owned by its original publisher', () => {
    const root = project();
    writeJson(join(root, '.ua', 'knowledge-graph.json'), graph(['domain:auth']));
    stageAnalysisPublication(join(root, '.ua'), {
      'knowledge-graph.json': graph(['domain:billing']), 'fingerprints.json': {}, 'meta.json': {},
    });
    const journal = readFileSync(join(root, '.ua', 'publication.json'), 'utf8');
    expect(run(root).status).not.toBe(0);
    expect(spawnSync(python, [script, root, '--recover'], { encoding: 'utf8' }).status).not.toBe(0);
    expect(readFileSync(join(root, '.ua', 'publication.json'), 'utf8')).toBe(journal);
    const result = recover(root);
    expect(result.status, result.stderr).toBe(0);
  });

  it.each(['{invalid', 'null', '{}', '{"nodes":[],"edges":[null]}'])(
    'preserves an unreadable or invalid main graph: %s', raw => {
      const root = project();
      writeFileSync(join(root, '.ua', 'knowledge-graph.json'), raw);
      writeJson(join(root, '.ua', 'incoming-knowledge-graph.json'), graph(['domain:billing']));
      const result = run(root);
      expect(result.status).not.toBe(0);
      expect(readFileSync(join(root, '.ua', 'knowledge-graph.json'), 'utf8')).toBe(raw);
    },
  );

  it('fails on any invalid subdomain input before changing the existing graph', () => {
    const root = project();
    const previous = graph(['domain:auth']);
    writeJson(join(root, '.ua', 'knowledge-graph.json'), previous);
    writeJson(join(root, '.ua', 'valid-knowledge-graph.json'), graph(['domain:billing']));
    writeFileSync(join(root, '.ua', 'invalid-knowledge-graph.json'), '{invalid');
    const result = run(root);
    expect(result.status).not.toBe(0);
    expect(readJson(root, 'knowledge-graph.json')).toEqual(previous);
  });

  it.each(['NaN', 'Infinity', '-Infinity', '1e999', '9'.repeat(400)])(
    'rejects a non-finite JSON number before staging: %s', value => {
      const root = project();
      const previous = graph(['domain:auth']);
      writeJson(join(root, '.ua', 'knowledge-graph.json'), previous);
      const report = { droppedEdges: [] };
      writeJson(join(root, '.ua', 'merge-report.json'), report);
      writeFileSync(join(root, '.ua', 'new-knowledge-graph.json'), `{"nodes":[],"edges":[],"project":{"value":${value}}}`);
      const result = run(root);
      expect(result.status).not.toBe(0);
      expect(readJson(root, 'knowledge-graph.json')).toEqual(previous);
      expect(readJson(root, 'merge-report.json')).toEqual(report);
      expect(existsSync(join(root, '.ua', 'publication.json'))).toBe(false);
    },
  );

  it('uses the core direction aliases and keeps the strongest record for each direction', () => {
    const root = project();
    const edges = Object.keys(DIRECTION_ALIASES).map(alias => edge(alias.toUpperCase(), 0.3));
    edges.push(...['forward', 'backward', 'bidirectional'].map(direction => edge(direction, 0.9)));
    writeJson(join(root, '.ua', 'auth-knowledge-graph.json'), graph(['domain:auth', 'domain:billing'], edges));

    const result = run(root);
    expect(result.status, result.stderr).toBe(0);
    const merged = readJson(root, 'knowledge-graph.json');
    expect(merged.edges).toHaveLength(3);
    expect(new Set(merged.edges.map(item => item.direction))).toEqual(new Set(['forward', 'backward', 'bidirectional']));
    expect(merged.edges.every(item => item.weight === 0.9)).toBe(true);
    const validated = validateGraph(merged);
    expect(validated.success, JSON.stringify(validated)).toBe(true);
    expect(validated.issues.filter(issue => issue.level === 'dropped' || issue.level === 'fatal')).toEqual([]);
    expect(validated.data.edges).toEqual(merged.edges);
  });

  it('retains all pending directions across runs and counts each recovered relationship once', () => {
    const root = project();
    const source = join(root, '.ua', 'auth-knowledge-graph.json');
    writeJson(source, graph(['domain:auth'], ['to', 'from', 'both'].map(direction => edge(direction))));
    const first = run(root);
    expect(first.status, first.stderr).toBe(0);
    expect(readJson(root, 'merge-report.json').droppedEdges).toHaveLength(3);
    rmSync(source);

    const report = readJson(root, 'merge-report.json');
    report.droppedEdges.push({ ...edge('outbound'), missing: ["target 'domain:billing'"] });
    writeJson(join(root, '.ua', 'merge-report.json'), report);
    writeJson(join(root, '.ua', 'billing-knowledge-graph.json'), graph(['domain:billing']));
    const second = run(root);
    expect(second.status, second.stderr).toBe(0);
    expect(readJson(root, 'knowledge-graph.json').edges).toHaveLength(3);
    expect(readJson(root, 'merge-report.json')).toMatchObject({ recoveredStructuralEdges: 3, droppedEdges: [] });

    const third = run(root);
    expect(third.status, third.stderr).toBe(0);
    expect(readJson(root, 'knowledge-graph.json').edges).toHaveLength(3);
    expect(readJson(root, 'merge-report.json').recoveredStructuralEdges).toBe(0);
  });

  it('rejects an invalid direction without replacing the published graph or recovery report', () => {
    const root = project();
    const previous = graph(['domain:auth', 'domain:billing'], [edge('forward')]);
    writeJson(join(root, '.ua', 'knowledge-graph.json'), previous);
    const report = { droppedEdges: [edge('backward')] };
    writeJson(join(root, '.ua', 'merge-report.json'), report);
    writeJson(join(root, '.ua', 'new-knowledge-graph.json'), graph(['domain:auth', 'domain:billing'], [edge('sideways')]));

    const result = run(root);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('Invalid edge direction');
    expect(readJson(root, 'knowledge-graph.json')).toEqual(previous);
    expect(readJson(root, 'merge-report.json')).toEqual(report);
  });

  it.each(['{invalid', 'null', '{}', '{"droppedEdges":{}}', '{"droppedEdges":[null]}', '{"droppedEdges":[],"value":1e999}'])(
    'rejects corrupt pending state %s before changing graph output', raw => {
      const root = project();
      const previous = graph(['domain:auth'], []);
      writeJson(join(root, '.ua', 'knowledge-graph.json'), previous);
      writeFileSync(join(root, '.ua', 'merge-report.json'), raw);
      writeJson(join(root, '.ua', 'new-knowledge-graph.json'), graph(['domain:billing']));

      const result = run(root);
      expect(result.status).not.toBe(0);
      expect(readJson(root, 'knowledge-graph.json')).toEqual(previous);
      expect(readFileSync(join(root, '.ua', 'merge-report.json'), 'utf8')).toBe(raw);
    },
  );
});
