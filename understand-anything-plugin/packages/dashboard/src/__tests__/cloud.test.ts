import { describe, expect, it } from "vitest";
import { cloudDataUrl, cloudSourceUrl, type CloudConfig } from "../cloud";

const base: CloudConfig = {
  dataBase: "/api/v1/graph/acme/api",
  dataQuery: "",
  projectName: "api",
  workspace: "Acme",
  repoUrl: "https://github.com/acme/api",
  commit: "abc123",
  isPublic: false,
  manageUrl: "/app/w/acme/p/api",
  homeUrl: "/app/w/acme",
};

describe("cloud mode", () => {
  it("builds data URLs from the injected base", () => {
    expect(cloudDataUrl(base, "knowledge-graph.json")).toBe("/api/v1/graph/acme/api/knowledge-graph.json");
    expect(cloudDataUrl({ ...base, dataQuery: "?version=v1" }, "meta.json")).toBe("/api/v1/graph/acme/api/meta.json?version=v1");
  });

  it("links source files to the repository at the analyzed commit", () => {
    expect(cloudSourceUrl(base, "src/a b.ts", [3, 9])).toBe("https://github.com/acme/api/blob/abc123/src/a%20b.ts#L3-L9");
    expect(cloudSourceUrl({ ...base, commit: null }, "src/x.ts")).toBe("https://github.com/acme/api/blob/HEAD/src/x.ts");
    expect(cloudSourceUrl({ ...base, repoUrl: "https://gitlab.com/acme/api" }, "x.ts", { start: 1, end: 2 })).toBe(
      "https://gitlab.com/acme/api/-/blob/abc123/x.ts#L1-2",
    );
  });

  it("returns null without a repository", () => {
    expect(cloudSourceUrl({ ...base, repoUrl: null }, "x.ts")).toBeNull();
    expect(cloudSourceUrl(null, "x.ts")).toBeNull();
  });
});
