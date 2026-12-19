import { describe, expect, it } from "vitest";
import { GraphIndex } from "../graph-index.js";
import type { KnowledgeGraph } from "../types.js";

describe("GraphIndex", () => {
  it("preserves graph order, parallel edges, self-loop degree, and overlapping layer membership", () => {
    const graph: KnowledgeGraph = {
      version: "1.0.0",
      project: { name: "indexed", description: "", languages: [], frameworks: [], analyzedAt: "2026-12-16T00:00:00Z", gitCommitHash: "abc" },
      nodes: ["b", "a", "c"].map((id) => ({ id, type: "function", name: "shared", filePath: `${id}.ts`, summary: "", tags: [], complexity: "simple" })),
      edges: [
        { source: "c", target: "a", type: "calls", weight: 1, direction: "forward" },
        { source: "a", target: "a", type: "calls", weight: 1, direction: "forward" },
        { source: "b", target: "c", type: "imports", weight: 1, direction: "forward" },
        { source: "c", target: "a", type: "calls", weight: 0.5, direction: "backward" },
      ],
      layers: [{ id: "one", name: "One", description: "", nodeIds: ["a", "b"] }, { id: "two", name: "Two", description: "", nodeIds: ["a", "a", "c"] }],
      tour: [],
    };
    const index = new GraphIndex(graph);
    expect(index.incidentEdges(["a", "c", "a"])).toEqual(graph.edges);
    expect(index.incidentEdges(["a"])).toEqual([graph.edges[0], graph.edges[1], graph.edges[3]]);
    expect(index.degree.get("a")).toBe(4);
    expect(index.selectNodes(["a", "b", "a", "missing"])).toEqual(graph.nodes.slice(0, 2));
    expect(index.layersFor(["c", "a"])).toEqual(graph.layers);
    expect(index.names.get("shared")).toEqual(graph.nodes);
    expect(index.files.get("b.ts")).toEqual([graph.nodes[0]]);
    expect(index.searchEngine).toBe(index.searchEngine);
    expect(() => index.assertGraph(graph)).not.toThrow();
    expect(() => index.assertGraph(structuredClone(graph))).toThrow("different snapshot");
  });
});
