import type { GraphEdge } from "@understand-anything/core/types";

/**
 * The node followed by the nodes that contain it, nearest first
 * (function → class → file), joined via "contains" edges.
 *
 * Functions and classes belong to no layer and are only drawn in the class
 * view, so navigating to one, or centering the view on it, falls back to the
 * file that contains it.
 */
export function containmentChain(
  graph: { edges: Array<Pick<GraphEdge, "source" | "target" | "type">> },
  nodeId: string,
  maxDepth = 4,
): string[] {
  const chain = [nodeId];
  let current = nodeId;
  for (let depth = 0; depth < maxDepth; depth++) {
    const parent = graph.edges.find((e) => e.type === "contains" && e.target === current)?.source;
    if (!parent || chain.includes(parent)) break;
    chain.push(parent);
    current = parent;
  }
  return chain;
}
