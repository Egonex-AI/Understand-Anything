import { describe, expect, it } from "vitest";
import type { KnowledgeGraph } from "@understand-anything/core/types";
import { ungroupedOverview } from "../utils/ungroupedOverview";
import { useDashboardStore } from "../store";
import { applyElkLayout } from "../utils/elk-layout";
import { nodesToElkInput } from "../utils/layout";

describe("overview after architecture failure", () => {
  it("lays out completed files and their semantic connections with selectable file nodes", async () => {
    const graph: KnowledgeGraph = {
      version: "1.0.0",
      project: { name: "partial", languages: [], frameworks: [], description: "Partial analysis", analyzedAt: "2026-12-15", gitCommitHash: "" },
      nodes: ["a.ts", "b.ts"].map(path => ({ id: `file:${path}`, type: "file", filePath: path, name: path, summary: path, tags: [], complexity: "simple" })),
      edges: [], layers: [], tour: [],
      analysis: { version: 1, runId: "run", status: "partial", expectedFiles: ["a.ts", "b.ts", "c.ts"], completedFiles: ["a.ts", "b.ts"], failures: [{ stage: "architecture", message: "Timed out" }, { stage: "file-analysis", filePath: "c.ts", message: "Timed out" }] },
    };
    graph.nodes.push({ ...graph.nodes[0], id: "function:a.ts:run", type: "function", name: "run" });
    graph.edges.push({ source: "function:a.ts:run", target: "file:b.ts", type: "calls", direction: "forward", weight: 1 });
    const built = ungroupedOverview(graph, useDashboardStore.getState().selectNode)!;
    expect(built.clusterNodes.map(node => node.id)).toEqual(["file:a.ts", "file:b.ts"]);
    expect(built.flowEdges).toMatchObject([{ source: "file:a.ts", target: "file:b.ts", label: "calls" }]);
    const layout = await applyElkLayout(nodesToElkInput(built.clusterNodes, built.flowEdges, built.dims), { strict: true });
    expect(layout.issues).toEqual([]);
    expect(layout.positioned.children).toHaveLength(2);
    built.clusterNodes[0].data.onNodeClick!("file:a.ts");
    expect(useDashboardStore.getState().selectedNodeId).toBe("file:a.ts");
    expect(ungroupedOverview({ ...graph, layers: [{ id: "source", name: "Source", description: "Source", nodeIds: ["file:a.ts", "file:b.ts"] }] }, useDashboardStore.getState().selectNode)).toBeNull();
    expect(ungroupedOverview({ ...graph, analysis: undefined }, useDashboardStore.getState().selectNode)).toBeNull();
    useDashboardStore.getState().selectNode(null);
  });
});
