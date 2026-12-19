#!/usr/bin/env node
/**
 * understand-anything-mcp — stdio MCP server exposing Understand Anything
 * knowledge graphs to any MCP-capable agent (Devin, Claude Code, Cursor…).
 *
 * Tools:
 *   understand_status     — graph presence, metadata, counts, freshness
 *   understand_search     — BM25+ search + ranked graph context (markdown)
 *   understand_explain    — deep-dive on a file or file:function (markdown)
 *   understand_diff       — impact analysis of current git changes (markdown)
 *   understand_onboard    — full onboarding guide (markdown)
 *   understand_dashboard  — launch the interactive dashboard, return the URL
 *
 * stdout is the JSON-RPC channel — diagnostics go to stderr only.
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import {
  loadConfig,
  resolveUaDir,
  getGraphFreshnessBatch,
} from "@understand-anything/core";
import {
  buildChatContext,
  formatContextForPrompt,
  getChatFreshness,
  buildDiffContext,
  formatDiffAnalysis,
  buildExplainContext,
  formatExplainPrompt,
  buildOnboardingGuide,
  graphSource,
} from "@understand-anything/skill";
import { changedFiles } from "../lib/changed-files.mjs";
import { analysisSummary, analysisWarning } from "../lib/analysis-status.mjs";
import { GraphCache } from "../lib/graph-cache.mjs";

const graphCache = new GraphCache();

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const VIEWER_BIN = path.resolve(__dirname, "../../viewer/bin/viewer.mjs");
const VIEWER_DIST = path.resolve(__dirname, "../../viewer/dist");
const VIEWER_STALENESS = path.resolve(
  __dirname,
  "../../viewer/bin/dist/staleness.js",
);
const DASHBOARD_TIMEOUT_MS = 15_000;
const { version: SERVER_VERSION } = JSON.parse(
  fs.readFileSync(path.resolve(__dirname, "../package.json"), "utf8"),
);

// ── Helpers ────────────────────────────────────────────────────────────────

function resolveProjectRoot(projectPath) {
  const raw = projectPath ?? process.env.DEVIN_PROJECT_DIR ?? process.cwd();
  const resolved = path.resolve(raw);
  if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) {
    throw new Error(`Project directory not found: ${resolved}`);
  }
  // Canonicalise symlinks (e.g. macOS /tmp → /private/tmp) so the root is
  // stable as a dashboard session key and in reported paths.
  return fs.realpathSync(resolved);
}

function textResult(text) {
  return { content: [{ type: "text", text }] };
}

function errorResult(message) {
  return { isError: true, content: [{ type: "text", text: `Error: ${message}` }] };
}

/**
 * Load the project's knowledge graph or return an MCP error result for the
 * caller to pass through.
 */
function requireGraph(root, selection = "structural") {
  const source = graphSource(selection);
  let index;
  try {
    index = graphCache.get(root, selection);
  } catch (err) {
    return {
      error: errorResult(
        `Failed to load knowledge graph for ${root}: ${err.message}`,
      ),
    };
  }
  if (!index) {
    return {
      error: errorResult(
        `No knowledge graph found at ${path.join(resolveUaDir(root), source.filename)}.\n` +
          `Run Understand Anything's ${source.command} analysis on this project first, ` +
          "then call this tool again.",
      ),
    };
  }
  return { graph: index.graph, graphIndex: index };
}

async function freshnessSummary(root, graph) {
  try {
    const results = await getGraphFreshnessBatch(root, {
      knowledge: {
        graphCommitHash: graph.project.gitCommitHash,
        lastAnalyzedAt: graph.project.analyzedAt,
      },
    });
    const r = results.knowledge;
    if (r.status === "fresh") return "fresh";
    if (r.status === "dirty" || r.status === "stale") {
      const files = r.changedFiles.slice(0, 10);
      const more =
        r.changedFileCount > files.length
          ? ` (+${r.changedFileCount - files.length} more)`
          : "";
      const label =
        r.status === "dirty"
          ? "uncommitted change(s) since analysis"
          : "project file(s) changed since analysis";
      return (
        `${r.status} — ${r.changedFileCount} ${label}` +
        (files.length ? `: ${files.join(", ")}${more}` : "")
      );
    }
    return `unknown (${r.reason ?? "git metadata unavailable"})`;
  } catch {
    return "unknown (freshness check failed)";
  }
}

async function stalenessWarning(root, graph, selection = "structural") {
  const summary = await freshnessSummary(root, graph);
  const completeness = analysisWarning(graph);
  if (summary === "fresh") return completeness;
  return (
    completeness + `> **Graph freshness: ${summary}.** ` +
    "Graph-derived context may omit recent changes. " +
    `Re-run ${graphSource(selection).command} to refresh.\n\n`
  );
}

// ── Dashboard session management ──────────────────────────────────────────

/** @type {Map<string, { url: string, child: import("node:child_process").ChildProcess }>} */
const dashboards = new Map();
/** Every viewer we spawned, including ones still starting up. */
const viewers = new Set();

// Viewers are tied to this server's lifetime: stop them when the MCP client
// disconnects (stdin closes) or the server is signalled.
process.on("exit", () => {
  for (const child of viewers) child.kill();
});
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
  process.on(signal, () => process.exit(0));
}
process.stdin.on("close", () => process.exit(0));

function startDashboard(root, port) {
  const key = `${root}::${port ?? "auto"}`;
  const existing = dashboards.get(key);
  if (existing && existing.child.exitCode === null && !existing.child.killed) {
    return Promise.resolve(existing.url);
  }

  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(
      process.execPath,
      [VIEWER_BIN, root, "--port", String(port ?? 0), "--no-open"],
      { stdio: ["ignore", "pipe", "pipe"] },
    );
    viewers.add(child);

    let stdout = "";
    let stderr = "";
    let settled = false;

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill();
      rejectPromise(
        new Error(
          `Dashboard did not report a URL within ${DASHBOARD_TIMEOUT_MS / 1000}s.` +
            (stderr.trim() ? `\nViewer stderr:\n${stderr.trim()}` : ""),
        ),
      );
    }, DASHBOARD_TIMEOUT_MS);

    // Keep draining both pipes after startup so the viewer never blocks on a
    // full pipe, but stop buffering once the URL has been reported.
    child.stdout.on("data", (chunk) => {
      if (settled) return;
      stdout += chunk.toString();
      const match = stdout.match(/Dashboard URL:\s*(\S+)/);
      if (match) {
        settled = true;
        clearTimeout(timer);
        dashboards.set(key, { url: match[1], child });
        resolvePromise(match[1]);
      }
    });
    child.stderr.on("data", (chunk) => {
      if (!settled) stderr += chunk.toString();
    });
    child.on("error", (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      rejectPromise(err);
    });
    child.on("exit", (code) => {
      viewers.delete(child);
      if (dashboards.get(key)?.child === child) dashboards.delete(key);
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      rejectPromise(
        new Error(
          `Viewer exited (code ${code}) before reporting a URL.` +
            (stderr.trim() ? `\nViewer stderr:\n${stderr.trim()}` : "") +
            (stdout.trim() ? `\nViewer stdout:\n${stdout.trim()}` : ""),
        ),
      );
    });
  });
}

// ── MCP server ─────────────────────────────────────────────────────────────

const server = new McpServer(
  { name: "understand-anything", version: SERVER_VERSION },
  {
    instructions: [
      "Understand Anything tools answer questions about a codebase using its",
      "knowledge graph (.ua/knowledge-graph.json). Typical flow:",
      "1. understand_status — check a graph exists and whether it is fresh.",
      "2. understand_search / understand_explain / understand_diff /",
      "   understand_onboard — pull focused context for the task at hand.",
      "Use graph='domain' for business domains, flows, and steps; graph='structural'",
      "selects code, wiki, or Figma content in knowledge-graph.json. Query both",
      "selections when a question spans code and business behavior.",
      "3. understand_dashboard — when the user wants the visual graph UI.",
      "If no graph exists, tell the user to run Understand Anything's",
      "/understand analysis first.",
    ].join(" "),
  },
);

const projectPathParam = z
  .string()
  .optional()
  .describe(
    "Project directory. Defaults to DEVIN_PROJECT_DIR or the server's working directory.",
  );

const graphParam = z.enum(["structural", "domain"]).optional()
  .describe("Graph to query: structural (default; includes knowledge/wiki and Figma design graphs) or domain (business flows in domain-graph.json).");

server.registerTool(
  "understand_status",
  {
    title: "Understand Anything: status",
    description:
      "Check whether a knowledge graph exists for a project, show its metadata " +
      "(name, description, languages, frameworks, analyzed commit), node/edge counts, " +
      "and whether it is stale relative to the current git state.",
    inputSchema: { projectPath: projectPathParam, graph: graphParam },
    annotations: { readOnlyHint: true },
  },
  async ({ projectPath, graph: selection }) => {
    try {
      const root = resolveProjectRoot(projectPath);
      const { graph, error } = requireGraph(root, selection);
      if (error) return error;

      const config = loadConfig(root);
      const freshness = await freshnessSummary(root, graph);
      const counts = graph.nodes.reduce((acc, n) => {
        acc[n.type] = (acc[n.type] ?? 0) + 1;
        return acc;
      }, {});

      return textResult(
        [
          `# Understand Anything status: ${graph.project.name}`,
          "",
          `- **Project root:** ${root}`,
          `- **Graph:** ${path.join(resolveUaDir(root), graphSource(selection).filename)}`,
          `- **Description:** ${graph.project.description}`,
          `- **Languages:** ${graph.project.languages.join(", ") || "—"}`,
          `- **Frameworks:** ${graph.project.frameworks.join(", ") || "—"}`,
          `- **Analyzed at:** ${graph.project.analyzedAt} (commit ${graph.project.gitCommitHash ?? "?"})`,
          `- **Freshness:** ${freshness}`,
          analysisSummary(graph),
          `- **Size:** ${graph.nodes.length} nodes, ${graph.edges.length} edges, ${graph.layers.length} layers, ${graph.tour.length} tour steps`,
          `- **Node types:** ${Object.entries(counts).map(([t, c]) => `${t}: ${c}`).join(", ")}`,
          `- **Config:** autoUpdate=${config.autoUpdate}, outputLanguage=${config.outputLanguage}`,
        ].join("\n"),
      );
    } catch (err) {
      return errorResult(err.message);
    }
  },
);

server.registerTool(
  "understand_search",
  {
    title: "Understand Anything: search",
    description:
      "Search the project's knowledge graph for components relevant to a query " +
      "using BM25+ over names, paths and semantic metadata, with ranked 1-hop " +
      "supporting nodes and fresh source snippets. Returns token-bounded markdown context.",
    inputSchema: {
      projectPath: projectPathParam,
      graph: graphParam,
      query: z
        .string()
        .min(1)
        .describe("What to look for, e.g. 'authentication flow' or 'database schema'."),
      limit: z
        .number()
        .int()
        .min(1)
        .max(50)
        .optional()
        .describe("Max seed nodes to match before 1-hop expansion (default 15)."),
      maxTokens: z.number().int().min(500).max(20000).optional()
        .describe("Estimated token budget for graph context (default 3500)."),
    },
    annotations: { readOnlyHint: true },
  },
  async ({ projectPath, graph: selection, query, limit, maxTokens }) => {
    try {
      const root = resolveProjectRoot(projectPath);
      const source = graphSource(selection);
      const cached = graphCache.get(root, selection);
      if (!cached) return errorResult(`No knowledge graph found at ${path.join(resolveUaDir(root), source.filename)}. Run ${source.command} first.`);
      const { graph, searchEngine } = cached;
      const { warning, excludeFiles } = await getChatFreshness(root, graph, source.command);
      const context = buildChatContext(graph, query, {
        maxSeedNodes: limit, maxTokens, projectRoot: root, excludeFiles, searchEngine, graphIndex: cached,
      });
      return textResult(analysisWarning(graph) + warning + formatContextForPrompt(context));
    } catch (err) {
      return errorResult(err.message);
    }
  },
);

server.registerTool(
  "understand_explain",
  {
    title: "Understand Anything: explain",
    description:
      "Deep-dive on one component: an exact node ID, a unique name, a file path ('src/auth.ts') or a specific " +
      "function ('src/auth.ts:login'). Returns its summary, complexity, layer, " +
      "children, connections, and relationships from the knowledge graph. Unresolved queries return BM25+ ranked candidates.",
    inputSchema: {
      projectPath: projectPathParam,
      graph: graphParam,
      path: z
        .string()
        .min(1)
        .describe("Node ID, unique name, project-relative file path, file:functionName, or search terms to discover candidates."),
    },
    annotations: { readOnlyHint: true },
  },
  async ({ projectPath, graph: selection, path: target }) => {
    try {
      const root = resolveProjectRoot(projectPath);
      const { graph, graphIndex, error } = requireGraph(root, selection);
      if (error) return error;

      const context = buildExplainContext(graph, target, graphIndex);
      const warning = await stalenessWarning(root, graph, selection);
      return textResult(warning + formatExplainPrompt(context));
    } catch (err) {
      return errorResult(err.message);
    }
  },
);

server.registerTool(
  "understand_diff",
  {
    title: "Understand Anything: diff impact",
    description:
      "Map the current git changes onto the knowledge graph: which components " +
      "changed, what they affect downstream, impacted layers, and a risk " +
      "assessment. Defaults to working tree + staged + untracked changes; pass staged=true " +
      "for the index only, or base='<ref>' to diff a ref against HEAD.",
    inputSchema: {
      projectPath: projectPathParam,
      graph: graphParam,
      staged: z
        .boolean()
        .optional()
        .describe("Analyze staged changes only (default: working tree + staged + untracked)."),
      base: z
        .string()
        .optional()
        .describe("Git ref to compare against HEAD, e.g. 'main' or 'HEAD~3'."),
    },
    annotations: { readOnlyHint: true },
  },
  async ({ projectPath, graph: selection, staged, base }) => {
    try {
      const root = resolveProjectRoot(projectPath);
      const { graph, graphIndex, error } = requireGraph(root, selection);
      if (error) return error;

      let files;
      try {
        files = changedFiles(root, { staged, base });
      } catch (err) {
        return errorResult(
          `Could not compute git changes in ${root}: ${err.message}`,
        );
      }
      if (files.length === 0) {
        const scope = base
          ? `between ${base} and HEAD`
          : staged
            ? "in the index"
            : "in the working tree, index, or untracked files";
        return textResult(analysisWarning(graph) + `No changed files found ${scope} for this project.`);
      }

      const context = buildDiffContext(graph, files, graphIndex);
      const warning = await stalenessWarning(root, graph, selection);
      return textResult(warning + formatDiffAnalysis(context));
    } catch (err) {
      return errorResult(err.message);
    }
  },
);

server.registerTool(
  "understand_onboard",
  {
    title: "Understand Anything: onboarding guide",
    description:
      "Generate a standalone markdown onboarding guide from the knowledge graph: " +
      "project overview, architectural layers, key concepts, guided tour, file map, " +
      "and complexity hotspots.",
    inputSchema: { projectPath: projectPathParam, graph: graphParam },
    annotations: { readOnlyHint: true },
  },
  async ({ projectPath, graph: selection }) => {
    try {
      const root = resolveProjectRoot(projectPath);
      const { graph, error } = requireGraph(root, selection);
      if (error) return error;

      const warning = await stalenessWarning(root, graph, selection);
      return textResult(warning + buildOnboardingGuide(graph));
    } catch (err) {
      return errorResult(err.message);
    }
  },
);

server.registerTool(
  "understand_dashboard",
  {
    title: "Understand Anything: dashboard",
    description:
      "Launch the interactive knowledge-graph dashboard for a project and return " +
      "its access-token URL. The server keeps running in the background; reuse it " +
      "for the rest of the session. Share the full URL (including ?token=) with the user.",
    inputSchema: {
      projectPath: projectPathParam,
      port: z
        .number()
        .int()
        .min(0)
        .max(65535)
        .optional()
        .describe("Port to bind on 127.0.0.1 (default: OS-assigned free port)."),
    },
    annotations: { readOnlyHint: false, destructiveHint: false },
  },
  async ({ projectPath, port }) => {
    try {
      const root = resolveProjectRoot(projectPath);
      const { error } = requireGraph(root);
      if (error) return error;

      if (!fs.existsSync(path.join(VIEWER_DIST, "index.html")) || !fs.existsSync(VIEWER_STALENESS)) {
        return errorResult(
          "Dashboard build not found. Build it first:\n" +
            "  pnpm --filter understand-anything-viewer build\n" +
            `(from ${path.resolve(__dirname, "../../..")})`,
        );
      }

      const url = await startDashboard(root, port);
      return textResult(
        [
          `Dashboard is running at ${url}`,
          `Viewing: ${path.join(resolveUaDir(root), "knowledge-graph.json")}`,
          "",
          "Share the full URL including the ?token= parameter — without it the dashboard",
          "shows an access-token gate. The dashboard stays up for the rest of this session.",
        ].join("\n"),
      );
    } catch (err) {
      return errorResult(err.message);
    }
  },
);

await server.connect(new StdioServerTransport());
console.error("[understand-anything-mcp] server ready on stdio");
