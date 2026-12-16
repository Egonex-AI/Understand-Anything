import { realpathSync, statSync } from "node:fs";
import { join } from "node:path";
import { assertPublicationComplete, resolveUaDir } from "@understand-anything/core";
import { SearchEngine } from "@understand-anything/core/search";
import { graphSource } from "@understand-anything/skill";

/** Process-local graph/index cache. Never writes a search index to disk. */
export class GraphCache {
  #entries = new Map();

  get(projectRoot, selection = "structural") {
    const root = realpathSync(projectRoot);
    const source = graphSource(selection);
    const key = JSON.stringify([root, selection]);
    const directory = resolveUaDir(root);
    const graphPath = join(directory, source.filename);
    // Preserve persistence's publication barrier even when graph bytes are cached.
    assertPublicationComplete(directory);
    const stat = statSync(graphPath, { throwIfNoEntry: false });
    if (!stat) {
      this.#entries.delete(key);
      return null;
    }
    const canonicalPath = realpathSync(graphPath);
    const cached = this.#entries.get(key);
    if (cached?.graphPath === canonicalPath && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) return cached;
    this.#entries.delete(key);
    const graph = source.load(root);
    if (!graph) return null;
    const entry = { graphPath: canonicalPath, mtimeMs: stat.mtimeMs, size: stat.size,
      graph, searchEngine: new SearchEngine(graph.nodes) };
    this.#entries.set(key, entry);
    return entry;
  }
}
