#!/usr/bin/env node
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { parseArgs } from "node:util";

const { values, positionals } = parseArgs({
  options: {
    project: { type: "string" }, limit: { type: "string" },
    "max-tokens": { type: "string" }, query: { type: "string" },
    mode: { type: "string", default: "search" },
    graph: { type: "string", default: "structural" },
    staged: { type: "boolean" }, base: { type: "string" },
    file: { type: "string", multiple: true }, "files-json": { type: "string" },
    "write-overlay": { type: "boolean" },
    help: { type: "boolean", short: "h" },
  },
  allowPositionals: true,
});
if (values.help) {
  console.log(`Usage: query-graph.mjs [--project <dir>] [--graph structural|domain]
  [--mode search|explain|diff|onboard] [--limit <1-50>] [--max-tokens <500-20000>]
  [--query <text>] [--] [query or explain target]
Diff: [--staged | --base <ref> | --file <path>... | --files-json <path>]
      [--write-overlay] (structural graph only)
Diff and onboard accept an optional query for additional ranked context.`);
  process.exit(0);
}
function fail(message) {
  console.error(`Error: ${message}`);
  process.exit(1);
}
function count(value, fallback, minimum, maximum, name) {
  const number = value === undefined ? fallback : Number(value);
  if (!Number.isSafeInteger(number) || number < minimum || number > maximum) fail(`${name} must be an integer from ${minimum} to ${maximum}.`);
  return number;
}
const query = [values.query, ...positionals].filter(Boolean).join(" ").trim();
if (!["search", "explain", "diff", "onboard"].includes(values.mode)) fail("--mode must be search, explain, diff, or onboard.");
if (["search", "explain"].includes(values.mode) && !query) fail("Provide a query via --query or positional arguments. Use --help for usage.");
const diffOptions = values.staged || values.base !== undefined || values.file !== undefined || values["files-json"] !== undefined || values["write-overlay"];
if (values.mode !== "diff" && diffOptions) fail("Diff options require --mode diff.");
if ([values.staged, values.base !== undefined, values.file !== undefined, values["files-json"] !== undefined].filter(Boolean).length > 1) {
  fail("Choose one diff scope: --staged, --base, --file, or --files-json.");
}
if (values["write-overlay"] && values.graph !== "structural") fail("--write-overlay requires --graph structural.");
if (values.base === "") fail("--base must be a non-empty Git ref.");
const maxSeedNodes = count(values.limit, 15, 1, 50, "--limit");
const maxTokens = count(values["max-tokens"], 3500, 500, 20000, "--max-tokens");
const projectRoot = resolve(values.project ?? process.cwd());
if (!existsSync(new URL("../dist/index.js", import.meta.url)) ||
    !existsSync(new URL("../packages/core/dist/index.js", import.meta.url))) {
  fail("Plugin build is missing. From the plugin root, run pnpm --filter @understand-anything/core build and pnpm --filter @understand-anything/skill build.");
}
const { resolveUaDir } = await import("@understand-anything/core");
const { buildChatContext, formatContextForPrompt, getChatFreshness,
  buildExplainContext, formatExplainPrompt, buildDiffContext, formatDiffAnalysis,
  buildOnboardingGuide, graphSource, changedFiles, analysisWarning } = await import("../dist/index.js");
const source = graphSource(values.graph);
const graph = source.load(projectRoot);
if (!graph) fail(`No knowledge graph found at ${resolve(resolveUaDir(projectRoot), source.filename)}. Run ${source.command} first.`);
const { warning, excludeFiles } = await getChatFreshness(projectRoot, graph, source.command);
const sections = [];
if (values.mode === "explain") {
  sections.push(formatExplainPrompt(buildExplainContext(graph, query)));
} else if (values.mode === "onboard") {
  sections.push(buildOnboardingGuide(graph));
} else if (values.mode === "diff") {
  const files = values["files-json"] !== undefined
    ? JSON.parse(readFileSync(resolve(values["files-json"]), "utf8"))
    : values.file ?? changedFiles(projectRoot, { staged: values.staged, base: values.base });
  if (!Array.isArray(files) || files.some((file) => typeof file !== "string" || !file.trim())) {
    fail("Changed files must be a JSON array of non-empty project-relative file paths.");
  }
  const context = buildDiffContext(graph, [...new Set(files)]);
  sections.push(formatDiffAnalysis(context));
  if (values["write-overlay"]) {
    writeFileSync(resolve(resolveUaDir(projectRoot), "diff-overlay.json"), JSON.stringify({
      version: "1.0.0", baseBranch: values.base ?? (values.staged ? "index" : values.file || values["files-json"] ? "explicit files" : "working tree"),
      generatedAt: new Date().toISOString(), changedFiles: context.changedFiles,
      changedNodeIds: context.changedNodes.map((node) => node.id),
      affectedNodeIds: context.affectedNodes.map((node) => node.id),
    }, null, 2) + "\n");
  }
}
if (query && values.mode !== "explain") {
  const context = buildChatContext(graph, query, { maxSeedNodes, maxTokens, projectRoot, excludeFiles });
  sections.push(formatContextForPrompt(context));
}
console.log(analysisWarning(graph) + warning + sections.join("\n\n"));
