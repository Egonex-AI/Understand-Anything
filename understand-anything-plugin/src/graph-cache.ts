import { realpathSync, statSync, type Stats } from "node:fs";
import { join } from "node:path";
import { assertPublicationComplete, resolveUaDir } from "@understand-anything/core";
import { GraphIndex } from "@understand-anything/core/graph-index";
import { graphSource } from "./graph-source.js";

function revision(stat: Stats): string {
  return [stat.dev, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs].join(":");
}

export class GraphCache {
  private entries = new Map<string, { graphPath: string; revision: string; graphIndex: GraphIndex & { graphPath: string } }>();

  constructor(private readonly capacity = 8) {
    if (!Number.isSafeInteger(capacity) || capacity < 1) throw new RangeError("Graph cache capacity must be positive");
  }

  get(projectRoot: string, selection = "structural") {
    const root = realpathSync(projectRoot);
    const source = graphSource(selection);
    const key = JSON.stringify([root, selection]);
    const directory = resolveUaDir(root);
    const path = join(directory, source.filename);
    assertPublicationComplete(directory);
    const stat = statSync(path, { throwIfNoEntry: false });
    if (!stat) {
      this.entries.delete(key);
      return null;
    }
    const graphPath = realpathSync(path);
    const version = revision(stat);
    let entry = this.entries.get(key);
    this.entries.delete(key);
    if (entry?.graphPath !== graphPath || entry.revision !== version) {
      const graph = source.load(root);
      assertPublicationComplete(directory);
      if (!graph || realpathSync(path) !== graphPath || revision(statSync(path)) !== version) {
        throw new Error("Graph changed while loading; retry the query against the published snapshot");
      }
      entry = { graphPath, revision: version, graphIndex: Object.assign(new GraphIndex(graph), { graphPath }) };
    }
    this.entries.set(key, entry);
    if (this.entries.size > this.capacity) this.entries.delete(this.entries.keys().next().value!);
    return entry.graphIndex;
  }
}
