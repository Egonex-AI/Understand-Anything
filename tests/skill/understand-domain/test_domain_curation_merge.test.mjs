import { describe, expect, it } from 'vitest';
import { captureGraph, cleanGraph, edgeKey, graphsEqual, initialState, mergeGenerated, validateDomainGraph, validateState } from '../../../understand-anything-plugin/skills/understand-domain/domain-curation-merge.mjs';
import { generated, node, removeNode } from './curation-fixtures.mjs';

describe('domain curation ownership and three-way merging', () => {
  it('keeps manual nested fields and deletions while accepting fresh unedited fields', () => {
    let state = initialState(generated());
    const edited = generated();
    node(edited, 'domain:checkout').summary = 'Manual summary';
    node(edited, 'domain:checkout').domainMeta.details.owner = 'reviewers';
    delete node(edited, 'domain:checkout').domainMeta.entities;
    state = captureGraph(state, edited);
    const fresh = generated();
    node(fresh, 'domain:checkout').name = 'Fresh name';
    node(fresh, 'domain:checkout').domainMeta.details.limit = 2;
    node(fresh, 'domain:checkout').domainMeta.details.newField = true;
    state = mergeGenerated(state, fresh);
    expect(node(state.published, 'domain:checkout')).toMatchObject({ name: 'Fresh name', summary: 'Manual summary', domainMeta: { details: { owner: 'reviewers', limit: 2, newField: true } } });
    expect(node(state.published, 'domain:checkout').domainMeta).not.toHaveProperty('entities');
    expect(validateState(state)).toBe(state);
  });

  it('preserves list removals across absence and return without freezing generated additions', () => {
    let state = initialState(generated());
    const edited = generated();
    node(edited, 'domain:checkout').domainMeta.businessRules = ['Generic rule', 'Manual rule'];
    state = captureGraph(state, edited);
    const fresh = generated();
    node(fresh, 'domain:checkout').domainMeta.businessRules = ['Generic rule', 'New finding'];
    state = mergeGenerated(state, fresh);
    state = captureGraph(state, state.published);
    const next = generated();
    node(next, 'domain:checkout').domainMeta.businessRules = ['Generic rule', 'Wrong rule', 'Replacement finding'];
    state = mergeGenerated(state, next);
    expect(node(state.published, 'domain:checkout').domainMeta.businessRules).toEqual(['Generic rule', 'Manual rule', 'Replacement finding']);
    expect(validateState(state)).toBe(state);
  });

  it('allows reverting scalar edits and restoring tombstoned nodes', () => {
    let state = initialState(generated());
    const edited = generated();
    node(edited, 'flow:pay').summary = 'Manual';
    removeNode(edited, 'step:pay:verify');
    state = captureGraph(state, edited);
    state = captureGraph(state, generated());
    const fresh = generated();
    node(fresh, 'flow:pay').summary = 'Fresh';
    state = mergeGenerated(state, fresh);
    expect(node(state.published, 'flow:pay').summary).toBe('Fresh');
    expect(node(state.published, 'step:pay:verify')).toBeDefined();
    expect(state.patch).toBeNull();
    expect(state.ownedFlows).toEqual([]);
  });

  it('merges new generated facts into metadata first introduced by a human', () => {
    let state = initialState(generated());
    const edited = generated();
    node(edited, 'domain:checkout').domainMeta.review = { notes: ['Human observation'], owner: 'Human' };
    state = captureGraph(state, edited);
    const fresh = generated();
    node(fresh, 'domain:checkout').domainMeta.review = { notes: ['Fresh observation'], checked: true };
    state = mergeGenerated(state, fresh);
    expect(node(state.published, 'domain:checkout').domainMeta.review).toEqual({ notes: ['Human observation', 'Fresh observation'], owner: 'Human', checked: true });
    expect(validateState(state)).toBe(state);
  });

  it('retains manually removed nodes when the generator omits and later restores them', () => {
    let state = initialState(generated());
    const edited = generated();
    removeNode(edited, 'step:pay:verify');
    state = captureGraph(state, edited);
    state = mergeGenerated(state, edited);
    state = captureGraph(state, state.published);
    state = mergeGenerated(state, generated());
    expect(node(state.published, 'step:pay:verify')).toBeUndefined();
    expect(validateState(state)).toBe(state);
  });

  it('keeps a modified step and its complete ancestor chain when generation renames everything', () => {
    let state = initialState(generated());
    const edited = generated();
    node(edited, 'step:pay:open').summary = 'Human verified implementation';
    state = captureGraph(state, edited);
    const fresh = generated();
    fresh.nodes = [{ ...fresh.nodes[0], id: 'domain:new' }];
    fresh.edges = [];
    state = mergeGenerated(state, fresh);
    expect(node(state.published, 'step:pay:open').summary).toBe('Human verified implementation');
    expect(node(state.published, 'flow:pay')).toBeDefined();
    expect(node(state.published, 'domain:checkout')).toBeDefined();
    expect(state.published.edges.map(edgeKey)).toContain(edgeKey(edited.edges[1]));
    expect(validateDomainGraph(state.published)).toBe(state.published);
  });

  it('preserves edge-only edits and both endpoints across generator removal', () => {
    let state = initialState(generated());
    const edited = generated();
    edited.edges[0].description = 'Human classification';
    state = captureGraph(state, edited);
    const fresh = generated();
    fresh.nodes = [];
    fresh.edges = [];
    state = mergeGenerated(state, fresh);
    expect(state.published.edges.find(edge => edge.type === 'contains_flow').description).toBe('Human classification');
    expect(validateState(state)).toBe(state);
  });

  it('keeps deleted domains removed when later generations discover new descendants', () => {
    let state = initialState(generated());
    const edited = generated();
    edited.nodes = [];
    edited.edges = [];
    state = captureGraph(state, edited);
    const fresh = generated();
    fresh.nodes.push({ ...node(fresh, 'flow:pay'), id: 'flow:new' });
    fresh.nodes.push({ ...node(fresh, 'step:pay:open'), id: 'step:new' });
    fresh.edges.push({ source: 'flow:pay', target: 'step:new', type: 'flow_step', direction: 'forward', weight: 1 });
    fresh.edges.push({ source: 'domain:checkout', target: 'flow:new', type: 'contains_flow', direction: 'forward', weight: 1 });
    fresh.edges.push({ source: 'flow:new', target: 'step:new', type: 'flow_step', direction: 'forward', weight: 1 });
    state = mergeGenerated(state, fresh);
    expect(state.published.nodes).toEqual([]);
    expect(state.published.edges).toEqual([]);
    expect(validateState(state)).toBe(state);
  });

  it('retains an independently curated step through its remaining parent after a domain deletion', () => {
    const baseline = generated();
    baseline.nodes.push({ ...node(baseline, 'domain:checkout'), id: 'domain:other' });
    baseline.nodes.push({ ...node(baseline, 'flow:pay'), id: 'flow:other' });
    baseline.edges.push({ source: 'domain:other', target: 'flow:other', type: 'contains_flow', direction: 'forward', weight: 1 });
    baseline.edges.push({ source: 'flow:other', target: 'step:pay:open', type: 'flow_step', direction: 'forward', weight: 1 });
    let state = initialState(baseline);
    const edited = structuredClone(baseline);
    node(edited, 'step:pay:open').summary = 'Independently verified shared operation';
    state = captureGraph(state, edited);
    removeNode(edited, 'domain:checkout');
    removeNode(edited, 'flow:pay');
    removeNode(edited, 'step:pay:verify');
    state = captureGraph(state, edited);
    state = mergeGenerated(state, baseline);
    expect(node(state.published, 'step:pay:open').summary).toBe('Independently verified shared operation');
    expect(node(state.published, 'domain:checkout')).toBeUndefined();
    expect(state.published.edges.find(edge => edge.source === 'flow:other').target).toBe('step:pay:open');
    expect(validateState(state)).toBe(state);
  });

  it('rejects edits that leave a curated step without a parent', () => {
    const baseline = generated();
    node(baseline, 'step:pay:open').summary = 'Human evidence';
    const state = captureGraph(initialState(generated()), baseline);
    const invalid = structuredClone(state.published);
    removeNode(invalid, 'flow:pay');
    expect(() => captureGraph(state, invalid)).toThrow(/step has no flow/);
    expect(node(state.published, 'step:pay:open').summary).toBe('Human evidence');
  });

  it('keeps owned flow steps and discards only newly generated unreferenced steps', () => {
    let state = initialState(generated());
    const edited = generated();
    node(edited, 'flow:pay').summary = 'Curated sequence';
    state = captureGraph(state, edited);
    const fresh = generated();
    removeNode(fresh, 'step:pay:open');
    node(fresh, 'step:pay:verify').summary = 'Generator changed curated sequence';
    fresh.edges.find(edge => edge.type === 'flow_step').weight = 0.1;
    fresh.nodes.push({ ...node(fresh, 'step:pay:verify'), id: 'step:new' });
    fresh.edges.push({ source: 'flow:pay', target: 'step:new', type: 'flow_step', direction: 'forward', weight: 0.7 });
    state = mergeGenerated(state, fresh);
    expect(node(state.published, 'step:pay:open')).toBeDefined();
    expect(node(state.published, 'step:new')).toBeUndefined();
    expect(node(state.published, 'step:pay:verify').summary).toBe('Wrong step');
    expect(state.published.edges.filter(edge => edge.type === 'flow_step')).toEqual(edited.edges.filter(edge => edge.type === 'flow_step'));
  });

  it('retains a manual step ordering when the graph uses tied ordering weights', () => {
    const baseline = generated();
    baseline.edges.filter(edge => edge.type === 'flow_step').forEach(edge => { edge.weight = 0.5; });
    const edited = structuredClone(baseline);
    edited.edges = [edited.edges[0], edited.edges[2], edited.edges[1]];
    let state = captureGraph(initialState(baseline), edited);
    state = mergeGenerated(state, baseline);
    expect(state.published.edges.filter(edge => edge.type === 'flow_step').map(edge => edge.target)).toEqual(['step:pay:verify', 'step:pay:open']);
    expect(validateState(state)).toBe(state);
  });

  it('preserves metadata, edge extension fields and collision-free directed identities', () => {
    let state = initialState(generated());
    const edited = generated();
    edited.review = { owner: 'Human', notes: ['Verified'] };
    edited.edges[0].review = { checked: true };
    edited.nodes.push({ ...edited.nodes[0], id: 'domain:other' });
    edited.edges.push({ source: 'domain:checkout', target: 'domain:other', type: 'cross_domain', direction: 'forward', weight: 1 });
    edited.edges.push({ source: 'domain:checkout', target: 'domain:other', type: 'cross_domain', direction: 'backward', weight: 1 });
    state = captureGraph(state, edited);
    state = mergeGenerated(state, generated());
    expect(state.published.review).toEqual(edited.review);
    expect(state.published.edges[0].review).toEqual({ checked: true });
    expect(state.published.edges.filter(edge => edge.type === 'cross_domain')).toHaveLength(2);
  });

  it('adopts graphs without a generated baseline without losing existing content', () => {
    const old = generated();
    node(old, 'domain:checkout').summary = 'Existing human notes';
    old.reviewNotes = { finding: 'Preserve manually recorded project knowledge' };
    old.project.description = 'Existing project description';
    let state = initialState(old, true);
    const fresh = generated();
    fresh.nodes = [];
    fresh.edges = [];
    state = mergeGenerated(state, fresh);
    expect(cleanGraph(state.published)).toEqual(old);
  });

  it('ignores JSON key order and system tags when detecting edits', () => {
    const graph = generated();
    const reordered = { ...graph, nodes: graph.nodes.map(item => ({ tags: [...item.tags, 'curated'], ...item })) };
    expect(graphsEqual(graph, reordered)).toBe(true);
  });

  it.each(['nodes', 'edges'])('rejects duplicate %s and rejects dangling hierarchy before publication', collection => {
    const graph = generated();
    graph[collection].push(graph[collection][0]);
    expect(() => validateDomainGraph(graph)).toThrow(/duplicate/);
    const dangling = generated();
    dangling.edges = [];
    expect(() => validateDomainGraph(dangling)).toThrow(/has no/);
  });
});
