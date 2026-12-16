import { describe, it, expect } from "vitest";
import { containmentChain } from "../containment";
import type { GraphEdge } from "@understand-anything/core/types";

const contains = (source: string, target: string) => ({ source, target, type: "contains" as GraphEdge["type"] });

describe("containmentChain", () => {
  it("walks from a function up through its class to its file", () => {
    const graph = {
      edges: [
        contains("file:a.ts", "class:a.ts:A"),
        contains("class:a.ts:A", "function:a.ts:A.run"),
        { source: "file:b.ts", target: "function:a.ts:A.run", type: "calls" as GraphEdge["type"] },
      ],
    };
    expect(containmentChain(graph, "function:a.ts:A.run")).toEqual(["function:a.ts:A.run", "class:a.ts:A", "file:a.ts"]);
  });

  it("returns just the node when nothing contains it", () => {
    expect(containmentChain({ edges: [contains("file:a.ts", "function:a.ts:f")] }, "file:a.ts")).toEqual(["file:a.ts"]);
  });

  it("stops on cycles and at the depth limit", () => {
    expect(containmentChain({ edges: [contains("a", "b"), contains("b", "a")] }, "a")).toEqual(["a", "b"]);
    const deep = { edges: [contains("n1", "n0"), contains("n2", "n1"), contains("n3", "n2"), contains("n4", "n3"), contains("n5", "n4")] };
    expect(containmentChain(deep, "n0", 2)).toEqual(["n0", "n1", "n2"]);
  });
});
