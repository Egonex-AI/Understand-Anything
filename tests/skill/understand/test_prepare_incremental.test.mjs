import { afterEach, describe, expect, it } from 'vitest';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { stageAnalysisPublication } from '../../../understand-anything-plugin/packages/core/dist/index.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(__dirname, '../../..');
const skillDir = join(repoRoot, 'understand-anything-plugin', 'skills', 'understand');
const scanScript = join(skillDir, 'scan-project.mjs');
const importScript = join(skillDir, 'extract-import-map.mjs');
const fingerprintScript = join(skillDir, 'build-fingerprints.mjs');
const prepareScript = join(skillDir, 'prepare-incremental.mjs');
const finalizeScript = join(skillDir, 'finalize-incremental.mjs');
const mergeScript = join(skillDir, 'merge-batch-graphs.py');
const retryScript = join(skillDir, 'prepare-symbol-retry.mjs');

const python = (() => {
  for (const command of ['python3', 'python']) {
    const probe = spawnSync(command, ['--version'], { encoding: 'utf-8' });
    if (probe.status === 0) return command;
  }
  throw new Error('Python 3 is required for incremental merge tests');
})();

const roots = [];

function run(command, args, cwd) {
  const result = spawnSync(command, args, { cwd, encoding: 'utf-8' });
  if (result.status !== 0) {
    throw new Error(
      `${command} ${args.join(' ')} failed (${result.status})\n${result.stdout}\n${result.stderr}`,
    );
  }
  return result;
}

function git(root, args) {
  return run('git', args, root).stdout.trim();
}

function writeProjectFile(root, path, content) {
  const absolute = join(root, path);
  mkdirSync(dirname(absolute), { recursive: true });
  writeFileSync(absolute, content, 'utf-8');
}

function commit(root, message, { forcePaths = [] } = {}) {
  git(root, ['add', '-A']);
  for (const path of forcePaths) git(root, ['add', '-f', '--', path]);
  git(root, ['commit', '-m', message]);
  return git(root, ['rev-parse', 'HEAD']);
}

function setupRepository(files) {
  const root = mkdtempSync(join(tmpdir(), 'ua-incremental-test-'));
  roots.push(root);
  git(root, ['init', '-b', 'main']);
  git(root, ['config', 'user.email', 'test@example.com']);
  git(root, ['config', 'user.name', 'Test User']);
  // Keep fixture bytes literal on Windows so the LF -> CRLF regression
  // actually creates a commit instead of being normalized back to LF.
  git(root, ['config', 'core.autocrlf', 'false']);
  writeProjectFile(root, '.gitignore', '.ua/\n.understand-anything/\n');
  for (const [path, content] of Object.entries(files)) writeProjectFile(root, path, content);
  const baseCommit = commit(root, 'baseline');
  buildBaseline(root, baseCommit);
  return { root, baseCommit };
}

function buildBaseline(root, baseCommit) {
  const intermediate = join(root, '.ua', 'intermediate');
  mkdirSync(intermediate, { recursive: true });
  const rawScanPath = join(intermediate, 'baseline-scan.json');
  run(process.execPath, [scanScript, root, rawScanPath, '--exclude-analysis-data'], root);
  const rawScan = JSON.parse(readFileSync(rawScanPath, 'utf-8'));

  const importInput = join(intermediate, 'baseline-import-input.json');
  const importOutput = join(intermediate, 'baseline-import-output.json');
  writeFileSync(
    importInput,
    JSON.stringify({ projectRoot: root, files: rawScan.files }),
    'utf-8',
  );
  run(process.execPath, [importScript, importInput, importOutput], root);
  const importMap = JSON.parse(readFileSync(importOutput, 'utf-8')).importMap;
  const scan = {
    name: 'fixture',
    description: 'fixture project',
    languages: [...new Set(rawScan.files.map(file => file.language))].sort(),
    frameworks: [],
    contentDigest: rawScan.contentDigest,
    files: rawScan.files,
    totalFiles: rawScan.totalFiles,
    filteredByIgnore: rawScan.filteredByIgnore,
    estimatedComplexity: rawScan.estimatedComplexity,
    importMap,
  };
  writeFileSync(join(intermediate, 'scan-result.json'), JSON.stringify(scan), 'utf-8');

  const fingerprintInput = join(intermediate, 'fingerprint-input.json');
  writeFileSync(
    fingerprintInput,
    JSON.stringify({
      projectRoot: root,
      filePaths: rawScan.files.map(file => file.path),
      gitCommitHash: baseCommit,
    }),
    'utf-8',
  );
  run(process.execPath, [fingerprintScript, fingerprintInput], root);

  const nodes = rawScan.files.map(file => ({
    id: `file:${file.path}`,
    type: 'file',
    name: file.path.split('/').at(-1),
    filePath: file.path,
    summary: file.path,
    tags: ['fixture'],
    complexity: 'simple',
  }));
  const nodeIdByPath = new Map(nodes.map(node => [node.filePath, node.id]));
  const edges = Object.entries(importMap).flatMap(([sourcePath, targets]) =>
    targets
      .filter(targetPath => nodeIdByPath.has(sourcePath) && nodeIdByPath.has(targetPath))
      .map(targetPath => ({
        source: nodeIdByPath.get(sourcePath),
        target: nodeIdByPath.get(targetPath),
        type: 'imports',
        direction: 'forward',
        weight: 0.7,
      })),
  );
  writeFileSync(
    join(root, '.ua', 'knowledge-graph.json'),
    JSON.stringify({
      version: '1.0.0',
      project: {
        name: 'fixture',
        languages: scan.languages,
        frameworks: [],
        description: 'fixture project',
        analyzedAt: '2026-01-01T00:00:00.000Z',
        gitCommitHash: baseCommit,
      },
      nodes,
      edges,
      layers: [{
        id: 'layer:source',
        name: 'Source',
        description: 'Source files',
        nodeIds: nodes.map(node => node.id),
      }],
      tour: [{
        order: 1,
        title: 'Overview',
        description: 'Read the project',
        nodeIds: nodes.map(node => node.id),
      }],
    }),
    'utf-8',
  );
  writeFileSync(
    join(root, '.ua', 'meta.json'),
    JSON.stringify({ gitCommitHash: baseCommit, analyzedFiles: nodes.length, version: '1.0.0' }),
    'utf-8',
  );
}

function prepare(root, baseCommit, extraArgs = []) {
  const result = run(process.execPath, [prepareScript, root, baseCommit, ...extraArgs], root);
  const intermediate = join(root, '.ua', 'intermediate');
  return {
    result,
    plan: JSON.parse(readFileSync(join(intermediate, 'incremental-plan.json'), 'utf-8')),
    scan: JSON.parse(readFileSync(join(intermediate, 'scan-result.json'), 'utf-8')),
    changedFiles: JSON.parse(readFileSync(join(intermediate, 'changed-files.json'), 'utf-8')),
  };
}

function symbolFixture(count = 20, extraFiles = {}) {
  const source = methods => `export class Service {\n${methods.map(name => `  ${name}() { return 1; }`).join('\n')}\n}\n`;
  const names = Array.from({ length: count }, (_, i) => `method${i}`);
  const fixture = setupRepository({
    'src/a.ts': source(names),
    'src/b.ts': 'export const b = 1;\n',
    'src/c.ts': 'export const c = 1;\n',
    'src/d.ts': 'export const d = 1;\n',
    ...extraFiles,
  });
  const { root } = fixture;
  const dataDir = join(root, '.ua');
  const intermediate = join(dataDir, 'intermediate');
  const graphPath = join(dataDir, 'knowledge-graph.json');
  const graph = JSON.parse(readFileSync(graphPath, 'utf8'));
  const classNode = {
    id: 'class:src/a.ts:Service', name: 'Service', type: 'class', filePath: 'src/a.ts',
    summary: 'Service', tags: [], complexity: 'simple',
  };
  const methodNodes = names.map(name => ({
    ...classNode, id: `function:src/a.ts:Service.${name}`, name: `Service.${name}`, type: 'function',
  }));
  graph.nodes.push(classNode, ...methodNodes);
  graph.edges.push(...methodNodes.map(node => ({
    source: classNode.id, target: node.id, type: 'contains', direction: 'forward', weight: 1,
  })));
  writeFileSync(graphPath, JSON.stringify(graph));
  const fileNode = graph.nodes.find(node => node.id === 'file:src/a.ts');
  const read = name => JSON.parse(readFileSync(join(intermediate, name), 'utf8'));
  const write = (name, value) => writeFileSync(join(intermediate, name), JSON.stringify(value));
  const persisted = () => ['knowledge-graph.json', 'fingerprints.json', 'meta.json']
    .map(name => readFileSync(join(dataDir, name), 'utf8'));
  return { ...fixture, intermediate, dataDir, source, names, fileNode, classNode, methodNodes, read, write, persisted };
}

afterEach(async () => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  // These integration tests intentionally use synchronous child processes.
  // Yield between cases so Vitest workers can service task-update RPC replies,
  // especially on slower Windows runners where the full file exceeds 60s.
  await new Promise(resolve => setImmediate(resolve));
});

describe('incremental symbol publication gate', () => {
  it.each([
    ['rb', 'class A\n def run; end\nend\nclass B; end\n', 'class A\n def keep; end\nend\nclass B\n attr_reader :run\nend\n'],
    ['ts', 'class A { run() {} }\nclass B {}\n', 'class A { keep() {} }\nclass B {}\nObject.defineProperty(B.prototype, "run", { value() {} });\n'],
    ['py', 'class A:\n def run(self): pass\nclass B: pass\n', 'class A:\n def keep(self): pass\nclass B: pass\nsetattr(B, "run", lambda self: None)\n'],
  ])('publishes a genuine deletion while another %s owner installs the same name', (extension, oldSource, newSource) => {
    const path = `src/scopes.${extension}`;
    const f = symbolFixture(2, { [path]: oldSource });
    const previous = JSON.parse(f.persisted()[0]);
    const method = { ...f.methodNodes[0], id: `function:${path}:A.run`, name: 'A.run', filePath: path };
    previous.nodes.push(method);
    writeFileSync(join(f.dataDir, 'knowledge-graph.json'), JSON.stringify(previous));
    writeProjectFile(f.root, path, newSource);
    const head = commit(f.root, 'delete one owner method');
    prepare(f.root, f.baseCommit);
    f.write('batch-1.json', { nodes: [previous.nodes.find(node => node.id === `file:${path}`)], edges: [] });
    run(python, [mergeScript, f.root], f.root);
    run(process.execPath, [finalizeScript, f.root], f.root);
    const [graph, fingerprints, meta] = f.persisted().map(JSON.parse);
    expect(graph.nodes.some(node => node.id === method.id)).toBe(false);
    for (const baseline of [graph.project, fingerprints, meta]) expect(baseline.gitCommitHash).toBe(head);
  });

  it.each(['attr :name', 'attr_writer "run"', 'attr_writer :"run"'])('publishes genuine Ruby reader deletion beside %s and an ordinary attr call', accessor => {
    const path = 'src/accessor.rb';
    const f = symbolFixture(2, { [path]: `class A\n def run; end\n ${accessor}\nend\nobj.attr\n` });
    const previous = JSON.parse(f.persisted()[0]);
    const method = { ...f.methodNodes[0], id: `function:${path}:A.run`, name: 'A.run', filePath: path };
    previous.nodes.push(method);
    writeFileSync(join(f.dataDir, 'knowledge-graph.json'), JSON.stringify(previous));
    writeProjectFile(f.root, path, `class A\n def keep; end\n ${accessor}\nend\nobj.attr\n`);
    const head = commit(f.root, 'delete method beside static accessor');
    prepare(f.root, f.baseCommit);
    f.write('batch-1.json', { nodes: [previous.nodes.find(node => node.id === `file:${path}`)], edges: [] });
    run(python, [mergeScript, f.root], f.root);
    run(process.execPath, [finalizeScript, f.root], f.root);
    const published = JSON.parse(f.persisted()[0]);
    expect(published.project.gitCommitHash).toBe(head);
    expect(published.nodes.some(node => node.id === method.id)).toBe(false);
  });

  it.each([
    ['rb', 'class A\n def run; end\nend\n', 'class A\n def keep; end\n define_method(("r" + "un").to_sym) { 1 }\nend\n'],
    ['rb', 'class A\n def run; end\nend\n', 'class A\n def keep; end\n attr(("r" + "un").to_sym)\nend\n'],
    ['py', 'class A:\n def run(self): pass\n', 'class A:\n def keep(self): pass\nsetattr(A, "r" + "un", lambda self: None)\n'],
  ])('blocks publication of omitted runtime-installed %s methods', (extension, oldSource, newSource) => {
    const path = `src/dynamic.${extension}`;
    const f = symbolFixture(2, { [path]: oldSource });
    const previous = JSON.parse(f.persisted()[0]);
    const method = { ...f.methodNodes[0], id: `function:${path}:A.run`, name: 'A.run', filePath: path };
    previous.nodes.push(method);
    writeFileSync(join(f.dataDir, 'knowledge-graph.json'), JSON.stringify(previous));
    writeProjectFile(f.root, path, newSource);
    commit(f.root, 'install method dynamically');
    const before = f.persisted();
    expect(prepare(f.root, f.baseCommit).plan.filesToReanalyze).toContain(path);
    f.write('batch-1.json', { nodes: [previous.nodes.find(node => node.id === `file:${path}`)], edges: [] });
    expect(spawnSync(python, [mergeScript, f.root]).status).toBe(1);
    expect(f.read('incremental-symbol-report.json').files.find(file => file.filePath === path).missing[0].status).toBe('unknown');
    expect(spawnSync(process.execPath, [finalizeScript, f.root]).status).toBe(1);
    expect(f.persisted()).toEqual(before);
  });

  it('reanalyzes changed Rust trait identities and blocks publication with unresolved receivers', () => {
    const path = 'src/method.rs';
    const f = symbolFixture(2, { [path]: 'impl TraitA for A { fn run(&self) {} }\n' });
    const previous = JSON.parse(f.persisted()[0]);
    const method = { ...f.methodNodes[0], id: `function:${path}:run`, name: 'run', filePath: path, lineRange: [1, 1] };
    previous.nodes.push(method);
    writeFileSync(join(f.dataDir, 'knowledge-graph.json'), JSON.stringify(previous));
    writeProjectFile(f.root, path, 'impl TraitB for B { fn run(&self) {} }\n');
    commit(f.root, 'change trait and receiver');
    const before = f.persisted();
    const { plan } = prepare(f.root, f.baseCommit);
    expect(plan.filesToReanalyze).toContain(path);
    f.write('batch-1.json', { nodes: [previous.nodes.find(node => node.id === `file:${path}`), method], edges: [] });
    expect(spawnSync(python, [mergeScript, f.root]).status).toBe(1);
    expect(f.read('incremental-symbol-report.json').files.find(file => file.filePath === path).missing[0].status).toBe('unknown');
    expect(spawnSync(process.execPath, [finalizeScript, f.root]).status).toBe(1);
    expect(f.persisted()).toEqual(before);
  });

  it.each([
    ['declaration', 'export class Service { ["method" + "0"]() { return 1; } method1() {} }\n'],
    ['assignment', 'export class Service { method1() {} }; Service.prototype["method" + "0"] = function() {};\n'],
    ['property definition', 'export class Service { method1() {} }; Object.defineProperty(Service.prototype, "method" + "0", { value() {} });\n'],
    ['reflection', 'export class Service { method1() {} }; Reflect.defineProperty(Service.prototype, "method" + "0", { value() {} });\n'],
  ])('does not publish a missing method whose computed %s still denotes the old symbol', (_label, source) => {
    const f = symbolFixture(2);
    const result = new Function(source.replace('export ', '') + '\nreturn Service;')();
    expect(Object.hasOwn(result.prototype, 'method0')).toBe(true);
    writeProjectFile(f.root, 'src/a.ts', source);
    commit(f.root, 'use a computed method name');
    const before = f.persisted();
    prepare(f.root, f.baseCommit);
    f.write('batch-1.json', { nodes: [f.fileNode, f.classNode, f.methodNodes[1]], edges: [] });
    expect(spawnSync(python, [mergeScript, f.root]).status).toBe(1);
    expect(f.read('incremental-symbol-report.json').files[0].missing[0]).toMatchObject({
      id: f.methodNodes[0].id, status: 'unknown',
    });
    expect(spawnSync(process.execPath, [finalizeScript, f.root]).status).toBe(1);
    expect(f.persisted()).toEqual(before);
  });

  it('checks generic method identity against source when both graphs omit every class node', () => {
    const f = symbolFixture(2, { 'src/a.ts': 'export class A { run() {} }\n' });
    const generic = { ...f.methodNodes[0], id: 'function:src/a.ts:run', name: 'run', lineRange: [1, 1] };
    const previous = JSON.parse(f.persisted()[0]);
    previous.nodes = previous.nodes.filter(node => node.filePath !== 'src/a.ts' || node.type === 'file');
    previous.nodes.push(generic);
    previous.edges = [];
    writeFileSync(join(f.dataDir, 'knowledge-graph.json'), JSON.stringify(previous));
    writeProjectFile(f.root, 'src/a.ts', 'export class B { run() {} }\n');
    commit(f.root, 'change owning class');
    const before = f.persisted();
    prepare(f.root, f.baseCommit);
    f.write('batch-1.json', { nodes: [f.fileNode, generic], edges: [] });
    expect(spawnSync(python, [mergeScript, f.root]).status).toBe(1);
    expect(f.read('incremental-symbol-report.json').files[0].missing[0]).toMatchObject({ id: generic.id, status: 'unknown' });
    expect(spawnSync(process.execPath, [finalizeScript, f.root]).status).toBe(1);
    expect(f.persisted()).toEqual(before);
  });

  it.each([false, true])('preserves current endpoint meanings when baseline IDs are reused (rename again=%s)', renameAgain => {
    const service = names => `export class Service { ${names.map(name => `${name}() { return 1; }`).join(' ')} }\n`;
    const other = 'export class Other { method0() { return 2; } }\n';
    const third = 'export class Third { method0() { return 3; } }\n';
    const a = 'src/a.ts';
    const b = 'src/b.ts';
    const f = symbolFixture(2, { [a]: service(['method0', 'method1']) + other + third, [b]: service(['method0']) + other });
    const cls = (filePath, name) => ({ ...f.classNode, id: `class:${filePath}:${name}`, filePath, name });
    const method = (filePath, owner, generic = false) => ({
      ...f.methodNodes[0], filePath,
      id: `function:${filePath}:${generic ? 'method0' : `${owner}.method0`}`,
      name: generic ? 'method0' : `${owner}.method0`,
    });
    const contains = (parent, child) => ({ source: parent.id, target: child.id, type: 'contains', direction: 'forward', weight: 1 });
    const oldA = method(a, 'Service', true);
    const oldB = method(b, 'Service', true);
    const aOther = cls(a, 'Other');
    const aThird = cls(a, 'Third');
    const bService = cls(b, 'Service');
    const bOther = cls(b, 'Other');
    const previous = JSON.parse(f.persisted()[0]);
    previous.nodes = previous.nodes.map(node => node.id === f.methodNodes[0].id ? oldA : node);
    previous.nodes.push(aOther, aThird, bService, bOther, oldB);
    previous.edges = previous.edges.map(edge => edge.target === f.methodNodes[0].id ? { ...edge, target: oldA.id } : edge);
    previous.edges.push(contains(bService, oldB));
    writeFileSync(join(f.dataDir, 'knowledge-graph.json'), JSON.stringify(previous));
    writeProjectFile(f.root, a, service([...f.names, 'added']) + other + third);
    writeProjectFile(f.root, b, service(['method0', 'added']) + other);
    commit(f.root, 'change both services');
    prepare(f.root, f.baseCommit);
    const aServiceRun = method(a, 'Service');
    const bServiceRun = method(b, 'Service');
    const aOtherRun = method(a, 'Other', true);
    const bOtherRun = method(b, 'Other', true);
    f.write('batch-1.json', {
      nodes: [f.fileNode, f.classNode, aOther, aThird, aServiceRun, aOtherRun,
        previous.nodes.find(node => node.id === `file:${b}`), bService, bOther, bServiceRun, bOtherRun],
      edges: [contains(f.classNode, aServiceRun), contains(aOther, aOtherRun),
        contains(bService, bServiceRun), contains(bOther, bOtherRun),
        { source: bOtherRun.id, target: aOtherRun.id, type: 'calls', direction: 'forward', weight: 0.8 }],
    });
    expect(spawnSync(python, [mergeScript, f.root]).status).toBe(1);
    run(process.execPath, [retryScript, f.root], f.root);
    const retry = f.read('incremental-symbol-retry.json');
    expect(retry.filesToReanalyze).toEqual([a]);
    expect(retry.inboundEdgeCandidates).toContainEqual(expect.objectContaining({ source: bOtherRun.id, target: aOtherRun.id }));
    const restoredOther = renameAgain ? method(a, 'Other') : aOtherRun;
    const thirdRun = method(a, 'Third', true);
    const repairedNodes = [f.fileNode, f.classNode, aOther, aThird, aServiceRun, f.methodNodes[1], restoredOther];
    const repairedEdges = [contains(f.classNode, aServiceRun), contains(f.classNode, f.methodNodes[1]), contains(aOther, restoredOther)];
    if (renameAgain) {
      repairedNodes.push(thirdRun);
      repairedEdges.push(contains(aThird, thirdRun));
    }
    for (const batch of retry.batches) f.write(`batch-${batch.batchIndex}.json`, { nodes: repairedNodes, edges: repairedEdges });
    run(python, [mergeScript, f.root], f.root);
    run(process.execPath, [finalizeScript, f.root], f.root);
    expect(JSON.parse(f.persisted()[0]).edges.filter(edge => edge.type === 'calls')).toEqual([
      { source: bOtherRun.id, target: restoredOther.id, type: 'calls', direction: 'forward', weight: 0.8 },
    ]);
  });

  it('blocks owner substitution behind an unchanged generic method ID in merge and finalize', () => {
    const otherSource = 'export class Other { method0() { return 2; } }\n';
    const f = symbolFixture(2, {
      'src/a.ts': 'export class Service { method0() { return 1; } method1() { return 1; } }\n' + otherSource,
    });
    const generic = { ...f.methodNodes[0], id: 'function:src/a.ts:method0', name: 'method0' };
    const otherClass = { ...f.classNode, id: 'class:src/a.ts:Other', name: 'Other' };
    const previous = JSON.parse(f.persisted()[0]);
    previous.nodes = previous.nodes.map(node => node.id === f.methodNodes[0].id ? generic : node);
    previous.nodes.push(otherClass);
    previous.edges = previous.edges.map(edge => edge.target === f.methodNodes[0].id ? { ...edge, target: generic.id } : edge);
    writeFileSync(join(f.dataDir, 'knowledge-graph.json'), JSON.stringify(previous));
    writeProjectFile(f.root, 'src/a.ts', f.source([...f.names, 'added']) + otherSource);
    commit(f.root, 'add method');
    const before = f.persisted();
    prepare(f.root, f.baseCommit);
    f.write('batch-1.json', {
      nodes: [f.fileNode, f.classNode, otherClass, generic, f.methodNodes[1]],
      edges: [{ source: otherClass.id, target: generic.id, type: 'contains', direction: 'forward', weight: 1 }],
    });
    expect(spawnSync(python, [mergeScript, f.root]).status).toBe(1);
    expect(f.read('incremental-symbol-report.json').files[0].missing).toContainEqual(expect.objectContaining({
      id: generic.id, name: generic.name, status: 'still-present',
    }));
    expect(spawnSync(process.execPath, [finalizeScript, f.root]).status).toBe(1);
    expect(f.persisted()).toEqual(before);
  });

  it.each([
    ['go', 'Run', 'package p\n', owner => `func (x ${owner}) Run() {}\n`],
    ['rs', 'run', '', owner => `impl ${owner} { fn run(&self) {} }\n`],
    ['cpp', 'run', '', owner => `void ${owner}::run() {}\n`],
  ])('blocks a substituted %s receiver in merge and finalize when the type is in another file', (extension, name, prefix, method) => {
    const path = `src/method.${extension}`;
    const source = prefix + method('A') + method('B');
    const f = symbolFixture(2, { [path]: source });
    const first = prefix.split('\n').length;
    const generic = { ...f.methodNodes[0], id: `function:${path}:${name}`, name, filePath: path, lineRange: [first, first] };
    const previous = JSON.parse(f.persisted()[0]);
    previous.nodes.push(generic);
    writeFileSync(join(f.dataDir, 'knowledge-graph.json'), JSON.stringify(previous));
    writeProjectFile(f.root, path, source + method('C'));
    commit(f.root, 'add receiver method');
    const before = f.persisted();
    prepare(f.root, f.baseCommit);
    expect(f.read('incremental-plan.json').filesToReanalyze).toContain(path);
    f.write('batch-1.json', {
      nodes: [previous.nodes.find(node => node.id === `file:${path}`), { ...generic, lineRange: [first + 1, first + 1] }],
      edges: [],
    });
    const merged = spawnSync(python, [mergeScript, f.root], { encoding: 'utf8' });
    expect(merged.status, merged.stderr).toBe(1);
    expect(f.read('incremental-symbol-report.json').files.find(file => file.filePath === path).missing)
      .toContainEqual(expect.objectContaining({ id: generic.id, status: 'still-present' }));
    expect(spawnSync(process.execPath, [finalizeScript, f.root]).status).toBe(1);
    expect(f.persisted()).toEqual(before);
  });

  it('reconciles accepted replacement IDs on the first pass without requiring a retry', () => {
    const f = symbolFixture(2, { 'src/b.ts': 'export function b() {}\n' });
    const oldSource = { ...f.methodNodes[0], id: 'func:src/b.ts:b', filePath: 'src/b.ts', name: 'b' };
    const previous = JSON.parse(f.persisted()[0]);
    previous.nodes.push(oldSource);
    writeFileSync(join(f.dataDir, 'knowledge-graph.json'), JSON.stringify(previous));
    writeProjectFile(f.root, 'src/a.ts', f.source([...f.names, 'added']));
    writeProjectFile(f.root, 'src/b.ts', 'export function b(value: number) { return value; }\n');
    commit(f.root, 'add method');
    prepare(f.root, f.baseCommit);
    const replacements = f.methodNodes.map(node => ({ ...node, id: node.id.replace('Service.', 'Service::') }));
    const newSource = { ...oldSource, id: 'function:src/b.ts:b' };
    const source = newSource.id;
    f.write('batch-1.json', {
      nodes: [f.fileNode, f.classNode, ...replacements, previous.nodes.find(node => node.id === 'file:src/b.ts'), newSource],
      edges: [{ source: oldSource.id, target: f.methodNodes[1].id, type: 'calls', direction: 'forward', weight: 0.7 }],
    });
    run(python, [mergeScript, f.root], f.root);
    const report = f.read('incremental-symbol-report.json');
    expect(report.ok).toBe(true);
    expect(report.unresolvedFiles).toEqual([]);
    expect(report.idReplacements).toContainEqual({ oldId: f.methodNodes[1].id, newId: replacements[1].id });
    expect(report.idReplacements).toContainEqual({ oldId: oldSource.id, newId: newSource.id });
    expect(() => f.read('incremental-symbol-retry.json')).toThrow();
    const assembled = f.read('assembled-graph.json');
    expect(assembled.edges.some(edge => edge.source === source && edge.target === replacements[1].id)).toBe(true);
    // The final save gate independently reconciles the same current evidence.
    assembled.edges = assembled.edges.filter(edge => edge.type !== 'calls');
    f.write('assembled-graph.json', assembled);
    run(process.execPath, [finalizeScript, f.root], f.root);
    expect(JSON.parse(f.persisted()[0]).edges.some(edge => edge.source === source
      && edge.target === replacements[1].id && edge.weight === 0.7)).toBe(true);
  });

  it('rejects changed analyzer inputs even when all old symbol IDs survive', () => {
    const f = symbolFixture(2);
    writeProjectFile(f.root, 'src/a.ts', f.source([...f.names, 'added']));
    commit(f.root, 'add method');
    const before = f.persisted();
    prepare(f.root, f.baseCommit);
    writeProjectFile(f.root, 'src/a.ts', f.source([...f.names, 'uncommitted']));
    f.write('batch-0.json', { nodes: [f.fileNode, f.classNode, ...f.methodNodes], edges: [] });
    expect(spawnSync(python, [mergeScript, f.root]).status).toBe(1);
    expect(spawnSync(process.execPath, [finalizeScript, f.root]).status).toBe(1);
    expect(f.persisted()).toEqual(before);
  });

  it.each([false, true])('uses Git cleanliness for CRLF source when dirty=%s', dirty => {
    const f = symbolFixture(2);
    writeProjectFile(f.root, '.gitattributes', 'src/a.ts text eol=crlf\n');
    writeProjectFile(f.root, 'src/a.ts', f.source([f.names[0]]).replaceAll('\n', '\r\n'));
    commit(f.root, 'delete method with CRLF checkout');
    const before = f.persisted();
    prepare(f.root, f.baseCommit);
    if (dirty) writeProjectFile(f.root, 'src/a.ts', f.source([...f.names, 'dirty']).replaceAll('\n', '\r\n'));
    const attributes = { ...f.fileNode, id: 'file:.gitattributes', filePath: '.gitattributes', name: '.gitattributes' };
    f.write('batch-0.json', { nodes: [attributes, f.fileNode, f.classNode, f.methodNodes[0]], edges: [] });
    const merged = spawnSync(python, [mergeScript, f.root], { encoding: 'utf8' });
    const finalized = spawnSync(process.execPath, [finalizeScript, f.root], { encoding: 'utf8' });
    expect(merged.status, merged.stderr).toBe(dirty ? 1 : 0);
    expect(finalized.status, finalized.stderr).toBe(dirty ? 1 : 0);
    if (dirty) expect(f.persisted()).toEqual(before);
    else expect(f.read('incremental-symbol-report.json').files.find(file => file.filePath === 'src/a.ts').missing[0].status).toBe('deleted');
  });

  it.each(['success', 'failure', 'renamed-ids'])('retries only affected files once, preserves other results, and handles retry %s', outcome => {
    const f = symbolFixture(2);
    writeProjectFile(f.root, 'src/a.ts', f.source([...f.names, 'added']));
    writeProjectFile(f.root, 'src/b.ts', 'export function b() { return 2; }\n');
    const head = commit(f.root, 'change two files');
    const before = f.persisted();
    prepare(f.root, f.baseCommit);
    run(process.execPath, [join(skillDir, 'compute-batches.mjs'), f.root,
      `--changed-files=${join(f.intermediate, 'changed-files.json')}`], f.root);
    run(process.execPath, [join(skillDir, 'prepare-structure.mjs'), f.root], f.root);
    const originalRun = f.read('analysis-run.json');
    const originalStructure = f.read('structure-1.json');
    const otherFile = { ...f.fileNode, id: 'file:src/b.ts', filePath: 'src/b.ts', name: 'b.ts' };
    const otherFunction = {
      ...f.methodNodes[0], id: 'function:src/b.ts:b', filePath: 'src/b.ts', name: 'b', summary: 'Fresh analysis to retain',
    };
    const obsolete = { ...f.methodNodes[0], id: 'function:src/a.ts:obsolete', name: 'obsolete' };
    const initialMethod = outcome === 'renamed-ids'
      ? { ...f.methodNodes[0], id: f.methodNodes[0].id.replace('Service.', 'Service#') }
      : f.methodNodes[0];
    const repairedMethods = outcome === 'renamed-ids'
      ? f.methodNodes.map(node => ({ ...node, id: node.id.replace('Service.', 'Service::') }))
      : outcome === 'success' ? f.methodNodes : [f.methodNodes[0]];
    f.write('batch-7-part-1.json', { nodes: [f.fileNode, f.classNode, initialMethod, otherFile], edges: [] });
    f.write('batch-7-part-2.json', { nodes: [otherFunction, obsolete], edges: [
      { source: otherFile.id, target: otherFunction.id, type: 'contains', direction: 'forward', weight: 1 },
      { source: otherFunction.id, target: obsolete.id, type: 'calls', direction: 'forward', weight: 1 },
      { source: otherFunction.id, target: initialMethod.id, type: 'calls', direction: 'forward', weight: 0.8 },
      { source: otherFunction.id, target: f.methodNodes[1].id, type: 'calls', direction: 'forward', weight: 0.6 },
      { source: otherFunction.id, target: f.methodNodes[1].id, type: 'calls', direction: 'forward', weight: 0.9 },
      { source: initialMethod.id, target: otherFunction.id, type: 'calls', direction: 'forward', weight: 0.5 },
    ] });
    expect(spawnSync(python, [mergeScript, f.root]).status).toBe(1);
    expect(f.read('assembled-graph.json').edges.some(edge => edge.target === f.methodNodes[1].id)).toBe(false);
    expect(f.read('incremental-edge-candidates.json').edges).toContainEqual(expect.objectContaining({
      source: otherFunction.id, target: f.methodNodes[1].id, weight: 0.9,
    }));
    run(process.execPath, [retryScript, f.root], f.root);
    const retry = f.read('incremental-symbol-retry.json');
    expect(retry.filesToReanalyze).toEqual(['src/a.ts']);
    expect(retry.batches.flatMap(batch => batch.files.map(file => file.path))).toEqual(['src/a.ts']);
    const retryRun = f.read('analysis-run.json');
    expect(retryRun.runId).not.toBe(originalRun.runId);
    expect(retryRun.manifestFile).toBe('incremental-symbol-retry-batches.json');
    expect(f.read('analysis-schedule.json')).toMatchObject({ runId: retryRun.runId, manifestDigest: retryRun.manifestDigest });
    for (const batch of retry.batches) {
      const structure = f.read(`structure-${batch.batchIndex}.json`);
      expect(structure).toMatchObject({ runId: retryRun.runId, manifestDigest: retryRun.manifestDigest });
      expect(Object.keys(structure.sourceHashes)).toEqual(batch.files.map(file => file.path));
    }
    expect(retry.batches[0].previousSymbols.map(node => node.id)).toContain(f.methodNodes[1].id);
    expect(retry.batches[0].previousSymbols.some(node => 'summary' in node)).toBe(false);
    for (const name of ['batch-7-part-1.json', 'batch-7-part-2.json', 'assembled-graph.json']) {
      expect(() => f.read(name)).toThrow();
    }
    const retained = f.read('batch-0.json');
    expect(retained.nodes.find(node => node.id === otherFunction.id)?.summary).toBe(otherFunction.summary);
    expect(retained.nodes.some(node => node.filePath === 'src/a.ts')).toBe(false);
    expect(retained.edges.some(edge => edge.target === obsolete.id)).toBe(false);
    expect(retained.edges.some(edge => edge.source === otherFunction.id && edge.target === initialMethod.id)).toBe(false);
    expect(retry.inboundEdgeCandidates.some(edge => edge.source === otherFunction.id && edge.target === initialMethod.id)).toBe(true);
    expect(retained.edges.some(edge => edge.source === initialMethod.id)).toBe(false);
    expect(retained.edges.some(edge => edge.target === otherFunction.id)).toBe(true);
    for (const batch of retry.batches) {
      const semanticPath = join(f.intermediate, `semantic-${batch.batchIndex}.json`);
      f.write(`semantic-${batch.batchIndex}.json`, {
        nodes: [f.fileNode, f.classNode, ...repairedMethods], edges: [],
      });
      f.write('original-structure.json', originalStructure);
      const materialize = join(skillDir, 'materialize-batch.mjs');
      const outputPath = join(f.intermediate, `batch-${batch.batchIndex}.json`);
      const stale = spawnSync(process.execPath, [materialize, f.root, join(f.intermediate, 'original-structure.json'), semanticPath, outputPath], { encoding: 'utf8' });
      expect(stale.status).not.toBe(0);
      expect(stale.stderr).toContain('different analysis run');
      run(process.execPath, [materialize, f.root, join(f.intermediate, `structure-${batch.batchIndex}.json`), semanticPath, outputPath], f.root);
    }
    const merged = spawnSync(python, [mergeScript, f.root], { encoding: 'utf8' });
    const finalized = spawnSync(process.execPath, [finalizeScript, f.root], { encoding: 'utf8' });
    if (outcome !== 'failure') {
      expect(merged.status, merged.stderr).toBe(0);
      expect(finalized.status, finalized.stderr).toBe(0);
      const graph = JSON.parse(f.persisted()[0]);
      expect(graph.project.gitCommitHash).toBe(head);
      expect(graph.nodes.find(node => node.id === otherFunction.id)?.summary).toBe(otherFunction.summary);
      expect(graph.nodes.some(node => node.id === obsolete.id)).toBe(false);
      expect(graph.edges.some(edge => edge.target === obsolete.id)).toBe(false);
      expect(graph.edges.find(edge => edge.source === otherFunction.id && edge.target === repairedMethods[0].id)?.weight).toBe(0.8);
      expect(graph.edges.find(edge => edge.source === otherFunction.id && edge.target === repairedMethods[1].id)?.weight).toBe(0.9);
      if (outcome === 'renamed-ids') {
        expect(f.read('incremental-symbol-report.json').currentIdBindings).toContainEqual({
          oldId: initialMethod.id, newId: repairedMethods[0].id,
        });
        // Finalize must reconcile independently if its candidate loses the
        // recovered edge after merge; the report is not a save authorization.
        const candidate = f.read('assembled-graph.json');
        candidate.edges = candidate.edges.filter(edge => edge.target !== repairedMethods[0].id);
        f.write('assembled-graph.json', candidate);
        run(process.execPath, [finalizeScript, f.root], f.root);
        expect(JSON.parse(f.persisted()[0]).edges.some(edge => edge.source === otherFunction.id
          && edge.target === repairedMethods[0].id)).toBe(true);
      }
    } else {
      expect(merged.status).toBe(1);
      expect(finalized.status).toBe(1);
      expect(f.persisted()).toEqual(before);
      const secondRetry = spawnSync(process.execPath, [retryScript, f.root], { encoding: 'utf8' });
      expect(secondRetry.status).toBe(1);
      expect(secondRetry.stderr).toContain('already used');
      prepare(f.root, f.baseCommit);
      expect(f.read('incremental-symbol-retry.json').attempt).toBe(1);
      expect(f.read('incremental-symbol-retry.json')).not.toHaveProperty('inboundEdgeCandidates');
      expect(f.read('incremental-symbol-retry.json')).not.toHaveProperty('currentFiles');
      expect(() => f.read('incremental-edge-candidates.json')).toThrow();
      expect(spawnSync(process.execPath, [retryScript, f.root]).status).toBe(1);
      expect(f.persisted()).toEqual(before);
    }
  });

  it('lists all 19 missing methods and blocks merge and direct finalize without advancing any baseline', () => {
    const f = symbolFixture();
    writeProjectFile(f.root, 'src/a.ts', f.source([...f.names, 'added']));
    commit(f.root, 'add method');
    const before = f.persisted();
    prepare(f.root, f.baseCommit);
    f.write('batch-0.json', { nodes: [f.fileNode, f.classNode, f.methodNodes[0]], edges: [] });
    const merge = spawnSync(python, [mergeScript, f.root], { encoding: 'utf8' });
    expect(merge.status).toBe(1);
    const report = f.read('incremental-symbol-report.json');
    expect(report.ok).toBe(false);
    expect(report.files[0].missing).toHaveLength(19);
    expect(report.files[0].missing.every(node => node.status === 'still-present')).toBe(true);
    for (const method of f.methodNodes.slice(1)) expect(merge.stderr).toContain(method.id);
    // A forged/stale merge success cannot bypass finalization's shared check.
    f.write('incremental-symbol-report.json', { ok: true });
    const finalize = spawnSync(process.execPath, [finalizeScript, f.root], { encoding: 'utf8' });
    expect(finalize.status).toBe(1);
    expect(finalize.stderr).toContain('baseline not advanced');
    expect(f.persisted()).toEqual(before);
  });

  it('keeps the original symbol baseline and removes stale complete/split batches on repeated prepare', () => {
    const f = symbolFixture(2);
    writeProjectFile(f.root, 'src/a.ts', f.source([...f.names, 'added']));
    const headCommit = commit(f.root, 'add method');
    prepare(f.root, f.baseCommit);
    const original = f.read('incremental-symbol-baseline.json');
    // Simulate a graph save followed by a failure before fingerprints/meta.
    const graphPath = join(f.dataDir, 'knowledge-graph.json');
    const partial = JSON.parse(readFileSync(graphPath, 'utf8'));
    partial.project.gitCommitHash = headCommit;
    partial.nodes = partial.nodes.filter(node => node.id !== f.methodNodes[1].id);
    writeFileSync(graphPath, JSON.stringify(partial));
    for (const name of ['batch-0.json', 'batch-0-part-1.json', 'batch-0-part-2.json']) {
      f.write(name, { nodes: [f.methodNodes[1]], edges: [] });
    }
    prepare(f.root, f.baseCommit);
    expect(f.read('incremental-symbol-baseline.json')).toEqual(original);
    for (const name of ['batch-0.json', 'batch-0-part-1.json', 'batch-0-part-2.json']) {
      expect(() => f.read(name)).toThrow();
    }
  });

  it('allows a source-confirmed method deletion and does not restore old nodes or edges', () => {
    const f = symbolFixture(2);
    writeProjectFile(f.root, 'src/a.ts', f.source([f.names[0]]));
    const head = commit(f.root, 'delete method');
    prepare(f.root, f.baseCommit);
    f.write('batch-0.json', { nodes: [f.fileNode, f.classNode, f.methodNodes[0]], edges: [] });
    run(python, [mergeScript, f.root], f.root);
    expect(f.read('incremental-symbol-report.json').files[0].missing[0].status).toBe('deleted');
    run(process.execPath, [finalizeScript, f.root], f.root);
    const graph = JSON.parse(f.persisted()[0]);
    expect(graph.project.gitCommitHash).toBe(head);
    expect(graph.nodes.some(node => node.id === f.methodNodes[1].id)).toBe(false);
    expect(graph.edges.some(edge => edge.target === f.methodNodes[1].id)).toBe(false);
  });

  it.each(['delete', 'exclude'])('allows an explicit file %s with old symbols', operation => {
    const f = symbolFixture(2);
    if (operation === 'delete') {
      unlinkSync(join(f.root, 'src/a.ts'));
      commit(f.root, 'delete file');
    }
    prepare(f.root, f.baseCommit, operation === 'exclude' ? ['--exclude', 'src/a.ts'] : []);
    expect(f.read('incremental-symbol-baseline.json').files).toEqual([]);
    run(python, [mergeScript, f.root], f.root);
    run(process.execPath, [finalizeScript, f.root], f.root);
    expect(JSON.parse(f.persisted()[0]).nodes.some(node => node.filePath === 'src/a.ts')).toBe(false);
  });

  it('uses legacy data directories and refuses a missing or mismatched symbol snapshot', () => {
    const f = symbolFixture(2);
    writeProjectFile(f.root, 'src/a.ts', f.source([...f.names, 'added']));
    commit(f.root, 'add method');
    const legacy = join(f.root, '.understand-anything');
    renameSync(f.dataDir, legacy);
    run(process.execPath, [prepareScript, f.root, f.baseCommit], f.root);
    const intermediate = join(legacy, 'intermediate');
    const baselinePath = join(intermediate, 'incremental-symbol-baseline.json');
    const baseline = JSON.parse(readFileSync(baselinePath, 'utf8'));
    expect(baseline.files[0].nodes).toHaveLength(4);
    writeFileSync(join(intermediate, 'batch-0.json'), JSON.stringify({
      nodes: [f.fileNode, f.classNode, ...f.methodNodes], edges: [],
    }));
    baseline.headCommit = f.baseCommit;
    writeFileSync(baselinePath, JSON.stringify(baseline));
    expect(spawnSync(python, [mergeScript, f.root]).status).toBe(1);
    unlinkSync(baselinePath);
    expect(spawnSync(process.execPath, [finalizeScript, f.root]).status).toBe(1);
  });
});

describe('overload-group publication', () => {
  it.each(['introduced', 'retained', 'reduced', 'recovered', 'omitted', 'competing'])('checks a real C# source transition: %s', scenario => {
    const filePath = 'src/Foo.cs';
    const source = members => `public class Foo { ${members.map(member => `public void ${member} {}`).join(' ')} }\n`;
    const before = scenario === 'introduced' ? ['Run(int id)'] : ['Run(int id)', 'Run(string key)'];
    const after = scenario === 'reduced' ? ['Run(int id)', 'Extra()'] : ['Run(int id)', 'Run(string key)', 'Extra()'];
    const { root, baseCommit } = setupRepository({
      [filePath]: source(before), 'src/Other.cs': 'class Other {}\n', 'src/Third.cs': 'class Third {}\n', 'README.md': '# Fixture\n',
    });
    const graphPath = join(root, '.ua', 'knowledge-graph.json');
    const previous = JSON.parse(readFileSync(graphPath, 'utf8'));
    const fileNode = previous.nodes.find(node => node.filePath === filePath);
    const original = { id: `function:${filePath}:Run`, name: 'Run', type: 'function', filePath,
      summary: 'Run overloads', tags: [], complexity: 'simple', lineRange: [1, 1] };
    const contains = target => ({ source: fileNode.id, target, type: 'contains', direction: 'forward', weight: 1 });
    previous.nodes.push(original);
    previous.edges.push(contains(original.id));
    const caller = previous.nodes.find(node => node.filePath === 'src/Other.cs');
    const inbound = ['forward', 'backward', 'bidirectional'].map(direction => ({
      source: caller.id, target: original.id, type: 'depends_on', direction, weight: 0.7,
    }));
    previous.edges.push(...inbound);
    writeFileSync(graphPath, JSON.stringify(previous));
    writeProjectFile(root, filePath, source(after));
    const head = commit(root, 'change overload declarations');
    const { plan } = prepare(root, baseCommit);
    expect(plan.filesToReanalyze).toEqual([filePath]);
    const intermediate = join(root, '.ua', 'intermediate');
    if (scenario === 'recovered') {
      run(process.execPath, [join(skillDir, 'record-incremental-failure.mjs'), root, 'file-analysis', 'Analysis did not complete', filePath], root);
      run(python, [mergeScript, root], root);
      run(process.execPath, [finalizeScript, root], root);
      expect(JSON.parse(readFileSync(graphPath, 'utf8')).analysis.status).toBe('partial');
      const recovery = prepare(root, head);
      expect(recovery.plan.filesToAnalyze).toEqual([filePath, 'src/Other.cs']);
      expect(JSON.parse(readFileSync(join(intermediate, 'incremental-symbol-baseline.json'), 'utf8')).files[0].sourceCommit).toBe(baseCommit);
    }
    const next = { ...original, id: `function:${filePath}:Foo.Run` };
    if (scenario === 'recovered') {
      // 失败恢复会重新分析依赖文件，其关系必须由本轮分析重新提供。
      writeFileSync(join(intermediate, 'batch-2.json'), JSON.stringify({
        nodes: [caller], edges: inbound.map(edge => ({ ...edge, target: next.id })),
      }));
    }
    const nodes = scenario === 'omitted' ? [] : scenario === 'competing'
      ? [next, { ...next, id: 'function:competing' }] : [next];
    writeFileSync(join(intermediate, 'batch-1.json'), JSON.stringify({
      nodes: [fileNode, ...nodes], edges: nodes.map(node => contains(node.id)),
    }));
    if (scenario === 'omitted' || scenario === 'competing') {
      expect(spawnSync(python, [mergeScript, root], { encoding: 'utf8' }).status).not.toBe(0);
      expect(spawnSync(process.execPath, [finalizeScript, root], { encoding: 'utf8' }).status).not.toBe(0);
      expect(JSON.parse(readFileSync(graphPath, 'utf8'))).toEqual(previous);
    } else {
      run(python, [mergeScript, root], root);
      const report = JSON.parse(readFileSync(join(intermediate, 'incremental-symbol-report.json'), 'utf8'));
      expect(report.ok).toBe(true);
      expect(report.files[0].replacements).toEqual([{ oldId: original.id, newId: next.id }]);
      run(process.execPath, [finalizeScript, root], root);
      const published = JSON.parse(readFileSync(graphPath, 'utf8'));
      expect(published.project.gitCommitHash).toBe(head);
      expect(published.nodes).toContainEqual(expect.objectContaining({ id: next.id }));
      expect(published.analysis.status).toBe('complete');
      expect(published.edges.filter(edge => edge.source === caller.id && edge.type === 'depends_on'))
        .toEqual(inbound.map(edge => ({ ...edge, target: next.id })));
    }
  });
});

describe('edges from unchanged files into reanalyzed files', () => {
  const parseSource = 'export function parse(text: string) { return text.trim(); }\n';

  // Only src/a.ts changes below. src/b.ts and README.md keep their old
  // analysis, so no analyzer re-emits their edges into src/a.ts.
  function inboundFixture(aSource, aSymbols) {
    const fixture = setupRepository({
      'src/a.ts': aSource,
      'src/b.ts': "import { parse } from './a';\nexport function run(text: string) { return parse(text); }\n",
      'src/c.ts': 'export const c = 1;\n',
      'README.md': '# Fixture\n\nThe parser lives in src/a.ts.\n',
    });
    const { root } = fixture;
    const graphPath = join(root, '.ua', 'knowledge-graph.json');
    const graph = JSON.parse(readFileSync(graphPath, 'utf-8'));
    const symbol = (id, name, filePath) => ({
      id, type: 'function', name, filePath, summary: name, tags: [], complexity: 'simple',
    });
    const runNode = symbol('function:src/b.ts:run', 'run', 'src/b.ts');
    const old = aSymbols.map(([id, name]) => symbol(id, name, 'src/a.ts'));
    graph.nodes = graph.nodes.map(node => node.id === 'file:README.md'
      ? { ...node, id: 'document:README.md', type: 'document' }
      : node);
    graph.nodes.push(runNode, ...old);
    const edge = (source, target, type) => ({ source, target, type, direction: 'forward', weight: 0.8 });
    graph.edges.push(
      edge('file:src/b.ts', runNode.id, 'contains'),
      ...old.map(node => edge('file:src/a.ts', node.id, 'contains')),
      ...old.map(node => edge(runNode.id, node.id, 'calls')),
      edge('document:README.md', 'file:src/a.ts', 'documents'),
    );
    writeFileSync(graphPath, JSON.stringify(graph));
    const intermediate = join(root, '.ua', 'intermediate');
    return {
      ...fixture,
      runNode,
      fileNode: graph.nodes.find(node => node.id === 'file:src/a.ts'),
      symbol,
      edge,
      read: name => JSON.parse(readFileSync(join(intermediate, name), 'utf-8')),
      write: (name, value) => writeFileSync(join(intermediate, name), JSON.stringify(value)),
      published: () => JSON.parse(readFileSync(graphPath, 'utf-8')),
    };
  }

  it('keeps calls and documents edges from unchanged files after the target file is reanalyzed', () => {
    const f = inboundFixture(parseSource, [['function:src/a.ts:parse', 'parse']]);
    writeProjectFile(f.root, 'src/a.ts', `${parseSource}export function format(text: string) { return text; }\n`);
    const head = commit(f.root, 'add format');
    const { plan } = prepare(f.root, f.baseCommit);
    expect(plan.action).toBe('PARTIAL_UPDATE');
    expect(plan.filesToReanalyze).toEqual(['src/a.ts']);

    const parse = f.symbol('function:src/a.ts:parse', 'parse', 'src/a.ts');
    const format = f.symbol('function:src/a.ts:format', 'format', 'src/a.ts');
    f.write('batch-1.json', {
      nodes: [f.fileNode, parse, format],
      edges: [parse, format].map(node => f.edge(f.fileNode.id, node.id, 'contains')),
    });
    run(python, [mergeScript, f.root], f.root);
    run(process.execPath, [finalizeScript, f.root], f.root);

    const graph = f.published();
    expect(graph.project.gitCommitHash).toBe(head);
    expect(graph.edges).toContainEqual(expect.objectContaining({
      source: f.runNode.id, target: parse.id, type: 'calls',
    }));
    expect(graph.edges).toContainEqual(expect.objectContaining({
      source: 'document:README.md', target: 'file:src/a.ts', type: 'documents',
    }));
    expect(graph.edges).toContainEqual(expect.objectContaining({
      source: 'file:src/b.ts', target: 'file:src/a.ts', type: 'imports',
    }));
    // Imports come from the refreshed import map, never from the old graph.
    expect(f.read('incremental-symbol-baseline.json').files[0].inboundEdges).toEqual([
      f.edge(f.runNode.id, parse.id, 'calls'),
      f.edge('document:README.md', 'file:src/a.ts', 'documents'),
    ]);
  });

  it('retargets inbound edges to replacement IDs and drops those into deleted symbols', () => {
    const f = inboundFixture(`${parseSource}export function legacy() { return 1; }\n`, [
      ['func:src/a.ts:parse', 'parse'],
      ['function:src/a.ts:legacy', 'legacy'],
    ]);
    writeProjectFile(f.root, 'src/a.ts', parseSource);
    const head = commit(f.root, 'delete legacy');
    prepare(f.root, f.baseCommit);
    const parse = f.symbol('function:src/a.ts:parse', 'parse', 'src/a.ts');
    // The current analysis restates one inbound edge; the old copy must not override it.
    const restated = { ...f.edge('document:README.md', f.fileNode.id, 'documents'), weight: 0.5 };
    f.write('batch-1.json', {
      nodes: [f.fileNode, parse],
      edges: [f.edge(f.fileNode.id, parse.id, 'contains'), restated],
    });
    run(python, [mergeScript, f.root], f.root);

    const report = f.read('incremental-symbol-report.json');
    expect(report.ok).toBe(true);
    expect(report.idReplacements).toContainEqual({ oldId: 'func:src/a.ts:parse', newId: parse.id });
    expect(report.files[0].missing).toContainEqual(expect.objectContaining({
      id: 'function:src/a.ts:legacy', status: 'deleted',
    }));
    expect(report.droppedInboundEdges).toEqual([
      { source: f.runNode.id, target: 'function:src/a.ts:legacy', type: 'calls' },
    ]);
    expect(f.read('assembled-graph.json').edges).toContainEqual(expect.objectContaining({
      source: f.runNode.id, target: parse.id, type: 'calls',
    }));

    run(process.execPath, [finalizeScript, f.root], f.root);
    const graph = f.published();
    expect(graph.project.gitCommitHash).toBe(head);
    expect(graph.edges.filter(edge => edge.source === f.runNode.id && edge.type === 'calls')
      .map(edge => edge.target)).toEqual([parse.id]);
    expect(graph.edges.filter(edge => edge.type === 'documents')).toEqual([restated]);
  });

  it('retargets whole-file inbound edges when analysis changes the file node category', () => {
    const f = inboundFixture(parseSource, [['function:src/a.ts:parse', 'parse']]);
    writeProjectFile(f.root, 'src/a.ts', `${parseSource}export function format() { return ''; }\n`);
    commit(f.root, 'extend service');
    prepare(f.root, f.baseCommit);
    const service = { ...f.fileNode, id: 'service:src/a.ts', type: 'service' };
    const parse = f.symbol('function:src/a.ts:parse', 'parse', 'src/a.ts');
    f.write('batch-1.json', { nodes: [service, parse], edges: [f.edge(service.id, parse.id, 'contains')] });
    run(python, [mergeScript, f.root], f.root);
    expect(f.read('assembled-graph.json').edges).toContainEqual(f.edge('document:README.md', service.id, 'documents'));
    run(process.execPath, [finalizeScript, f.root], f.root);
    expect(f.published().edges).toContainEqual(f.edge('document:README.md', service.id, 'documents'));
    expect(f.published().edges.some(edge => edge.target === f.fileNode.id)).toBe(false);
  });

  it('does not guess among competing whole-file replacements', () => {
    const f = inboundFixture(parseSource, [['function:src/a.ts:parse', 'parse']]);
    writeProjectFile(f.root, 'src/a.ts', `${parseSource}export function format() { return ''; }\n`);
    commit(f.root, 'extend service');
    prepare(f.root, f.baseCommit);
    const service = { ...f.fileNode, id: 'service:src/a.ts', type: 'service' };
    const resource = { ...f.fileNode, id: 'resource:src/a.ts', type: 'resource' };
    const parse = f.symbol('function:src/a.ts:parse', 'parse', 'src/a.ts');
    f.write('batch-1.json', { nodes: [service, resource, parse], edges: [f.edge(service.id, parse.id, 'contains')] });
    run(python, [mergeScript, f.root], f.root);
    expect(f.read('incremental-symbol-report.json').droppedInboundEdges).toContainEqual({
      source: 'document:README.md', target: f.fileNode.id, type: 'documents',
    });
    run(process.execPath, [finalizeScript, f.root], f.root);
    expect(f.published().edges.some(edge => edge.type === 'documents')).toBe(false);
    expect(f.published().edges).toContainEqual(f.edge(f.runNode.id, parse.id, 'calls'));
  });

  it('keeps saved inbound edges through a directed symbol retry and repeated validation', () => {
    const f = inboundFixture(parseSource, [['function:src/a.ts:parse', 'parse']]);
    writeProjectFile(f.root, 'src/a.ts', `${parseSource}export function format() { return ''; }\n`);
    commit(f.root, 'extend parser');
    prepare(f.root, f.baseCommit);
    const baseline = f.read('incremental-symbol-baseline.json');
    prepare(f.root, f.baseCommit);
    expect(f.read('incremental-symbol-baseline.json')).toEqual(baseline);
    f.write('batch-1.json', { nodes: [f.fileNode], edges: [] });
    expect(spawnSync(python, [mergeScript, f.root], { encoding: 'utf8' }).status).not.toBe(0);
    run(process.execPath, [retryScript, f.root], f.root);
    const parse = f.symbol('function:src/a.ts:parse', 'parse', 'src/a.ts');
    for (const batch of f.read('incremental-symbol-retry.json').batches) {
      f.write(`batch-${batch.batchIndex}.json`, { nodes: [f.fileNode, parse], edges: [f.edge(f.fileNode.id, parse.id, 'contains')] });
    }
    run(python, [mergeScript, f.root], f.root);
    run(process.execPath, [join(skillDir, 'validate-incremental-symbols.mjs'), f.root], f.root);
    run(process.execPath, [finalizeScript, f.root], f.root);
    expect(f.published().edges.filter(edge => edge.source === f.runNode.id && edge.type === 'calls'))
      .toEqual([f.edge(f.runNode.id, parse.id, 'calls')]);
    expect(f.published().edges.filter(edge => edge.type === 'documents'))
      .toEqual([f.edge('document:README.md', f.fileNode.id, 'documents')]);
  });

  it('preserves every direction when a reanalyzed source emits current inbound relationships', () => {
    const f = inboundFixture(parseSource, [['function:src/a.ts:parse', 'parse']]);
    writeProjectFile(f.root, 'src/a.ts', `${parseSource}export function format() { return ''; }\n`);
    writeProjectFile(f.root, 'src/b.ts', "import { parse } from './a';\nexport function run(text: string) { return parse(text.trim()); }\n");
    commit(f.root, 'update both relationship endpoints');
    const { plan } = prepare(f.root, f.baseCommit);
    expect(plan.filesToReanalyze).toEqual(['src/a.ts', 'src/b.ts']);
    const parse = f.symbol('function:src/a.ts:parse', 'parse', 'src/a.ts');
    const format = f.symbol('function:src/a.ts:format', 'format', 'src/a.ts');
    const callerFile = f.published().nodes.find(node => node.id === 'file:src/b.ts');
    const current = ['forward', 'backward', 'bidirectional'].map(direction => ({
      ...f.edge(f.runNode.id, parse.id, 'calls'), direction,
    }));
    f.write('batch-1.json', {
      nodes: [f.fileNode, parse, format],
      edges: [parse, format].map(node => f.edge(f.fileNode.id, node.id, 'contains')),
    });
    f.write('batch-2.json', {
      nodes: [callerFile, f.runNode],
      edges: [f.edge(callerFile.id, f.runNode.id, 'contains'), ...current],
    });
    run(python, [mergeScript, f.root], f.root);
    expect(f.read('assembled-graph.json').edges.filter(edge => edge.type === 'calls')).toEqual(current);
    run(process.execPath, [finalizeScript, f.root], f.root);
    expect(f.published().edges.filter(edge => edge.type === 'calls')).toEqual(current);
  });

  it('does not restore old inbound edges from sources that are also reanalyzed', () => {
    const f = inboundFixture(parseSource, [['function:src/a.ts:parse', 'parse']]);
    writeProjectFile(f.root, 'src/a.ts', `${parseSource}export function format() { return ''; }\n`);
    writeProjectFile(f.root, 'src/b.ts', 'export function run(text: string) { return text; }\nexport function extra() {}\n');
    commit(f.root, 'remove old caller dependency');
    const { plan } = prepare(f.root, f.baseCommit);
    expect(plan.filesToReanalyze).toEqual(['src/a.ts', 'src/b.ts']);
    expect(f.read('incremental-symbol-baseline.json').files.find(file => file.filePath === 'src/a.ts').inboundEdges)
      .toEqual([f.edge('document:README.md', f.fileNode.id, 'documents')]);
    const parse = f.symbol('function:src/a.ts:parse', 'parse', 'src/a.ts');
    const sourceFile = f.published().nodes.find(node => node.id === 'file:src/b.ts');
    f.write('batch-1.json', {
      nodes: [f.fileNode, parse, sourceFile, f.runNode],
      edges: [f.edge(f.fileNode.id, parse.id, 'contains'), f.edge(sourceFile.id, f.runNode.id, 'contains')],
    });
    if (plan.rerunArchitecture) f.write('layers.json', { layers: f.published().layers });
    if (plan.rerunTour) f.write('tour.json', []);
    run(python, [mergeScript, f.root], f.root);
    run(process.execPath, [finalizeScript, f.root], f.root);
    expect(f.published().edges.some(edge => edge.source === f.runNode.id && edge.type === 'calls')).toBe(false);
  });

  it('follows an accepted replacement when the old target ID now names another symbol', () => {
    const classSource = 'export class Parser { parse(text: string) { return text.trim(); } }\n';
    const f = inboundFixture(classSource, [['function:src/a.ts:parse', 'Parser.parse']]);
    const parserClass = { ...f.symbol('class:src/a.ts:Parser', 'Parser', 'src/a.ts'), type: 'class' };
    const previous = f.published();
    previous.nodes.push(parserClass);
    previous.edges.push(f.edge(parserClass.id, 'function:src/a.ts:parse', 'contains'));
    writeFileSync(join(f.root, '.ua', 'knowledge-graph.json'), JSON.stringify(previous));
    writeProjectFile(f.root, 'src/a.ts', `${classSource}${parseSource}`);
    commit(f.root, 'add a free parse function');
    prepare(f.root, f.baseCommit);
    // The method moves to a new ID and a new free function takes its old one.
    const method = f.symbol('function:src/a.ts:Parser.parse', 'Parser.parse', 'src/a.ts');
    const free = f.symbol('function:src/a.ts:parse', 'parse', 'src/a.ts');
    f.write('batch-1.json', {
      nodes: [f.fileNode, parserClass, method, free],
      edges: [
        f.edge(f.fileNode.id, parserClass.id, 'contains'),
        f.edge(parserClass.id, method.id, 'contains'),
        f.edge(f.fileNode.id, free.id, 'contains'),
      ],
    });
    run(python, [mergeScript, f.root], f.root);
    expect(f.read('incremental-symbol-report.json').idReplacements)
      .toContainEqual({ oldId: 'function:src/a.ts:parse', newId: method.id });

    run(process.execPath, [finalizeScript, f.root], f.root);
    expect(f.published().edges.filter(edge => edge.source === f.runNode.id && edge.type === 'calls')
      .map(edge => edge.target)).toEqual([method.id]);
  });
});

describe('prepare-incremental.mjs', () => {
  it.each(['architecture', 'tour'])('dispatches a pending %s phase alongside a new source edit', stage => {
    const f = symbolFixture(2);
    const graph = JSON.parse(f.persisted()[0]);
    const paths = graph.nodes.filter(node => node.type === 'file').map(node => node.filePath);
    graph.analysis = { version: 1, runId: 'phase-failure', status: 'partial', expectedFiles: paths, completedFiles: paths, failures: [{ stage, message: 'Agent timed out' }] };
    writeFileSync(join(f.dataDir, 'knowledge-graph.json'), JSON.stringify(graph));
    writeProjectFile(f.root, 'src/b.ts', 'export const b = 2;\n');
    commit(f.root, 'edit another source');
    const { plan } = prepare(f.root, f.baseCommit);
    expect(plan.action).toBe('ARCHITECTURE_UPDATE');
    expect(plan.rerunArchitecture).toBe(stage === 'architecture');
    expect(plan.rerunTour).toBe(stage === 'tour');
    f.write('batch-1.json', { nodes: [graph.nodes.find(node => node.id === 'file:src/b.ts')], edges: [] });
    run(python, [mergeScript, f.root], f.root);
    f.write(stage === 'architecture' ? 'layers.json' : 'tour.json', stage === 'architecture' ? graph.layers : graph.tour);
    run(process.execPath, [finalizeScript, f.root], f.root);
    expect(JSON.parse(f.persisted()[0]).analysis.status).toBe('complete');
  });

  it('keeps unrelated updates publishable while a source parser repeatedly fails', () => {
    const { root, baseCommit } = setupRepository({
      'config.json': '{ "name": "valid" }',
      'src/a.ts': 'export const a = 1;\n',
      'src/b.ts': 'export const b = 2;\n',
      'src/c.ts': 'export const c = 3;\n',
    });
    writeProjectFile(root, 'config.json', '{ "broken": }');
    let base = baseCommit;
    for (const value of [2, 3]) {
      writeProjectFile(root, 'src/a.ts', `export const a = ${value};\n`);
      const head = commit(root, `update a to ${value}`);
      const { plan, scan } = prepare(root, base);
      expect(plan.action).toBe('PARTIAL_UPDATE');
      expect(plan.filesToReanalyze).toEqual(['config.json', 'src/a.ts']);
      expect(plan.filesToAnalyze).toEqual(['config.json', 'src/a.ts']);
      expect(plan.preparedFailures).toEqual([]);
      expect(scan.importFailures).toEqual([]);
      const intermediate = join(root, '.ua', 'intermediate');
      expect(JSON.parse(readFileSync(join(intermediate, 'changed-files.json'), 'utf8'))).toEqual(plan.filesToAnalyze);
      const input = join(intermediate, 'extract-input.json');
      const output = join(intermediate, 'extract-output.json');
      writeFileSync(input, JSON.stringify({ projectRoot: root, batchFiles: scan.files.filter(file => plan.filesToAnalyze.includes(file.path)), batchImportData: {} }));
      run(process.execPath, [join(skillDir, 'extract-structure.mjs'), input, output], root);
      const failures = JSON.parse(readFileSync(output, 'utf8')).failures;
      expect(failures).toEqual([{ stage: 'structure', filePath: 'config.json', message: expect.stringContaining('ValueExpected') }]);
      for (const failure of failures) run(process.execPath, [join(skillDir, 'record-incremental-failure.mjs'), root, failure.stage, failure.message, failure.filePath], root);
      writeFileSync(join(intermediate, 'batch-1.json'), JSON.stringify({ nodes: [{ id: 'file:src/a.ts', type: 'file', filePath: 'src/a.ts', name: 'a.ts', summary: `Exports ${value}`, tags: [], complexity: 'simple' }], edges: [] }));
      run(python, [mergeScript, root], root);
      run(process.execPath, [finalizeScript, root], root);
      const graph = JSON.parse(readFileSync(join(root, '.ua', 'knowledge-graph.json'), 'utf8'));
      expect(graph.analysis.status).toBe('partial');
      expect(graph.nodes.find(node => node.filePath === 'src/a.ts').summary).toBe(`Exports ${value}`);
      expect(graph.nodes.some(node => node.filePath === 'config.json')).toBe(false);
      expect(JSON.parse(readFileSync(join(root, '.ua', 'fingerprints.json'), 'utf8')).files).not.toHaveProperty('config.json');
      base = head;
    }
    writeProjectFile(root, 'config.json', '{ "name": "recovered" }');
    commit(root, 'repair parser input');
    const recovered = prepare(root, base);
    expect(recovered.plan.filesToAnalyze).toContain('config.json');
    expect(recovered.plan.preparedFailures).toEqual([]);
    expect(recovered.scan.importFailures).toEqual([]);
  });

  it('publishes a failed file as pending and retries it at the same commit', () => {
    const f = symbolFixture(2);
    writeProjectFile(f.root, 'src/a.ts', f.source([...f.names, 'added']));
    const head = commit(f.root, 'extend source');
    const { plan } = prepare(f.root, f.baseCommit);
    expect(plan.filesToReanalyze).toEqual(['src/a.ts']);
    run(process.execPath, [join(skillDir, 'record-incremental-failure.mjs'), f.root, 'file-analysis', 'Agent failed after two attempts', 'src/a.ts'], f.root);
    run(python, [mergeScript, f.root], f.root);
    run(process.execPath, [finalizeScript, f.root], f.root);
    const graphPath = join(f.dataDir, 'knowledge-graph.json');
    const partial = JSON.parse(readFileSync(graphPath, 'utf8'));
    expect(partial.analysis.status).toBe('partial');
    expect(partial.analysis.failures).toEqual([{ stage: 'file-analysis', filePath: 'src/a.ts', message: 'Agent failed after two attempts' }]);
    expect(partial.nodes.some(node => node.filePath === 'src/a.ts')).toBe(false);
    expect(JSON.parse(readFileSync(join(f.dataDir, 'fingerprints.json'), 'utf8')).files).not.toHaveProperty('src/a.ts');
    const retry = prepare(f.root, head);
    expect(retry.plan.action).toBe('PARTIAL_UPDATE');
    expect(retry.plan.filesToReanalyze).toEqual(['src/a.ts']);
    expect(partial.analysis.recovery[0]).toMatchObject({ filePath: 'src/a.ts', sourceCommit: f.baseCommit });
    expect(f.read('incremental-symbol-baseline.json').files[0].sourceCommit).toBe(f.baseCommit);
    f.write('batch-1.json', { nodes: [f.fileNode], edges: [] });
    const omitted = spawnSync(python, [mergeScript, f.root], { encoding: 'utf8' });
    expect(omitted.status).not.toBe(0);
    expect(omitted.stderr).toContain('still-present');
    f.write('batch-1.json', { nodes: [f.fileNode, f.classNode, ...f.methodNodes], edges: f.methodNodes.map(node => ({ source: f.classNode.id, target: node.id, type: 'contains', direction: 'forward', weight: 1 })) });
    run(python, [mergeScript, f.root], f.root);
    run(process.execPath, [finalizeScript, f.root], f.root);
    const complete = JSON.parse(readFileSync(graphPath, 'utf8'));
    expect(complete.analysis.status).toBe('complete');
    expect(complete.analysis.failures).toEqual([]);
    expect(complete.analysis.recovery).toBeUndefined();
    expect(JSON.parse(readFileSync(join(f.dataDir, 'fingerprints.json'), 'utf8')).files).toHaveProperty('src/a.ts');
    expect(prepare(f.root, head).plan.action).toBe('SKIP');
  });

  it.each([false, true])('reanalyzes inbound semantic sources during recovery (caller changed: %s)', changedCaller => {
    const f = symbolFixture(2, { 'src/b.ts': 'import { Service } from "./a";\nexport const result = new Service().method0();\n' });
    const previous = JSON.parse(f.persisted()[0]);
    previous.edges.push({ source: 'file:src/b.ts', target: f.methodNodes[0].id, type: 'calls', direction: 'forward', weight: 1 });
    writeFileSync(join(f.dataDir, 'knowledge-graph.json'), JSON.stringify(previous));
    writeProjectFile(f.root, 'src/a.ts', f.source([...f.names, 'added']));
    const head = commit(f.root, 'extend callee');
    prepare(f.root, f.baseCommit);
    run(process.execPath, [join(skillDir, 'record-incremental-failure.mjs'), f.root, 'file-analysis', 'Failed callee analysis', 'src/a.ts'], f.root);
    run(python, [mergeScript, f.root], f.root);
    run(process.execPath, [finalizeScript, f.root], f.root);
    const partial = JSON.parse(f.persisted()[0]);
    expect(partial.analysis.recovery[0].dependentFiles).toEqual(['src/b.ts']);
    expect(partial.edges.some(edge => edge.type === 'calls')).toBe(false);
    if (changedCaller) {
      writeProjectFile(f.root, 'src/b.ts', 'export const result = 42;\n');
      commit(f.root, 'remove call from source');
    }
    const retry = prepare(f.root, head);
    expect(retry.plan.filesToAnalyze).toEqual(['src/a.ts', 'src/b.ts']);
    const methods = f.methodNodes.map(node => ({ ...node, id: `${node.id}:recovered` }));
    f.write('batch-1.json', {
      nodes: [f.fileNode, f.classNode, ...methods, previous.nodes.find(node => node.id === 'file:src/b.ts')],
      edges: [
        ...methods.map(node => ({ source: f.classNode.id, target: node.id, type: 'contains', direction: 'forward', weight: 1 })),
        ...(changedCaller ? [] : [{ source: 'file:src/b.ts', target: methods[0].id, type: 'calls', direction: 'forward', weight: 1 }]),
      ],
    });
    run(python, [mergeScript, f.root], f.root);
    run(process.execPath, [finalizeScript, f.root], f.root);
    const complete = JSON.parse(f.persisted()[0]);
    expect(complete.analysis.status).toBe('complete');
    expect(complete.edges.filter(edge => edge.type === 'calls')).toEqual(changedCaller ? [] : [{ source: 'file:src/b.ts', target: methods[0].id, type: 'calls', direction: 'forward', weight: 1 }]);
  });

  it('validates deleted pending symbols against their original source revision', () => {
    const f = symbolFixture(2);
    writeProjectFile(f.root, 'src/a.ts', f.source([f.names[1]]));
    const head = commit(f.root, 'delete method before failed analysis');
    prepare(f.root, f.baseCommit);
    run(process.execPath, [join(skillDir, 'record-incremental-failure.mjs'), f.root, 'file-analysis', 'Failed after deletion', 'src/a.ts'], f.root);
    run(python, [mergeScript, f.root], f.root);
    run(process.execPath, [finalizeScript, f.root], f.root);
    prepare(f.root, head);
    f.write('batch-1.json', { nodes: [f.fileNode, f.classNode, f.methodNodes[1]], edges: [{ source: f.classNode.id, target: f.methodNodes[1].id, type: 'contains', direction: 'forward', weight: 1 }] });
    run(python, [mergeScript, f.root], f.root);
    expect(f.read('incremental-symbol-report.json').files[0].missing).toMatchObject([{ id: f.methodNodes[0].id, status: 'deleted' }]);
    run(process.execPath, [finalizeScript, f.root], f.root);
    expect(JSON.parse(f.persisted()[0]).analysis.status).toBe('complete');
  });

  it('rejects failure reports from a previous preparation', () => {
    const f = symbolFixture(2);
    writeProjectFile(f.root, 'src/a.ts', f.source([...f.names, 'added']));
    commit(f.root, 'extend source');
    prepare(f.root, f.baseCommit);
    f.write('incremental-failures.json', { runId: 'old-run', failures: [{ stage: 'file-analysis', filePath: 'src/a.ts', message: 'Failed' }] });
    const result = spawnSync(process.execPath, [finalizeScript, f.root], { encoding: 'utf8' });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('different analysis run');
  });

  it('retries a failed tour without reanalyzing successful files', () => {
    const { root, baseCommit } = setupRepository({ 'src/a.ts': 'export const a = 1;\n' });
    const graphPath = join(root, '.ua', 'knowledge-graph.json');
    const graph = JSON.parse(readFileSync(graphPath, 'utf8'));
    const paths = graph.nodes.map(node => node.filePath);
    graph.analysis = { version: 1, runId: 'partial-tour', status: 'partial', expectedFiles: paths, completedFiles: paths, failures: [{ stage: 'tour', message: 'Agent timed out' }] };
    writeFileSync(graphPath, JSON.stringify(graph));
    const { plan } = prepare(root, baseCommit);
    expect(plan.action).toBe('ARCHITECTURE_UPDATE');
    expect(plan.filesToReanalyze).toEqual([]);
    expect(plan.rerunTour).toBe(true);
    expect(plan.rerunArchitecture).toBe(false);
    run(python, [mergeScript, root], root);
    writeFileSync(join(root, '.ua', 'intermediate', 'tour.json'), JSON.stringify(graph.tour));
    run(process.execPath, [finalizeScript, root], root);
    expect(JSON.parse(readFileSync(graphPath, 'utf8')).analysis.status).toBe('complete');
  });

  it.each([undefined, 'unknown-policy'])('requires full analysis for a baseline with policy %s even at unchanged HEAD', policy => {
    const { root, baseCommit } = setupRepository({
      'src/a.ts': 'export function authorize(isAdmin: boolean) { return isAdmin; }\n',
      'src/b.ts': 'export const b = 2;\n',
    });
    const fingerprintPath = join(root, '.ua', 'fingerprints.json');
    const fingerprints = JSON.parse(readFileSync(fingerprintPath, 'utf8'));
    fingerprints.analysisPolicy = policy;
    writeFileSync(fingerprintPath, JSON.stringify(fingerprints));
    const paths = ['knowledge-graph.json', 'fingerprints.json', 'meta.json'].map(name => join(root, '.ua', name));
    const previous = paths.map(path => readFileSync(path, 'utf8'));
    const { plan, scan } = prepare(root, baseCommit);
    expect(plan.action).toBe('FULL_UPDATE');
    expect(plan.filesToReanalyze).toEqual(scan.files.map(file => file.path).sort());
    expect(plan.reason).toContain('analysis policy');
    expect(paths.map(path => readFileSync(path, 'utf8'))).toEqual(previous);

    plan.action = 'SKIP';
    plan.filesToReanalyze = [];
    writeFileSync(join(root, '.ua', 'intermediate', 'incremental-plan.json'), JSON.stringify(plan));
    const finalized = spawnSync(process.execPath, [finalizeScript, root], { cwd: root, encoding: 'utf8' });
    expect(finalized.status).not.toBe(0);
    expect(finalized.stderr).toContain('analysis policy');
    expect(paths.map(path => readFileSync(path, 'utf8'))).toEqual(previous);
  });

  it('refreshes imports in the same run and only schedules the structural source', () => {
    const { root, baseCommit } = setupRepository({
      'src/a.ts': 'export const a = 1;\n',
      'src/b.ts': 'export const b = 2;\n',
      'src/c.ts': 'export const c = 3;\n',
      'src/d.ts': 'export const d = 4;\n',
    });
    writeProjectFile(root, 'src/a.ts', "import { b } from './b';\nexport const a = b;\n");
    commit(root, 'add import');

    const { plan, scan, changedFiles } = prepare(root, baseCommit);
    expect(plan.action).toBe('PARTIAL_UPDATE');
    expect(plan.filesToReanalyze).toEqual(['src/a.ts']);
    expect(changedFiles).toEqual(['src/a.ts']);
    expect(scan.importMap['src/a.ts']).toEqual(['src/b.ts']);
    expect(scan.importMap['src/c.ts']).toEqual([]);
  });

  it('turns a local deletion into cleanup with an empty analyzer list', () => {
    const { root, baseCommit } = setupRepository({
      'src/a.ts': 'export const a = 1;\n',
      'src/b.ts': 'export const b = 2;\n',
      'src/c.ts': 'export const c = 3;\n',
      'src/d.ts': 'export const d = 4;\n',
    });
    unlinkSync(join(root, 'src/b.ts'));
    commit(root, 'delete b');
    writeFileSync(
      join(root, '.ua', 'intermediate', 'batch-99.json'),
      JSON.stringify({
        nodes: [{ id: 'file:src/b.ts', type: 'file', filePath: 'src/b.ts' }],
        edges: [],
      }),
      'utf-8',
    );

    const { plan, scan, changedFiles } = prepare(root, baseCommit);
    expect(plan.action).toBe('PARTIAL_UPDATE');
    expect(plan.filesToReanalyze).toEqual([]);
    expect(plan.deletedFiles).toEqual(['src/b.ts']);
    expect(changedFiles).toEqual([]);
    expect(scan.files.map(file => file.path)).not.toContain('src/b.ts');
    expect(scan.importMap).not.toHaveProperty('src/b.ts');
    expect(() => readFileSync(join(root, '.ua', 'intermediate', 'batch-99.json'))).toThrow();
    const retained = JSON.parse(
      readFileSync(join(root, '.ua', 'intermediate', 'batch-existing.json'), 'utf-8'),
    );
    expect(retained.nodes.map(node => node.filePath)).not.toContain('src/b.ts');

    run(python, [mergeScript, root], root);
    run(process.execPath, [finalizeScript, root], root);
    const graph = JSON.parse(readFileSync(join(root, '.ua', 'knowledge-graph.json'), 'utf-8'));
    const fingerprints = JSON.parse(
      readFileSync(join(root, '.ua', 'fingerprints.json'), 'utf-8'),
    );
    expect(graph.nodes.map(node => node.filePath)).not.toContain('src/b.ts');
    expect(graph.layers.flatMap(layer => layer.nodeIds)).not.toContain('file:src/b.ts');
    expect(graph.tour.flatMap(step => step.nodeIds)).not.toContain('file:src/b.ts');
    expect(fingerprints.files).not.toHaveProperty('src/b.ts');
  });

  it('does not recover an import removed during this incremental run', () => {
    const { root, baseCommit } = setupRepository({
      'src/a.ts': "import { b } from './b';\nexport const a = b;\n",
      'src/b.ts': 'export const b = 2;\n',
      'src/c.ts': 'export const c = 3;\n',
      'src/d.ts': 'export const d = 4;\n',
    });
    writeProjectFile(root, 'src/a.ts', 'export const a = 1;\n');
    commit(root, 'remove import');

    const { plan, scan } = prepare(root, baseCommit);
    expect(plan.filesToReanalyze).toEqual(['src/a.ts']);
    expect(scan.importMap['src/a.ts']).toEqual([]);
    const intermediate = join(root, '.ua', 'intermediate');
    const retained = JSON.parse(readFileSync(join(intermediate, 'batch-existing.json'), 'utf-8'));
    writeFileSync(
      join(intermediate, 'batch-0.json'),
      JSON.stringify({
        nodes: [{
          id: 'file:src/a.ts',
          type: 'file',
          name: 'a.ts',
          filePath: 'src/a.ts',
          summary: 'a',
          tags: ['fixture'],
          complexity: 'simple',
        }],
        edges: [],
      }),
      'utf-8',
    );
    expect(retained.nodes.map(node => node.filePath)).not.toContain('src/a.ts');
    run(python, [mergeScript, root], root);
    const assembled = JSON.parse(
      readFileSync(join(intermediate, 'assembled-graph.json'), 'utf-8'),
    );
    expect(assembled.edges.filter(edge => edge.type === 'imports')).toHaveLength(0);
  });

  it('removes a deleted target from unchanged import-map sources', () => {
    const { root, baseCommit } = setupRepository({
      'src/a.ts': "import { b } from './b';\nexport const a = b;\n",
      'src/b.ts': 'export const b = 2;\n',
      'src/c.ts': 'export const c = 3;\n',
      'src/d.ts': 'export const d = 4;\n',
    });
    unlinkSync(join(root, 'src/b.ts'));
    commit(root, 'delete imported target');

    const { plan, scan } = prepare(root, baseCommit);
    expect(plan.filesToReanalyze).toEqual([]);
    expect(plan.deletedFiles).toEqual(['src/b.ts']);
    expect(scan.importMap['src/a.ts']).toEqual([]);
  });

  it('re-resolves unchanged importers when a preferred candidate is added', () => {
    const { root, baseCommit } = setupRepository({
      'src/index.ts': "import { value } from './foo';\nexport { value };\n",
      'src/foo.js': 'export const value = 1;\n',
      'src/a.ts': 'export const a = 1;\n',
      'src/b.ts': 'export const b = 2;\n',
    });
    writeProjectFile(root, 'src/foo.ts', 'export const value = 2;\n');
    commit(root, 'add preferred typescript candidate');

    const { plan, scan } = prepare(root, baseCommit);
    expect(plan.filesToReanalyze).toEqual(['src/foo.ts']);
    expect(scan.importMap['src/index.ts']).toEqual(['src/foo.ts']);
    const intermediate = join(root, '.ua', 'intermediate');
    const retained = JSON.parse(readFileSync(join(intermediate, 'batch-existing.json'), 'utf-8'));
    expect(retained.edges).not.toContainEqual(
      expect.objectContaining({ source: 'file:src/index.ts', type: 'imports' }),
    );
    writeFileSync(
      join(intermediate, 'batch-0.json'),
      JSON.stringify({
        nodes: [{
          id: 'file:src/foo.ts',
          type: 'file',
          name: 'foo.ts',
          filePath: 'src/foo.ts',
          summary: 'Preferred TypeScript candidate',
          tags: ['typescript'],
          complexity: 'simple',
        }],
        edges: [],
      }),
      'utf-8',
    );
    run(python, [mergeScript, root], root);
    const assembled = JSON.parse(
      readFileSync(join(intermediate, 'assembled-graph.json'), 'utf-8'),
    );
    expect(assembled.edges.filter(edge => edge.source === 'file:src/index.ts')).toEqual([
      expect.objectContaining({ target: 'file:src/foo.ts', type: 'imports' }),
    ]);
  });

  it('re-resolves unchanged importers to a fallback when a preferred candidate is deleted', () => {
    const { root, baseCommit } = setupRepository({
      'src/index.ts': "import { value } from './foo';\nexport { value };\n",
      'src/foo.ts': 'export const value = 2;\n',
      'src/foo.js': 'export const value = 1;\n',
      'src/a.ts': 'export const a = 1;\n',
      'src/b.ts': 'export const b = 2;\n',
    });
    unlinkSync(join(root, 'src/foo.ts'));
    commit(root, 'delete preferred typescript candidate');

    const { plan, scan } = prepare(root, baseCommit);
    expect(plan.filesToReanalyze).toEqual([]);
    expect(scan.importMap['src/index.ts']).toEqual(['src/foo.js']);
  });

  it('re-resolves unchanged C# consumers when a declaration changes its namespace', () => {
    const { root, baseCommit } = setupRepository({
      'Consumer.cs': 'using Models; public class Consumer { public Item Value { get; set; } }',
      'Item.cs': 'namespace Models; public class Item {}',
      'Other.cs': 'namespace Other; public class Spare {}',
    });
    writeProjectFile(root, 'Item.cs', 'namespace Renamed; public class Item {}');
    commit(root, 'move type namespace');
    const { scan } = prepare(root, baseCommit);
    expect(scan.importMap['Consumer.cs']).toEqual([]);
  });

  it.each(['tsconfig.json', 'jsconfig.json', 'config/aliases.json', 'config/aliases.jsonc'])('re-resolves unchanged importers when %s changes', configPath => {
    const inherited = configPath.startsWith('config/');
    const { root, baseCommit } = setupRepository({
      ...(inherited ? { 'tsconfig.json': JSON.stringify({ extends: `./${configPath}` }) } : {}),
      [configPath]: JSON.stringify({
        compilerOptions: { baseUrl: inherited ? '..' : '.', paths: { '@/*': ['src/*'] } },
      }),
      'src/index.ts': "import { value } from '@/foo';\nexport { value };\n",
      'src/foo.ts': 'export const value = 1;\n',
      'alternate/foo.ts': 'export const value = 2;\n',
      'src/a.ts': 'export const a = 1;\n',
    });
    writeProjectFile(root, configPath, JSON.stringify({
      compilerOptions: { baseUrl: inherited ? '..' : '.', paths: { '@/*': ['alternate/*'] } },
    }));
    commit(root, 'change alias target');

    const { scan } = prepare(root, baseCommit);
    expect(scan.importMap['src/index.ts']).toEqual(['alternate/foo.ts']);
  });

  it('re-resolves NodeNext import conditions when the importing package changes type', () => {
    const { root, baseCommit } = setupRepository({
      'package.json': JSON.stringify({ private: true, workspaces: ['packages/*'], type: 'module' }),
      'tsconfig.json': JSON.stringify({ compilerOptions: { module: 'nodenext' } }),
      'packages/shared/package.json': JSON.stringify({ name: 'shared', exports: { import: './esm.ts', require: './cjs.ts' } }),
      'packages/shared/esm.ts': 'export const value = 1;',
      'packages/shared/cjs.ts': 'export const value = 2;',
      'src/index.ts': "import { value } from 'shared'; export { value };",
    });
    const baseline = JSON.parse(readFileSync(join(root, '.ua', 'intermediate', 'scan-result.json'), 'utf-8'));
    expect(baseline.importMap['src/index.ts']).toEqual(['packages/shared/esm.ts']);
    writeProjectFile(root, 'package.json', JSON.stringify({ private: true, workspaces: ['packages/*'], type: 'commonjs' }));
    commit(root, 'change importing package module format');
    const { scan } = prepare(root, baseCommit);
    expect(scan.importMap['src/index.ts']).toEqual(['packages/shared/cjs.ts']);
  });

  it('re-resolves unchanged importers when a workspace manifest changes', () => {
    const { root, baseCommit } = setupRepository({
      'package.json': JSON.stringify({ private: true, workspaces: ['packages/*'] }),
      'packages/shared/package.json': JSON.stringify({
        name: '@acme/shared',
        exports: { '.': './src/index.ts' },
      }),
      'packages/shared/src/index.ts': 'export const value = 1;\n',
      'packages/shared/src/alternate.ts': 'export const value = 2;\n',
      'src/index.ts': "import { value } from '@acme/shared';\nexport { value };\n",
      'src/a.ts': 'export const a = 1;\n',
    });
    // Only the member manifest changes, and both export targets already exist,
    // so no inventory change would trigger re-resolution on its own. Workspace
    // manifests therefore have to count as import-resolver configuration.
    writeProjectFile(root, 'packages/shared/package.json', JSON.stringify({
      name: '@acme/shared',
      exports: { '.': './src/alternate.ts' },
    }));
    commit(root, 'change workspace package export target');

    const { scan } = prepare(root, baseCommit);
    expect(scan.importMap['src/index.ts']).toEqual(['packages/shared/src/alternate.ts']);
  });

  it('re-resolves unchanged importers when pnpm workspace globs change', () => {
    const { root, baseCommit } = setupRepository({
      'package.json': JSON.stringify({ private: true }),
      'pnpm-workspace.yaml': "packages:\n  - 'packages/*'\n",
      'packages/shared/package.json': JSON.stringify({ name: '@acme/shared', main: 'src/index.ts' }),
      'packages/shared/src/index.ts': 'export const value = 1;\n',
      'src/index.ts': "import { value } from '@acme/shared';\nexport { value };\n",
      'src/a.ts': 'export const a = 1;\n',
    });
    // Dropping the only workspace glob turns the package into an external
    // import; the importer itself is unchanged, so only a resolver-config
    // trigger can drop the stale edge.
    writeProjectFile(root, 'pnpm-workspace.yaml', "packages:\n  - 'other/*'\n");
    commit(root, 'change pnpm workspace globs');

    const { scan } = prepare(root, baseCommit);
    expect(scan.importMap['src/index.ts']).toEqual([]);
  });
  it('aborts without advancing baselines when import extraction reports a config failure', () => {
    const { root, baseCommit } = setupRepository({
      'tsconfig.json': JSON.stringify({
        compilerOptions: { baseUrl: '.', paths: { '@/*': ['src/*'] } },
      }),
      'src/index.ts': "import { value } from '@/foo';\nexport { value };\n",
      'src/foo.ts': 'export const value = 1;\n',
      'src/a.ts': 'export const a = 1;\n',
    });
    const graphPath = join(root, '.ua', 'knowledge-graph.json');
    const fingerprintPath = join(root, '.ua', 'fingerprints.json');
    const metaPath = join(root, '.ua', 'meta.json');
    const scanPath = join(root, '.ua', 'intermediate', 'scan-result.json');
    const graphBefore = readFileSync(graphPath, 'utf-8');
    const fingerprintsBefore = readFileSync(fingerprintPath, 'utf-8');
    const metaBefore = readFileSync(metaPath, 'utf-8');
    const scanBefore = readFileSync(scanPath, 'utf-8');
    writeProjectFile(root, 'tsconfig.json', '{"compilerOptions":{"paths":');
    commit(root, 'break resolver config');

    const result = spawnSync(process.execPath, [prepareScript, root, baseCommit], {
      cwd: root,
      encoding: 'utf-8',
    });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toMatch(/tsconfig\.json: .* at offset/);
    expect(readFileSync(graphPath, 'utf-8')).toBe(graphBefore);
    expect(readFileSync(fingerprintPath, 'utf-8')).toBe(fingerprintsBefore);
    expect(readFileSync(metaPath, 'utf-8')).toBe(metaBefore);
    expect(readFileSync(scanPath, 'utf-8')).toBe(scanBefore);
  });

  it('refreshes require imports as structural changes and schedules analysis', () => {
    const { root, baseCommit } = setupRepository({
      'src/index.js': "const value = require('./a');\nmodule.exports = value;\n",
      'src/a.js': 'module.exports = 1;\n',
      'src/b.js': 'module.exports = 2;\n',
      'src/c.js': 'module.exports = 3;\n',
    });
    writeProjectFile(
      root,
      'src/index.js',
      "const value = require('./b');\nmodule.exports = value;\n",
    );
    commit(root, 'change require dependency');

    const { plan, scan } = prepare(root, baseCommit);
    expect(plan.action).toBe('PARTIAL_UPDATE');
    expect(plan.contentFiles).toEqual([]);
    expect(plan.filesToReanalyze).toEqual(['src/index.js']);
    expect(scan.importMap['src/index.js']).toEqual(['src/b.js']);
  });

  it('requires analysis for changed bytes without proof of semantic equivalence', () => {
    const { root, baseCommit } = setupRepository({
      'src/a.ts': 'export function value() {\n  return 1;\n}\n',
      'src/b.ts': 'export const b = 2;\n',
      'src/c.ts': 'export const c = 3;\n',
      'src/d.ts': 'export const d = 4;\n',
    });
    writeProjectFile(root, 'src/a.ts', 'export function value() {\r\n  return 1;\r\n}\r\n');
    commit(root, 'convert line endings');

    const { plan, changedFiles } = prepare(root, baseCommit);
    expect(plan.action).toBe('PARTIAL_UPDATE');
    expect(plan.contentFiles).toEqual(['src/a.ts']);
    expect(plan.filesToReanalyze).toEqual(['src/a.ts']);
    expect(changedFiles).toEqual(['src/a.ts']);
  });

  it('applies a new explicit exclude against the current inventory at the same commit', () => {
    const { root, baseCommit } = setupRepository({
      'src/a.ts': 'export const a = 1;\n',
      'src/b.ts': 'export const b = 2;\n',
      'src/c.ts': 'export const c = 3;\n',
      'feature/old.ts': 'export const old = true;\n',
    });

    const { plan, scan } = prepare(root, baseCommit, ['--exclude', 'feature/']);
    expect(plan.headCommit).toBe(baseCommit);
    expect(plan.filesToReanalyze).toEqual([]);
    expect(plan.deletedFiles).toEqual(['feature/old.ts']);
    expect(scan.files.map(file => file.path)).not.toContain('feature/old.ts');
  });

  it('conservatively analyzes an existing non-code file missing from a legacy fingerprint baseline', () => {
    const { root, baseCommit } = setupRepository({
      'src/a.ts': 'export const a = 1;\n',
      'src/b.ts': 'export const b = 2;\n',
      'src/c.ts': 'export const c = 3;\n',
      'docs/guide.md': '# Guide\n\nOld body.\n',
    });
    const fingerprintPath = join(root, '.ua', 'fingerprints.json');
    const fingerprints = JSON.parse(readFileSync(fingerprintPath, 'utf-8'));
    delete fingerprints.files['docs/guide.md'];
    writeFileSync(fingerprintPath, JSON.stringify(fingerprints), 'utf-8');
    writeProjectFile(root, 'docs/guide.md', '# Guide\n\nNew body.\n');
    commit(root, 'update legacy-unfingerprinted docs');

    const { plan } = prepare(root, baseCommit);
    expect(plan.filesToReanalyze).toEqual(['docs/guide.md']);
    expect(plan.reason).toContain('require analysis');
  });

  it('treats parsed non-code content changes as structural', () => {
    const { root, baseCommit } = setupRepository({
      'src/a.ts': 'export const a = 1;\n',
      'src/b.ts': 'export const b = 2;\n',
      'src/c.ts': 'export const c = 3;\n',
      'docs/guide.md': '# Guide\n\nOld body.\n',
    });
    const fingerprints = JSON.parse(
      readFileSync(join(root, '.ua', 'fingerprints.json'), 'utf-8'),
    );
    expect(fingerprints.files['docs/guide.md'].hasStructuralAnalysis).toBe(false);
    writeProjectFile(root, 'docs/guide.md', '# Guide\n\nNew body.\n');
    commit(root, 'update parsed non-code content');

    const { plan } = prepare(root, baseCommit);
    expect(plan.filesToReanalyze).toEqual(['docs/guide.md']);
  });

  it('keeps authorization summaries stale until changed content is analyzed', () => {
    const { root, baseCommit } = setupRepository({
      'src/a.ts': 'export function authorize(isAdmin: boolean) { return isAdmin; }\n',
      'src/b.ts': 'export const b = 2;\n',
      'src/c.ts': 'export const c = 3;\n',
      'src/d.ts': 'export const d = 4;\n',
    });
    const graphPath = join(root, '.ua', 'knowledge-graph.json');
    const previousGraph = JSON.parse(readFileSync(graphPath, 'utf-8'));
    previousGraph.nodes.find(node => node.filePath === 'src/a.ts').summary = 'Only administrators are authorized.';
    writeFileSync(graphPath, JSON.stringify(previousGraph));
    const graphBefore = readFileSync(graphPath, 'utf-8');
    const fingerprintPath = join(root, '.ua', 'fingerprints.json');
    const fingerprintsBefore = readFileSync(fingerprintPath, 'utf-8');
    const metaPath = join(root, '.ua', 'meta.json');
    const metaBefore = readFileSync(metaPath, 'utf-8');
    writeProjectFile(root, 'src/a.ts', 'export function authorize(isAdmin: boolean) { return true; }\n');
    commit(root, 'change authorization behavior');

    const { plan } = prepare(root, baseCommit);
    expect(plan.action).toBe('PARTIAL_UPDATE');
    expect(plan.contentFiles).toEqual(['src/a.ts']);
    expect(plan.filesToReanalyze).toEqual(['src/a.ts']);
    const result = spawnSync(process.execPath, [finalizeScript, root], { cwd: root, encoding: 'utf-8' });
    expect(result.status).not.toBe(0);
    expect(readFileSync(graphPath, 'utf-8')).toBe(graphBefore);
    expect(readFileSync(fingerprintPath, 'utf-8')).toBe(fingerprintsBefore);
    expect(readFileSync(metaPath, 'utf-8')).toBe(metaBefore);

    // 验证旧版 SKIP 决策不能绕过发布边界。
    plan.action = 'SKIP';
    plan.filesToReanalyze = [];
    writeFileSync(join(root, '.ua', 'intermediate', 'incremental-plan.json'), JSON.stringify(plan));
    const skipped = spawnSync(process.execPath, [finalizeScript, root], { cwd: root, encoding: 'utf-8' });
    expect(skipped.status).not.toBe(0);
    expect(skipped.stderr).toContain('Content changes require analysis');
    expect(readFileSync(graphPath, 'utf-8')).toBe(graphBefore);
    expect(readFileSync(fingerprintPath, 'utf-8')).toBe(fingerprintsBefore);
    expect(readFileSync(metaPath, 'utf-8')).toBe(metaBefore);
  });

  it('removes files newly covered by .understandignore without analyzing them', () => {
    const { root, baseCommit } = setupRepository({
      'src/a.ts': 'export const a = 1;\n',
      'src/b.ts': 'export const b = 2;\n',
      'src/c.ts': 'export const c = 3;\n',
      'legacy/old.ts': 'export const old = true;\n',
    });
    writeProjectFile(root, '.understandignore', 'legacy/\n');
    commit(root, 'ignore legacy');

    const { plan } = prepare(root, baseCommit);
    expect(plan.filesToReanalyze).toEqual([]);
    expect(plan.deletedFiles).toEqual(['legacy/old.ts']);
    expect(plan.ignoredFiles).toContain('.understandignore');
    expect(plan.action).toBe('ARCHITECTURE_UPDATE');
  });

  it('handles renames and spaces as a delete plus add', () => {
    const { root, baseCommit } = setupRepository({
      'src/old name.ts': 'export const value = 1;\n',
      'src/a.ts': 'export const a = 1;\n',
      'src/b.ts': 'export const b = 2;\n',
      'src/c.ts': 'export const c = 3;\n',
    });
    renameSync(join(root, 'src/old name.ts'), join(root, 'src/new name.ts'));
    commit(root, 'rename spaced file');

    const { plan } = prepare(root, baseCommit);
    expect(plan.deletedFiles).toEqual(['src/old name.ts']);
    expect(plan.filesToReanalyze).toEqual(['src/new name.ts']);
  });

  it.skipIf(process.platform === 'win32')(
    'preserves literal backslashes in POSIX project paths',
    () => {
      const literalPath = 'src/foo\\bar.js';
      const { root, baseCommit } = setupRepository({
        [literalPath]: 'function before() { return 1; }\nmodule.exports = before;\n',
        'src/a.js': 'module.exports = 1;\n',
        'src/b.js': 'module.exports = 2;\n',
        'src/c.js': 'module.exports = 3;\n',
      });
      writeProjectFile(root, literalPath, 'function after() { return 1; }\nmodule.exports = after;\n');
      commit(root, 'change literal backslash path');

      const { plan, scan } = prepare(root, baseCommit);
      expect(plan.filesToReanalyze).toEqual([literalPath]);
      expect(scan.files.map(file => file.path)).toContain(literalPath);
    },
  );

  it.skipIf(process.platform === 'win32')(
    'preserves newline-containing paths in the JSON analyzer handoff',
    () => {
      const newlinePath = 'src/line\nbreak.js';
      const { root, baseCommit } = setupRepository({
        [newlinePath]: 'function before() { return 1; }\nmodule.exports = before;\n',
        'src/a.js': 'module.exports = 1;\n',
        'src/b.js': 'module.exports = 2;\n',
        'src/c.js': 'module.exports = 3;\n',
      });
      writeProjectFile(
        root,
        newlinePath,
        'function after() { return 1; }\nmodule.exports = after;\n',
      );
      commit(root, 'change newline path');

      const { plan, changedFiles } = prepare(root, baseCommit);
      expect(plan.filesToReanalyze).toEqual([newlinePath]);
      expect(changedFiles).toEqual([newlinePath]);
    },
  );

  it('keeps the same new-directory decision when preparation is retried', () => {
    const { root, baseCommit } = setupRepository({
      'src/a.ts': 'export const a = 1;\n',
      'src/b.ts': 'export const b = 2;\n',
      'src/c.ts': 'export const c = 3;\n',
      'src/d.ts': 'export const d = 4;\n',
    });
    writeProjectFile(root, 'new-package/index.ts', 'export const added = true;\n');
    commit(root, 'add package');

    const first = prepare(root, baseCommit).plan;
    const second = prepare(root, baseCommit).plan;
    expect(first.action).toBe('ARCHITECTURE_UPDATE');
    expect(second.action).toBe(first.action);
    expect(second.filesToReanalyze).toEqual(['new-package/index.ts']);
  });

  it('reuses the preserved import map when retrying a different head', () => {
    const { root, baseCommit } = setupRepository({
      'src/index.js': "const value = require('./a');\nmodule.exports = value;\n",
      'src/a.js': 'module.exports = 1;\n',
      'src/b.js': 'module.exports = 2;\n',
      'src/c.js': 'function c() { return 3; }\nmodule.exports = c;\n',
    });
    writeProjectFile(
      root,
      'src/index.js',
      "const value = require('./b');\nmodule.exports = value;\n",
    );
    commit(root, 'abandoned head changes import');
    const abandoned = prepare(root, baseCommit);
    expect(abandoned.scan.importMap['src/index.js']).toEqual(['src/b.js']);

    git(root, ['reset', '--hard', baseCommit]);
    writeProjectFile(
      root,
      'src/c.js',
      'function changedC() { return 3; }\nmodule.exports = changedC;\n',
    );
    commit(root, 'replacement head changes another file');
    const replacement = prepare(root, baseCommit);

    expect(replacement.scan.importMap['src/index.js']).toEqual(['src/a.js']);
    expect(replacement.plan.filesToReanalyze).toEqual(['src/c.js']);
  });

  it('does not advance the baseline for generated-artifact-only commits', () => {
    const { root, baseCommit } = setupRepository({
      'src/a.ts': 'export const a = 1;\n',
      'src/b.ts': 'export const b = 2;\n',
      'src/c.ts': 'export const c = 3;\n',
      'src/d.ts': 'export const d = 4;\n',
    });
    writeProjectFile(root, '.ua/tracked-generated.json', '{}\n');
    commit(root, 'generated output', { forcePaths: ['.ua/tracked-generated.json'] });

    const { plan } = prepare(root, baseCommit);
    expect(plan.action).toBe('SKIP');
    expect(plan.generatedArtifactFiles).toEqual(['.ua/tracked-generated.json']);
    run(process.execPath, [finalizeScript, root], root);
    const meta = JSON.parse(readFileSync(join(root, '.ua', 'meta.json'), 'utf-8'));
    expect(meta.gitCommitHash).toBe(baseCommit);
  });

  it('refuses to stamp HEAD when an analyzable untracked file is present', () => {
    const { root, baseCommit } = setupRepository({
      'src/a.ts': 'export const a = 1;\n',
      'src/b.ts': 'export const b = 2;\n',
      'src/c.ts': 'export const c = 3;\n',
      'src/d.ts': 'export const d = 4;\n',
    });
    const metaPath = join(root, '.ua', 'meta.json');
    const metaBefore = readFileSync(metaPath, 'utf-8');
    writeProjectFile(root, 'src/a.ts', 'export const renamed = 1;\n');
    commit(root, 'committed structural change');
    writeProjectFile(root, 'src/uncommitted.ts', 'export const dirty = true;\n');

    const result = spawnSync(process.execPath, [prepareScript, root, baseCommit], {
      cwd: root,
      encoding: 'utf-8',
    });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('relevant uncommitted changes: src/uncommitted.ts');
    expect(readFileSync(metaPath, 'utf-8')).toBe(metaBefore);
  });

  it('refuses a partial-commit update when another analyzed file is still unstaged', () => {
    const { root, baseCommit } = setupRepository({
      'src/a.ts': 'export const a = 1;\n',
      'src/b.ts': 'export const b = 2;\n',
      'src/c.ts': 'export const c = 3;\n',
      'src/d.ts': 'export const d = 4;\n',
    });
    writeProjectFile(root, 'src/a.ts', 'export const renamed = 1;\n');
    commit(root, 'partial commit');
    writeProjectFile(root, 'src/b.ts', 'export const stillDirty = 2;\n');

    const result = spawnSync(process.execPath, [prepareScript, root, baseCommit], {
      cwd: root,
      encoding: 'utf-8',
    });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('relevant uncommitted changes: src/b.ts');
  });

  it('allows uncommitted files excluded by deterministic analysis rules', () => {
    const { root, baseCommit } = setupRepository({
      'src/a.ts': 'export const a = 1;\n',
      'src/b.ts': 'export const b = 2;\n',
      'src/c.ts': 'export const c = 3;\n',
      'src/d.ts': 'export const d = 4;\n',
    });
    writeProjectFile(root, 'src/a.ts', 'export const renamed = 1;\n');
    commit(root, 'committed structural change');
    writeProjectFile(root, 'dist/untracked.js', 'generated();\n');

    const { plan } = prepare(root, baseCommit);
    expect(plan.filesToReanalyze).toEqual(['src/a.ts']);
  });

  it('aborts rather than treating a transient scan read failure as deletion', () => {
    if (process.platform === 'win32' || (process.getuid && process.getuid() === 0)) return;
    const { root, baseCommit } = setupRepository({
      'src/a.ts': 'export const a = 1;\n',
      'src/b.ts': 'export const b = 2;\n',
      'src/c.ts': 'export const c = 3;\n',
      'src/d.ts': 'export const d = 4;\n',
    });
    const graphPath = join(root, '.ua', 'knowledge-graph.json');
    const metaPath = join(root, '.ua', 'meta.json');
    const graphBefore = readFileSync(graphPath, 'utf-8');
    const metaBefore = readFileSync(metaPath, 'utf-8');
    writeProjectFile(root, 'src/a.ts', 'export const renamed = 1;\n');
    commit(root, 'committed structural change');
    chmodSync(join(root, 'src/b.ts'), 0o000);

    const result = spawnSync(process.execPath, [prepareScript, root, baseCommit], {
      cwd: root,
      encoding: 'utf-8',
    });
    chmodSync(join(root, 'src/b.ts'), 0o644);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toMatch(
      /(?:Project scan reported failures|Working tree has relevant uncommitted changes): src\/b\.ts/,
    );
    expect(readFileSync(graphPath, 'utf-8')).toBe(graphBefore);
    expect(readFileSync(metaPath, 'utf-8')).toBe(metaBefore);
  });
});

describe('finalize-incremental.mjs', () => {
  it('recovers an interrupted advanced baseline before planning changed files', () => {
    const { root, baseCommit } = setupRepository({
      'a.ts': 'export const a = 1;\n', 'b.ts': 'export const b = 2;\n',
      'c.ts': 'export const c = 3;\n', 'd.ts': 'export const d = 4;\n',
    });
    const ua = join(root, '.ua');
    const graph = JSON.parse(readFileSync(join(ua, 'knowledge-graph.json'), 'utf8'));
    const fingerprints = JSON.parse(readFileSync(join(ua, 'fingerprints.json'), 'utf8'));
    const meta = JSON.parse(readFileSync(join(ua, 'meta.json'), 'utf8'));
    writeProjectFile(root, 'a.ts', 'export const a = 9;\n');
    const head = commit(root, 'change source');
    stageAnalysisPublication(ua, {
      'knowledge-graph.json': { ...graph, project: { ...graph.project, gitCommitHash: head } },
      'fingerprints.json': { ...fingerprints, gitCommitHash: head },
      'meta.json': { ...meta, gitCommitHash: head },
    });
    const journal = JSON.parse(readFileSync(join(ua, 'publication.json'), 'utf8'));
    for (const name of ['fingerprints.json', 'meta.json']) writeFileSync(join(ua, name), journal.next[name]);
    const { plan } = prepare(root, baseCommit);
    expect(plan.filesToAnalyze).toContain('a.ts');
    expect(JSON.parse(readFileSync(join(ua, 'meta.json'), 'utf8'))).toEqual(meta);
    expect(existsSync(join(ua, 'publication.json'))).toBe(false);
  });

  it('schedules distinct non-UTF-8 source bytes and migrates the decoded-string policy', () => {
    const { root, baseCommit } = setupRepository({
      'README.md': Buffer.from([0x80]), 'a.ts': 'export const a = 1;\n',
      'b.ts': 'export const b = 2;\n', 'c.ts': 'export const c = 3;\n',
    });
    writeFileSync(join(root, 'README.md'), Buffer.from([0x81]));
    commit(root, 'change raw bytes');
    expect(prepare(root, baseCommit).plan.filesToAnalyze).toContain('README.md');
    const path = join(root, '.ua', 'fingerprints.json');
    const fingerprints = JSON.parse(readFileSync(path, 'utf8'));
    fingerprints.analysisPolicy = 'content-v1';
    writeFileSync(path, JSON.stringify(fingerprints));
    expect(prepare(root, baseCommit).plan.action).toBe('FULL_UPDATE');
  });

  it('rejects invalid analyzer nodes before advancing any published artifact', () => {
    const { root, baseCommit } = setupRepository({
      'a.ts': 'export const a = 1;\n', 'b.ts': 'export const b = 2;\n',
      'c.ts': 'export const c = 3;\n', 'd.ts': 'export const d = 4;\n',
    });
    const ua = join(root, '.ua');
    const before = Object.fromEntries(['knowledge-graph.json', 'fingerprints.json', 'meta.json'].map(name => [name, readFileSync(join(ua, name), 'utf8')]));
    writeProjectFile(root, 'a.ts', 'export const a = 9;\n');
    commit(root, 'change implementation');
    prepare(root, baseCommit);
    const candidate = JSON.parse(before['knowledge-graph.json']);
    delete candidate.nodes.find(node => node.filePath === 'a.ts').summary;
    writeFileSync(join(ua, 'intermediate', 'assembled-graph.json'), JSON.stringify(candidate));
    const result = spawnSync(process.execPath, [finalizeScript, root], { encoding: 'utf8' });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('Graph validation failed');
    for (const [name, content] of Object.entries(before)) expect(readFileSync(join(ua, name), 'utf8')).toBe(content);
  });

  it('preserves local layer/tour text, removes dangling refs, and places new nodes by path', () => {
    const { root, baseCommit } = setupRepository({
      'src/api/a.ts': 'export const a = 1;\n',
      'src/ui/view.ts': 'export const view = 1;\n',
      'src/other.ts': 'export const other = 1;\n',
      'docs/readme.md': '# Docs\n',
    });
    const graphPath = join(root, '.ua', 'knowledge-graph.json');
    const previousGraph = JSON.parse(readFileSync(graphPath, 'utf-8'));
    previousGraph.layers = [
      {
        id: 'layer:api',
        name: 'API',
        description: 'API files',
        nodeIds: ['file:src/api/a.ts', 'file:missing.ts'],
      },
      {
        id: 'layer:ui',
        name: 'UI',
        description: 'UI files',
        nodeIds: ['file:src/ui/view.ts', 'file:src/other.ts', 'file:docs/readme.md'],
      },
    ];
    previousGraph.tour[0].nodeIds.push('file:missing.ts');
    writeFileSync(graphPath, JSON.stringify(previousGraph), 'utf-8');
    writeProjectFile(root, 'src/api/new.ts', "import { a } from './a';\nexport const value = a;\n");
    const headCommit = commit(root, 'add api file');
    const { plan } = prepare(root, baseCommit);
    expect(plan.action).toBe('PARTIAL_UPDATE');

    const intermediate = join(root, '.ua', 'intermediate');
    const retained = JSON.parse(readFileSync(join(intermediate, 'batch-existing.json'), 'utf-8'));
    const newNode = {
      id: 'file:src/api/new.ts',
      type: 'file',
      name: 'new.ts',
      filePath: 'src/api/new.ts',
      summary: 'new api',
      tags: ['api'],
      complexity: 'simple',
    };
    const aId = 'file:src/api/a.ts';
    writeFileSync(
      join(intermediate, 'assembled-graph.json'),
      JSON.stringify({
        nodes: [...retained.nodes, newNode],
        edges: [{ source: newNode.id, target: aId, type: 'imports', direction: 'forward', weight: 0.7 }],
      }),
      'utf-8',
    );

    run(process.execPath, [finalizeScript, root], root);
    const graph = JSON.parse(readFileSync(join(root, '.ua', 'knowledge-graph.json'), 'utf-8'));
    expect(graph.project.gitCommitHash).toBe(headCommit);
    expect(graph.layers.find(layer => layer.id === 'layer:api').nodeIds).toContain(newNode.id);
    expect(graph.layers.flatMap(layer => layer.nodeIds)).not.toContain('file:missing.ts');
    expect(graph.tour[0].title).toBe('Overview');
    expect(graph.tour[0].description).toBe('Read the project');
    expect(graph.tour[0].nodeIds.every(id => graph.nodes.some(node => node.id === id))).toBe(true);
    const fingerprints = JSON.parse(
      readFileSync(join(root, '.ua', 'fingerprints.json'), 'utf-8'),
    );
    expect(fingerprints.gitCommitHash).toBe(headCommit);
    expect(fingerprints.files).toHaveProperty('src/api/new.ts');
    expect(Object.keys(fingerprints.files)).toHaveLength(5);
  });

  it('does not advance graph, fingerprints, or meta when assembled output is missing', () => {
    const { root, baseCommit } = setupRepository({
      'src/a.ts': 'export const a = 1;\n',
      'src/b.ts': 'export const b = 2;\n',
      'src/c.ts': 'export const c = 3;\n',
      'src/d.ts': 'export const d = 4;\n',
    });
    const graphPath = join(root, '.ua', 'knowledge-graph.json');
    const fingerprintPath = join(root, '.ua', 'fingerprints.json');
    const metaPath = join(root, '.ua', 'meta.json');
    const graphBefore = readFileSync(graphPath, 'utf-8');
    const fingerprintsBefore = readFileSync(fingerprintPath, 'utf-8');
    const metaBefore = readFileSync(metaPath, 'utf-8');
    writeProjectFile(root, 'src/a.ts', 'export const renamed = 1;\n');
    commit(root, 'structural change');
    prepare(root, baseCommit);

    const result = spawnSync(process.execPath, [finalizeScript, root], {
      cwd: root,
      encoding: 'utf-8',
    });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('assembled-graph.json is missing or invalid');
    expect(readFileSync(graphPath, 'utf-8')).toBe(graphBefore);
    expect(readFileSync(fingerprintPath, 'utf-8')).toBe(fingerprintsBefore);
    expect(readFileSync(metaPath, 'utf-8')).toBe(metaBefore);
  });

  it.each([
    ['table', 'db/schema.sql', 'users'],
    ['endpoint', 'api/openapi.yaml', 'GET-users'],
  ])('requires whole-file coverage alongside a %s child node', (nodeType, changedPath, name) => {
    const initialContent = nodeType === 'table'
      ? 'CREATE TABLE users (id INT);\n'
      : 'openapi: 3.0.0\npaths: {}\n';
    const changedContent = nodeType === 'table'
      ? 'CREATE TABLE users (id INT, name TEXT);\n'
      : 'openapi: 3.0.0\npaths:\n  /users: {}\n';
    const { root, baseCommit } = setupRepository({
      'src/a.ts': 'export const a = 1;\n',
      'src/b.ts': 'export const b = 2;\n',
      'src/c.ts': 'export const c = 3;\n',
      [changedPath]: initialContent,
    });
    writeProjectFile(root, changedPath, changedContent);
    const headCommit = commit(root, `change ${nodeType} file`);
    prepare(root, baseCommit);

    const intermediate = join(root, '.ua', 'intermediate');
    const retained = JSON.parse(readFileSync(join(intermediate, 'batch-existing.json'), 'utf-8'));
    const analyzedNode = {
      id: `${nodeType}:${changedPath}:${name}`,
      type: nodeType,
      name,
      filePath: changedPath,
      summary: `${nodeType} definition`,
      tags: [nodeType],
      complexity: 'simple',
    };
    writeFileSync(
      join(intermediate, 'assembled-graph.json'),
      JSON.stringify({ nodes: [...retained.nodes, analyzedNode], edges: retained.edges }),
      'utf-8',
    );
    const incomplete = spawnSync(process.execPath, [finalizeScript, root], { cwd: root, encoding: 'utf8' });
    expect(incomplete.status).not.toBe(0);
    expect(incomplete.stderr).toContain('missing whole-file nodes');
    writeFileSync(join(intermediate, 'assembled-graph.json'), JSON.stringify({
      nodes: [...retained.nodes, { ...analyzedNode, id: `file:${changedPath}`, type: 'file', name: changedPath }, analyzedNode],
      edges: retained.edges,
    }));
    run(process.execPath, [finalizeScript, root], root);

    const graph = JSON.parse(readFileSync(join(root, '.ua', 'knowledge-graph.json'), 'utf-8'));
    expect(graph.project.gitCommitHash).toBe(headCommit);
    expect(graph.nodes).toContainEqual(expect.objectContaining({ id: analyzedNode.id }));
  });

  it('adds a newly introduced language to graph project metadata', () => {
    const { root, baseCommit } = setupRepository({
      'src/a.ts': 'export const a = 1;\n',
      'src/b.ts': 'export const b = 2;\n',
      'src/c.ts': 'export const c = 3;\n',
      'src/d.ts': 'export const d = 4;\n',
    });
    writeProjectFile(root, 'src/script.py', 'value = 1\n');
    commit(root, 'add first python file');
    prepare(root, baseCommit);

    const intermediate = join(root, '.ua', 'intermediate');
    const retained = JSON.parse(readFileSync(join(intermediate, 'batch-existing.json'), 'utf-8'));
    writeFileSync(
      join(intermediate, 'assembled-graph.json'),
      JSON.stringify({
        nodes: [
          ...retained.nodes,
          {
            id: 'file:src/script.py',
            type: 'file',
            name: 'script.py',
            filePath: 'src/script.py',
            summary: 'Python script',
            tags: ['python'],
            complexity: 'simple',
          },
        ],
        edges: retained.edges,
      }),
      'utf-8',
    );
    run(process.execPath, [finalizeScript, root], root);

    const graph = JSON.parse(readFileSync(join(root, '.ua', 'knowledge-graph.json'), 'utf-8'));
    expect(graph.project.languages).toEqual(['python', 'typescript']);
  });

  it('removes a language from graph metadata when its last file is deleted', () => {
    const { root, baseCommit } = setupRepository({
      'src/a.ts': 'export const a = 1;\n',
      'src/b.ts': 'export const b = 2;\n',
      'src/c.ts': 'export const c = 3;\n',
      'src/script.py': 'value = 1\n',
    });
    unlinkSync(join(root, 'src/script.py'));
    commit(root, 'remove last python file');
    prepare(root, baseCommit);
    run(python, [mergeScript, root], root);
    run(process.execPath, [finalizeScript, root], root);

    const graph = JSON.parse(readFileSync(join(root, '.ua', 'knowledge-graph.json'), 'utf-8'));
    expect(graph.project.languages).toEqual(['typescript']);
  });

  it('does not advance the baseline when analyzer output omits a changed file node', () => {
    const { root, baseCommit } = setupRepository({
      'src/a.ts': 'export const a = 1;\n',
      'src/b.ts': 'export const b = 2;\n',
      'src/c.ts': 'export const c = 3;\n',
      'src/d.ts': 'export const d = 4;\n',
    });
    const graphPath = join(root, '.ua', 'knowledge-graph.json');
    const fingerprintPath = join(root, '.ua', 'fingerprints.json');
    const metaPath = join(root, '.ua', 'meta.json');
    const graphBefore = readFileSync(graphPath, 'utf-8');
    const fingerprintsBefore = readFileSync(fingerprintPath, 'utf-8');
    const metaBefore = readFileSync(metaPath, 'utf-8');
    writeProjectFile(root, 'src/a.ts', 'export const renamed = 1;\n');
    commit(root, 'structural change omitted by analyzer');
    prepare(root, baseCommit);

    const intermediate = join(root, '.ua', 'intermediate');
    const retained = JSON.parse(readFileSync(join(intermediate, 'batch-existing.json'), 'utf-8'));
    writeFileSync(
      join(intermediate, 'assembled-graph.json'),
      JSON.stringify(retained),
      'utf-8',
    );
    const result = spawnSync(process.execPath, [finalizeScript, root], {
      cwd: root,
      encoding: 'utf-8',
    });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('missing whole-file nodes for analyzed paths: src/a.ts');
    expect(readFileSync(graphPath, 'utf-8')).toBe(graphBefore);
    expect(readFileSync(fingerprintPath, 'utf-8')).toBe(fingerprintsBefore);
    expect(readFileSync(metaPath, 'utf-8')).toBe(metaBefore);
  });
});

describe('publication failure preserves the baseline', () => {
  function setupSkipRun() {
    const { root, baseCommit } = setupRepository({
      'src/index.js': "const value = require('./a');\nmodule.exports = value;\n",
      'src/a.js': 'module.exports = 1;\n',
      'src/b.js': 'module.exports = 2;\n',
    });
    const { plan } = prepare(root, baseCommit);
    expect(plan.action).toBe('SKIP');
    const dataDir = join(root, '.ua');
    const graphPath = join(dataDir, 'knowledge-graph.json');
    const fingerprintPath = join(dataDir, 'fingerprints.json');
    const metaPath = join(dataDir, 'meta.json');
    const breakMeta = () => {
      if (existsSync(metaPath)) rmSync(metaPath);
      mkdirSync(metaPath);
    };
    return { root, baseCommit, plan, graphPath, fingerprintPath, metaPath, breakMeta };
  }

  it('preserves the previous graph and fingerprints when metadata is not a regular file', () => {
    const f = setupSkipRun();
    const graphBefore = JSON.parse(readFileSync(f.graphPath, 'utf-8'));
    const fingerprintsBefore = JSON.parse(readFileSync(f.fingerprintPath, 'utf-8'));
    f.breakMeta();
    const result = spawnSync(process.execPath, [finalizeScript, f.root], {
      cwd: f.root,
      encoding: 'utf-8',
    });
    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(/EISDIR|not a regular file/);
    expect(JSON.parse(readFileSync(f.graphPath, 'utf-8'))).toEqual(graphBefore);
    expect(JSON.parse(readFileSync(f.fingerprintPath, 'utf-8'))).toEqual(fingerprintsBefore);
  });

  it('requires a full rebuild when the fingerprint baseline disappears after preparation', () => {
    const f = setupSkipRun();
    const graphBefore = readFileSync(f.graphPath, 'utf-8');
    const metaBefore = readFileSync(f.metaPath, 'utf-8');
    rmSync(f.fingerprintPath);
    const result = spawnSync(process.execPath, [finalizeScript, f.root], {
      cwd: f.root,
      encoding: 'utf-8',
    });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('analysis policy requires a full rebuild');
    expect(readFileSync(f.graphPath, 'utf-8')).toBe(graphBefore);
    expect(readFileSync(f.metaPath, 'utf-8')).toBe(metaBefore);
    expect(existsSync(f.fingerprintPath)).toBe(false);
  });

  it('rejects a corrupted fingerprint store before publishing the graph', () => {
    const f = setupSkipRun();
    const graphBefore = JSON.parse(readFileSync(f.graphPath, 'utf-8'));
    const corrupted = 'this is not json{';
    writeFileSync(f.fingerprintPath, corrupted, 'utf-8');
    f.breakMeta();
    const result = spawnSync(process.execPath, [finalizeScript, f.root], {
      cwd: f.root,
      encoding: 'utf-8',
    });
    expect(result.status).toBe(1);
    expect(result.stderr).not.toContain('Rolled back');
    expect(JSON.parse(readFileSync(f.graphPath, 'utf-8'))).toEqual(graphBefore);
    expect(readFileSync(f.fingerprintPath, 'utf-8')).toBe(corrupted);
  });
});
