---
name: understand-explain
description: Use when you need a deep-dive explanation of a file, function, module, business flow, knowledge article, or design component
argument-hint: "[node-id, file:function, or search terms]"
---

# /understand-explain

Explain a component using its graph neighborhood and the referenced source.

1. **Resolve the project and plugin roots.** Replace `<SKILL_DIR>` with this
   skill's directory reported by the platform. Resolve symlinks before moving
   to the plugin root; this supports personal skills and clone installations.

   ```bash
   PROJECT_ROOT=$(pwd -P)
   PLUGIN_ROOT="${CLAUDE_PLUGIN_ROOT:-${DEVIN_PLUGIN_ROOT:-}}"
   if [ -f "$PLUGIN_ROOT/understand-anything-plugin/scripts/query-graph.mjs" ]; then
     PLUGIN_ROOT="$PLUGIN_ROOT/understand-anything-plugin"
   fi
   if [ ! -f "$PLUGIN_ROOT/scripts/query-graph.mjs" ]; then
     PLUGIN_ROOT=$(cd -P "<SKILL_DIR>" && cd ../.. && pwd -P)
   fi
   ```

2. **Read `$PLUGIN_ROOT/skills/graph-retrieval.md`.** Follow its build checks,
   graph selection, freshness warning, and evidence rules. The query helper
   runs `getGraphFreshnessBatch`, including project-scoped committed and
   working-tree changes, before returning context. Include its warnings.

3. **Resolve the component through the shared helper.** Use an exact node ID,
   unique name, file path, or `file:function`. Add `--graph domain` for a business
   domain, flow, or step. Knowledge and Figma nodes use `--graph structural`.

   ```bash
   node "$PLUGIN_ROOT/scripts/query-graph.mjs" --project "$PROJECT_ROOT" --mode explain -- "$ARGUMENTS"
   ```

   When a query has no unique target, the output lists BM25+ ranked candidates
   with exact IDs. Inspect their evidence and repeat with the relevant ID. If
   the intended component remains ambiguous, report the candidates clearly.
   For broader questions, run the same helper with `--mode search` to retrieve
   ranked relationships, semantic metadata, and fresh source snippets.

4. **Inspect the cited source.** Read the target's `filePath` and relevant line
   ranges when available. If the graph is stale, locate the symbol in current
   source before using stored line numbers. For knowledge and design nodes,
   use their article content or Figma metadata and graph relationships.

5. **Explain the component in context.** Cover its purpose, architectural layer,
   internal components, incoming and outgoing relationships, inputs and outputs,
   and significant design decisions. Cite specific locations and distinguish
   graph evidence from observations in current source.
