import type { StructuralAnalysis, CallGraphEntry } from "../../types.js";
import type { LanguageExtractor, TreeSitterNode } from "./types.js";
import { FILE_SCOPE_CALLER } from "./types.js";
import { traverse } from "./base-extractor.js";
import ts from "typescript";
import { collectValueFunctions, extractValueFunctions } from "./typescript-values.js";

function getStringValue(node: TreeSitterNode): string {
  const scanner = ts.createScanner(ts.ScriptTarget.Latest, false, ts.LanguageVariant.Standard, node.text,
    message => { throw new SyntaxError(message.message); });
  if (scanner.scan() !== ts.SyntaxKind.StringLiteral) throw new Error("Expected a module string literal");
  return scanner.getTokenValue();
}

/**
 * Extract parameter names from a formal_parameters node.
 */
function extractParams(paramsNode: TreeSitterNode | null): string[] {
  if (!paramsNode) return [];
  if (paramsNode.type === "identifier") return [paramsNode.text];
  const params: string[] = [];
  for (let i = 0; i < paramsNode.childCount; i++) {
    const child = paramsNode.child(i);
    if (!child) continue;
    if (
      child.type === "required_parameter" ||
      child.type === "optional_parameter"
    ) {
      const ident =
        child.childForFieldName("pattern") ??
        child.childForFieldName("name");
      if (ident) {
        params.push(ident.text);
      } else {
        // Fallback: first identifier child
        for (let j = 0; j < child.childCount; j++) {
          const c = child.child(j);
          if (c && c.type === "identifier") {
            params.push(c.text);
            break;
          }
        }
      }
    } else if (child.type === "identifier") {
      // JavaScript parameters (no type annotation)
      params.push(child.text);
    } else if (
      child.type === "rest_pattern" ||
      child.type === "rest_element"
    ) {
      const ident = child.children.find(
        (c) => c.type === "identifier",
      );
      if (ident) params.push("..." + ident.text);
    }
  }
  return params;
}

/**
 * Extract return type annotation from a function-like node.
 */
function extractReturnType(
  node: TreeSitterNode,
): string | undefined {
  const typeAnnotation = node.childForFieldName("return_type");
  if (typeAnnotation && typeAnnotation.type === "type_annotation") {
    const text = typeAnnotation.text;
    return text.startsWith(":") ? text.slice(1).trim() : text;
  }
  return undefined;
}

/**
 * Extract import specifiers from an import_clause node.
 */
function extractImportSpecifiers(
  importClause: TreeSitterNode,
): string[] {
  const specifiers: string[] = [];

  for (let i = 0; i < importClause.childCount; i++) {
    const child = importClause.child(i);
    if (!child) continue;

    if (child.type === "named_imports") {
      for (let j = 0; j < child.childCount; j++) {
        const spec = child.child(j);
        if (spec && spec.type === "import_specifier") {
          const alias = spec.childForFieldName("alias");
          const name = spec.childForFieldName("name");
          specifiers.push(
            alias ? alias.text : name ? name.text : spec.text,
          );
        }
      }
    } else if (child.type === "namespace_import") {
      const ident = child.children.find(
        (c) => c.type === "identifier",
      );
      if (ident) specifiers.push("* as " + ident.text);
    } else if (child.type === "identifier") {
      // default import: import foo from '...'
      specifiers.push(child.text);
    }
  }

  return specifiers;
}

/**
 * Extract the specifiers of a re-export statement: the exported names for
 * `export { a, b as c } from "..."`, `* as ns` for a namespace re-export and
 * `*` for `export * from "..."`.
 */
function extractReexportSpecifiers(exportStatement: TreeSitterNode): string[] {
  const specifiers: string[] = [];
  for (let i = 0; i < exportStatement.childCount; i++) {
    const child = exportStatement.child(i);
    if (!child) continue;
    if (child.type === "export_clause") {
      for (let j = 0; j < child.childCount; j++) {
        const spec = child.child(j);
        if (spec && spec.type === "export_specifier") {
          const alias = spec.childForFieldName("alias");
          const name = spec.childForFieldName("name");
          specifiers.push(alias ? alias.text : name ? name.text : spec.text);
        }
      }
    } else if (child.type === "namespace_export") {
      const ident = child.children.find(
        (c) => c.type === "identifier" || c.type === "string",
      );
      if (ident) specifiers.push("* as " + ident.text);
    } else if (child.type === "*") {
      specifiers.push("*");
    }
  }
  return specifiers;
}

/**
 * TypeScript/JavaScript extractor.
 *
 * Handles structural analysis and call-graph extraction for
 * TypeScript and JavaScript ASTs produced by tree-sitter.
 */
export class TypeScriptExtractor implements LanguageExtractor {
  readonly languageIds = ["typescript", "javascript"];

  extractStructure(rootNode: TreeSitterNode): StructuralAnalysis {
    const functions: StructuralAnalysis["functions"] = [];
    const classes: StructuralAnalysis["classes"] = [];
    const imports: StructuralAnalysis["imports"] = [];
    const exports: StructuralAnalysis["exports"] = [];
    const exportedNames = new Set<string>();

    for (let i = 0; i < rootNode.childCount; i++) {
      const node = rootNode.child(i);
      if (!node) continue;
      this.processTopLevelNode(
        node,
        functions,
        classes,
        imports,
        exports,
        exportedNames,
      );
    }

    let hasImportEquals = false;
    let hasJsx = false;
    traverse(rootNode, (node) => {
      hasImportEquals ||= node.type === "import_require_clause" || node.type === "import_alias";
      hasJsx ||= node.type.startsWith("jsx_");
      if (node.type !== "call_expression") return;
      const callee = node.childForFieldName("function");
      const isRequire = callee?.type === "identifier" && callee.text === "require";
      const isDynamic = callee?.type === "import";
      if (!isRequire && !isDynamic) return;
      const argument = node.childForFieldName("arguments")?.namedChildren.find(child => child.type !== "comment");
      if (argument?.type !== "string") return;
      imports.push({
        source: getStringValue(argument),
        specifiers: [],
        lineNumber: node.startPosition.row + 1,
        ...(isRequire ? { isRequire: true } : { isDynamic: true }),
      });
    });

    if (hasImportEquals) {
      const sourceFile = ts.createSourceFile(hasJsx ? "module.tsx" : "module.ts", rootNode.text, ts.ScriptTarget.Latest);
      const collectImportEquals = (node: ts.Node): void => {
        if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)) {
          const source = node.moduleReference.expression;
          if (source && ts.isStringLiteral(source)) {
            imports.push({
              source: source.text,
              specifiers: [node.name.text],
              lineNumber: sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + rootNode.startPosition.row + 1,
              isRequire: true,
            });
          }
        }
        ts.forEachChild(node, collectImportEquals);
      };
      collectImportEquals(sourceFile);
    }
    return { functions, classes, imports, exports };
  }

  extractCallGraph(rootNode: TreeSitterNode): CallGraphEntry[] {
    const entries: CallGraphEntry[] = [];
    const functionStack: string[] = [];
    const values = collectValueFunctions(rootNode);

    const walkForCalls = (node: TreeSitterNode) => {
      if (["public_field_definition", "field_definition", "property_definition"].includes(node.type)
        && !node.children.some(child => child.type === "static")) {
        const value = node.childForFieldName("value");
        let declaration = node.parent;
        while (declaration && !["class_declaration", "class"].includes(declaration.type)) declaration = declaration.parent;
        const className = declaration?.childForFieldName("name")?.text ?? `<class@${node.startPosition.row + 1}>`;
        for (const child of node.namedChildren) {
          if (child.id === value?.id) functionStack.push(`${className}.<instance_initializer>`);
          walkForCalls(child);
          if (child.id === value?.id) functionStack.pop();
        }
        return;
      }
      const isFunctionLike =
        node.type === "function_declaration" ||
        node.type === "generator_function_declaration" ||
        node.type === "method_definition" ||
        node.type === "arrow_function" ||
        node.type === "generator_function" ||
        node.type === "function_expression";

      let pushedName = false;
      if (isFunctionLike) {
        let name = values.get(node.id)?.name;
        if (name) {
          // 使用变量、成员或回调路径作为调用者身份。
        } else if (node.type === "function_declaration" || node.type === "generator_function_declaration") {
          name = (
            node.childForFieldName("name") ??
            node.children.find((c) => c.type === "identifier")
          )?.text;
        } else if (node.type === "method_definition") {
          name = node.children.find(
            (c) => c.type === "property_identifier",
          )?.text;
        } else if (
          node.type === "arrow_function" ||
          node.type === "function_expression" ||
          node.type === "generator_function"
        ) {
          const parent = node.parent;
          if (parent && parent.type === "variable_declarator") {
            name = parent.childForFieldName("name")?.text;
          } else if (node.type === "generator_function" && parent?.type === "export_statement"
            && parent.children.some(child => child.type === "default")) {
            name = "default";
          }
        }
        functionStack.push(name ?? `<anonymous@${node.startPosition.row + 1}:${node.startPosition.column + 1}>`);
        pushedName = true;
      }

      if (node.type === "call_expression") {
        const callee = node.childForFieldName("function");
        const caller = functionStack.length > 0 ? functionStack[functionStack.length - 1] : FILE_SCOPE_CALLER;
        if (callee && caller) {
          entries.push({
            caller,
            callee: callee.text,
            lineNumber: node.startPosition.row + 1,
          });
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

  // ---- Private extraction helpers ----

  private processTopLevelNode(
    node: TreeSitterNode,
    functions: StructuralAnalysis["functions"],
    classes: StructuralAnalysis["classes"],
    imports: StructuralAnalysis["imports"],
    exports: StructuralAnalysis["exports"],
    exportedNames: Set<string>,
  ): void {
    switch (node.type) {
      case "function_declaration":
      case "generator_function_declaration":
        this.extractFunction(node, functions);
        break;

      case "abstract_class_declaration":
      case "class_declaration":
        this.extractClass(node, classes);
        break;

      case "lexical_declaration":
      case "variable_declaration":
        this.extractVariableDeclarations(node, functions);
        break;

      case "import_statement":
        this.extractImport(node, imports);
        break;

      case "export_statement":
        this.processExportStatement(
          node,
          functions,
          classes,
          imports,
          exports,
          exportedNames,
        );
        break;
    }
  }

  private extractFunction(
    node: TreeSitterNode,
    functions: StructuralAnalysis["functions"],
    anonymousName?: string,
  ): void {
    const nameNode =
      node.childForFieldName("name") ??
      node.children.find((c) => c.type === "identifier");
    const name = nameNode?.text ?? anonymousName;
    if (!name) return;

    const params = extractParams(
      node.childForFieldName("parameters") ??
        node.children.find(
          (c) => c.type === "formal_parameters",
        ) ??
        null,
    );
    const returnType = extractReturnType(node);

    functions.push({
      name,
      lineRange: [
        node.startPosition.row + 1,
        node.endPosition.row + 1,
      ],
      params,
      returnType,
    });
  }

  private extractClass(
    node: TreeSitterNode,
    classes: StructuralAnalysis["classes"],
  ): void {
    const nameNode = node.children.find(
      (c) =>
        c.type === "type_identifier" || c.type === "identifier",
    );
    if (!nameNode) return;

    const methods: string[] = [];
    const properties: string[] = [];

    const classBody = node.children.find(
      (c) => c.type === "class_body",
    );
    if (classBody) {
      for (let j = 0; j < classBody.childCount; j++) {
        const member = classBody.child(j);
        if (!member) continue;

        if (
          member.type === "method_definition" ||
          member.type === "abstract_method_signature"
        ) {
          const methodName = member.children.find(
            (c) => c.type === "property_identifier",
          );
          if (methodName) methods.push(methodName.text);
        } else if (
          member.type === "public_field_definition" ||
          member.type === "property_definition"
        ) {
          const propName = member.children.find(
            (c) => c.type === "property_identifier",
          );
          if (propName) properties.push(propName.text);
        }
      }
    }

    classes.push({
      name: nameNode.text,
      lineRange: [
        node.startPosition.row + 1,
        node.endPosition.row + 1,
      ],
      methods,
      properties,
    });
  }

  private extractVariableDeclarations(
    node: TreeSitterNode,
    functions: StructuralAnalysis["functions"],
  ): void {
    for (const { name, node: fnNode, rangeNode } of extractValueFunctions(node)) {
      const params = extractParams(
        fnNode.childForFieldName("parameters") ?? fnNode.childForFieldName("parameter") ??
          fnNode.children.find((c) => c.type === "formal_parameters") ??
          null,
      );
      const returnType = extractReturnType(fnNode);

      functions.push({
        name,
        lineRange: [
          rangeNode.startPosition.row + 1,
          rangeNode.endPosition.row + 1,
        ],
        params,
        returnType,
      });
    }
  }

  private extractImport(
    node: TreeSitterNode,
    imports: StructuralAnalysis["imports"],
  ): void {
    const sourceNode = node.children.find(
      (c) => c.type === "string",
    );
    if (!sourceNode) return;

    const source = getStringValue(sourceNode);
    const specifiers: string[] = [];

    const importClause = node.children.find(
      (c) => c.type === "import_clause",
    );
    if (importClause) {
      specifiers.push(...extractImportSpecifiers(importClause));
    }

    imports.push({
      source,
      specifiers,
      lineNumber: node.startPosition.row + 1,
    });
  }

  private processExportStatement(
    node: TreeSitterNode,
    functions: StructuralAnalysis["functions"],
    classes: StructuralAnalysis["classes"],
    imports: StructuralAnalysis["imports"],
    exports: StructuralAnalysis["exports"],
    exportedNames: Set<string>,
  ): void {
    // Re-exports (`export * from "./a"`, `export * as ns from "./a"`,
    // `export { x } from "./a"`) depend on the source module exactly like an
    // import does. Barrel files consist almost entirely of these, so without
    // recording them every barrel looks edgeless to the import resolver.
    const sourceNode = node.childForFieldName("source");
    if (sourceNode) {
      imports.push({
        source: getStringValue(sourceNode),
        specifiers: extractReexportSpecifiers(node),
        lineNumber: node.startPosition.row + 1,
      });
    }

    for (let j = 0; j < node.childCount; j++) {
      const child = node.child(j);
      if (!child) continue;

      switch (child.type) {
        case "function_declaration":
        case "generator_function_declaration":
        case "generator_function": {
          const defaultGenerator = child.type === "generator_function"
            && node.children.some(c => c.type === "default");
          this.extractFunction(child, functions, defaultGenerator ? "default" : undefined);
          const nameNode =
            child.childForFieldName("name") ??
            child.children.find((c) => c.type === "identifier");
          const isDefault = node.children.some((c) => c.type === "default");
          if (nameNode && !exportedNames.has(nameNode.text)) {
            exports.push({
              name: nameNode.text,
              lineNumber: node.startPosition.row + 1,
              isDefault,
            });
            exportedNames.add(nameNode.text);
          } else if (!nameNode && isDefault && !exportedNames.has("default")) {
            // `export default function () {}` — anonymous default export
            exports.push({
              name: "default",
              lineNumber: node.startPosition.row + 1,
              isDefault: true,
            });
            exportedNames.add("default");
          }
          break;
        }

        case "abstract_class_declaration":
        case "class_declaration": {
          this.extractClass(child, classes);
          const nameNode = child.children.find(
            (c) =>
              c.type === "type_identifier" ||
              c.type === "identifier",
          );
          const isDefault = node.children.some(
            (c) => c.type === "default",
          );
          if (nameNode && !exportedNames.has(nameNode.text)) {
            const exportName = isDefault
              ? "default"
              : nameNode.text;
            exports.push({
              name: exportName,
              lineNumber: node.startPosition.row + 1,
              isDefault,
            });
            exportedNames.add(exportName);
          }
          break;
        }

        case "lexical_declaration":
        case "variable_declaration": {
          this.extractVariableDeclarations(child, functions);
          for (let k = 0; k < child.childCount; k++) {
            const declarator = child.child(k);
            if (
              declarator &&
              declarator.type === "variable_declarator"
            ) {
              const nameNode =
                declarator.childForFieldName("name");
              if (
                nameNode &&
                !exportedNames.has(nameNode.text)
              ) {
                exports.push({
                  name: nameNode.text,
                  lineNumber: node.startPosition.row + 1,
                });
                exportedNames.add(nameNode.text);
              }
            }
          }
          break;
        }

        case "export_clause": {
          for (let k = 0; k < child.childCount; k++) {
            const spec = child.child(k);
            if (spec && spec.type === "export_specifier") {
              const alias = spec.childForFieldName("alias");
              const name = spec.childForFieldName("name");
              const exportName = alias
                ? alias.text
                : name
                  ? name.text
                  : spec.text;
              if (!exportedNames.has(exportName)) {
                exports.push({
                  name: exportName,
                  lineNumber: node.startPosition.row + 1,
                });
                exportedNames.add(exportName);
              }
            }
          }
          break;
        }
      }
    }
  }
}
