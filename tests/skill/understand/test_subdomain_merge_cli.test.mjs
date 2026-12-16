import { afterEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DIRECTION_ALIASES, validateGraph } from '../../../understand-anything-plugin/packages/core/dist/schema.js';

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

describe('subdomain merge publication', () => {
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

  it.each(['{invalid', 'null', '{}', '{"droppedEdges":{}}', '{"droppedEdges":[null]}'])(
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
