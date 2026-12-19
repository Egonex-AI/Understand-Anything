import type { StructuralAnalysis } from "../../types.js";
import type { TreeSitterNode } from "./types.js";

export function collectCSharpLocalNames(body: TreeSitterNode | null): string[] {
  const names = new Set<string>();
  const visit = (node: TreeSitterNode): void => {
    if (["variable_declarator", "parameter", "catch_declaration", "for_each_statement", "local_function_statement"].includes(node.type)) {
      const name = node.childForFieldName("name") ?? node.childForFieldName("left");
      if (name?.type === "identifier") names.add(name.text);
    }
    if (node.type === "lambda_expression") {
      const parameters = node.childForFieldName("parameters");
      if (parameters?.type === "identifier") names.add(parameters.text);
      for (const parameter of parameters?.namedChildren ?? []) {
        if (parameter.type === "identifier") names.add(parameter.text);
      }
    }
    for (const child of node.namedChildren) visit(child);
  };
  if (body) visit(body);
  return [...names].sort();
}

export function collectCSharpTypeReferences(root: TreeSitterNode): NonNullable<StructuralAnalysis["typeReferences"]> {
  const references: NonNullable<StructuralAnalysis["typeReferences"]> = [];
  const seen = new Set<string>();
  const typeDeclarations = new Set(["class_declaration", "interface_declaration", "struct_declaration", "record_declaration", "enum_declaration", "delegate_declaration"]);

  const visit = (node: TreeSitterNode, namespace: string, scope: string, parameters: Set<string>): void => {
    if (node.type === "using_directive") return;
    if (node.type === "namespace_declaration") {
      const name = node.childForFieldName("name")?.text ?? "";
      namespace = [namespace, name].filter(Boolean).join(".");
      scope = namespace;
    }
    if (typeDeclarations.has(node.type)) {
      scope = [scope, node.childForFieldName("name")?.text].filter(Boolean).join(".");
    }
    const typeParameters = node.namedChildren.find(child => child.type === "type_parameter_list");
    if (typeParameters) {
      parameters = new Set(parameters);
      for (const parameter of typeParameters.namedChildren) {
        const name = parameter.childForFieldName("name") ?? parameter.namedChildren.find(child => child.type === "identifier");
        if (name) parameters.add(name.text);
      }
    }

    const record = (name: string, typeNode: TreeSitterNode, isAttribute = false, isStaticReceiver = false): void => {
      if (!name || parameters.has(name)) return;
      let terminal = typeNode;
      while (["qualified_name", "alias_qualified_name"].includes(terminal.type)) terminal = terminal.childForFieldName("name")!;
      const arity = terminal.namedChildren.find(child => child.type === "type_argument_list")?.namedChildren.length ?? 0;
      const key = `${name}|${scope}|${typeNode.startPosition.row}|${isAttribute}|${arity}|${isStaticReceiver}`;
      if (seen.has(key)) return;
      seen.add(key);
      references.push({ name, text: typeNode.text, namespace, scope, lineNumber: typeNode.startPosition.row + 1, arity, ...(isAttribute ? { isAttribute: true } : {}), ...(isStaticReceiver ? { isStaticReceiver: true } : {}) });
    };
    const nameOf = (typeNode: TreeSitterNode): string => {
      if (typeNode.type === "generic_name") return typeNode.namedChildren.find(child => child.type === "identifier")?.text ?? "";
      if (typeNode.type === "qualified_name") {
        const qualifier = typeNode.childForFieldName("qualifier");
        const name = typeNode.childForFieldName("name");
        return qualifier && name ? `${nameOf(qualifier)}.${nameOf(name)}` : "";
      }
      if (typeNode.type === "alias_qualified_name") {
        const alias = typeNode.childForFieldName("alias");
        const name = typeNode.childForFieldName("name");
        return alias && name ? `${alias.text}::${nameOf(name)}` : "";
      }
      return typeNode.text;
    };
    const collectType = (typeNode: TreeSitterNode, isAttribute = false): void => {
      if (["identifier", "generic_name", "qualified_name", "alias_qualified_name"].includes(typeNode.type)) {
        record(nameOf(typeNode), typeNode, isAttribute);
        const collectArguments = (child: TreeSitterNode): void => {
          if (child.type === "type_argument_list") {
            for (const argument of child.namedChildren) collectType(argument);
          } else {
            for (const nested of child.namedChildren) collectArguments(nested);
          }
        };
        collectArguments(typeNode);
      } else if (typeNode.childForFieldName("type")) {
        collectType(typeNode.childForFieldName("type")!);
      } else if (!["predefined_type", "implicit_type", "array_rank_specifier", "argument_list"].includes(typeNode.type)) {
        for (const child of typeNode.namedChildren) collectType(child);
      }
    };
    for (const field of ["type", "returns"]) {
      const typeNode = node.childForFieldName(field);
      if (typeNode) collectType(typeNode);
    }
    if (["base_list", "type_argument_list"].includes(node.type)) {
      for (const child of node.namedChildren) {
        if (child.type !== "argument_list") collectType(child);
      }
    }
    if (node.type === "attribute") {
      const name = node.childForFieldName("name");
      if (name) collectType(name, true);
    }
    if (node.type === "member_access_expression") {
      const receiver = node.childForFieldName("expression");
      if (receiver && ["identifier", "generic_name", "qualified_name", "alias_qualified_name", "member_access_expression"].includes(receiver.type)) {
        record(nameOf(receiver), receiver, false, true);
      }
    }
    for (const child of node.namedChildren) {
      if (child.type === "file_scoped_namespace_declaration") {
        namespace = [namespace, child.childForFieldName("name")?.text].filter(Boolean).join(".");
        scope = namespace;
      } else {
        visit(child, namespace, scope, parameters);
      }
    }
  };
  visit(root, "", "", new Set());
  return references;
}
