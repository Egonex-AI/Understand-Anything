import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { KnowledgeGraphSchema } from '../../packages/core/dist/schema.js';

const missing = Symbol('missing');
const systemTags = new Set(['curated', 'needs-review']);
const own = (value, key) => Object.hasOwn(value, key) ? value[key] : missing;
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const set = (record, key, value) => Object.defineProperty(record, key, { value, enumerable: true, writable: true, configurable: true });
const equal = isDeepStrictEqual;
const keyOf = value => JSON.stringify(value, (_, item) => object(item)
  ? Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]])) : item);
const unique = values => [...new Map(values.map(value => [keyOf(value), value])).values()];
export const edgeKey = edge => JSON.stringify([edge.source, edge.target, edge.type, edge.direction]);

export function cleanGraph(graph) {
  return { ...graph, nodes: graph.nodes.map(node => ({ ...node, tags: node.tags.filter(tag => !systemTags.has(tag)) })) };
}

export function validateDomainGraph(graph, label = 'domain graph') {
  const result = KnowledgeGraphSchema.safeParse(graph);
  if (!result.success) throw new Error(`${label}: ${result.error.message}`);
  const nodes = new Map();
  for (const node of graph.nodes) {
    if (!node.id || nodes.has(node.id)) throw new Error(`${label}: duplicate or empty node ID ${node.id}`);
    if (!['domain', 'flow', 'step'].includes(node.type)) throw new Error(`${label}: unsupported domain node ${node.id}`);
    if (node.filePath !== undefined && (path.isAbsolute(node.filePath) || path.win32.isAbsolute(node.filePath)
      || node.filePath.split(/[\\/]/).includes('..'))) throw new Error(`${label}: filePath must stay inside the project: ${node.id}`);
    if (node.lineRange && (!node.lineRange.every(value => Number.isSafeInteger(value) && value >= 0)
      || node.lineRange[0] > node.lineRange[1])) throw new Error(`${label}: invalid lineRange: ${node.id}`);
    nodes.set(node.id, node);
  }
  const keys = new Set(), parentedFlows = new Set(), parentedSteps = new Set();
  for (const edge of graph.edges) {
    const key = edgeKey(edge);
    if (keys.has(key)) throw new Error(`${label}: duplicate edge ${key}`);
    keys.add(key);
    if (!nodes.has(edge.source) || !nodes.has(edge.target)) throw new Error(`${label}: dangling edge ${key}`);
    if (edge.type === 'contains_flow' || edge.type === 'flow_step') {
      const [source, target] = edge.type === 'contains_flow' ? ['domain', 'flow'] : ['flow', 'step'];
      if (nodes.get(edge.source).type !== source || nodes.get(edge.target).type !== target || edge.direction !== 'forward') {
        throw new Error(`${label}: invalid hierarchy edge ${key}`);
      }
      (target === 'flow' ? parentedFlows : parentedSteps).add(edge.target);
    }
  }
  for (const node of nodes.values()) {
    if (node.type === 'flow' && !parentedFlows.has(node.id)) throw new Error(`${label}: flow has no domain: ${node.id}`);
    if (node.type === 'step' && !parentedSteps.has(node.id)) throw new Error(`${label}: step has no flow: ${node.id}`);
  }
  for (const group of [...graph.layers, ...graph.tour, ...graph.layers.flatMap(layer => layer.containerLabels ?? [])]) {
    if (!Array.isArray(group.nodeIds) || group.nodeIds.some(id => !nodes.has(id))) throw new Error(`${label}: dangling layer or tour reference`);
  }
  return graph;
}

function normalized(graph) {
  const { nodes, edges, ...metadata } = cleanGraph(graph);
  const flowOrder = Object.fromEntries(nodes.filter(node => node.type === 'flow').map(node => [node.id, edges.filter(edge => edge.type === 'flow_step' && edge.source === node.id).map(edgeKey)]));
  return { metadata, nodes: Object.fromEntries(nodes.map(node => [node.id, node])), edges: Object.fromEntries(edges.map(edge => [edgeKey(edge), edge])), flowOrder };
}

function denormalized(graph) {
  return { ...graph.metadata, nodes: Object.values(graph.nodes), edges: Object.values(graph.edges) };
}

// 只记录用户本次改动；生成器增加的字段不会在下次 capture 时变成人工字段。
function editPatch(previous, before, after, baseline) {
  if (equal(before, after)) return previous;
  if (equal(after, baseline)) return undefined;
  if (after === missing) return { kind: 'remove' };
  if ((object(before) || before === missing) && object(after) && previous?.kind !== 'set') {
    const beforeFields = object(before) ? before : {};
    const fields = new Map(Object.entries(previous?.kind === 'object' ? previous.fields : {}));
    for (const key of new Set([...Object.keys(beforeFields), ...Object.keys(after)])) {
      if (equal(own(beforeFields, key), own(after, key))) continue;
      const patch = editPatch(fields.get(key), own(beforeFields, key), own(after, key), object(baseline) ? own(baseline, key) : missing);
      if (patch) fields.set(key, patch); else fields.delete(key);
    }
    return fields.size ? { kind: 'object', fields: Object.fromEntries(fields) } : undefined;
  }
  if ((Array.isArray(before) || before === missing) && Array.isArray(after)) {
    const beforeItems = Array.isArray(before) ? before : [];
    const beforeKeys = new Set(beforeItems.map(keyOf)), afterKeys = new Set(after.map(keyOf));
    const added = after.filter(item => !beforeKeys.has(keyOf(item)));
    const removed = beforeItems.filter(item => !afterKeys.has(keyOf(item)));
    const addedKeys = new Set(added.map(keyOf)), removedKeys = new Set(removed.map(keyOf));
    return {
      kind: 'array',
      added: unique([...(previous?.kind === 'array' ? previous.added : []).filter(item => !removedKeys.has(keyOf(item))), ...added]),
      removed: unique([...(previous?.kind === 'array' ? previous.removed : []).filter(item => !addedKeys.has(keyOf(item))), ...removed]),
      order: after,
    };
  }
  return { kind: 'set', value: after };
}

function applyPatch(value, patch) {
  if (!patch) return value;
  if (patch.kind === 'remove') return missing;
  if (patch.kind === 'set') return patch.value;
  if (patch.kind === 'object') {
    const fields = new Map(Object.entries(object(value) ? value : {}));
    for (const [key, child] of Object.entries(patch.fields)) {
      const next = applyPatch(fields.has(key) ? fields.get(key) : missing, child);
      if (next === missing) fields.delete(key); else fields.set(key, next);
    }
    return Object.fromEntries(fields);
  }
  const removed = new Set(patch.removed.map(keyOf));
  const items = new Map(unique([...(Array.isArray(value) ? value : []).filter(item => !removed.has(keyOf(item))), ...patch.added]).map(item => [keyOf(item), item]));
  const ordered = patch.order.filter(item => items.has(keyOf(item)));
  return unique([...ordered, ...items.values()]);
}

function collectionPatch(state, collection) {
  return state.patch?.fields?.[collection]?.fields ?? {};
}

function protectedContent(state, graph) {
  const nodes = new Map(graph.nodes.map(node => [node.id, node]));
  const edges = new Map(graph.edges.map(edge => [edgeKey(edge), edge]));
  const selectedNodes = new Set(Object.entries(collectionPatch(state, 'nodes')).filter(([, patch]) => patch.kind !== 'remove').map(([id]) => id));
  const selectedEdges = new Set(Object.entries(collectionPatch(state, 'edges')).filter(([, patch]) => patch.kind !== 'remove').map(([key]) => key));
  const ownedFlows = new Set();
  for (const [id, patch] of Object.entries(collectionPatch(state, 'flowOrder'))) if (patch.kind !== 'remove' && nodes.has(id)) ownedFlows.add(id);
  for (const id of selectedNodes) if (nodes.get(id)?.type === 'flow') ownedFlows.add(id);
  for (const key of Object.keys(collectionPatch(state, 'edges'))) {
    const [source, target, type, direction] = JSON.parse(key);
    const edge = edges.get(key) ?? state.protected.edges[key] ?? { source, target, type, direction };
    if (edge?.type === 'flow_step' && nodes.has(edge.source)) ownedFlows.add(edge.source);
  }
  for (const id of ownedFlows) selectedNodes.add(id);
  let changed = true;
  while (changed) {
    const count = selectedNodes.size + selectedEdges.size;
    for (const edge of edges.values()) {
      if ((edge.type === 'flow_step' && ownedFlows.has(edge.source))
        || (['contains_flow', 'flow_step'].includes(edge.type) && selectedNodes.has(edge.target))) selectedEdges.add(edgeKey(edge));
      if (selectedEdges.has(edgeKey(edge))) { selectedNodes.add(edge.source); selectedNodes.add(edge.target); }
    }
    changed = count !== selectedNodes.size + selectedEdges.size;
  }
  return {
    ownedFlows: [...ownedFlows],
    protected: {
      nodes: Object.fromEntries([...selectedNodes].filter(id => nodes.has(id)).map(id => [id, nodes.get(id)])),
      edges: Object.fromEntries([...selectedEdges].filter(key => edges.has(key)).map(key => [key, edges.get(key)])),
    },
  };
}

export function initialState(graph, preserveExisting = false) {
  validateDomainGraph(graph);
  const clean = cleanGraph(graph);
  const state = { version: 2, generated: clean, published: clean, patch: null, protected: { nodes: {}, edges: {} }, ownedFlows: [], log: [] };
  if (preserveExisting) {
    const baseline = normalized(clean);
    baseline.metadata = {};
    baseline.nodes = {};
    baseline.edges = {};
    state.patch = editPatch(undefined, baseline, normalized(clean), baseline) ?? null;
    Object.assign(state, protectedContent(state, clean));
  }
  return state;
}

export function captureGraph(previous, graph, note = null) {
  validateDomainGraph(graph, 'edited domain graph');
  const clean = cleanGraph(graph);
  const state = structuredClone(previous);
  state.patch = editPatch(state.patch, normalized(state.published), normalized(clean), normalized(state.generated)) ?? null;
  Object.assign(state, protectedContent(state, clean));
  state.published = decorate(clean, state);
  state.log.push({ at: new Date().toISOString(), action: 'capture', note });
  return state;
}

export function decorate(graph, state) {
  const curated = new Set(Object.keys(state.protected.nodes));
  return { ...graph, nodes: graph.nodes.map(node => ({ ...node, tags: [...node.tags.filter(tag => !systemTags.has(tag)), ...(curated.has(node.id) ? ['curated'] : [])] })) };
}

export function mergeGenerated(previous, generated) {
  validateDomainGraph(generated, 'generated domain graph');
  const state = structuredClone(previous);
  const fresh = normalized(generated);
  const ownedFlows = new Set(state.ownedFlows);
  for (const [id, node] of Object.entries(state.protected.nodes)) if (!Object.hasOwn(fresh.nodes, id)) set(fresh.nodes, id, node);
  for (const [key, edge] of Object.entries(state.protected.edges)) {
    if (!Object.hasOwn(fresh.edges, key) || (edge.type === 'flow_step' && ownedFlows.has(edge.source))) fresh.edges[key] = edge;
    if (edge.type === 'flow_step' && ownedFlows.has(edge.source)) set(fresh.nodes, edge.target, state.protected.nodes[edge.target]);
  }
  const merged = applyPatch(fresh, state.patch);
  const detachedGeneratedNodes = [];
  for (const [key, edge] of Object.entries(merged.edges)) {
    if ((edge.type === 'flow_step' && ownedFlows.has(edge.source) && !Object.hasOwn(state.protected.edges, key))
      || !Object.hasOwn(merged.nodes, edge.source) || !Object.hasOwn(merged.nodes, edge.target)) {
      if (Object.hasOwn(state.protected.edges, key)) throw new Error(`Curated edge lost an endpoint: ${key}`);
      if (['contains_flow', 'flow_step'].includes(edge.type)) detachedGeneratedNodes.push(edge.target);
      delete merged.edges[key];
    }
  }
  // 沿已删除的层级清理生成内容；人工引用必须完整保留。
  for (const id of detachedGeneratedNodes) {
    if (!Object.hasOwn(merged.nodes, id)) continue;
    const parentType = merged.nodes[id].type === 'flow' ? 'contains_flow' : 'flow_step';
    if (Object.values(merged.edges).some(edge => edge.type === parentType && edge.target === id)) continue;
    if (Object.hasOwn(state.protected.nodes, id)) throw new Error(`Curated node lost its parent: ${id}`);
    delete merged.nodes[id];
    for (const [key, edge] of Object.entries(merged.edges)) {
      if (edge.source !== id && edge.target !== id) continue;
      if (Object.hasOwn(state.protected.edges, key)) throw new Error(`Curated edge lost an endpoint: ${key}`);
      if (['contains_flow', 'flow_step'].includes(edge.type)) detachedGeneratedNodes.push(edge.target);
      delete merged.edges[key];
    }
  }
  const output = denormalized(merged);
  const ownedStepKeys = Object.entries(state.protected.edges).filter(([, edge]) => edge.type === 'flow_step' && ownedFlows.has(edge.source)).map(([key]) => key);
  const ownedStepSet = new Set(ownedStepKeys);
  output.edges = [...output.edges.filter(edge => !ownedStepSet.has(edgeKey(edge))), ...ownedStepKeys.map(key => merged.edges[key]).filter(Boolean)];
  validateDomainGraph(output, 'merged domain graph');
  state.generated = cleanGraph(generated);
  Object.assign(state, protectedContent(state, output));
  state.published = decorate(output, state);
  state.log.push({ at: new Date().toISOString(), action: 'apply' });
  return state;
}

export function graphsEqual(left, right) { return equal(normalized(left), normalized(right)); }

export function validateState(state) {
  if (!object(state) || state.version !== 2 || !object(state.protected) || !object(state.protected.nodes)
    || !object(state.protected.edges) || !Array.isArray(state.ownedFlows) || !state.ownedFlows.every(id => typeof id === 'string')
    || !Array.isArray(state.log)) throw new Error('Unsupported or malformed domain-curated.json; keep the file and repair it before publishing.');
  validateDomainGraph(state.generated, 'stored generated baseline');
  validateDomainGraph(state.published, 'stored published graph');
  function checkPatch(patch) {
    if (!object(patch)) throw new Error('Invalid curation patch');
    if (patch.kind === 'remove') return;
    if (patch.kind === 'set' && Object.hasOwn(patch, 'value')) return;
    if (patch.kind === 'array' && ['added', 'removed', 'order'].every(key => Array.isArray(patch[key]))) return;
    if (patch.kind === 'object' && object(patch.fields)) { Object.values(patch.fields).forEach(checkPatch); return; }
    throw new Error('Invalid curation patch');
  }
  if (state.patch !== null) checkPatch(state.patch);
  const expected = protectedContent(state, cleanGraph(state.published));
  if (!equal(expected.protected, state.protected) || !equal(expected.ownedFlows, state.ownedFlows)) throw new Error('Curation ownership does not match the published graph');
  if (!graphsEqual(mergeGenerated(state, state.generated).published, state.published)) throw new Error('Curation patches do not reproduce the published graph');
  return state;
}
