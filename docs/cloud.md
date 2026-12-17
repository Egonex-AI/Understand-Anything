# Understand Anything Cloud

Understand Anything is free and open source, and everything runs locally. Understand Anything Cloud is an optional hosted service on [understand-anything.com](https://understand-anything.com) for sharing graphs:

- **Analyze once.** One person or a CI job runs the analysis; everyone else opens the graph in the browser without running it again.
- **Share with a link.** Publish a graph publicly and anyone can explore it in the browser, no account needed.
- **Private and team graphs.** Keep graphs private (Pro), or share them with your team in a team workspace with member roles (Team).
- **Multi-repo views.** Combine the graphs of several repositories into one view to see how services connect (Team).
- **Always up to date.** On every push, GitHub Actions updates the graph incrementally, re-analyzing only the files that changed.
- **Team notes.** Add what your team knows to any file, function or class on the map. Notes stay when the graph is updated, and agents connected over MCP get them with the node.
- **Pull request comments.** Each pull request gets a comment with the layers it changes and the files that depend on them, linked to the map with the changes highlighted.
- **MCP for AI agents.** Give Claude Code, Cursor or any MCP client access to every graph in your workspaces, with no local analysis.
- **Enterprise.** Single sign-on (OpenID Connect), audit log and self-hosting.

Uploading graphs needs the Pro plan (personal workspace) or the Team plan (team workspaces).

The command uploads the graph files in `.understand-anything/` (or `.ua/`). The hosted viewer links each file to your repository.

## Publish a graph

After analyzing a project with `/understand`:

```bash
/understand-publish            # private to the workspace
/understand-publish --public   # anyone with the link can view
```

The first run signs you in: the command prints a link and a short code to confirm in the browser. Other options:

| Option | Meaning |
| --- | --- |
| `--workspace <id>` | Upload to a team workspace (default: your personal workspace) |
| `--project <id>` | Project ID (default: the repository folder name) |
| `--pull` | Download the latest uploaded graph into `.understand-anything/`, for example on another computer |
| `--whoami` | Show the signed-in account and its workspaces |
| `--logout` | Sign out on this computer and revoke its token |

Environment variables: `UA_CLOUD_TOKEN` (an API token, for CI) and `UA_CLOUD_URL` (a self-hosted server).

## GitHub Actions

This workflow downloads the current graph, updates it incrementally with Claude Code using your own Anthropic API key, and publishes it on every push to `main`.

1. Create an API token at [understand-anything.com/app/tokens](https://understand-anything.com/app/tokens) and save it as the repository secret `UA_CLOUD_TOKEN`.
2. Save your Anthropic API key as the repository secret `ANTHROPIC_API_KEY`.
3. Add `.github/workflows/understand-anything.yml`:

```yaml
name: Understand Anything Cloud

on:
  push:
    branches: [main]
  workflow_dispatch:

concurrency:
  group: understand-anything
  cancel-in-progress: true

jobs:
  publish:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
        with:
          fetch-depth: 0

      - uses: actions/setup-node@v4
        with:
          node-version: 22

      - name: Install Claude Code and Understand Anything
        run: |
          npm install -g @anthropic-ai/claude-code
          claude plugin marketplace add KnowifyLab/Understand-Anything
          claude plugin install understand-anything@understand-anything

      - name: Download the current graph
        env:
          UA_CLOUD_TOKEN: ${{ secrets.UA_CLOUD_TOKEN }}
        run: node ~/.claude/plugins/marketplaces/understand-anything/understand-anything-plugin/skills/understand-publish/publish.mjs --pull --workspace YOUR_WORKSPACE

      - name: Update the graph
        env:
          ANTHROPIC_API_KEY: ${{ secrets.ANTHROPIC_API_KEY }}
        run: claude -p "/understand-anything:understand" --dangerously-skip-permissions

      - name: Publish
        env:
          UA_CLOUD_TOKEN: ${{ secrets.UA_CLOUD_TOKEN }}
        run: node ~/.claude/plugins/marketplaces/understand-anything/understand-anything-plugin/skills/understand-publish/publish.mjs --workspace YOUR_WORKSPACE
```

Replace `YOUR_WORKSPACE` with the workspace ID shown in the workspace settings.

## Pull request comments

On every pull request, this workflow posts one comment that shows what the change touches: the layers of the changed files, the other files that depend on them, and the plain-English summary of each, with a link to the map with the changes highlighted. It reads the latest graph you published, so no model runs and no Anthropic API key is needed. Later pushes to the pull request update the same comment.

1. Publish the graph of your main branch (see [GitHub Actions](#github-actions) above) and save an API token as the repository secret `UA_CLOUD_TOKEN`.
2. Add `.github/workflows/understand-anything-pr.yml`:

```yaml
name: Understand Anything pull request comment

on:
  pull_request:
    types: [opened, synchronize, reopened, ready_for_review]

permissions:
  contents: read
  pull-requests: write

jobs:
  comment:
    # Repository secrets are not available to pull requests from forks.
    if: github.event.pull_request.head.repo.full_name == github.repository
    runs-on: ubuntu-latest
    steps:
      - name: Post what the pull request touches
        env:
          GH_TOKEN: ${{ github.token }}
          UA_CLOUD_TOKEN: ${{ secrets.UA_CLOUD_TOKEN }}
          PR: ${{ github.event.pull_request.number }}
        run: |
          gh api "repos/$GITHUB_REPOSITORY/pulls/$PR/files" --paginate --jq '.[].filename' > files.txt
          jq -n --argjson pr "$PR" --rawfile f files.txt '{pr: $pr, files: ($f | split("\n") | map(select(length > 0)))}' > body.json
          curl -fsS -X POST "https://understand-anything.com/api/v1/workspaces/YOUR_WORKSPACE/projects/YOUR_PROJECT/impact" \
            -H "Authorization: Bearer $UA_CLOUD_TOKEN" -H "Content-Type: application/json" --data @body.json \
            | jq -r .markdown > comment.md
          id=$(gh api "repos/$GITHUB_REPOSITORY/issues/$PR/comments" --paginate \
            --jq '.[] | select(.body | startswith("<!-- understand-anything-impact -->")) | .id' | head -n 1)
          if [ -n "$id" ]; then
            gh api -X PATCH "repos/$GITHUB_REPOSITORY/issues/comments/$id" -F body=@comment.md > /dev/null
          else
            gh pr comment "$PR" --repo "$GITHUB_REPOSITORY" --body-file comment.md
          fi
```

Replace `YOUR_WORKSPACE` and `YOUR_PROJECT` with the IDs in the project's address, `understand-anything.com/app/w/YOUR_WORKSPACE/p/YOUR_PROJECT`.

## Connect AI agents (MCP)

Create an API token at [understand-anything.com/app/tokens](https://understand-anything.com/app/tokens), then:

```bash
claude mcp add --transport http understand-anything https://understand-anything.com/api/mcp \
  --header "Authorization: Bearer <token>"
```

The server offers `list_projects`, `project_overview`, `search_graph` and `explain_node` over every graph you can access.

## Plans

| | Free | Pro | Team | Enterprise |
| --- | --- | --- | --- | --- |
| Price | $0 | $5 / month, or $48 / year | $10 per member / month, or $96 per member / year | Custom |
| Open-source plugin, runs locally | ✓ | ✓ | ✓ | ✓ |
| Upload graphs, public share links | | ✓ | ✓ | ✓ |
| Private graphs | | ✓ | ✓ | ✓ |
| Team workspace, roles | | | ✓ | ✓ |
| Multi-repo views | | | ✓ | ✓ |
| GitHub Actions, MCP | | ✓ | ✓ | ✓ |
| Pull request comments | | ✓ | ✓ | ✓ |
| Notes on the map | | ✓ | ✓ | ✓ |
| SSO, audit log, self-hosting | | | | ✓ |
