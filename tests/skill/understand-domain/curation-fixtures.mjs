export function generated() {
  return {
    version: '1.0.0',
    project: { name: 'demo', languages: ['typescript'], frameworks: [], description: 'Checkout', analyzedAt: '2026-01-01T00:00:00Z', gitCommitHash: 'abc' },
    nodes: [
      { id: 'domain:checkout', type: 'domain', name: 'Checkout', summary: 'Paying for orders', tags: ['checkout'], complexity: 'moderate', domainMeta: { businessRules: ['Generic rule', 'Wrong rule'], entities: ['Order'], details: { owner: 'team', limit: 1 } } },
      { id: 'flow:pay', type: 'flow', name: 'Pay order', summary: 'Pay', tags: [], complexity: 'simple', domainMeta: { entryPoint: 'GET /checkout' } },
      { id: 'step:pay:open', type: 'step', name: 'Open checkout', summary: 'Opens', tags: [], complexity: 'simple', filePath: 'src/checkout.ts', lineRange: [1, 5] },
      { id: 'step:pay:verify', type: 'step', name: 'Verify history', summary: 'Wrong step', tags: [], complexity: 'simple', filePath: 'src/checkout.ts', lineRange: [6, 8] },
    ],
    edges: [
      { source: 'domain:checkout', target: 'flow:pay', type: 'contains_flow', direction: 'forward', weight: 1 },
      { source: 'flow:pay', target: 'step:pay:open', type: 'flow_step', direction: 'forward', weight: 0.5 },
      { source: 'flow:pay', target: 'step:pay:verify', type: 'flow_step', direction: 'forward', weight: 1 },
    ],
    layers: [], tour: [],
  };
}

export const node = (graph, id) => graph.nodes.find(item => item.id === id);
export function removeNode(graph, id) {
  graph.nodes = graph.nodes.filter(item => item.id !== id);
  graph.edges = graph.edges.filter(edge => edge.source !== id && edge.target !== id);
}
