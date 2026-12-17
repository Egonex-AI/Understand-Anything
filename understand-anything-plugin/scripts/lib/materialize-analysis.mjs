import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { basename, resolve, relative, isAbsolute } from 'node:path';
import { GraphNodeSchema, GraphEdgeSchema } from '../../packages/core/dist/schema.js';

const fileTypes = { code: ['file'], script: ['file'], config: ['config'], docs: ['document'],
  infra: ['service', 'pipeline', 'resource'], data: ['table', 'schema', 'endpoint'], markup: ['file'] };

export function materializeAnalysis(projectRoot, extraction, annotations) {
  if (!extraction.scriptCompleted || !Array.isArray(extraction.results) || !Array.isArray(annotations.nodes) || !Array.isArray(annotations.edges)) {
    throw new Error('Extraction results and semantic nodes/edges are required');
  }
  const files = new Map();
  const templates = new Map();
  const ambiguous = new Set();
  const add = (node) => {
    if (templates.has(node.id)) ambiguous.add(node.id);
    templates.set(node.id, node);
  };
  const readSource = (filePath) => {
    const path = resolve(projectRoot, filePath);
    const local = relative(resolve(projectRoot), path);
    if (!local || isAbsolute(local) || local === '..' || local.startsWith('../') || local.startsWith('..\\')) throw new Error(`Invalid extraction path: ${filePath}`);
    const bytes = readFileSync(path);
    const digest = createHash('sha256').update(bytes).digest('hex');
    if (extraction.sourceHashes?.[filePath] !== digest) throw new Error(`Source changed after extraction: ${filePath}`);
    return bytes.toString('utf8');
  };
  for (const result of extraction.results) {
    readSource(result.path);
    files.set(result.path, result);
    const types = fileTypes[result.fileCategory];
    if (!types) throw new Error(`Unknown file category: ${result.fileCategory}`);
    for (const type of types) add({ id: `${type}:${result.path}`, type, name: basename(result.path), filePath: result.path });
    for (const [field, nodeType] of [['functions', 'function'], ['classes', 'class']]) {
      for (const declaration of result[field] ?? []) {
        add({ id: `${nodeType}:${result.path}:${declaration.name}`, type: nodeType, name: declaration.name,
          filePath: result.path, lineRange: [declaration.startLine, declaration.endLine] });
      }
    }
  }
  for (const path of extraction.filesSkipped ?? []) {
    const content = readSource(path);
    files.set(path, { totalLines: content.split('\n').length - Number(content.endsWith('\n')) });
  }
  const semanticFailures = annotations.failures ?? [];
  if (!Array.isArray(semanticFailures)) throw new Error('Semantic failures must be an array');
  for (const failure of semanticFailures) {
    if (!failure || failure.stage !== 'file-analysis' || !files.has(failure.filePath) ||
        typeof failure.message !== 'string' || !failure.message.trim()) {
      throw new Error('Semantic failures require a selected file, file-analysis stage, and a message');
    }
  }
  const failures = [...(extraction.failures ?? []), ...semanticFailures];
  for (const failure of failures) files.delete(failure.filePath);
  const seen = new Set();
  const nodes = annotations.nodes.map((annotation) => {
    if (seen.has(annotation.id)) throw new Error(`Duplicate semantic node: ${annotation.id}`);
    seen.add(annotation.id);
    const template = ambiguous.has(annotation.id) ? undefined : templates.get(annotation.id);
    if (template) {
      for (const field of ['id', 'type', 'name', 'filePath', 'lineRange']) {
        if (annotation[field] !== undefined && JSON.stringify(annotation[field]) !== JSON.stringify(template[field])) {
          throw new Error(`Semantic annotation changes structural ${field}: ${annotation.id}`);
        }
      }
    }
    const node = GraphNodeSchema.parse({ ...template, ...annotation });
    if (!node.summary.trim() || !node.name.trim()) throw new Error(`Node needs a name and semantic summary: ${node.id}`);
    const file = files.get(node.filePath);
    if (!file) throw new Error(`Node is outside successful extraction results: ${node.id}`);
    if (node.lineRange && (node.lineRange.some((line) => !Number.isSafeInteger(line)) || node.lineRange[0] < 1 || node.lineRange[1] < node.lineRange[0] || node.lineRange[1] > file.totalLines)) {
      throw new Error(`Node has an invalid source range: ${node.id}`);
    }
    return node;
  });
  const wholeFiles = new Map();
  for (const node of nodes) {
    if (node.id === `${node.type}:${node.filePath}`) {
      if (wholeFiles.has(node.filePath)) throw new Error(`Multiple whole-file nodes: ${node.filePath}`);
      wholeFiles.set(node.filePath, node.id);
    }
  }
  for (const path of files.keys()) if (!wholeFiles.has(path)) throw new Error(`Missing whole-file annotation: ${path}`);
  const edges = annotations.edges.map((edge) => GraphEdgeSchema.parse(edge));
  const parents = new Set(edges.filter((edge) => edge.type === 'contains').map((edge) => edge.target));
  for (const node of nodes) {
    if (templates.has(node.id) && ['function', 'class'].includes(node.type) && !parents.has(node.id)) {
      edges.push({ source: wholeFiles.get(node.filePath), target: node.id, type: 'contains', direction: 'forward', weight: 1 });
    }
  }
  return { nodes, edges, failures };
}
