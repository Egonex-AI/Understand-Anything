---
name: understand-onboard
description: Use when you need to generate an onboarding guide for new team members joining a project
argument-hint: "[optional focus or role]"
---

# /understand-onboard

Generate an onboarding guide using the complete architecture and tour, then
retrieve evidence for the reader's focus.

1. **Resolve the project and plugin roots.** Replace `<SKILL_DIR>` with this
   skill's platform-reported directory. Resolve symlinks before moving up.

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
   graph selection, freshness warning, and evidence rules. The helper uses
   `getGraphFreshnessBatch` for committed and working-tree changes; retain its
   warnings in the guide.

3. **Generate the full guide through the shared helper.**

   ```bash
   node "$PLUGIN_ROOT/scripts/query-graph.mjs" --project "$PROJECT_ROOT" --mode onboard
   ```

   If the user supplied a focus or role, append `--query "$ARGUMENTS"` to include
   BM25+ ranked context and available source snippets for that focus. Use
   `--graph domain` for a business-flow guide; wiki and Figma graphs use the
   default structural graph file. The guide retains all layers and tour steps.

4. **Expand important topics.** Run `--mode search -- "<topic>"` for concepts,
   dependencies, domain rules, or design tokens, and `--mode explain --
   "<node-id>"` for a specific component. Read cited files when more evidence is
   needed. Explain missing coverage and unmapped concepts explicitly.

5. **Write the guide.** Include project overview, architecture, key concepts,
   guided tour, component/file map, and complexity hotspots. Use source
   locations and graph relationships to explain the recommended learning order.
   If requested, save it to `docs/UA_ONBOARDING.md`.
