import { SearchEngine } from "./search.js";
import type { GraphEdge, GraphNode, KnowledgeGraph, Layer } from "./types.js";

/** Indexes one immutable graph snapshot; replace the index when publishing a new graph. */
export class GraphIndex {
  readonly nodes = new Map<string, GraphNode>();
  readonly files = new Map<string, GraphNode[]>();
  readonly names = new Map<string, GraphNode[]>();
  readonly degree = new Map<string, number>();
  private readonly nodeOrder = new Map<string, number>();
  private readonly adjacency = new Map<string, number[]>();
  private readonly membership = new Map<string, number[]>();
  private search?: SearchEngine;

  constructor(readonly graph: KnowledgeGraph) {
    graph.nodes.forEach((node, ordinal) => {
      this.nodes.set(node.id, node);
      this.nodeOrder.set(node.id, ordinal);
      if (node.filePath) this.append(this.files, node.filePath, node);
      this.append(this.names, node.name, node);
    });
    graph.edges.forEach((edge, ordinal) => {
      this.append(this.adjacency, edge.source, ordinal);
      if (edge.target !== edge.source) this.append(this.adjacency, edge.target, ordinal);
      this.degree.set(edge.source, (this.degree.get(edge.source) ?? 0) + 1);
      this.degree.set(edge.target, (this.degree.get(edge.target) ?? 0) + 1);
    });
    graph.layers.forEach((layer, ordinal) => {
      for (const id of new Set(layer.nodeIds)) this.append(this.membership, id, ordinal);
    });
  }

  private append<T>(map: Map<string, T[]>, key: string, value: T): void {
    const values = map.get(key);
    if (values) values.push(value);
    else map.set(key, [value]);
  }

  get searchEngine(): SearchEngine {
    return this.search ??= new SearchEngine(this.graph.nodes);
  }

  assertGraph(graph: KnowledgeGraph): void {
    if (graph !== this.graph) throw new Error("Graph index belongs to a different snapshot");
  }

  selectNodes(ids: Iterable<string>): GraphNode[] {
    return [...new Set(ids)].filter((id) => this.nodes.has(id))
      .sort((a, b) => this.nodeOrder.get(a)! - this.nodeOrder.get(b)!)
      .map((id) => this.nodes.get(id)!);
  }

  incidentEdges(ids: Iterable<string>): GraphEdge[] {
    const ordinals = new Set<number>();
    for (const id of ids) for (const ordinal of this.adjacency.get(id) ?? []) ordinals.add(ordinal);
    return [...ordinals].sort((a, b) => a - b).map((ordinal) => this.graph.edges[ordinal]);
  }

  layersFor(ids: Iterable<string>): Layer[] {
    const ordinals = new Set<number>();
    for (const id of ids) for (const ordinal of this.membership.get(id) ?? []) ordinals.add(ordinal);
    return [...ordinals].sort((a, b) => a - b).map((ordinal) => this.graph.layers[ordinal]);
  }
}
