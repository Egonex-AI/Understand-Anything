import type { StructuralAnalysis, CallGraphEntry } from "../../types.js";
import type { LanguageExtractor, TreeSitterNode } from "./types.js";
import { findChild, findChildren } from "./base-extractor.js";

const DECLARATION_WRAPPERS = new Set(["preproc_ifdef", "preproc_if", "preproc_else", "preproc_elif",
  "preproc_elifdef", "template_declaration", "linkage_specification", "declaration_list"]);

function* declarationChildren(node: TreeSitterNode): Generator<TreeSitterNode> {
  for (const child of node.namedChildren) {
    if (DECLARATION_WRAPPERS.has(child.type)) yield* declarationChildren(child);
    else yield child;
  }
}

/**
 * Recursively unwrap nested declarators (pointer_declarator, reference_declarator,
 * array_declarator) to find the leaf identifier name.
 *
 * C/C++ parameter declarators can be deeply nested:
 *   `char** pp` => pointer_declarator -> pointer_declarator -> identifier("pp")
 *   `const std::string& ref` => reference_declarator -> identifier("ref")
 *   `int arr[]` => array_declarator -> identifier("arr")
 */
function unwrapDeclaratorName(node: TreeSitterNode): string | null {
  if (node.type === "identifier" || node.type === "field_identifier") {
    return node.text;
  }
  // Dig into the nested declarator field
  const inner = node.childForFieldName("declarator");
  if (inner) {
    return unwrapDeclaratorName(inner);
  }
  // Fallback: look for direct identifier/field_identifier child
  const id = findChild(node, "identifier") ?? findChild(node, "field_identifier");
  return id ? id.text : null;
}

/**
 * Extract the function/method name from a function_declarator node.
 *
 * The declarator field can be:
 * - `identifier` for free functions: `int baz(int y)`
 * - `field_identifier` for in-class declarations/definitions: `void start();`
 * - `qualified_identifier` for out-of-class definitions: `void Server::start()`
 *
 * For qualified_identifier, we extract just the final name (e.g., "start"),
 * but also return the qualifier (e.g., "Server") to associate methods with classes.
 */
function extractFuncDeclName(
  funcDecl: TreeSitterNode,
): { name: string; qualifier: string | null } | null {
  const declNode = funcDecl.childForFieldName("declarator");
  if (!declNode) return null;

  if (declNode.type === "identifier" || declNode.type === "field_identifier") {
    return { name: declNode.text, qualifier: null };
  }

  if (declNode.type === "qualified_identifier") {
    const scopes: string[] = [];
    let nameNode = declNode;
    while (nameNode.type === "qualified_identifier") {
      const scope = nameNode.childForFieldName("scope");
      if (scope) scopes.push(scope.text);
      const name = nameNode.childForFieldName("name");
      if (!name) return null;
      nameNode = name;
    }
    return {
      name: nameNode.text,
      qualifier: scopes.length ? scopes.join("::") : null,
    };
  }

  return { name: declNode.text, qualifier: null };
}

function isClassLikeSpecifier(node: TreeSitterNode): boolean {
  return node.type === "class_specifier" || node.type === "struct_specifier" ||
    node.type === "union_specifier";
}

/**
 * Check whether a function_definition is an inline friend definition.
 *
 * `struct Store { friend void refresh(Store) { ... } };` declares a namespace
 * function, not a member of Store, even though its body sits inside the class.
 * The nearest class, struct, or union ancestor decides: a friend_declaration hit first
 * means the definition is a friend (non-member); a class-like ancestor hit first
 * means it is a member.
 */
function isInlineFriendFunction(node: TreeSitterNode): boolean {
  for (let parent = node.parent; parent; parent = parent.parent) {
    if (parent.type === "friend_declaration") return true;
    if (isClassLikeSpecifier(parent)) return false;
  }
  return false;
}

/**
 * Extract parameter names from a parameter_list node.
 *
 * Each parameter_declaration has a `declarator` field which may be an identifier,
 * pointer_declarator, reference_declarator, or array_declarator. We recursively
 * unwrap to find the actual name.
 */
function extractParams(paramsNode: TreeSitterNode | null): string[] {
  if (!paramsNode) return [];
  const params: string[] = [];

  const decls = findChildren(paramsNode, "parameter_declaration");
  for (const decl of decls) {
    const declNode = decl.childForFieldName("declarator");
    if (declNode) {
      const name = unwrapDeclaratorName(declNode);
      if (name) {
        params.push(name);
      }
    }
  }

  return params;
}

/**
 * Extract the return type text from a function_definition node.
 *
 * The return type is the `type` named field on function_definition.
 * Can be primitive_type, qualified_identifier, type_identifier, etc.
 */
function extractReturnType(node: TreeSitterNode): string | undefined {
  const typeNode = node.childForFieldName("type");
  if (typeNode) {
    return typeNode.text;
  }
  return undefined;
}

/**
 * Check if a function_definition has a `storage_class_specifier` child with "static".
 */
function isStatic(node: TreeSitterNode): boolean {
  const storage = findChild(node, "storage_class_specifier");
  return storage !== null && storage.text === "static";
}

/**
 * Find the function_declarator under a declarator, looking through the
 * pointer/reference wrappers of return types like `char *dup(...)`.
 */
function findFunctionDeclarator(node: TreeSitterNode): TreeSitterNode | null {
  if (node.type === "function_declarator") return node;
  if (node.type === "pointer_declarator" || node.type === "reference_declarator") {
    for (let i = 0; i < node.childCount; i++) {
      const child = node.child(i);
      const found = child ? findFunctionDeclarator(child) : null;
      if (found) return found;
    }
  }
  return null;
}

/**
 * Like findFunctionDeclarator, but for a body-less declaration, which can also declare a
 * function pointer: its declarator is `(*name)` rather than a name, so it is rejected.
 */
function findPrototypeDeclarator(node: TreeSitterNode): TreeSitterNode | null {
  const funcDecl = findFunctionDeclarator(node);
  const nameType = funcDecl?.childForFieldName("declarator")?.type;
  return nameType === "identifier" || nameType === "qualified_identifier" ? funcDecl : null;
}

/** A `declaration` node together with one of the prototypes it declares. */
interface Prototype {
  node: TreeSitterNode;
  funcDecl: TreeSitterNode;
}

function signatureText(node: TreeSitterNode, declarator = false): string {
  if (node.type === "comment" || declarator && ["identifier", "field_identifier"].includes(node.type)) return "";
  if (!node.childCount) return node.text;
  const binding = node.childForFieldName("declarator");
  const defaultValue = node.childForFieldName("default_value");
  return node.children.filter(child => child.id !== defaultValue?.id && child.type !== "=")
    .map(child => signatureText(child, declarator || child.id === binding?.id)).join("");
}

function prototypeKey(funcDecl: TreeSitterNode): string {
  const info = extractFuncDeclName(funcDecl)!;
  const scopes: string[] = [];
  for (let parent = funcDecl.parent; parent; parent = parent.parent) {
    if (["namespace_definition", "class_specifier", "struct_specifier", "union_specifier"].includes(parent.type)) {
      scopes.unshift(parent.childForFieldName("name")?.text ?? `anonymous:${parent.id}`);
    }
  }
  const params = funcDecl.childForFieldName("parameters");
  const qualifiers = funcDecl.namedChildren.filter(child => ["type_qualifier", "ref_qualifier"].includes(child.type));
  return JSON.stringify([scopes, info.qualifier, info.name, params ? signatureText(params) : "",
    qualifiers.map(node => node.text)]);
}

/**
 * C/C++ extractor for tree-sitter structural analysis and call graph extraction.
 *
 * Handles:
 * - Free functions (function_definition)
 * - Function prototypes (declaration), unless the same file defines the function
 * - Preprocessor conditionals and extern "C" blocks, which wrap most headers
 * - Classes (class_specifier) with methods, properties, and access specifiers
 * - Structs (struct_specifier) with fields
 * - #include directives mapped to imports
 * - Namespaces (namespace_definition) with recursive traversal
 * - Out-of-class method definitions (e.g., void Server::start())
 * - Call graph extraction from call_expression nodes
 *
 * C/C++ has no formal export syntax. Non-static top-level functions and
 * public class/struct members are treated as exports.
 */
export class CppExtractor implements LanguageExtractor {
  readonly languageIds = ["cpp", "c"];

  extractStructure(rootNode: TreeSitterNode): StructuralAnalysis {
    const functions: StructuralAnalysis["functions"] = [];
    const classes: StructuralAnalysis["classes"] = [];
    const imports: StructuralAnalysis["imports"] = [];
    const exports: StructuralAnalysis["exports"] = [];

    // Track methods associated with classes via out-of-class definitions
    const methodsByClass = new Map<string, string[]>();
    const prototypes: Prototype[] = [];

    this.walkTopLevel(rootNode, functions, classes, imports, exports, methodsByClass, prototypes);
    this.addPrototypes(rootNode, prototypes, functions, exports, methodsByClass);

    // Attach out-of-class methods to their corresponding classes
    for (const cls of classes) {
      const methods = methodsByClass.get(cls.name);
      if (methods) {
        for (const m of methods) {
          if (!cls.methods.includes(m)) {
            cls.methods.push(m);
          }
        }
      }
    }

    return { functions, classes, imports, exports };
  }

  extractCallGraph(rootNode: TreeSitterNode): CallGraphEntry[] {
    const entries: CallGraphEntry[] = [];
    const functionStack: string[] = [];
    const ownerStack: string[] = [];

    const walkForCalls = (node: TreeSitterNode) => {
      let pushedName = false;
      let pushedOwner = false;

      // An unnamed class-like type still stops inheritance from an outer owner.
      if (isClassLikeSpecifier(node)) {
        ownerStack.push(node.childForFieldName("name")?.text ?? "");
        pushedOwner = true;
      }

      // Track entering function_definition. C++ method identity is
      // `Class::method`: an out-of-class definition carries the qualifier in
      // its declarator; an inline member inherits the enclosing type.
      // Inline friend definitions are namespace functions, not members, so
      // they must not inherit the enclosing type.
      if (node.type === "function_definition") {
        const info = this.extractFunctionInfo(node);
        if (info) {
          const enclosingType =
            isInlineFriendFunction(node) ? "" : ownerStack.at(-1) ?? "";
          const owner = info.qualifier ?? enclosingType;
          functionStack.push(owner ? `${owner}::${info.name}` : info.name);
          pushedName = true;
        }
      }

      // Extract call_expression nodes
      if (node.type === "call_expression") {
        if (functionStack.length > 0) {
          const callee = this.extractCalleeName(node);
          if (callee) {
            entries.push({
              caller: functionStack[functionStack.length - 1],
              callee,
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
      if (pushedOwner) {
        ownerStack.pop();
      }
    };

    walkForCalls(rootNode);

    return entries;
  }

  // ---- Private helpers ----

  /**
   * Walk top-level declarations. Recurses into namespace_definition bodies,
   * preprocessor conditionals and extern "C" blocks to find nested declarations.
   */
  private walkTopLevel(
    parentNode: TreeSitterNode,
    functions: StructuralAnalysis["functions"],
    classes: StructuralAnalysis["classes"],
    imports: StructuralAnalysis["imports"],
    exports: StructuralAnalysis["exports"],
    methodsByClass: Map<string, string[]>,
    prototypes: Prototype[],
  ): void {
    for (const node of declarationChildren(parentNode)) {

      switch (node.type) {
        case "preproc_include":
          this.extractInclude(node, imports);
          break;

        case "class_specifier":
          this.extractClassOrStruct(node, "class", classes, functions, exports);
          break;

        case "struct_specifier":
          this.extractClassOrStruct(node, "struct", classes, functions, exports);
          break;

        case "function_definition":
          this.extractFunctionDef(node, functions, exports, methodsByClass);
          break;

        case "namespace_definition": {
          // Recurse into namespace body (declaration_list)
          const body = findChild(node, "declaration_list");
          if (body) {
            this.walkTopLevel(body, functions, classes, imports, exports, methodsByClass, prototypes);
          }
          break;
        }

        // Transparent wrappers: their children are ordinary top-level declarations
        case "preproc_ifdef":
        case "preproc_if":
        case "preproc_elif":
        case "preproc_elifdef":
        case "preproc_else":
        case "linkage_specification":
        case "declaration_list":
          this.walkTopLevel(node, functions, classes, imports, exports, methodsByClass, prototypes);
          break;

        case "declaration": {
          // A top-level ";" terminated statement — could be a class/struct with a trailing ;
          // e.g., `class Foo { ... };` parses the class_specifier as a child of a
          // declaration in some contexts. Check for nested class/struct specifiers.
          const innerClass = findChild(node, "class_specifier");
          if (innerClass) {
            this.extractClassOrStruct(innerClass, "class", classes, functions, exports);
          }
          const innerStruct = findChild(node, "struct_specifier");
          if (innerStruct) {
            this.extractClassOrStruct(innerStruct, "struct", classes, functions, exports);
          }
          for (let j = 0; j < node.childCount; j++) {
            const child = node.child(j);
            const funcDecl = child ? findPrototypeDeclarator(child) : null;
            if (funcDecl) prototypes.push({ node, funcDecl });
          }
          break;
        }
      }
    }
  }

  /**
   * Add prototypes to the functions array once all definitions are known: a definition
   * elsewhere in the file wins over its prototype, whichever comes first, and a prototype
   * repeated across #if branches yields one entry.
   */
  private addPrototypes(
    rootNode: TreeSitterNode,
    prototypes: Prototype[],
    functions: StructuralAnalysis["functions"],
    exports: StructuralAnalysis["exports"],
    methodsByClass: Map<string, string[]>,
  ): void {
    const seen = new Set<string>();
    for (const definition of rootNode.descendantsOfType("function_definition")) {
      const declarator = definition.childForFieldName("declarator");
      const functionDeclarator = declarator && findFunctionDeclarator(declarator);
      if (functionDeclarator && extractFuncDeclName(functionDeclarator)) seen.add(prototypeKey(functionDeclarator));
    }

    for (const { node, funcDecl } of prototypes) {
      const info = extractFuncDeclName(funcDecl);
      if (!info) continue;

      const owner = info.qualifier ?? "";
      const key = prototypeKey(funcDecl);
      if (seen.has(key)) continue;
      seen.add(key);

      functions.push({
        name: info.name,
        owner,
        lineRange: [node.startPosition.row + 1, node.endPosition.row + 1],
        params: extractParams(funcDecl.childForFieldName("parameters")),
        returnType: extractReturnType(node),
      });

      if (info.qualifier) {
        if (!methodsByClass.has(info.qualifier)) {
          methodsByClass.set(info.qualifier, []);
        }
        methodsByClass.get(info.qualifier)!.push(info.name);
      }

      if (!isStatic(node)) {
        exports.push({ name: info.name, lineNumber: node.startPosition.row + 1 });
      }
    }
  }

  /**
   * 提取函数名称和完整限定，支持指针与引用返回值。
   */
  private extractFunctionInfo(node: TreeSitterNode): { name: string; qualifier: string | null } | null {
    const declNode = node.childForFieldName("declarator");
    const funcDecl = declNode ? findFunctionDeclarator(declNode) : null;
    if (!funcDecl) return null;

    return extractFuncDeclName(funcDecl);
  }

  /**
   * Extract #include directives and map them to the imports array.
   *
   * `preproc_include` has a `path` field that is either:
   * - `system_lib_string` for angle-bracket includes: `<iostream>`
   * - `string_literal` for quoted includes: `"myfile.h"`
   */
  private extractInclude(
    node: TreeSitterNode,
    imports: StructuralAnalysis["imports"],
  ): void {
    const pathNode = node.childForFieldName("path");
    if (!pathNode) return;

    let source: string;
    if (pathNode.type === "system_lib_string") {
      // Strip angle brackets: <iostream> -> iostream
      source = pathNode.text.replace(/^<|>$/g, "");
    } else if (pathNode.type === "string_literal") {
      // Extract content from string: "myfile.h" -> myfile.h
      const content = findChild(pathNode, "string_content");
      source = content ? content.text : pathNode.text.replace(/^"|"$/g, "");
    } else {
      source = pathNode.text;
    }

    imports.push({
      source,
      specifiers: [source],
      lineNumber: node.startPosition.row + 1,
    });
  }

  /**
   * Extract class_specifier or struct_specifier into the classes array.
   *
   * Processes:
   * - Properties (field_declaration without function_declarator)
   * - Method declarations (field_declaration with function_declarator)
   * - Method definitions (function_definition inside the class body)
   * - Access specifiers (public/private/protected)
   *
   * Public members of classes and all members of structs (default public)
   * are treated as exports.
   */
  private extractClassOrStruct(
    node: TreeSitterNode,
    kind: "class" | "struct",
    classes: StructuralAnalysis["classes"],
    functions: StructuralAnalysis["functions"],
    exports: StructuralAnalysis["exports"],
  ): void {
    const nameNode = node.childForFieldName("name");
    if (!nameNode) return;

    const className = nameNode.text;
    const methods: string[] = [];
    const properties: string[] = [];

    const body = node.childForFieldName("body");
    if (body && body.type === "field_declaration_list") {
      // Default access: public for struct, private for class
      let currentAccess = kind === "struct" ? "public" : "private";

      for (const member of declarationChildren(body)) {

        if (member.type === "access_specifier") {
          // Update current access level
          const specChild = member.child(0);
          if (specChild) {
            currentAccess = specChild.text;
          }
          continue;
        }

        if (member.type === "field_declaration" || member.type === "declaration") {
          const declNode = member.childForFieldName("declarator");
          if (declNode && declNode.type === "function_declarator") {
            // Method declaration (no body)
            const info = extractFuncDeclName(declNode);
            if (info) {
              methods.push(info.name);
              if (currentAccess === "public") {
                exports.push({
                  name: info.name,
                  lineNumber: member.startPosition.row + 1,
                });
              }
            }
          } else if (declNode) {
            // Property (field_identifier or other declarator)
            const name = unwrapDeclaratorName(declNode);
            if (name) {
              properties.push(name);
            }
          }
        }

        if (member.type === "function_definition") {
          // Inline method definition
          const declNode = member.childForFieldName("declarator");
          const funcDecl = declNode ? findFunctionDeclarator(declNode) : null;
          if (funcDecl) {
            const info = extractFuncDeclName(funcDecl);
            if (info) {
              methods.push(info.name);

              // Also add to functions list with params/return type
              const paramsNode = funcDecl.childForFieldName("parameters");
              functions.push({
                name: info.name,
                owner: className,
                lineRange: [
                  member.startPosition.row + 1,
                  member.endPosition.row + 1,
                ],
                params: extractParams(paramsNode),
                returnType: extractReturnType(member),
              });

              if (currentAccess === "public") {
                exports.push({
                  name: info.name,
                  lineNumber: member.startPosition.row + 1,
                });
              }
            }
          }
        }
      }
    }

    classes.push({
      name: className,
      lineRange: [
        node.startPosition.row + 1,
        node.endPosition.row + 1,
      ],
      methods,
      properties,
    });

    // The class/struct name itself is an export (non-anonymous types are always exported in C/C++ headers)
    exports.push({
      name: className,
      lineNumber: node.startPosition.row + 1,
    });
  }

  /**
   * Extract a free function or out-of-class method definition.
   *
   * For qualified names (e.g., `void Server::start()`), the method is:
   * - Added to the functions array
   * - Tracked in methodsByClass for later association with the class
   * - Exported if non-static
   *
   * Static functions are NOT exported.
   */
  private extractFunctionDef(
    node: TreeSitterNode,
    functions: StructuralAnalysis["functions"],
    exports: StructuralAnalysis["exports"],
    methodsByClass: Map<string, string[]>,
  ): void {
    const declNode = node.childForFieldName("declarator");
    const funcDecl = declNode ? findFunctionDeclarator(declNode) : null;
    if (!funcDecl) return;

    const info = extractFuncDeclName(funcDecl);
    if (!info) return;

    const paramsNode = funcDecl.childForFieldName("parameters");
    const params = extractParams(paramsNode);
    const returnType = extractReturnType(node);

    functions.push({
      name: info.name,
      owner: info.qualifier ?? "",
      lineRange: [
        node.startPosition.row + 1,
        node.endPosition.row + 1,
      ],
      params,
      returnType,
    });

    // Track out-of-class method definitions (e.g., void Server::start())
    if (info.qualifier) {
      if (!methodsByClass.has(info.qualifier)) {
        methodsByClass.set(info.qualifier, []);
      }
      methodsByClass.get(info.qualifier)!.push(info.name);
    }

    // Non-static top-level functions are exports
    if (!isStatic(node)) {
      exports.push({
        name: info.name,
        lineNumber: node.startPosition.row + 1,
      });
    }
  }

  /**
   * Extract the callee name from a call_expression.
   *
   * Handles:
   * - Plain function call: `printf(...)` -> "printf"
   * - Member call via field_expression: `p->method()` -> "p->method"
   * - Scoped call: `std::cout << ...` -> qualified name text
   */
  private extractCalleeName(callNode: TreeSitterNode): string | null {
    const funcNode = callNode.child(0);
    if (!funcNode) return null;

    if (funcNode.type === "identifier") {
      return funcNode.text;
    }

    if (funcNode.type === "field_expression") {
      const field = funcNode.childForFieldName("field");
      return field ? field.text : funcNode.text;
    }

    if (funcNode.type === "qualified_identifier") {
      return funcNode.text;
    }

    return funcNode.text;
  }
}
