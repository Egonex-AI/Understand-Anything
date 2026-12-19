import { Kind, Lexer, Source, TokenKind, parse, type ASTNode } from "graphql";
import type { AnalyzerPlugin, StructuralAnalysis, DefinitionInfo, EndpointInfo } from "../../types.js";

const DEFINITION_KINDS = new Map<string, string>([
  [Kind.OBJECT_TYPE_DEFINITION, "type"], [Kind.OBJECT_TYPE_EXTENSION, "type"],
  [Kind.INPUT_OBJECT_TYPE_DEFINITION, "input"], [Kind.INPUT_OBJECT_TYPE_EXTENSION, "input"],
  [Kind.INTERFACE_TYPE_DEFINITION, "interface"], [Kind.INTERFACE_TYPE_EXTENSION, "interface"],
  [Kind.ENUM_TYPE_DEFINITION, "enum"], [Kind.ENUM_TYPE_EXTENSION, "enum"],
  [Kind.SCALAR_TYPE_DEFINITION, "scalar"], [Kind.SCALAR_TYPE_EXTENSION, "scalar"],
  [Kind.UNION_TYPE_DEFINITION, "union"], [Kind.UNION_TYPE_EXTENSION, "union"],
]);

function lineRange(node: ASTNode): [number, number] {
  return [node.loc!.startToken.line, node.loc!.endToken.line];
}

export class GraphQLParser implements AnalyzerPlugin {
  name = "graphql-parser";
  languages = ["graphql"];

  analyzeFile(_filePath: string, content: string): StructuralAnalysis {
    const definitions: DefinitionInfo[] = [];
    const endpoints: EndpointInfo[] = [];
    if (new Lexer(new Source(content)).advance().kind === TokenKind.EOF) {
      return { functions: [], classes: [], imports: [], exports: [], definitions, endpoints };
    }
    const document = parse(content);
    const roots = document.definitions.some(node => node.kind === Kind.SCHEMA_DEFINITION)
      ? new Map<string, string>()
      : new Map([["Query", "Query"], ["Mutation", "Mutation"], ["Subscription", "Subscription"]]);
    for (const node of document.definitions) {
      if (node.kind === Kind.SCHEMA_DEFINITION || node.kind === Kind.SCHEMA_EXTENSION) {
        for (const operation of node.operationTypes ?? []) {
          roots.set(operation.type.name.value, operation.operation[0].toUpperCase() + operation.operation.slice(1));
        }
      }
    }
    for (const node of document.definitions) {
      const kind = DEFINITION_KINDS.get(node.kind);
      if (!kind || !("name" in node) || !node.name) continue;
      const name = node.name.value;
      const fields = "fields" in node ? node.fields ?? [] : "values" in node ? node.values ?? [] : [];
      const method = roots.get(name);
      if (method && (node.kind === Kind.OBJECT_TYPE_DEFINITION || node.kind === Kind.OBJECT_TYPE_EXTENSION)) {
        for (const field of fields) endpoints.push({ method, path: field.name.value, lineRange: lineRange(field) });
      } else {
        definitions.push({ name, kind, lineRange: lineRange(node), fields: fields.map(field => field.name.value) });
      }
    }
    return { functions: [], classes: [], imports: [], exports: [], definitions, endpoints };
  }
}
