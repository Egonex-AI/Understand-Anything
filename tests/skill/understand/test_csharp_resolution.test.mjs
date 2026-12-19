import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const skill = resolve(dirname(fileURLToPath(import.meta.url)), '../../../understand-anything-plugin/skills/understand');
const roots = [];
const python = process.platform === 'win32' ? 'python' : 'python3';

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function analyze(sources, prepared = false) {
  const root = mkdtempSync(join(tmpdir(), 'ua-csharp-resolution-'));
  roots.push(root);
  for (const [path, content] of Object.entries(sources)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  }
  const files = Object.keys(sources).map(path => ({ path, language: path.endsWith('.cs') ? 'csharp' : 'xml', fileCategory: path.endsWith('.cs') ? 'code' : 'config' }));
  const input = join(root, 'input.json');
  const imports = join(root, 'imports.json');
  const structure = join(root, 'ua-file-extract-results-csharp.json');
  writeFileSync(input, JSON.stringify({ projectRoot: root, files, batchFiles: files.filter(file => file.fileCategory === 'code'), batchImportData: {} }));
  for (const [script, output] of [['extract-import-map.mjs', imports], ['extract-structure.mjs', structure]]) {
    const run = spawnSync(process.execPath, [join(skill, script), input, output], { encoding: 'utf8' });
    expect(run.status, run.stderr).toBe(0);
  }
  if (prepared) {
    const scan = join(root, 'scan.json');
    const batches = join(root, '.ua/intermediate/batches.json');
    mkdirSync(dirname(batches), { recursive: true });
    for (const args of [
      [join(skill, 'scan-project.mjs'), root, scan],
      [join(skill, 'compute-batches.mjs'), root, `--scan-result=${scan}`, `--output=${batches}`],
      [join(skill, 'prepare-structure.mjs'), root, '1'],
    ]) {
      const run = spawnSync(process.execPath, args, { encoding: 'utf8' });
      expect(run.status, run.stderr).toBe(0);
    }
  }
  const graph = { nodes: files.map(file => ({ id: `file:${file.path}`, type: 'file', name: file.path, filePath: file.path, tags: [] })), edges: [] };
  const run = spawnSync(python, ['-c', `import importlib.util, json, sys
from pathlib import Path
spec = importlib.util.spec_from_file_location("merger", sys.argv[1])
merger = importlib.util.module_from_spec(spec)
spec.loader.exec_module(merger)
graph = json.load(sys.stdin)
stats, messages = merger.link_csharp_deterministic_edges(graph, Path(sys.argv[2]), Path(sys.argv[2]))
print(json.dumps({"graph": graph, "stats": stats}))
`, join(skill, 'merge-batch-graphs.py'), root], { input: JSON.stringify(graph), encoding: 'utf8' });
  expect(run.status, run.stderr).toBe(0);
  return { ...JSON.parse(run.stdout), imports: JSON.parse(readFileSync(imports, 'utf8')).importMap };
}

function hasEdge(result, source, target, type) {
  const nodes = new Map(result.graph.nodes.map(node => [node.id, node]));
  return result.graph.edges.some(edge => edge.type === type && nodes.get(edge.source)?.filePath === source && nodes.get(edge.target)?.filePath === target);
}

const model = 'namespace Shared;\npublic class Model {\n public void Act() {}\n}\n';
const client = 'namespace Shared;\npublic class Client {\n private Model model;\n public void Execute() { model.Act(); }\n}\n';

describe('C# project-aware extraction and deterministic linking', () => {
  it('keeps unrelated projects out of local type resolution', () => {
    const result = analyze({
      'alpha/Alpha.csproj': '<Project Sdk="Microsoft.NET.Sdk" />',
      'beta/Beta.csproj': '<Project Sdk="Microsoft.NET.Sdk" />',
      'alpha/Model.cs': model,
      'beta/Model.cs': model,
      'alpha/Client.cs': client,
    });
    expect(result.imports['alpha/Client.cs']).toEqual(['alpha/Model.cs']);
    expect(hasEdge(result, 'alpha/Client.cs', 'alpha/Model.cs', 'depends_on')).toBe(true);
    expect(hasEdge(result, 'alpha/Client.cs', 'alpha/Model.cs', 'calls')).toBe(true);
    expect(hasEdge(result, 'alpha/Client.cs', 'beta/Model.cs', 'calls')).toBe(false);
  });

  it.each([
    ['<ProjectReference Include="..\\beta\\Beta.csproj" />', true],
    ['<ProjectReference Include="../beta/Beta.csproj"><ReferenceOutputAssembly>false</ReferenceOutputAssembly></ProjectReference>', false],
    ['<ProjectReference Include="../beta/Beta.csproj"><ReferenceOutputAssembly><![CDATA[false]]></ReferenceOutputAssembly></ProjectReference>', false],
    ['<ProjectReference Include="../beta/Beta.csproj" Condition="false" />', false],
  ])('honors project reference visibility: %s', (reference, visible) => {
    const result = analyze({
      'alpha/Alpha.csproj': `<Project xmlns="http://schemas.microsoft.com/developer/msbuild/2003"><ItemGroup>${reference}</ItemGroup></Project>`,
      'beta/Beta.csproj': '<Project />',
      'gamma/Gamma.csproj': '<Project />',
      'beta/Model.cs': model,
      'gamma/Model.cs': model,
      'alpha/Client.cs': client,
    });
    expect(result.imports['alpha/Client.cs']).toEqual(visible ? ['beta/Model.cs'] : []);
    expect(hasEdge(result, 'alpha/Client.cs', 'beta/Model.cs', 'depends_on')).toBe(visible);
    expect(hasEdge(result, 'alpha/Client.cs', 'beta/Model.cs', 'calls')).toBe(visible);
  });

  it('follows transitive references without importing unrelated duplicate types', () => {
    const result = analyze({
      'alpha/Alpha.csproj': '<Project><ItemGroup><ProjectReference Include="../bridge/Bridge.csproj" /></ItemGroup></Project>',
      'bridge/Bridge.csproj': '<Project><ItemGroup><ProjectReference Include="../beta/Beta.csproj" /></ItemGroup></Project>',
      'beta/Beta.csproj': '<Project />',
      'gamma/Gamma.csproj': '<Project />',
      'alpha/Client.cs': client,
      'beta/Model.cs': model,
      'gamma/Model.cs': model,
    });
    expect(result.imports['alpha/Client.cs']).toEqual(['beta/Model.cs']);
    expect(hasEdge(result, 'alpha/Client.cs', 'beta/Model.cs', 'calls')).toBe(true);
  });

  it.each([false, true])('preserves exact generic arity including nested type arguments (prepared=%s)', prepared => {
    const result = analyze({
      'Project.csproj': '<Project />',
      'One.cs': 'namespace Shared;\npublic class Container<Value> {\n public void Act() {}\n}\n',
      'Two.cs': 'namespace Shared;\npublic class Container<Key, Value> {\n public void Act() {}\n}\n',
      'Client.cs': 'namespace Shared;\npublic class Client {\n Container<int> first;\n Container<int, string> second;\n Container<Container<int, string>> nested;\n public void Execute() { first.Act(); second.Act(); nested.Act(); }\n}\n',
    }, prepared);
    expect(result.imports['Client.cs']).toEqual(['One.cs', 'Two.cs']);
    for (const target of ['One.cs', 'Two.cs']) {
      expect(hasEdge(result, 'Client.cs', target, 'depends_on')).toBe(true);
      expect(hasEdge(result, 'Client.cs', target, 'calls')).toBe(true);
    }
    expect(result.stats.callsReceiverTypeAmbiguous).toBe(0);
  });

  it.each([false, true])('resolves static receivers and using static without treating local receivers as types (prepared=%s)', prepared => {
    const result = analyze({
      'Project.csproj': '<Project />',
      'StaticApi.cs': 'namespace Shared;\npublic static class StaticApi {\n public static void Run() {}\n}\n',
      'Direct.cs': 'namespace Shared;\npublic class Direct {\n public void Execute() { StaticApi.Run(); }\n}\n',
      'Using.cs': 'using static Shared.StaticApi;\nnamespace Shared;\npublic class Using {\n public void Execute() { Run(); }\n}\n',
      'Shadow.cs': 'namespace Shared;\npublic class Shadow {\n public void Execute() { dynamic StaticApi = null; StaticApi.Run(); }\n}\n',
      'Property.cs': 'namespace Shared;\npublic class Property {\n public dynamic StaticApi { get; set; }\n public void Execute() { StaticApi.Run(); }\n}\n',
    }, prepared);
    for (const source of ['Direct.cs', 'Using.cs']) {
      expect(result.imports[source]).toEqual(['StaticApi.cs']);
      expect(hasEdge(result, source, 'StaticApi.cs', 'calls')).toBe(true);
    }
    expect(result.imports['Shadow.cs']).toEqual([]);
    expect(hasEdge(result, 'Shadow.cs', 'StaticApi.cs', 'calls')).toBe(false);
    expect(result.imports['Property.cs']).toEqual([]);
    expect(hasEdge(result, 'Property.cs', 'StaticApi.cs', 'calls')).toBe(false);
  });
});
