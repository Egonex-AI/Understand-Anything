import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';

const mcpRoot = resolve('understand-anything-plugin/packages/mcp');
const require = createRequire(join(mcpRoot, 'package.json'));
const { Client } = await import(pathToFileURL(require.resolve('@modelcontextprotocol/sdk/client/index.js')).href);
const { StdioClientTransport } = await import(pathToFileURL(require.resolve('@modelcontextprotocol/sdk/client/stdio.js')).href);
const roots = [];
const clients = [];
afterEach(async () => {
  for (const client of clients.splice(0)) await client.close();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('MCP partial graph consumption', () => {
  it('reports missing coverage even at HEAD and reloads completion after recovery', async () => {
    const root = mkdtempSync(join(tmpdir(), 'ua-mcp-partial-'));
    roots.push(root);
    const git = args => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
    git(['init', '-q']);
    writeFileSync(join(root, '.gitignore'), '.ua/\n');
    writeFileSync(join(root, 'a.ts'), 'export const a = 1;\n');
    writeFileSync(join(root, 'b.ts'), 'export const b = 2;\n');
    git(['add', '.']);
    git(['-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-qm', 'source']);
    mkdirSync(join(root, '.ua'));
    const graphPath = join(root, '.ua', 'knowledge-graph.json');
    const graph = {
      version: '1.0.0',
      project: { name: 'partial-test', languages: ['typescript'], frameworks: [], description: 'Partial analysis', analyzedAt: '2026-12-15', gitCommitHash: git(['rev-parse', 'HEAD']) },
      nodes: [{ id: 'file:a.ts', type: 'file', name: 'a.ts', filePath: 'a.ts', summary: 'Module a', tags: [], complexity: 'simple' }], edges: [], layers: [], tour: [],
      analysis: { version: 1, runId: 'run-1', status: 'partial', expectedFiles: ['a.ts', 'b.ts'], completedFiles: ['a.ts'], failures: [{ stage: 'file-analysis', filePath: 'b.ts', message: 'Agent timed out after two attempts' }] },
    };
    writeFileSync(graphPath, JSON.stringify(graph));
    const client = new Client({ name: 'partial-analysis-test', version: '1.0.0' });
    clients.push(client);
    await client.connect(new StdioClientTransport({ command: process.execPath, args: [join(mcpRoot, 'bin/understand-anything-mcp.mjs')], stderr: 'pipe' }));
    const call = async (name, args = {}) => {
      const result = await client.callTool({ name, arguments: { projectPath: root, ...args } });
      expect(result.isError, JSON.stringify(result)).not.toBe(true);
      return result.content.filter(item => item.type === 'text').map(item => item.text).join('\n');
    };
    const status = await call('understand_status');
    expect(status).toContain('**Freshness:** fresh');
    for (const [name, args] of [['understand_status', {}], ['understand_search', { query: 'a' }], ['understand_explain', { path: 'a.ts' }], ['understand_onboard', {}], ['understand_diff', {}]]) {
      const text = await call(name, args);
      expect(text).toContain('Analysis completeness:** partial');
      expect(text).toContain('1/2');
      expect(text).toContain('b.ts');
      expect(text).toContain('Agent timed out after two attempts');
    }
    const recovered = JSON.parse(readFileSync(graphPath, 'utf8'));
    recovered.nodes.push({ ...graph.nodes[0], id: 'file:b.ts', name: 'b.ts', filePath: 'b.ts' });
    recovered.analysis = { ...recovered.analysis, status: 'complete', completedFiles: ['a.ts', 'b.ts'], failures: [] };
    writeFileSync(graphPath, JSON.stringify(recovered));
    expect(await call('understand_status')).toContain('Analysis completeness:** complete; 2/2');
    expect(await call('understand_search', { query: 'b' })).not.toContain('Analysis completeness:** partial');
  }, 30_000);
});
