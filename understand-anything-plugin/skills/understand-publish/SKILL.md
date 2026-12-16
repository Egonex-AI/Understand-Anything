---
name: understand-publish
description: Publish the project's knowledge graph to Understand Anything Cloud to share it with a team or publicly
argument-hint: "[--public | --private] [--workspace <id>] [--project <id>]"
---

# /understand-publish

Upload this project's knowledge graph to Understand Anything Cloud so teammates can open it in the browser, AI agents can query it over MCP, and public graphs can be shared with a link. It uploads the graph files in `.understand-anything/` (or `.ua/`).

For questions about graph contents before or after publication, resolve
`PLUGIN_ROOT` from the real `<SKILL_DIR>` (`cd -P` into that directory, then
`../..`) and read `$PLUGIN_ROOT/skills/graph-retrieval.md`. Run
`node "$PLUGIN_ROOT/scripts/query-graph.mjs" --project "<project-root>" -- "<question>"`
against the local published graph; add `--graph domain` for business flows.
Publication uploads the complete saved artifacts. Search results are query
context and must not be used as the upload payload. The hosted application's
deployed version determines its search behavior.

## Instructions

1. Check that a knowledge graph exists. If `.understand-anything/knowledge-graph.json` and `.ua/knowledge-graph.json` are both missing, tell the user to run `/understand` first and stop.

2. Find this skill's directory, `<SKILL_DIR>` (the base directory your platform reported when loading this skill). If it is unknown, check in order and use the first that contains `publish.mjs`:
   - `${CLAUDE_PLUGIN_ROOT}/skills/understand-publish/`
   - `${DEVIN_PLUGIN_ROOT}/skills/understand-publish/`
   - `~/.understand-anything-plugin/skills/understand-publish/`
   - `~/.gemini/config/skills/understand-publish/`
   - `~/.gemini/config/plugins/understand-anything/skills/understand-publish/`

3. Run the publish script with the user's arguments, from the project directory:
   ```bash
   node "<SKILL_DIR>/publish.mjs" $ARGUMENTS
   ```
   - The first run signs in through the browser: the script prints a link and a short code. Tell the user to open the link and confirm the code, then wait for the script to finish (it polls for up to 15 minutes). Run it with a generous timeout.
   - `--public` publishes a graph anyone with the link can view (free). Private graphs need the Pro plan (personal) or Team plan (team workspaces).
   - `--workspace <id>` uploads to a team workspace; `--project <id>` sets the project ID (defaults to the repository folder name).
   - `--whoami` lists the signed-in account and workspaces; `--logout` signs out and revokes the saved token.
   - Self-hosted servers: set `UA_CLOUD_URL`. In CI, set `UA_CLOUD_TOKEN` to an API token.

4. Report the result to the user:
   - On success, show the **View** and **Manage** links the script printed.
   - If the script exits with code 2, the plan does not allow private projects: show the message, and offer to publish with `--public` instead or to open the upgrade link.
