import type { AnalyzerPlugin, StructuralAnalysis, ResourceInfo, DefinitionInfo } from "../../types.js";
import { blockLineRange, parseBlocks } from "./block-grammars.js";

export class TerraformParser implements AnalyzerPlugin {
  name = "terraform-parser";
  languages = ["terraform"];

  analyzeFile(_filePath: string, content: string): StructuralAnalysis {
    const resources: ResourceInfo[] = [];
    const definitions: DefinitionInfo[] = [];
    const tree = parseBlocks("terraform", content);
    try {
      for (const node of tree.rootNode.namedChildren.flatMap(child => child.type === "body" ? child.namedChildren : [child])) {
        if (node.type !== "block" || node.hasError) continue;
        const kind = node.namedChildren.find(child => child.type === "identifier")?.text;
        const labels = node.namedChildren.filter(child => child.type === "string_lit")
          .map(child => JSON.parse(child.text) as string);
        const lineRange = blockLineRange(node);
        if ((kind === "resource" || kind === "data") && labels.length === 2) {
          const prefix = kind === "data" ? "data." : "";
          resources.push({ name: `${prefix}${labels[0]}.${labels[1]}`, kind: `${prefix}${labels[0]}`, lineRange });
        } else if (kind === "module" && labels.length === 1) {
          resources.push({ name: `module.${labels[0]}`, kind, lineRange });
        } else if ((kind === "variable" || kind === "output") && labels.length === 1) {
          definitions.push({ name: labels[0], kind, lineRange, fields: [] });
        }
      }
    } finally {
      tree.delete();
    }
    return { functions: [], classes: [], imports: [], exports: [], resources, definitions };
  }
}
