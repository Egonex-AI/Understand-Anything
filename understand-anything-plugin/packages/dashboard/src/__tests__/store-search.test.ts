import { beforeEach, describe, expect, it } from "vitest";
import type { GraphNode, KnowledgeGraph } from "@understand-anything/core/types";
import { useDashboardStore } from "../store";

const node = (id: string, type: GraphNode["type"], name: string): GraphNode => ({
  id, type, name, summary: "", tags: [], complexity: "simple",
});
const graph = (nodes: GraphNode[]): KnowledgeGraph => ({
  version: "1.0.0", project: { name: "Search", description: "", languages: [], frameworks: [], analyzedAt: "2026-12-16T00:00:00Z", gitCommitHash: "test" },
  nodes, edges: [], layers: [], tour: [],
});
const domain = (): KnowledgeGraph => ({
  ...graph([node("domain:auth", "domain", "Authentication"), node("flow:login", "flow", "Login flow"),
    { ...node("step:clear", "step", "Clear session"), domainMeta: { businessRules: ["失效令牌立即撤销"] } }]),
  edges: [
    { source: "domain:auth", target: "flow:login", type: "contains_flow", direction: "forward", weight: 1 },
    { source: "flow:login", target: "step:clear", type: "flow_step", direction: "forward", weight: 1 },
  ],
});
beforeEach(() => useDashboardStore.setState(useDashboardStore.getInitialState(), true));

describe("active graph search", () => {
  it("recomputes results on graph arrival, view switches, and independent reloads", () => {
    const store = useDashboardStore.getState();
    store.setSearchQuery("Login");
    store.setViewMode("domain");
    expect(useDashboardStore.getState().searchResults).toEqual([]);
    store.setDomainGraph(domain());
    expect(useDashboardStore.getState().searchResults[0].nodeId).toBe("flow:login");
    store.setGraph(graph([node("code:login", "function", "Login")]));
    expect(useDashboardStore.getState().viewMode).toBe("domain");
    expect(useDashboardStore.getState().searchResults[0].nodeId).toBe("flow:login");
    store.setViewMode("structural");
    expect(useDashboardStore.getState().searchResults[0].nodeId).toBe("code:login");
    const updated = domain();
    updated.nodes[1].name = "Sign in";
    updated.nodes[1].id = "flow:signin";
    store.setDomainGraph(updated);
    expect(useDashboardStore.getState().searchResults[0].nodeId).toBe("code:login");
    store.setViewMode("domain");
    expect(useDashboardStore.getState().searchResults).toEqual([]);
    store.setSearchQuery("失效令牌");
    expect(useDashboardStore.getState().searchResults[0].nodeId).toBe("step:clear");
  });

  it("navigates domain, flow, and step hits to their visible context", () => {
    const store = useDashboardStore.getState();
    store.setDomainGraph(domain());
    store.setViewMode("domain");
    for (const id of ["flow:login", "step:clear"]) {
      store.navigateToSearchResult(id);
      expect(useDashboardStore.getState().activeDomainId).toBe("domain:auth");
      expect(useDashboardStore.getState().selectedNodeId).toBe(id);
      expect(useDashboardStore.getState().focusNodeId).toBe(id);
    }
    store.navigateToSearchResult("domain:auth");
    expect(useDashboardStore.getState().activeDomainId).toBeNull();
    expect(useDashboardStore.getState().selectedNodeId).toBe("domain:auth");
  });

  it("uses the structural index for knowledge and Figma graphs and preserves layer navigation", () => {
    const store = useDashboardStore.getState();
    const design = graph([{ ...node("token:brand", "token", "Brand"), figmaMeta: { tokenValue: "#ABCDEF" } }]);
    design.kind = "design";
    design.layers = [{ id: "tokens", name: "Tokens", description: "", nodeIds: ["token:brand"] }];
    store.setGraph(design);
    store.setSearchQuery("ABCDEF");
    expect(useDashboardStore.getState().searchResults[0].nodeId).toBe("token:brand");
    store.navigateToSearchResult("token:brand");
    expect(useDashboardStore.getState().activeLayerId).toBe("tokens");
    const knowledge = graph([{ ...node("article:auth", "article", "Auth"), knowledgeMeta: { content: "凭据撤销" } }]);
    knowledge.kind = "knowledge";
    store.setGraph(knowledge);
    store.setViewMode("knowledge");
    store.setSearchQuery("凭据撤销");
    expect(useDashboardStore.getState().searchResults[0].nodeId).toBe("article:auth");
  });
});
