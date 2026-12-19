import type { Node } from "jsonc-parser";
import type { AnalyzerPlugin, StructuralAnalysis, ReferenceResolution } from "../../types.js";
import { parseJsoncDocument } from "../../jsonc.js";

export class JSONConfigParser implements AnalyzerPlugin {
  name = "json-config-parser";
  languages = ["json", "jsonc", "json-schema", "openapi"];

  supportsFile(filePath: string): boolean {
    return !/\.ya?ml$/i.test(filePath);
  }

  analyzeFile(filePath: string, content: string): StructuralAnalysis {
    const { root, lineAt } = parseJsoncDocument(content, filePath);
    const properties = root.type === "object" ? root.children ?? [] : [];
    const sections = properties.map(property => ({
      name: property.children![0].value as string,
      level: 1,
      lineRange: [lineAt(property.offset), lineAt(property.offset + property.length - 1)] as [number, number],
    }));
    return { functions: [], classes: [], imports: [], exports: [], sections };
  }

  extractReferences(filePath: string, content: string): ReferenceResolution[] {
    const { root, lineAt } = parseJsoncDocument(content, filePath);
    const refs: ReferenceResolution[] = [];
    const visit = (node: Node) => {
      if (node.type === "property") {
        const [key, value] = node.children!;
        if (key.value === "$ref" && value.type === "string" && !value.value.startsWith("#")) {
          refs.push({ source: filePath, target: value.value, referenceType: "schema", line: lineAt(key.offset) });
        }
      }
      for (const child of node.children ?? []) visit(child);
    };
    visit(root);
    return refs;
  }
}
