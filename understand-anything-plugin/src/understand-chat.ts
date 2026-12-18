import type { KnowledgeGraph } from "@understand-anything/core";
import { buildChatContext, buildChatContextWithProvider, formatContextForPrompt,
  type ChatContext, type ChatContextOptions, type ChatRetrievalProvider } from "./context-builder.js";

/**
 * Build a complete chat prompt by combining knowledge graph context
 * with a system instruction for answering codebase questions.
 */
export function buildChatPrompt(
  graph: KnowledgeGraph,
  query: string,
  options?: number | ChatContextOptions,
): string {
  return formatChatPrompt(buildChatContext(graph, query, options), query);
}

export async function buildChatPromptWithProvider(
  graph: KnowledgeGraph, query: string, provider: ChatRetrievalProvider, options?: number | ChatContextOptions,
): Promise<string> {
  return formatChatPrompt(await buildChatContextWithProvider(graph, query, provider, options), query);
}

function formatChatPrompt(context: ChatContext, query: string): string {
  const formattedContext = formatContextForPrompt(context);
  const MAX_CONTEXT_CHARS = 2000;
  const truncatedContext = formattedContext.length > MAX_CONTEXT_CHARS
    ? formattedContext.slice(0, MAX_CONTEXT_CHARS) + "\n...[truncated]"
    : formattedContext;

  return [
    "You are a knowledgeable assistant that answers questions about a software codebase.",
    "Use the following knowledge graph context to inform your answer.",
    "Reference specific files, functions, classes, and relationships from the graph.",
    "If layers are present, explain which architectural layer(s) are relevant.",
    "Be concise but thorough — link concepts to actual code locations.",
    "",
    "---",
    "",
    truncatedContext,
    "---",
    "",
    `**User question:** ${query}`,
  ].join("\n");
}
