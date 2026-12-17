import type { Edge } from "@xyflow/react";
import type { KnowledgeGraph } from "@understand-anything/core/types";
import type { CustomFlowNode } from "../components/CustomNode";
import { NODE_HEIGHT, NODE_WIDTH } from "./layout";

export function ungroupedOverview(graph: KnowledgeGraph, selectNode: (id: string) => void) {
  if (graph.layers.length || !graph.analysis?.failures.some(failure => failure.stage === "architecture")) return null;
  const completed = new Set(graph.analysis.completedFiles);
  const files = graph.nodes.filter(node => node.filePath && completed.has(node.filePath)
    && node.id === `${node.type}:${node.filePath}`);
  const fileIds = new Map(files.map(node => [node.filePath, node.id]));
  const owner = new Map(graph.nodes.map(node => [node.id, fileIds.get(node.filePath)]));
  const nodes: CustomFlowNode[] = files.map(node => ({
    id: node.id, type: "custom", position: { x: 0, y: 0 },
    data: {
      label: node.name, nodeType: node.type, summary: node.summary, complexity: node.complexity,
      tags: node.tags, isHighlighted: false, isSelected: false, isTourHighlighted: false,
      isDiffChanged: false, isDiffAffected: false, isDiffFaded: false, isNeighbor: false,
      isSelectionFaded: false, onNodeClick: selectNode,
    },
  }));
  const edges = new Map<string, Edge>();
  for (const edge of graph.edges) {
    const source = owner.get(edge.source);
    const target = owner.get(edge.target);
    if (!source || !target || source === target) continue;
    const id = JSON.stringify([source, target, edge.type]);
    edges.set(id, { id, source, target, label: edge.type });
  }
  return {
    clusterNodes: nodes,
    flowEdges: [...edges.values()],
    dims: new Map(nodes.map(node => [node.id, { width: NODE_WIDTH, height: NODE_HEIGHT }])),
  };
}
