---
name: understand-chat
description: Use when you need to ask questions about a codebase or understand code using a knowledge graph
argument-hint: "[query]"
---

# /understand-chat

Answer questions about this codebase using ranked, token-bounded knowledge graph
context and source snippets. The shared query helper uses the same BM25+ search,
graph expansion, and prompt formatting as the MCP server.

## Instructions

1. **Resolve the project and plugin roots.** Set `PROJECT_ROOT` to the current
   project directory. Replace `<SKILL_DIR>` with the base directory reported by
   your platform when loading this skill. Check these plugin candidates in order:
   `${CLAUDE_PLUGIN_ROOT}`, `${DEVIN_PLUGIN_ROOT}`, `<SKILL_DIR>/../..`,
   `~/.understand-anything-plugin`, the real paths of the personal skills under
   `~/.agents/skills/` and `~/.copilot/skills/`, the clone locations below, and
   finally the Antigravity fallbacks (`~/.gemini/config/skills/` and
   `~/.gemini/config/plugins/understand-anything`).

   ```bash
   PROJECT_ROOT=$(pwd -P)
   SKILL_DIR_RELATIVE=$(cd -P "<SKILL_DIR>" 2>/dev/null && cd ../.. && pwd || echo "")
   SKILL_REAL=$(realpath ~/.agents/skills/understand-chat 2>/dev/null || readlink -f ~/.agents/skills/understand-chat 2>/dev/null || echo "")
   SELF_RELATIVE=$([ -n "$SKILL_REAL" ] && cd "$SKILL_REAL/../.." 2>/dev/null && pwd || echo "")
   COPILOT_SKILL_REAL=$(realpath ~/.copilot/skills/understand-chat 2>/dev/null || readlink -f ~/.copilot/skills/understand-chat 2>/dev/null || echo "")
   COPILOT_SELF_RELATIVE=$([ -n "$COPILOT_SKILL_REAL" ] && cd "$COPILOT_SKILL_REAL/../.." 2>/dev/null && pwd || echo "")
   AGY_SKILL_REAL=$(realpath ~/.gemini/config/skills/understand-chat 2>/dev/null || readlink -f ~/.gemini/config/skills/understand-chat 2>/dev/null || echo "")
   AGY_SELF_RELATIVE=$([ -n "$AGY_SKILL_REAL" ] && cd "$AGY_SKILL_REAL/../.." 2>/dev/null && pwd || echo "")

   PLUGIN_ROOT=""
   for candidate in \
     "${CLAUDE_PLUGIN_ROOT}" \
     "${CLAUDE_PLUGIN_ROOT}/understand-anything-plugin" \
     "${DEVIN_PLUGIN_ROOT}" \
     "${DEVIN_PLUGIN_ROOT}/understand-anything-plugin" \
     "$SKILL_DIR_RELATIVE" \
     "$HOME/.understand-anything-plugin" \
     "$SELF_RELATIVE" \
     "$COPILOT_SELF_RELATIVE" \
     "$HOME/.codex/understand-anything/understand-anything-plugin" \
     "$HOME/.opencode/understand-anything/understand-anything-plugin" \
     "$HOME/.pi/understand-anything/understand-anything-plugin" \
     "$HOME/understand-anything/understand-anything-plugin" \
     "$AGY_SELF_RELATIVE" \
     "$HOME/.gemini/config/plugins/understand-anything"; do
     if [ -n "$candidate" ] && [ -f "$candidate/scripts/query-graph.mjs" ]; then
       PLUGIN_ROOT="$candidate"; break
     fi
   done
   if [ -z "$PLUGIN_ROOT" ]; then
     echo "Error: Cannot find the understand-anything plugin root. Check the installation paths above."
     exit 1
   fi
   ```

2. **Retrieve context for the question.** Read
   `$PLUGIN_ROOT/skills/graph-retrieval.md` for graph selection and shared modes.
   Run:

   ```bash
   node "$PLUGIN_ROOT/scripts/query-graph.mjs" --project "$PROJECT_ROOT" -- "$ARGUMENTS"
   ```

   The helper resolves `.ua/knowledge-graph.json`, preferring the legacy
   `.understand-anything/knowledge-graph.json` when that directory exists.
   If no graph exists, report its error and ask the user to run `/understand`.
   The defaults are 15 matched seed nodes, 15 ranked supporting nodes, and 3,500
   estimated context tokens. Use `--limit <1-50>` and `--max-tokens <500-20000>`
   before `--` when the question requires a different context allowance.
   For business domains, flows, and steps, add `--graph domain`. For questions
   spanning code and business behavior, query both selections. Wiki and Figma
   graphs use the default `--graph structural`; design tokens and component
   metadata are indexed alongside names and summaries.

   If `dist/` has not been built, run the following from `PLUGIN_ROOT`, then
   repeat the query:

   ```bash
   cd "$PLUGIN_ROOT" && pnpm install --frozen-lockfile
   pnpm --filter @understand-anything/core build
   pnpm --filter @understand-anything/skill build
   ```

3. **Read the freshness warning and retrieval evidence.** The helper calls
   `getGraphFreshnessBatch` with `project.gitCommitHash` and checks committed,
   staged, unstaged, and untracked project changes. Its Git queries use the
   monorepo-safe `-- .` pathspec, ignore `.ua/` and `.understand-anything/`, and
   treat a hash mismatch as fresh when the project diff is empty. Changed files
   are excluded from source slicing. If Git metadata is unavailable, the helper
   warns and continues with graph metadata while omitting source snippets.
   Include any freshness warning when answering. Run `/understand` to refresh
   stale graph context.

   Primary matched components include file paths, line ranges, summaries, match
   reasons, semantic metadata, and available source snippets. Supporting
   components include a concise connecting relationship. Source snippets are
   capped at 45 lines and marked when truncated. Omission notes indicate limits
   on source availability or context size.

4. **Inspect further when needed.** If results are sparse or a particular symbol
   needs more context, run `query-graph.mjs` again with refined keywords or its
   exact symbol/file name. Read the specific `filePath:lineRange` cited in the
   output when deeper source inspection is needed. For changed files, inspect
   current source and account for shifted line ranges.

5. **Answer using the retrieved evidence.** Reference specific files, functions,
   relationships, and relevant architectural layers. Explain how the components
   answer the question. If retrieval found no matching components, state that
   limitation and use focused follow-up queries to investigate.
