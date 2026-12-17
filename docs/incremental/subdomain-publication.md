# Subdomain merge publication

`merge-subdomain-graphs.py` publishes `knowledge-graph.json` together with the pending structural-edge state in `merge-report.json`. Every input graph and the existing recovery report must parse successfully before publication begins. JSON numbers must fit the finite number range supported by both Python and Node. Invalid inputs stop the merge and preserve the existing files.

## Publication protocol

The merger records the exact previous UTF-8 contents and the complete next contents of both files in a version 2 `publication.json` journal with `kind: "subdomain-merge"`. The journal accepts exactly those two artifact names. An atomic exclusive creation prevents a merge from replacing another analysis transaction.

Each replacement is written and flushed to a temporary file in the destination directory, then renamed over its target. The recovery report is replaced first, and the graph is replaced last. Existing read-only files are rejected before staging. The shared journal remains present until both replacements are complete; core, dashboard, and viewer readers reject graph reads while it exists. This is a recoverable multi-file publication protocol, not a simultaneous filesystem replacement of both files.

Write failures propagate immediately. A failure before the journal is staged leaves the published files unchanged. A failure after staging keeps the journal and any complete replacements; temporary partial writes never truncate the published files. The original subdomain inputs must remain available after a failed merge.

## Recovery

After the publishing process has stopped, either command restores the exact previous graph and recovery report, including the previous absence of either file:

```sh
node understand-anything-plugin/skills/understand/recover-publication.mjs /path/to/project
python3 understand-anything-plugin/skills/understand/merge-subdomain-graphs.py /path/to/project --recover
```

The Node recovery entry point also supports ordinary analysis transactions. The Python entry point accepts only subdomain transactions. Both validate the artifact inventory and contents before writing, and refuse recovery if a current file differs from both its recorded previous and next contents. In that case, preserve the later edit and the journal before resolving the conflict. Neither recovery entry point overwrites an unrecognized edit.

Recovery removes the shared journal only after restoring both original artifacts. It can then be repeated safely, and the next merge can retry the unchanged subdomain inputs. The same protocol applies in `.ua/` and the legacy `.understand-anything/` directory.
