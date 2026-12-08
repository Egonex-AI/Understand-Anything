import { SearchEngine } from "@understand-anything/core";
import type {
  KnowledgeGraph,
  GraphNode,
  GraphEdge,
  Layer,
} from "@understand-anything/core";

/**
 * Optional retrieval adapter. Return existing knowledge-graph node IDs in
 * descending relevance order. Adapters own indexing and ID translation;
 * Understand Anything owns graph expansion and prompt construction.
 */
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
}

/**
 * Build a ChatContext by searching the knowledge graph for nodes relevant
 * to the user's query, expanding 1 hop via edges, and collecting the
 * associated layers.
 */
export function buildChatContext(
  graph: KnowledgeGraph,
  query: string,
  maxNodes?: number,
): ChatContext {
  const limit = maxNodes ?? 15;

  // 1. Use SearchEngine to find relevant nodes
  const engine = new SearchEngine(graph.nodes);
  const searchResults = engine.search(query, { limit });

  return expandChatContext(graph, query, searchResults.map((r) => r.nodeId));
}

/**
 * Opt-in asynchronous entry point for external retrieval providers.
 * Unknown IDs and duplicates are ignored; only the current graph is trusted.
 * Provider errors propagate so callers can choose their own fallback policy.
 */
export async function buildChatContextWithProvider(
  graph: KnowledgeGraph,
  query: string,
  provider: ChatRetrievalProvider,
  maxNodes = 15,
): Promise<ChatContext> {
  if (!Number.isSafeInteger(maxNodes) || maxNodes < 0) {
    throw new RangeError("maxNodes must be a non-negative safe integer");
  }
  if (!query.trim() || maxNodes === 0) {
    return expandChatContext(graph, query, []);
  }
  const ids = await provider.retrieve({
    query: query.trim(),
    limit: maxNodes,
    project: graph.project,
  });
  const knownIds = new Set(graph.nodes.map((node) => node.id));
  const matchedIds = [...new Set(ids.filter((id) => knownIds.has(id)))].slice(0, maxNodes);
  return expandChatContext(graph, query, matchedIds);
}

function expandChatContext(
  graph: KnowledgeGraph,
  query: string,
  seedIds: readonly string[],
): ChatContext {
  const matchedIds = new Set(seedIds);

  // 2. Expand to connected nodes (1 hop via edges)
  const expandedIds = new Set(matchedIds);
  for (const edge of graph.edges) {
    if (matchedIds.has(edge.source)) {
      expandedIds.add(edge.target);
    }
    if (matchedIds.has(edge.target)) {
      expandedIds.add(edge.source);
    }
  }

  // Collect the actual node objects
  const nodeMap = new Map(graph.nodes.map((n) => [n.id, n]));
  const relevantNodes: GraphNode[] = [];
  for (const id of expandedIds) {
    const node = nodeMap.get(id);
    if (node) {
      relevantNodes.push(node);
    }
  }

  // 3. Collect edges where both endpoints are in the relevant set
  const relevantEdges = graph.edges.filter(
    (e) => expandedIds.has(e.source) && expandedIds.has(e.target),
  );

  // 4. Find layers containing any relevant node
  const relevantLayers = graph.layers.filter((layer) =>
    layer.nodeIds.some((id) => expandedIds.has(id)),
  );

  return {
    projectName: graph.project.name,
    projectDescription: graph.project.description,
    languages: graph.project.languages,
    frameworks: graph.project.frameworks,
    relevantNodes,
    relevantEdges,
    relevantLayers,
    query,
  };
}

/**
 * Format the ChatContext as a readable markdown string for LLM consumption.
 */
export function formatContextForPrompt(context: ChatContext): string {
  const lines: string[] = [];

  // Project header
  lines.push(`# Project: ${context.projectName}`);
  lines.push("");
  lines.push(context.projectDescription);
  lines.push("");
  lines.push(`**Languages:** ${context.languages.join(", ")}`);
  lines.push(`**Frameworks:** ${context.frameworks.join(", ")}`);
  lines.push("");

  // Layers section
  if (context.relevantLayers.length > 0) {
    lines.push("## Relevant Layers");
    lines.push("");
    for (const layer of context.relevantLayers) {
      lines.push(`### ${layer.name}`);
      lines.push(layer.description);
      lines.push("");
    }
  }

  // Nodes section
  if (context.relevantNodes.length > 0) {
    lines.push("## Code Components");
    lines.push("");
    for (const node of context.relevantNodes) {
      lines.push(`### ${node.name} (${node.type})`);
      if (node.filePath) {
        lines.push(`- **File:** ${node.filePath}`);
      }
      lines.push(`- **Complexity:** ${node.complexity}`);
      lines.push(`- **Summary:** ${node.summary}`);
      if (node.tags.length > 0) {
        lines.push(`- **Tags:** ${node.tags.join(", ")}`);
      }
      if (node.languageNotes) {
        lines.push(`- **Language Notes:** ${node.languageNotes}`);
      }
      lines.push("");
    }
  }

  // Edges/relationships section
  if (context.relevantEdges.length > 0) {
    const nodeMap = new Map(context.relevantNodes.map((n) => [n.id, n]));
    lines.push("## Relationships");
    lines.push("");
    for (const edge of context.relevantEdges) {
      const sourceName = nodeMap.get(edge.source)?.name ?? edge.source;
      const targetName = nodeMap.get(edge.target)?.name ?? edge.target;
      let line = `- ${sourceName} --[${edge.type}]--> ${targetName}`;
      if (edge.description) {
        line += `: ${edge.description}`;
      }
      lines.push(line);
    }
    lines.push("");
  }

  return lines.join("\n");
}
