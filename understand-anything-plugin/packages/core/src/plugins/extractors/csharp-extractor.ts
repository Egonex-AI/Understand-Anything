import type {
  CallGraphEntry,
  StructuralAnalysis,
  TypedField,
  TypedParameter,
} from "../../types.js";
import type { LanguageExtractor, TreeSitterNode } from "./types.js";
import { findChild, findChildren } from "./base-extractor.js";
import { collectCSharpLocalNames, collectCSharpTypeReferences } from "./csharp-type-references.js";

/**
 * Extract parameter names from a C# `parameter_list` node.
 *
 * Each `parameter` child has a `name` field (identifier) and a `type` field.
 */
function extractTypedParams(paramsNode: TreeSitterNode | null): TypedParameter[] {
  if (!paramsNode) return [];
  const params: TypedParameter[] = [];

  const paramNodes = findChildren(paramsNode, "parameter");
  for (const param of paramNodes) {
    const nameNode = param.childForFieldName("name");
    const typeNode = param.childForFieldName("type");
    if (nameNode) {
      params.push({
        name: nameNode.text,
        type: typeNode?.text ?? "",
      });
    }
  }

  return params;
}

/**
 * Extract the return type text from a method_declaration node.
 *
 * In tree-sitter-c-sharp, the return type is the `returns` named field.
 * It can be a predefined_type (void, int, string), generic_name (List<T>),
 * identifier, nullable_type, etc.
 */
function extractReturnType(node: TreeSitterNode): string | undefined {
  const typeNode = node.childForFieldName("returns");
  if (!typeNode) return undefined;
  return typeNode.text;
}

/**
 * Check if a C# declaration node has a specific modifier.
 *
 * Unlike Java (which has a single `modifiers` container), C# tree-sitter
 * emits multiple separate `modifier` nodes as direct children of the
 * declaration. Each modifier node contains a single keyword child
 * (e.g., `public`, `private`, `static`).
 */
function hasModifier(node: TreeSitterNode, modifier: string): boolean {
  const modifierNodes = findChildren(node, "modifier");
  for (const mod of modifierNodes) {
    for (let i = 0; i < mod.childCount; i++) {
      const child = mod.child(i);
      if (child && child.text === modifier) return true;
    }
  }
  return false;
}

type CSharpUsingInfo = {
  source: string;
  kind: "namespace" | "alias" | "static";
  alias?: string;
  isGlobal: boolean;
};

/**
 * Extract source and C#-specific kind metadata from a using_directive.
 */
function extractUsingInfo(node: TreeSitterNode): CSharpUsingInfo | null {
  const isGlobal = findChild(node, "global") !== null;
  const isStatic = findChild(node, "static") !== null;
  const hasEquals = findChild(node, "=") !== null;
  if (hasEquals) {
    const alias = node.childForFieldName("name")?.text;
    const target = [...node.namedChildren].reverse().find(child => child.text !== alias && child.type !== "comment");
    return target
      ? { source: target.text, kind: "alias", alias, isGlobal }
      : null;
  }

  const qualifiedName = findChild(node, "qualified_name") ?? findChild(node, "alias_qualified_name");
  if (qualifiedName) {
    return {
      source: qualifiedName.text,
      kind: isStatic ? "static" : "namespace",
      isGlobal,
    };
  }

  const identifier = findChild(node, "identifier");
  return identifier
    ? { source: identifier.text, kind: isStatic ? "static" : "namespace", isGlobal }
    : null;
}

function extractNamespaceName(node: TreeSitterNode): string | null {
  const nameNode = node.childForFieldName("name");
  return nameNode?.text ?? null;
}

function joinNamespace(parentNamespace: string | null, childNamespace: string | null): string | undefined {
  if (parentNamespace && childNamespace) return `${parentNamespace}.${childNamespace}`;
  return parentNamespace ?? childNamespace ?? undefined;
}

function declarationKind(node: TreeSitterNode): NonNullable<StructuralAnalysis["classes"][number]["kind"]> {
  switch (node.type) {
    case "interface_declaration":
      return "interface";
    case "struct_declaration":
      return "struct";
    case "record_declaration":
      return "record";
    case "enum_declaration":
      return "enum";
    case "delegate_declaration":
      return "delegate";
    default:
      return "class";
  }
}

function extractBaseTypes(node: TreeSitterNode): string[] {
  const baseList = findChild(node, "base_list");
  if (!baseList) return [];

  const baseTypes: string[] = [];
  for (let i = 0; i < baseList.childCount; i++) {
    const child = baseList.child(i);
    if (!child) continue;
    if (
      child.type === "identifier" ||
      child.type === "qualified_name" ||
      child.type === "generic_name"
    ) {
      baseTypes.push(child.text);
    }
  }
  return baseTypes;
}

/**
 * Get the last component of a dotted namespace path.
 * e.g. "System.Collections.Generic" -> "Generic"
 */
function lastComponent(path: string): string {
  const parts = path.split(".");
  return parts[parts.length - 1];
}

/**
 * Extract the callee name from an invocation_expression node.
 *
 * Handles:
 * - Plain method call: `FetchFromDb(limit)` -> "FetchFromDb"
 *   (function field is an identifier)
 * - Qualified call: `Console.WriteLine(msg)` -> "Console.WriteLine"
 *   (function field is a member_access_expression)
 */
function extractInvocationName(node: TreeSitterNode): string | null {
  const funcNode = node.childForFieldName("function");
  if (!funcNode) return null;
  return funcNode.text;
}

/**
 * C# extractor for tree-sitter structural analysis and call graph extraction.
 *
 * Handles classes, interfaces, methods, constructors, properties, fields,
 * using directives, visibility-based exports, and call graphs for C# source code.
 *
 * C#-specific mapping decisions:
 * - Classes and interfaces are mapped to the `classes` array.
 * - Constructors are mapped to the `functions` array (named after the class).
 * - Methods (including interface method signatures) are listed in the
 *   containing class/interface's `methods` array and also in the `functions` array.
 * - Properties (e.g., `public string Name { get; set; }`) are extracted into
 *   the containing class's `properties` array alongside fields.
 * - Exports are determined by the `public` modifier on classes, interfaces,
 *   methods, constructors, properties, and fields.
 * - Namespaces: both block-scoped (`namespace Foo { ... }`) and file-scoped
 *   (`namespace Foo;`) are traversed to find declarations.
 * - Using directives are mapped to imports, with the last dotted component
 *   as the specifier.
 */
export class CSharpExtractor implements LanguageExtractor {
  readonly languageIds = ["csharp"];

  extractStructure(rootNode: TreeSitterNode): StructuralAnalysis {
    const functions: StructuralAnalysis["functions"] = [];
    const classes: StructuralAnalysis["classes"] = [];
    const imports: StructuralAnalysis["imports"] = [];
    const exports: StructuralAnalysis["exports"] = [];

    this.walkTopLevel(rootNode, functions, classes, imports, exports, null);

    return { functions, classes, imports, exports, typeReferences: collectCSharpTypeReferences(rootNode) };
  }

  extractCallGraph(rootNode: TreeSitterNode): CallGraphEntry[] {
    const entries: CallGraphEntry[] = [];
    const functionStack: string[] = [];

    const walkForCalls = (node: TreeSitterNode) => {
      let pushedName = false;

      // Track entering method/constructor declarations
      if (
        node.type === "method_declaration" ||
        node.type === "constructor_declaration"
      ) {
        const nameNode = node.childForFieldName("name");
        if (nameNode) {
          functionStack.push(nameNode.text);
          pushedName = true;
        }
      }

      // Extract method invocations: e.g. FetchFromDb(limit), Console.WriteLine(msg)
      if (node.type === "invocation_expression") {
        if (functionStack.length > 0) {
          const callee = extractInvocationName(node);
          if (callee) {
            entries.push({
              caller: functionStack[functionStack.length - 1],
              callee,
              lineNumber: node.startPosition.row + 1,
            });
          }
        }
      }

      // Extract object creation: e.g. new Foo()
      if (node.type === "object_creation_expression") {
        if (functionStack.length > 0) {
          // The type is the child after `new` — can be identifier or generic_name
          const typeNode = findChild(node, "identifier") ?? findChild(node, "generic_name");
          if (typeNode) {
            entries.push({
              caller: functionStack[functionStack.length - 1],
              callee: `new ${typeNode.text}`,
              lineNumber: node.startPosition.row + 1,
            });
          }
        }
      }

      for (let i = 0; i < node.childCount; i++) {
        const child = node.child(i);
        if (child) walkForCalls(child);
      }

      if (pushedName) {
        functionStack.pop();
      }
    };

    walkForCalls(rootNode);

    return entries;
  }

  // ---- Private helpers ----

  /**
   * Discover declarations through namespace and preprocessor wrappers.
   * This is a syntactic walk of all branches, not evaluation of #if symbols.
   * Stop at type declarations: their members are visited by their extractor.
   */
  private walkTopLevel(
    node: TreeSitterNode,
    functions: StructuralAnalysis["functions"],
    classes: StructuralAnalysis["classes"],
    imports: StructuralAnalysis["imports"],
    exports: StructuralAnalysis["exports"],
    namespaceContext: string | null,
  ): void {
    let currentNamespace = namespaceContext;
    for (let i = 0; i < node.childCount; i++) {
      const child = node.child(i);
      if (!child) continue;

      switch (child.type) {
        case "using_directive":
          this.extractUsing(child, imports, currentNamespace);
          break;

        case "namespace_declaration":
          this.walkTopLevel(child.childForFieldName("body") ?? child, functions, classes, imports, exports,
            joinNamespace(currentNamespace, extractNamespaceName(child)) ?? null);
          break;

        case "file_scoped_namespace_declaration":
          // File-scoped namespace: declarations are siblings at the root.
          currentNamespace = joinNamespace(currentNamespace, extractNamespaceName(child)) ?? null;
          break;

        case "class_declaration":
        case "record_declaration":
        case "struct_declaration":
        case "enum_declaration":
        case "delegate_declaration":
          this.extractClass(child, functions, classes, exports, currentNamespace);
          break;

        case "interface_declaration":
          this.extractInterface(child, functions, classes, exports, currentNamespace);
          break;

        default:
          this.walkTopLevel(child, functions, classes, imports, exports, currentNamespace);
          break;
      }
    }
  }

  private extractUsing(
    node: TreeSitterNode,
    imports: StructuralAnalysis["imports"],
    namespaceContext: string | null,
  ): void {
    const info = extractUsingInfo(node);
    if (!info) return;
    let container = node.parent;
    while (container && container.type !== "namespace_declaration") container = container.parent;

    imports.push({
      source: info.source,
      specifiers: [lastComponent(info.source)],
      lineNumber: node.startPosition.row + 1,
      kind: info.kind,
      ...(info.alias ? { alias: info.alias } : {}),
      ...(info.isGlobal ? { isGlobal: true } : {}),
      ...(namespaceContext ? { namespace: namespaceContext } : {}),
      ...(container ? { scopeRange: [container.startPosition.row + 1, container.endPosition.row + 1] as [number, number] } : {}),
    });
  }

  private extractClass(
    node: TreeSitterNode,
    functions: StructuralAnalysis["functions"],
    classes: StructuralAnalysis["classes"],
    exports: StructuralAnalysis["exports"],
    namespaceContext: string | null,
    containingType?: string,
  ): void {
    const nameNode = node.childForFieldName("name");
    if (!nameNode) return;

    const methods: string[] = [];
    const properties: string[] = [];
    const fields: TypedField[] = [];
    const primaryConstructorParams = extractTypedParams(findChild(node, "parameter_list"));

    const body = node.childForFieldName("body");
    if (body) {
      this.extractClassBodyMembers(body, methods, properties, fields, functions, classes, exports, namespaceContext, [containingType ?? namespaceContext, nameNode.text].filter(Boolean).join("."));
    }

    const namespace = namespaceContext ?? undefined;
    classes.push({
      name: nameNode.text,
      lineRange: [
        node.startPosition.row + 1,
        node.endPosition.row + 1,
      ],
      methods,
      properties,
      kind: declarationKind(node),
      namespace,
      fullName: [containingType ?? namespace, nameNode.text].filter(Boolean).join("."),
      isPartial: hasModifier(node, "partial"),
      typeParameters: (findChild(node, "type_parameter_list")?.namedChildren ?? []).map(parameter => parameter.childForFieldName("name")?.text ?? parameter.text),
      baseTypes: extractBaseTypes(node),
      primaryConstructorParams,
      fields,
    });

    if (hasModifier(node, "public")) {
      exports.push({
        name: nameNode.text,
        lineNumber: node.startPosition.row + 1,
      });
    }
  }

  private extractInterface(
    node: TreeSitterNode,
    functions: StructuralAnalysis["functions"],
    classes: StructuralAnalysis["classes"],
    exports: StructuralAnalysis["exports"],
    namespaceContext: string | null,
    containingType?: string,
  ): void {
    const nameNode = node.childForFieldName("name");
    if (!nameNode) return;

    const methods: string[] = [];
    const properties: string[] = [];

    const body = node.childForFieldName("body");
    if (body) {
      this.extractClassBodyMembers(body, methods, properties, [], functions, classes, exports, namespaceContext, [containingType ?? namespaceContext, nameNode.text].filter(Boolean).join("."));
    }

    const namespace = namespaceContext ?? undefined;
    classes.push({
      name: nameNode.text,
      lineRange: [
        node.startPosition.row + 1,
        node.endPosition.row + 1,
      ],
      methods,
      properties,
      kind: "interface",
      namespace,
      fullName: [containingType ?? namespace, nameNode.text].filter(Boolean).join("."),
      isPartial: hasModifier(node, "partial"),
      typeParameters: (findChild(node, "type_parameter_list")?.namedChildren ?? []).map(parameter => parameter.childForFieldName("name")?.text ?? parameter.text),
      baseTypes: extractBaseTypes(node),
    });

    if (hasModifier(node, "public")) {
      exports.push({
        name: nameNode.text,
        lineNumber: node.startPosition.row + 1,
      });
    }
  }

  /**
   * Extract methods, constructors, properties, and fields from a
   * class declaration_list body.
   */
  private extractClassBodyMembers(
    body: TreeSitterNode,
    methods: string[],
    properties: string[],
    fields: TypedField[],
    functions: StructuralAnalysis["functions"],
    classes: StructuralAnalysis["classes"],
    exports: StructuralAnalysis["exports"],
    namespaceContext: string | null,
    containingType: string,
  ): void {
    for (let i = 0; i < body.childCount; i++) {
      const child = body.child(i);
      if (!child) continue;

      switch (child.type) {
        case "method_declaration":
          this.extractMethod(child, methods, functions, exports);
          break;

        case "constructor_declaration":
          this.extractConstructor(child, methods, functions, exports);
          break;

        case "property_declaration":
          this.extractProperty(child, properties, exports);
          break;

        case "field_declaration":
          this.extractField(child, properties, fields, exports);
          break;

        case "class_declaration":
        case "record_declaration":
        case "struct_declaration":
        case "enum_declaration":
        case "delegate_declaration":
          this.extractClass(child, functions, classes, exports, namespaceContext, containingType);
          break;

        case "interface_declaration":
          this.extractInterface(child, functions, classes, exports, namespaceContext, containingType);
          break;

        case "preproc_if":
        case "preproc_elif":
        case "preproc_else":
        case "preproc_region":
          this.extractClassBodyMembers(child, methods, properties, fields, functions, classes, exports, namespaceContext, containingType);
          break;
      }
    }
  }

  private extractMethod(
    node: TreeSitterNode,
    methods: string[],
    functions: StructuralAnalysis["functions"],
    exports: StructuralAnalysis["exports"],
  ): void {
    const nameNode = node.childForFieldName("name");
    if (!nameNode) return;

    const paramsNode = node.childForFieldName("parameters");
    const typedParams = extractTypedParams(paramsNode ?? null);
    const params = typedParams.map(param => param.name);
    const returnType = extractReturnType(node);

    methods.push(nameNode.text);

    functions.push({
      name: nameNode.text,
      lineRange: [
        node.startPosition.row + 1,
        node.endPosition.row + 1,
      ],
      params,
      returnType,
      typedParams,
      kind: "method",
      isStatic: hasModifier(node, "static"),
      localNames: collectCSharpLocalNames(node.childForFieldName("body")),
    });

    if (hasModifier(node, "public")) {
      exports.push({
        name: nameNode.text,
        lineNumber: node.startPosition.row + 1,
      });
    }
  }

  private extractConstructor(
    node: TreeSitterNode,
    methods: string[],
    functions: StructuralAnalysis["functions"],
    exports: StructuralAnalysis["exports"],
  ): void {
    const nameNode = node.childForFieldName("name");
    if (!nameNode) return;

    const paramsNode = node.childForFieldName("parameters");
    const typedParams = extractTypedParams(paramsNode ?? null);
    const params = typedParams.map(param => param.name);

    methods.push(nameNode.text);

    functions.push({
      name: nameNode.text,
      lineRange: [
        node.startPosition.row + 1,
        node.endPosition.row + 1,
      ],
      params,
      typedParams,
      kind: "constructor",
      localNames: collectCSharpLocalNames(node.childForFieldName("body")),
      // Constructors have no return type
    });

    if (hasModifier(node, "public")) {
      exports.push({
        name: nameNode.text,
        lineNumber: node.startPosition.row + 1,
      });
    }
  }

  private extractProperty(
    node: TreeSitterNode,
    properties: string[],
    exports: StructuralAnalysis["exports"],
  ): void {
    const nameNode = node.childForFieldName("name");
    if (!nameNode) return;

    properties.push(nameNode.text);

    if (hasModifier(node, "public")) {
      exports.push({
        name: nameNode.text,
        lineNumber: node.startPosition.row + 1,
      });
    }
  }

  private extractField(
    node: TreeSitterNode,
    properties: string[],
    fields: TypedField[],
    exports: StructuralAnalysis["exports"],
  ): void {
    // field_declaration -> variable_declaration -> variable_declarator(s)
    const varDecl = findChild(node, "variable_declaration");
    if (!varDecl) return;

    const type = varDecl.childForFieldName("type")?.text ?? "";
    const declarators = findChildren(varDecl, "variable_declarator");
    for (const decl of declarators) {
      // variable_declarator's first child is the identifier
      const nameNode = findChild(decl, "identifier");
      if (nameNode) {
        properties.push(nameNode.text);
        fields.push({
          name: nameNode.text,
          type,
          ...(hasModifier(node, "static") ? { isStatic: true } : {}),
        });

        if (hasModifier(node, "public")) {
          exports.push({
            name: nameNode.text,
            lineNumber: node.startPosition.row + 1,
          });
        }
      }
    }
  }
}
