import type { Node } from "web-tree-sitter";
import type { AnalyzerPlugin, StructuralAnalysis, DefinitionInfo, EndpointInfo } from "../../types.js";
import { blockLineRange, parseBlocks } from "./block-grammars.js";

export class ProtobufParser implements AnalyzerPlugin {
  name = "protobuf-parser";
  languages = ["protobuf"];

  analyzeFile(_filePath: string, content: string): StructuralAnalysis {
    const definitions: DefinitionInfo[] = [];
    const endpoints: EndpointInfo[] = [];
    const tree = parseBlocks("protobuf", content);
    const visit = (node: Node, owner: string) => {
      for (const child of node.namedChildren) {
        if (!["message", "enum", "service"].includes(child.type) || child.hasError) continue;
        const nameNode = child.namedChildren.find(part => part.type === `${child.type}_name`);
        if (!nameNode) continue;
        const name = owner ? `${owner}.${nameNode.text}` : nameNode.text;
        if (child.type === "service") {
          for (const rpc of child.namedChildren.filter(part => part.type === "rpc")) {
            const method = rpc.namedChildren.find(part => part.type === "rpc_name");
            if (method) endpoints.push({ method: "rpc", path: `${name}.${method.text}`, lineRange: blockLineRange(rpc) });
          }
          continue;
        }
        const body = child.namedChildren.find(part => part.type === `${child.type}_body`);
        const members = body?.namedChildren.flatMap(part => part.type === "oneof" ? part.namedChildren : [part]) ?? [];
        const fields = members.filter(part => ["field", "map_field", "oneof_field", "enum_field"].includes(part.type))
          .map(part => part.namedChildren.find(field => field.type === "identifier")!.text);
        definitions.push({ name, kind: child.type, lineRange: blockLineRange(child), fields });
        if (body) visit(body, name);
      }
    };
    try {
      visit(tree.rootNode, "");
    } finally {
      tree.delete();
    }
    return { functions: [], classes: [], imports: [], exports: [], definitions, endpoints };
  }
}
