#!/usr/bin/env node
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { parseArgs } from "node:util";

const { values, positionals } = parseArgs({
  options: {
    project: { type: "string" }, limit: { type: "string" },
    "max-tokens": { type: "string" }, query: { type: "string" },
    help: { type: "boolean", short: "h" },
  },
  allowPositionals: true,
});
if (values.help) {
  console.log("Usage: query-graph.mjs [--project <dir>] [--limit <1-50>] [--max-tokens <500-20000>] [--query <text>] [--] <query>");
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
if (!query) fail("Provide a query via --query or positional arguments. Use --help for usage.");
const maxSeedNodes = count(values.limit, 15, 1, 50, "--limit");
const maxTokens = count(values["max-tokens"], 3500, 500, 20000, "--max-tokens");
const projectRoot = resolve(values.project ?? process.cwd());
if (!existsSync(new URL("../../dist/index.js", import.meta.url)) ||
    !existsSync(new URL("../../packages/core/dist/index.js", import.meta.url))) {
  fail("Plugin build is missing. From the plugin root, run pnpm --filter @understand-anything/core build and pnpm --filter @understand-anything/skill build.");
}
const { loadGraph, resolveUaDir } = await import("@understand-anything/core");
const { buildChatContext, formatContextForPrompt, getChatFreshness } = await import("../../dist/index.js");
const graph = loadGraph(projectRoot);
if (!graph) fail(`No knowledge graph found at ${resolve(resolveUaDir(projectRoot), "knowledge-graph.json")}. Run /understand first.`);
const { warning, excludeFiles } = await getChatFreshness(projectRoot, graph);
const context = buildChatContext(graph, query, { maxSeedNodes, maxTokens, projectRoot, excludeFiles });
console.log(warning + formatContextForPrompt(context));
