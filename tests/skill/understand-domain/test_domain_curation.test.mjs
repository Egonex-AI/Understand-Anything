import { afterEach, describe, expect, it } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { captureGraph } from '../../../understand-anything-plugin/skills/understand-domain/domain-curation-merge.mjs';
import { files, readStore, stageTransaction } from '../../../understand-anything-plugin/skills/understand-domain/domain-curation-store.mjs';
import { generated, node, removeNode } from './curation-fixtures.mjs';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const script = join(repoRoot, 'understand-anything-plugin/skills/understand-domain/domain-curation.mjs');
const temporary = join(repoRoot, '.private', 'domain-curation-tests');
const roots = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

function project() {
  mkdirSync(temporary, { recursive: true });
  const root = mkdtempSync(join(temporary, 'project-'));
  roots.push(root);
  const ua = join(root, '.ua');
  mkdirSync(ua);
  mkdirSync(join(root, 'src'));
  writeFileSync(join(root, 'src/checkout.ts'), Array.from({ length: 20 }, (_, index) => `// line ${index + 1}`).join('\n'));
  return { root, ua };
}

function run(ua, ...args) {
  const result = spawnSync(process.execPath, [script, ...args, '--dir', ua], { encoding: 'utf8' });
  return { status: result.status, out: result.status === 0 ? JSON.parse(result.stdout) : null, stderr: result.stderr };
}
const read = (ua, name) => JSON.parse(readFileSync(join(ua, name), 'utf8'));
const write = (ua, name, value) => writeFileSync(join(ua, name), JSON.stringify(value, null, 2));
const snapshot = ua => Object.fromEntries(files.map(name => [name, existsSync(join(ua, name)) ? readFileSync(join(ua, name), 'utf8') : null]));
function apply(ua, graph = generated()) {
  write(ua, 'candidate.json', graph);
  return run(ua, 'apply', '--input', join(ua, 'candidate.json'));
}
function initialize(ua) { expect(apply(ua).status).toBe(0); }

describe('domain curation CLI and publication', () => {
  it('publishes a complete candidate and persists a matching baseline and state', () => {
    const { ua } = project();
    expect(apply(ua).status).toBe(0);
    expect(read(ua, 'domain-graph.generated.json')).toEqual(generated());
    expect(read(ua, 'domain-graph.json')).toEqual(generated());
    expect(readStore(ua).state.version).toBe(2);
    expect(readdirSync(join(ua, '.domain-curation-history'))).toHaveLength(1);
  });

  it('captures unsaved manual edits as part of publication and preserves the exact prior files in its backup', () => {
    const { ua } = project();
    initialize(ua);
    const edited = read(ua, 'domain-graph.json');
    node(edited, 'domain:checkout').summary = 'Human domain explanation';
    node(edited, 'domain:checkout').domainMeta.businessRules = ['Balance covers the price'];
    removeNode(edited, 'step:pay:verify');
    write(ua, 'domain-graph.json', edited);
    const before = snapshot(ua);
    const result = apply(ua);
    expect(result.status, result.stderr).toBe(0);
    const graph = read(ua, 'domain-graph.json');
    expect(node(graph, 'domain:checkout').summary).toBe('Human domain explanation');
    expect(node(graph, 'domain:checkout').domainMeta.businessRules).toEqual(['Balance covers the price']);
    expect(node(graph, 'step:pay:verify')).toBeUndefined();
    const backup = JSON.parse(readFileSync(result.out.backup, 'utf8'));
    expect(Object.fromEntries(backup.files.map(file => [file.name, file.before]))).toEqual(before);
  });

  it('preserves edits across repeated capture and regeneration without claiming fresh fields', () => {
    const { ua } = project();
    initialize(ua);
    const edited = read(ua, 'domain-graph.json');
    node(edited, 'domain:checkout').summary = 'Human';
    write(ua, 'domain-graph.json', edited);
    expect(run(ua, 'capture', '--note', 'review').status).toBe(0);
    const fresh = generated();
    node(fresh, 'domain:checkout').name = 'Fresh name';
    expect(apply(ua, fresh).status).toBe(0);
    expect(run(ua, 'capture').status).toBe(0);
    node(fresh, 'domain:checkout').name = 'Latest name';
    expect(apply(ua, fresh).status).toBe(0);
    expect(node(read(ua, 'domain-graph.json'), 'domain:checkout')).toMatchObject({ summary: 'Human', name: 'Latest name' });
  });

  it('preserves pre-feature graphs when their baseline does not exist', () => {
    const { ua } = project();
    const old = generated();
    node(old, 'domain:checkout').summary = 'Existing human notes';
    write(ua, 'domain-graph.json', old);
    const fresh = generated();
    fresh.nodes = [];
    fresh.edges = [];
    const result = apply(ua, fresh);
    expect(result.status, result.stderr).toBe(0);
    expect(result.out.adoptedLegacy).toBe(true);
    expect(node(read(ua, 'domain-graph.json'), 'domain:checkout').summary).toBe('Existing human notes');
  });

  it('supports the first capture without a generated baseline', () => {
    const { ua } = project();
    write(ua, 'domain-graph.json', generated());
    const result = run(ua, 'capture', '--note', 'Adopt previous analysis');
    expect(result.status, result.stderr).toBe(0);
    expect(result.out.adoptedLegacy).toBe(true);
    expect(read(ua, 'domain-curated.json').log.at(-1).note).toBe('Adopt previous analysis');
  });

  it('is idempotent on repeated apply and recognizes edge-only curation', () => {
    const { ua } = project();
    initialize(ua);
    const graph = read(ua, 'domain-graph.json');
    graph.edges[0].description = 'Confirmed by hand';
    write(ua, 'domain-graph.json', graph);
    expect(run(ua, 'capture').status).toBe(0);
    const before = snapshot(ua);
    expect(run(ua, 'apply').out.unchanged).toBe(true);
    expect(snapshot(ua)).toEqual(before);
    expect(run(ua, 'status').out.graphMatchesPublished).toBe(true);
  });

  it('refuses destructive in-place generation and force overrides', () => {
    const { ua } = project();
    initialize(ua);
    const edited = read(ua, 'domain-graph.json');
    edited.edges[0].description = 'Manual';
    write(ua, 'domain-graph.json', edited);
    const before = snapshot(ua);
    expect(run(ua, 'apply').status).toBe(1);
    expect(run(ua, 'apply', '--input', join(ua, 'domain-graph.json')).status).toBe(1);
    expect(run(ua, 'apply', '--force').status).toBe(1);
    expect(snapshot(ua)).toEqual(before);
  });

  it('flags stale curated code links and likely regenerated duplicates without deleting them', () => {
    const { root, ua } = project();
    initialize(ua);
    const edited = read(ua, 'domain-graph.json');
    node(edited, 'flow:pay').summary = 'Reviewed sequence';
    write(ua, 'domain-graph.json', edited);
    writeFileSync(join(root, 'src/checkout.ts'), '// shortened\n');
    const fresh = generated();
    fresh.nodes.push({ ...node(fresh, 'flow:pay'), id: 'flow:new-pay' });
    fresh.edges.push({ source: 'domain:checkout', target: 'flow:new-pay', type: 'contains_flow', direction: 'forward', weight: 1 });
    const result = apply(ua, fresh);
    expect(result.status, result.stderr).toBe(0);
    expect(result.out.needsReview).toHaveLength(2);
    expect(result.out.possibleDuplicates).toContain('flow:new-pay ~ flow:pay');
    expect(node(read(ua, 'domain-graph.json'), 'step:pay:open').tags).toContain('needs-review');
  });

  it.each(['missing endpoint', 'duplicate node', 'invalid metadata', 'outside file', 'missing parent'])('rejects %s without changing any published file', invalid => {
    const { ua } = project();
    initialize(ua);
    const before = snapshot(ua);
    const fresh = generated();
    if (invalid === 'missing endpoint') fresh.edges[0].target = 'flow:missing';
    if (invalid === 'duplicate node') fresh.nodes.push(fresh.nodes[0]);
    if (invalid === 'invalid metadata') fresh.project.languages = null;
    if (invalid === 'outside file') fresh.nodes[2].filePath = '../outside.ts';
    if (invalid === 'missing parent') fresh.edges = [];
    expect(apply(ua, fresh).status).toBe(1);
    expect(snapshot(ua)).toEqual(before);
    expect(existsSync(join(ua, '.domain-curation-transaction'))).toBe(false);
  });

  it.each(['domain-curated.json', 'domain-graph.generated.json', 'domain-graph.json'])('fails on damaged %s and keeps every file intact', name => {
    const { ua } = project();
    initialize(ua);
    writeFileSync(join(ua, name), '{truncated');
    const before = snapshot(ua);
    expect(apply(ua).status).toBe(1);
    expect(snapshot(ua)).toEqual(before);
  });

  it.each(files.flatMap(name => [null, false, 0].map(value => [name, value])))('rejects %s containing %s as invalid data', (name, value) => {
    const { ua } = project();
    initialize(ua);
    write(ua, name, value);
    const before = snapshot(ua);
    expect(apply(ua).status).toBe(1);
    expect(snapshot(ua)).toEqual(before);
  });

  it('rejects a replaced baseline and a corrupted patch without overwriting the live graph', () => {
    const { ua } = project();
    initialize(ua);
    const baseline = generated();
    baseline.project.name = 'Unrelated baseline';
    write(ua, 'domain-graph.generated.json', baseline);
    const before = snapshot(ua);
    expect(apply(ua).status).toBe(1);
    expect(snapshot(ua)).toEqual(before);
    write(ua, 'domain-graph.generated.json', generated());
    const state = read(ua, 'domain-curated.json');
    state.patch = { kind: 'set', value: {} };
    write(ua, 'domain-curated.json', state);
    const damaged = snapshot(ua);
    expect(apply(ua).status).toBe(1);
    expect(snapshot(ua)).toEqual(damaged);
  });

  it('recovers a staged transaction and refuses other operations until recovery', () => {
    const { ua } = project();
    initialize(ua);
    const store = readStore(ua);
    const edited = generated();
    node(edited, 'domain:checkout').summary = 'Persisted in pending transaction';
    const state = captureGraph(store.state, edited);
    stageTransaction(ua, store.original, state);
    expect(run(ua, 'status').status).toBe(1);
    expect(apply(ua).status).toBe(1);
    const result = run(ua, 'recover');
    expect(result.status, result.stderr).toBe(0);
    expect(node(readStore(ua).graph, 'domain:checkout').summary).toBe('Persisted in pending transaction');
    expect(existsSync(result.out.backup)).toBe(true);
  });

  it('recovers a partial publication while preserving complete before and after images', () => {
    const { ua } = project();
    initialize(ua);
    const store = readStore(ua);
    const edited = generated();
    node(edited, 'domain:checkout').summary = 'Human';
    const state = captureGraph(store.state, edited);
    const transaction = stageTransaction(ua, store.original, state);
    writeFileSync(join(ua, transaction.files[1].name), transaction.files[1].after);
    const result = run(ua, 'recover');
    expect(result.status, result.stderr).toBe(0);
    expect(readStore(ua).graph).toEqual(state.published);
    expect(JSON.parse(readFileSync(result.out.backup, 'utf8'))).toEqual(transaction);
  });

  it('rejects concurrent edits during staging and recovery without overwriting them', () => {
    const { ua } = project();
    initialize(ua);
    const store = readStore(ua);
    const edited = generated();
    node(edited, 'domain:checkout').summary = 'Human';
    const state = captureGraph(store.state, edited);
    write(ua, 'domain-graph.json', edited);
    expect(() => stageTransaction(ua, store.original, state)).toThrow(/Concurrent edit/);
    expect(existsSync(join(ua, '.domain-curation-transaction'))).toBe(false);
    const original = snapshot(ua);
    stageTransaction(ua, original, state);
    node(edited, 'domain:checkout').summary = 'Newer human edit';
    write(ua, 'domain-graph.json', edited);
    const beforeRecovery = snapshot(ua);
    expect(run(ua, 'recover').status).toBe(1);
    expect(snapshot(ua)).toEqual(beforeRecovery);
    expect(existsSync(join(ua, '.domain-curation-transaction/transaction.json'))).toBe(true);
  });

  it('retains a recoverable transaction after an actual filesystem publication failure', () => {
    const { ua } = project();
    initialize(ua);
    const store = readStore(ua);
    const edited = generated();
    node(edited, 'domain:checkout').summary = 'Human content survives failed publication';
    const state = captureGraph(store.state, edited);
    stageTransaction(ua, store.original, state);
    const history = join(ua, '.domain-curation-history');
    renameSync(history, join(ua, 'saved-history'));
    writeFileSync(history, 'Existing unrelated file');
    expect(run(ua, 'recover').status).toBe(1);
    expect(read(ua, 'domain-graph.json')).toEqual(state.published);
    expect(existsSync(join(ua, '.domain-curation-transaction/transaction.json'))).toBe(true);
    renameSync(history, join(ua, 'saved-unrelated-file'));
    expect(run(ua, 'recover').status).toBe(0);
    expect(readStore(ua).state).toEqual(state);
    expect(readFileSync(join(ua, 'saved-unrelated-file'), 'utf8')).toBe('Existing unrelated file');
  });

  it('resolves --root and the legacy data directory from an unrelated working directory', () => {
    const { root, ua } = project();
    const legacy = join(root, '.understand-anything');
    mkdirSync(legacy);
    write(ua, 'candidate.json', generated());
    const result = spawnSync(process.execPath, [script, 'apply', '--root', root, '--input', join(ua, 'candidate.json')], { cwd: repoRoot, encoding: 'utf8' });
    expect(result.status, result.stderr).toBe(0);
    expect(existsSync(join(legacy, 'domain-graph.json'))).toBe(true);
    expect(existsSync(join(ua, 'domain-graph.json'))).toBe(false);
  });
});
