import { writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { resolveUaDir } from "@understand-anything/core";
import { GraphCache } from "./graph-cache.js";
import { graphSource } from "./graph-source.js";
import { getChatFreshness } from "./chat-freshness.js";
import { buildChatContext, formatContextForPrompt } from "./context-builder.js";
import { buildExplainContext, formatExplainPrompt } from "./explain-builder.js";
import { buildDiffContext, formatDiffAnalysis } from "./diff-analyzer.js";
import { buildOnboardingGuide } from "./onboard-builder.js";
import { changedFiles } from "./changed-files.js";
import { analysisWarning } from "./analysis-status.js";

export interface QueryRequest {
  mode?: "search" | "explain" | "diff" | "onboard";
  graph?: "structural" | "domain";
  query?: string;
  limit?: number;
  maxTokens?: number;
  files?: string[];
  staged?: boolean;
  base?: string;
  writeOverlay?: boolean;
}

function count(value: number | undefined, defaultValue: number, min: number, max: number, name: string): number {
  const result = value ?? defaultValue;
  if (!Number.isSafeInteger(result) || result < min || result > max) throw new RangeError(`${name} must be an integer from ${min} to ${max}`);
  return result;
}

/** Reuses graph snapshots; source freshness and changed files are checked for every request. */
export class QuerySession {
  private readonly cache = new GraphCache();

  constructor(readonly projectRoot: string) {}

  async query(request: QueryRequest): Promise<string> {
    if (!request || typeof request !== "object" || Array.isArray(request)) throw new TypeError("Query request must be an object");
    const mode = request.mode ?? "search";
    const selection = request.graph ?? "structural";
    if (!["search", "explain", "diff", "onboard"].includes(mode)) throw new Error("Invalid query mode");
    if (request.query !== undefined && typeof request.query !== "string") throw new TypeError("query must be a string");
    const query = request.query?.trim() ?? "";
    if ((mode === "search" || mode === "explain") && !query) throw new Error("Provide a query");
    const maxSeedNodes = count(request.limit, 15, 1, 50, "limit");
    const maxTokens = count(request.maxTokens, 3500, 500, 20000, "maxTokens");
    if (request.staged !== undefined && typeof request.staged !== "boolean") throw new TypeError("staged must be a boolean");
    if (request.writeOverlay !== undefined && typeof request.writeOverlay !== "boolean") throw new TypeError("writeOverlay must be a boolean");
    if (request.base !== undefined && (typeof request.base !== "string" || !request.base)) throw new TypeError("base must be a non-empty string");
    if (request.files !== undefined && (!Array.isArray(request.files) || request.files.some((file) => typeof file !== "string" || !file.trim()))) {
      throw new TypeError("files must be an array of non-empty project-relative file paths");
    }
    if ([request.staged, request.base !== undefined, request.files !== undefined].filter(Boolean).length > 1) throw new Error("Choose one diff scope");
    if (mode !== "diff" && (request.staged || request.base !== undefined || request.files !== undefined || request.writeOverlay)) throw new Error("Diff options require diff mode");
    if (request.writeOverlay && selection !== "structural") throw new Error("writeOverlay requires the structural graph");
    const source = graphSource(selection);
    const index = this.cache.get(this.projectRoot, selection);
    if (!index) throw new Error(`No knowledge graph found at ${resolve(resolveUaDir(this.projectRoot), source.filename)}. Run ${source.command} first.`);
    const { graph } = index;
    const { warning, excludeFiles } = await getChatFreshness(this.projectRoot, graph, source.command);
    const sections: string[] = [];
    if (mode === "explain") sections.push(formatExplainPrompt(buildExplainContext(graph, query, index)));
    if (mode === "onboard") sections.push(buildOnboardingGuide(graph));
    if (mode === "diff") {
      const files = request.files ?? changedFiles(this.projectRoot, { staged: request.staged, base: request.base });
      const context = buildDiffContext(graph, [...new Set(files)], index);
      sections.push(formatDiffAnalysis(context));
      if (request.writeOverlay) {
        writeFileSync(resolve(resolveUaDir(this.projectRoot), "diff-overlay.json"), JSON.stringify({
          version: "1.0.0", baseBranch: request.base ?? (request.staged ? "index" : request.files ? "explicit files" : "working tree"),
          generatedAt: new Date().toISOString(), changedFiles: context.changedFiles,
          changedNodeIds: context.changedNodes.map((node) => node.id),
          affectedNodeIds: context.affectedNodes.map((node) => node.id),
        }, null, 2) + "\n");
      }
    }
    if (query && mode !== "explain") {
      sections.push(formatContextForPrompt(buildChatContext(graph, query, {
        maxSeedNodes, maxTokens, projectRoot: this.projectRoot, excludeFiles, graphIndex: index,
      })));
    }
    return analysisWarning(graph) + warning + sections.join("\n\n");
  }
}
