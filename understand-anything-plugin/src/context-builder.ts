import type { SearchEngine, SearchResult } from "@understand-anything/core/search";
import { GraphIndex } from "@understand-anything/core/graph-index";
import type { KnowledgeGraph, GraphNode, GraphEdge, Layer, EdgeType } from "@understand-anything/core/types";
import { collectSourceSnippets, type SourceSnippet } from "./source-snippets.js";

export { formatContextForPrompt, estimateTokens } from "./context-format.js";
export type { SourceSnippet } from "./source-snippets.js";

export interface ChatContextOptions {
  maxSeedNodes?: number;
  maxExpandedNodes?: number;
  maxTokens?: number;
  projectRoot?: string;
  excludeFiles?: ReadonlySet<string>;
  searchEngine?: SearchEngine;
  graphIndex?: GraphIndex;
}

/** Providers return existing UA node IDs in descending relevance order. */
export interface ChatRetrievalProvider {
  retrieve(request: {
    query: string;
    limit: number;
    project: Readonly<KnowledgeGraph["project"]>;
  }): Promise<readonly string[]> | readonly string[];
}

export interface ChatContext {
  projectName: string;
  projectDescription: string;
  languages: string[];
  frameworks: string[];
  relevantNodes: GraphNode[];
  relevantEdges: GraphEdge[];
  relevantLayers: Layer[];
  query: string;
  seedNodeIds?: string[];
  nodeReasons?: Record<string, string>;
  snippets?: Record<string, SourceSnippet>;
  snippetNotes?: Record<string, string>;
  maxTokens?: number;
  omittedNeighbors?: number;
}

const EDGE_WEIGHTS: Record<EdgeType, number> = {
  calls: 1, flow_step: 1, contains_flow: 1, reads_from: 1, writes_to: 1,
  transforms: 1, validates: 1, routes: 1, triggers: 1, publishes: 1,
  subscribes: 1, middleware: 1, cross_domain: 1,
  contains: 0.7, implements: 0.7, inherits: 0.7, defines_schema: 0.7,
  configures: 0.7, serves: 0.7, deploys: 0.7, provisions: 0.7, migrates: 0.7,
  imports: 0.35, exports: 0.35, depends_on: 0.35, related: 0.35,
  similar_to: 0.35, documents: 0.35, tested_by: 0.35, cites: 0.35,
  builds_on: 0.35, exemplifies: 0.35, categorized_under: 0.35,
  authored_by: 0.35, contradicts: 0.35, instance_of: 0.35,
  variant_of: 0.35, uses_token: 0.35,
};

function resolveOptions(input: number | ChatContextOptions = {}): ChatContextOptions & {
  maxSeedNodes: number; maxExpandedNodes: number; maxTokens: number;
} {
  const options = typeof input === "number" ? { maxSeedNodes: input } : input;
  const resolved = { ...options, maxSeedNodes: options.maxSeedNodes ?? 15,
    maxExpandedNodes: options.maxExpandedNodes ?? 15, maxTokens: options.maxTokens ?? 3500 };
  for (const field of ["maxSeedNodes", "maxExpandedNodes", "maxTokens"] as const) {
    if (!Number.isSafeInteger(resolved[field]) || resolved[field] < 0) throw new RangeError(`${field} must be a non-negative safe integer`);
  }
  return resolved;
}

export function buildChatContext(graph: KnowledgeGraph, query: string, maxNodesOrOptions?: number | ChatContextOptions): ChatContext {
  const options = resolveOptions(maxNodesOrOptions);
  const index = options.graphIndex ?? new GraphIndex(graph);
  index.assertGraph(graph);
  const seeds = query.trim() && options.maxSeedNodes > 0
    ? (options.searchEngine ?? index.searchEngine).search(query, { limit: options.maxSeedNodes }) : [];
  return expandChatContext(graph, query, seeds, options, index);
}

export async function buildChatContextWithProvider(
  graph: KnowledgeGraph, query: string, provider: ChatRetrievalProvider, maxNodesOrOptions?: number | ChatContextOptions,
): Promise<ChatContext> {
  const options = resolveOptions(maxNodesOrOptions);
  const ids = query.trim() && options.maxSeedNodes > 0
    ? await provider.retrieve({ query: query.trim(), limit: options.maxSeedNodes, project: graph.project }) : [];
  const index = options.graphIndex ?? new GraphIndex(graph);
  index.assertGraph(graph);
  const seeds = [...new Set(ids.filter((id) => index.nodes.has(id)))].slice(0, options.maxSeedNodes)
    .map((nodeId, rank) => ({ nodeId, score: 1 - 1 / (rank + 1) }));
  return expandChatContext(graph, query, seeds, options, index);
}

function expandChatContext(
  graph: KnowledgeGraph, query: string, results: SearchResult[], options: ReturnType<typeof resolveOptions>,
  index: GraphIndex,
): ChatContext {
  const nodeMap = index.nodes;
  const seeds = results.filter((result) => nodeMap.has(result.nodeId));
  const seedRelevance = new Map(seeds.map((result) => [result.nodeId, 1 - result.score]));
  const degree = index.degree;
  const candidates = new Map<string, { score: number; reasons: Set<string> }>();
  for (const edge of index.incidentEdges(seedRelevance.keys())) {
    for (const [seed, neighbor] of [
      [edge.source, edge.target], [edge.target, edge.source],
    ] as const) {
      if (!seedRelevance.has(seed) || seedRelevance.has(neighbor) || !nodeMap.has(neighbor)) continue;
      const contribution = seedRelevance.get(seed)! * EDGE_WEIGHTS[edge.type] * (edge.weight ?? 0.5)
        / Math.sqrt(Math.max(1, degree.get(neighbor) ?? 0));
      if (contribution <= 0) continue;
      const candidate = candidates.get(neighbor) ?? { score: 0, reasons: new Set<string>() };
      candidate.score += contribution;
      const seedName = nodeMap.get(seed)!.name;
      const direction = edge.direction ?? "forward";
      const flowsFromSeed = (seed === edge.source && direction !== "backward")
        || (seed === edge.target && direction !== "forward");
      const flowsToSeed = (seed === edge.target && direction !== "backward")
        || (seed === edge.source && direction !== "forward");
      if (flowsFromSeed) candidate.reasons.add(`${edge.type} from ${seedName}`);
      if (flowsToSeed) candidate.reasons.add(`${edge.type} to ${seedName}`);
      candidates.set(neighbor, candidate);
    }
  }
  const neighbors = [...candidates].sort(([a, left], [b, right]) => right.score - left.score || (a < b ? -1 : a > b ? 1 : 0))
    .slice(0, options.maxExpandedNodes);
  const seedNodeIds = seeds.map((seed) => seed.nodeId);
  const ids = new Set([...seedNodeIds, ...neighbors.map(([id]) => id)]);
  const nodeReasons: Record<string, string> = Object.create(null);
  for (const seed of seeds) nodeReasons[seed.nodeId] = `seed${seed.matchedFields?.length ? `: ${seed.matchedFields.join(", ")}` : ""}`;
  for (const [id, candidate] of neighbors) nodeReasons[id] = `neighbor: ${[...candidate.reasons].sort().slice(0, 3).join("; ")}`;
  const source = options.projectRoot
    ? collectSourceSnippets(seedNodeIds.map((id) => nodeMap.get(id)!), options.projectRoot, options.excludeFiles) : undefined;
  return {
    projectName: graph.project.name, projectDescription: graph.project.description,
    languages: graph.project.languages, frameworks: graph.project.frameworks,
    relevantNodes: [...ids].map((id) => nodeMap.get(id)!),
    relevantEdges: index.incidentEdges(ids).filter((edge) => ids.has(edge.source) && ids.has(edge.target)),
    relevantLayers: index.layersFor(ids),
    query, seedNodeIds, nodeReasons, snippets: source?.snippets, snippetNotes: source?.notes,
    maxTokens: options.maxTokens, omittedNeighbors: candidates.size - neighbors.length,
  };
}
