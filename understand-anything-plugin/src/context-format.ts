import type { GraphNode } from "@understand-anything/core/types";
import type { ChatContext } from "./context-builder.js";

const CJK = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
const OMITTED = "> Additional context omitted due to retrieval limits or token budget.";

/** Deterministic estimate: four ASCII characters or 1.5 CJK characters per token. */
export function estimateTokens(text: string): number {
  let units = 0;
  for (const character of text) units += CJK.test(character) ? 8 : character.codePointAt(0)! <= 127 ? 3 : 6;
  return Math.ceil(units / 12);
}

function truncate(text: string, budget: number): string {
  if (estimateTokens(text) <= budget) return text;
  const characters = Array.from(text);
  let low = 0;
  let high = characters.length;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (estimateTokens(characters.slice(0, middle).join("") + "…") <= budget) low = middle;
    else high = middle - 1;
  }
  return budget > 0 ? characters.slice(0, low).join("") + "…" : "";
}

function location(node: GraphNode): string {
  return `${node.filePath ?? ""}${node.lineRange ? `:${node.lineRange[0]}-${node.lineRange[1]}` : ""}`;
}

function primary(node: GraphNode, context: ChatContext, fieldBudget = Infinity): string {
  const clip = (value: string) => truncate(value, fieldBudget);
  const lines = [`### ${node.name} (${node.type})`];
  lines.push(`- **ID:** ${node.id}`);
  if (node.filePath) lines.push(`- **File:** ${location(node)}`);
  lines.push(`- **Complexity:** ${node.complexity}`, `- **Summary:** ${clip(node.summary)}`);
  if (context.nodeReasons?.[node.id]) lines.push(`- **Match:** ${clip(context.nodeReasons[node.id])}`);
  if (node.tags.length) lines.push(`- **Tags:** ${clip(node.tags.join(", "))}`);
  if (node.domainMeta) {
    const meta = node.domainMeta;
    const details = [meta.entities?.length ? `Entities: ${meta.entities.join(", ")}` : "",
      meta.businessRules?.length ? `Rules: ${meta.businessRules.join("; ")}` : "",
      meta.crossDomainInteractions?.length ? `Interactions: ${meta.crossDomainInteractions.join("; ")}` : "",
      meta.entryPoint ? `Entry: ${meta.entryPoint}` : "", meta.entryType ?? ""].filter(Boolean).join("; ");
    lines.push(`- **Domain:** ${clip(details)}`);
  }
  if (node.knowledgeMeta) {
    const meta = node.knowledgeMeta;
    lines.push(`- **Knowledge:** ${clip([meta.category, meta.wikilinks?.join(", "), meta.backlinks?.join(", "), meta.content].filter(Boolean).join("; "))}`);
  }
  if (node.languageNotes) lines.push(`- **Language Notes:** ${clip(node.languageNotes)}`);
  if (node.figmaMeta) {
    const meta = node.figmaMeta;
    lines.push(`- **Design:** ${clip([meta.figmaType, meta.nodeId, meta.tokenKind, meta.tokenValue,
      meta.componentKey, meta.prototypeTargets?.join(", ")].filter(Boolean).join("; "))}`);
  }
  if (context.snippetNotes?.[node.id]) lines.push(`- ${context.snippetNotes[node.id]}`);
  return lines.join("\n");
}

/** The budget covers all formatted context, including headings and omission notes. */
export function formatContextForPrompt(context: ChatContext, options: { maxTokens?: number } = {}): string {
  const budget = options.maxTokens ?? context.maxTokens ?? 3500;
  if (!Number.isSafeInteger(budget) || budget < 0) throw new RangeError("maxTokens must be a non-negative safe integer");
  if (budget === 0) return "";
  const blocks: string[] = [];
  const reserve = Math.min(budget, estimateTokens(`\n\n${OMITTED}`));
  let omitted = (context.omittedNeighbors ?? 0) > 0;
  const fits = (block: string) => estimateTokens([...blocks, block].join("\n\n")) <= budget - reserve;
  const add = (block: string): boolean => {
    if (!fits(block)) { omitted = true; return false; }
    blocks.push(block);
    return true;
  };
  const header = `# Project: ${context.projectName}\n\n${context.projectDescription}\n\n**Languages:** ${context.languages.join(", ")}\n**Frameworks:** ${context.frameworks.join(", ")}`;
  const headerBudget = Math.max(0, Math.min(budget - reserve, Math.floor(budget / 5)));
  const clippedHeader = truncate(header, headerBudget);
  if (clippedHeader !== header) omitted = true;
  if (clippedHeader) add(clippedHeader);

  const seeds = new Set(context.seedNodeIds ?? context.relevantNodes.map((node) => node.id));
  const primaryNodes = context.relevantNodes.filter((node) => seeds.has(node.id));
  const rendered = new Set<string>();
  if (primaryNodes.length && add("## Code Components\n\n### Primary Matched Components")) {
    for (let index = 0; index < primaryNodes.length; index++) {
      const node = primaryNodes[index];
      const remaining = budget - reserve - estimateTokens(blocks.join("\n\n")) - 2;
      const allocation = Math.floor(remaining / (primaryNodes.length - index));
      let details = primary(node, context);
      if (estimateTokens(details) > allocation) {
        let low = 0;
        let high = allocation;
        while (low < high) {
          const middle = Math.ceil((low + high) / 2);
          if (estimateTokens(primary(node, context, middle)) <= allocation) low = middle;
          else high = middle - 1;
        }
        details = primary(node, context, low);
        omitted = true;
      }
      if (!add(details)) break;
      rendered.add(node.id);
      const snippet = context.snippets?.[node.id];
      if (snippet) {
        // Use a fence longer than any backtick run in the source.
        const fence = "`".repeat([...snippet.code.matchAll(/`+/g)].reduce((length, match) => Math.max(length, match[0].length + 1), 3));
        const code = `**Source:** ${snippet.filePath}:${snippet.lineRange.join("-")}\n${fence}\n${snippet.code}\n${fence}${snippet.truncated ? "\nSource truncated to 45 lines." : ""}`;
        if (estimateTokens(details + "\n\n" + code) <= allocation && fits(code)) add(code);
        else omitted = true;
      }
    }
  }
  const neighbors = context.relevantNodes.filter((node) => !seeds.has(node.id));
  if (neighbors.length && add("### Connected Supporting Components")) {
    for (const node of neighbors) {
      const line = `- ${node.name} (${[node.type, node.id, location(node)].filter(Boolean).join(", ")}) — ${context.nodeReasons?.[node.id] ?? "connected"} — ${node.summary}`;
      if (!add(line)) break;
      rendered.add(node.id);
    }
  }
  const layers = context.relevantLayers.filter((layer) => layer.nodeIds.some((id) => rendered.has(id)));
  if (layers.length && add("## Relevant Layers")) {
    for (const layer of layers) if (!add(`### ${layer.name}\n${layer.description}`)) break;
  }
  const edges = context.relevantEdges.filter((edge) => rendered.has(edge.source) && rendered.has(edge.target));
  if (edges.length && add("## Relationships")) {
    const names = new Map(context.relevantNodes.map((node) => [node.id, node.name]));
    for (const edge of edges) {
      const arrow = edge.direction === "backward" ? "←" : edge.direction === "bidirectional" ? "↔" : "→";
      const line = `- ${names.get(edge.source)} ${arrow} ${names.get(edge.target)} (${edge.type}, ${edge.direction})${edge.description ? `: ${edge.description}` : ""}`;
      if (!add(line)) break;
    }
  }
  if (omitted && estimateTokens([...blocks, OMITTED].join("\n\n")) <= budget) blocks.push(OMITTED);
  return blocks.join("\n\n");
}
