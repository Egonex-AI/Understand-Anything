import { describe, it, expect, beforeAll } from "vitest";
import { createRequire } from "node:module";
import { CppExtractor } from "../cpp-extractor.js";

const require = createRequire(import.meta.url);

// Load tree-sitter + C++ grammar once
let Parser: any;
let Language: any;
let cppLang: any;

beforeAll(async () => {
  const mod = await import("web-tree-sitter");
  Parser = mod.Parser;
  Language = mod.Language;
  await Parser.init();
  const wasmPath = require.resolve(
    "tree-sitter-cpp/tree-sitter-cpp.wasm",
  );
  cppLang = await Language.load(wasmPath);
});

function parse(code: string) {
  const parser = new Parser();
  parser.setLanguage(cppLang);
  const tree = parser.parse(code);
  const root = tree.rootNode;
  return { tree, parser, root };
}

describe("CppExtractor", () => {
  const extractor = new CppExtractor();

  it("traverses combined linkage, template and conditional member wrappers", () => {
    const { tree, parser, root } = parse(`#ifndef LIB_H
#define LIB_H
extern "C" {
#include "other.h"
void c_api() { helper(); }
}
template<class T> struct Box {
#if ENABLED
  template<class U> void first(U value) { consume(value); }
#elif OTHER
  void second();
#else
  void third() {}
#endif
};
#endif`);
    const result = extractor.extractStructure(root);
    expect(result.classes.map(cls => cls.name)).toEqual(["Box"]);
    expect(result.classes[0].methods).toEqual(["first", "second", "third"]);
    expect(result.functions.map(fn => fn.name)).toEqual(["c_api", "first", "third"]);
    expect(result.functions.find(fn => fn.name === "first")?.owner).toBe("Box");
    expect(result.imports.map(entry => entry.source)).toEqual(["other.h"]);
    tree.delete();
    parser.delete();
  });

  it("qualifies pointer, reference, template and nested method callers", () => {
    const { tree, parser, root } = parse(`int *Alpha::get() { loadAlpha(); return nullptr; }
int &Beta::get() { loadBeta(); return value; }
template<class T> void Box<T>::run() { visit(); }
void N::Worker::run() { work(); }`);
    expect(extractor.extractCallGraph(root)).toEqual([
      { caller: "Alpha::get", callee: "loadAlpha", lineNumber: 1 },
      { caller: "Beta::get", callee: "loadBeta", lineNumber: 2 },
      { caller: "Box<T>::run", callee: "visit", lineNumber: 3 },
      { caller: "N::Worker::run", callee: "work", lineNumber: 4 },
    ]);
    tree.delete();
    parser.delete();
  });

  it("distinguishes free functions from inline and out-of-class methods", () => {
    const { tree, parser, root } = parse(`struct A { void run() {} };
void B::run() {}
void run() {}
`);
    expect(root.hasError).toBe(false);
    expect(extractor.extractStructure(root).functions.map(fn => [fn.name, fn.owner])).toEqual([
      ["run", "A"], ["run", "B"], ["run", ""],
    ]);
    tree.delete();
    parser.delete();
  });

  it("has correct languageIds", () => {
    expect(extractor.languageIds).toEqual(["cpp", "c"]);
  });

  // ---- Functions ----

  describe("extractStructure - functions", () => {
    it("extracts top-level functions with params and return types", () => {
      const { tree, parser, root } = parse(`
int add(int a, int b) {
    return a + b;
}

void greet(const char* name) {
    printf("Hello %s", name);
}
`);
      const result = extractor.extractStructure(root);

      expect(result.functions).toHaveLength(2);

      expect(result.functions[0].name).toBe("add");
      expect(result.functions[0].params).toEqual(["a", "b"]);
      expect(result.functions[0].returnType).toBe("int");

      expect(result.functions[1].name).toBe("greet");
      expect(result.functions[1].params).toEqual(["name"]);
      expect(result.functions[1].returnType).toBe("void");

      tree.delete();
      parser.delete();
    });

    it("extracts functions with no params", () => {
      const { tree, parser, root } = parse(`
int get_value() {
    return 42;
}
`);
      const result = extractor.extractStructure(root);

      expect(result.functions).toHaveLength(1);
      expect(result.functions[0].name).toBe("get_value");
      expect(result.functions[0].params).toEqual([]);
      expect(result.functions[0].returnType).toBe("int");

      tree.delete();
      parser.delete();
    });

    it("reports correct line ranges for multi-line functions", () => {
      const { tree, parser, root } = parse(`
int multiline(
    int a,
    int b
) {
    int result = a + b;
    return result;
}
`);
      const result = extractor.extractStructure(root);

      expect(result.functions).toHaveLength(1);
      expect(result.functions[0].lineRange[0]).toBe(2);
      expect(result.functions[0].lineRange[1]).toBe(8);

      tree.delete();
      parser.delete();
    });

    it("handles pointer and reference parameters", () => {
      const { tree, parser, root } = parse(`
void process(int* ptr, const char& ref, int arr[]) {
}
`);
      const result = extractor.extractStructure(root);

      expect(result.functions).toHaveLength(1);
      expect(result.functions[0].params).toEqual(["ptr", "ref", "arr"]);

      tree.delete();
      parser.delete();
    });
  });

  // ---- Classes ----

  describe("extractStructure - classes", () => {
    it("extracts class with properties and method declarations", () => {
      const { tree, parser, root } = parse(`
class Server {
public:
    std::string host;
    int port;

    void start();
    int getPort() { return port; }
};
`);
      const result = extractor.extractStructure(root);

      expect(result.classes).toHaveLength(1);
      expect(result.classes[0].name).toBe("Server");
      expect(result.classes[0].properties).toEqual(["host", "port"]);
      expect(result.classes[0].methods).toContain("start");
      expect(result.classes[0].methods).toContain("getPort");

      tree.delete();
      parser.delete();
    });

    it("respects access specifiers for exports", () => {
      const { tree, parser, root } = parse(`
class Foo {
private:
    int secret;
    void hidden();
public:
    int visible;
    void exposed();
};
`);
      const result = extractor.extractStructure(root);

      const exportNames = result.exports.map((e) => e.name);
      // Public members should be exported
      expect(exportNames).toContain("exposed");
      // Private members should NOT be exported (except the class name itself)
      expect(exportNames).not.toContain("hidden");
      expect(exportNames).not.toContain("secret");
      // The class itself is always exported
      expect(exportNames).toContain("Foo");

      tree.delete();
      parser.delete();
    });

    it("defaults class members to private access", () => {
      const { tree, parser, root } = parse(`
class Priv {
    int x;
    void secret();
};
`);
      const result = extractor.extractStructure(root);

      const exportNames = result.exports.map((e) => e.name);
      expect(exportNames).toContain("Priv");
      // Members without access specifier in a class default to private
      expect(exportNames).not.toContain("secret");

      tree.delete();
      parser.delete();
    });

    it("handles inline method definitions (function_definition inside class)", () => {
      const { tree, parser, root } = parse(`
class Calculator {
public:
    int add(int a, int b) { return a + b; }
};
`);
      const result = extractor.extractStructure(root);

      // Inline method should appear in both classes.methods and functions
      expect(result.classes[0].methods).toContain("add");

      const addFn = result.functions.find((f) => f.name === "add");
      expect(addFn).toBeDefined();
      expect(addFn!.params).toEqual(["a", "b"]);
      expect(addFn!.returnType).toBe("int");

      tree.delete();
      parser.delete();
    });
  });

  // ---- Structs ----

  describe("extractStructure - structs", () => {
    it("extracts struct with fields", () => {
      const { tree, parser, root } = parse(`
struct Point {
    int x;
    int y;
};
`);
      const result = extractor.extractStructure(root);

      expect(result.classes).toHaveLength(1);
      expect(result.classes[0].name).toBe("Point");
      expect(result.classes[0].properties).toEqual(["x", "y"]);
      expect(result.classes[0].methods).toEqual([]);

      tree.delete();
      parser.delete();
    });

    it("defaults struct members to public access and exports them", () => {
      const { tree, parser, root } = parse(`
struct Config {
    int port;
    void init();
};
`);
      const result = extractor.extractStructure(root);

      const exportNames = result.exports.map((e) => e.name);
      // Struct members default to public
      expect(exportNames).toContain("Config");
      expect(exportNames).toContain("init");

      tree.delete();
      parser.delete();
    });
  });

  // ---- Includes (imports) ----

  describe("extractStructure - includes", () => {
    it("extracts system includes (angle brackets)", () => {
      const { tree, parser, root } = parse(`
#include <iostream>
#include <vector>
`);
      const result = extractor.extractStructure(root);

      expect(result.imports).toHaveLength(2);
      expect(result.imports[0].source).toBe("iostream");
      expect(result.imports[0].specifiers).toEqual(["iostream"]);
      expect(result.imports[1].source).toBe("vector");

      tree.delete();
      parser.delete();
    });

    it("extracts local includes (quoted)", () => {
      const { tree, parser, root } = parse(`
#include "config.h"
#include "utils/helper.h"
`);
      const result = extractor.extractStructure(root);

      expect(result.imports).toHaveLength(2);
      expect(result.imports[0].source).toBe("config.h");
      expect(result.imports[0].specifiers).toEqual(["config.h"]);
      expect(result.imports[1].source).toBe("utils/helper.h");

      tree.delete();
      parser.delete();
    });

    it("reports correct import line numbers", () => {
      const { tree, parser, root } = parse(`
#include <iostream>
#include "config.h"
`);
      const result = extractor.extractStructure(root);

      expect(result.imports).toHaveLength(2);
      expect(result.imports[0].lineNumber).toBe(2);
      expect(result.imports[1].lineNumber).toBe(3);

      tree.delete();
      parser.delete();
    });
  });

  // ---- Namespaces ----

  describe("extractStructure - namespaces", () => {
    it("extracts functions inside namespaces", () => {
      const { tree, parser, root } = parse(`
namespace utils {
    int add(int a, int b) {
        return a + b;
    }

    void log(const char* msg) {}
}
`);
      const result = extractor.extractStructure(root);

      expect(result.functions).toHaveLength(2);
      const names = result.functions.map((f) => f.name);
      expect(names).toContain("add");
      expect(names).toContain("log");

      tree.delete();
      parser.delete();
    });

    it("extracts classes inside namespaces", () => {
      const { tree, parser, root } = parse(`
namespace models {
    class User {
    public:
        std::string name;
        int id;
    };
}
`);
      const result = extractor.extractStructure(root);

      expect(result.classes).toHaveLength(1);
      expect(result.classes[0].name).toBe("User");
      expect(result.classes[0].properties).toEqual(["name", "id"]);

      tree.delete();
      parser.delete();
    });
  });

  // ---- Out-of-class method definitions ----

  describe("extractStructure - out-of-class methods", () => {
    it("associates out-of-class method with its class", () => {
      const { tree, parser, root } = parse(`
class Server {
public:
    void start();
};

void Server::start() {
    // implementation
}
`);
      const result = extractor.extractStructure(root);

      // The class should have start as a method (from both declaration and definition)
      expect(result.classes[0].methods).toContain("start");

      // The out-of-class definition should appear in functions
      const startFn = result.functions.find((f) => f.name === "start");
      expect(startFn).toBeDefined();
      expect(startFn!.returnType).toBe("void");

      tree.delete();
      parser.delete();
    });
  });

  // ---- Exports ----

  describe("extractStructure - exports", () => {
    it("exports non-static functions and not static ones", () => {
      const { tree, parser, root } = parse(`
int public_fn(int x) { return x; }

static void private_fn() {}
`);
      const result = extractor.extractStructure(root);

      const exportNames = result.exports.map((e) => e.name);
      expect(exportNames).toContain("public_fn");
      expect(exportNames).not.toContain("private_fn");

      tree.delete();
      parser.delete();
    });

    it("reports correct export line numbers", () => {
      const { tree, parser, root } = parse(`
struct Point {
    int x;
    int y;
};

int compute(int n) { return n * 2; }
`);
      const result = extractor.extractStructure(root);

      const pointExport = result.exports.find((e) => e.name === "Point");
      expect(pointExport?.lineNumber).toBe(2);

      const computeExport = result.exports.find((e) => e.name === "compute");
      expect(computeExport?.lineNumber).toBe(7);

      tree.delete();
      parser.delete();
    });
  });

  // ---- Call Graph ----

  describe("extractCallGraph", () => {
    it("extracts simple function calls", () => {
      const { tree, parser, root } = parse(`
void helper(int x) {}

int main() {
    helper(42);
}
`);
      const result = extractor.extractCallGraph(root);

      const mainCalls = result.filter((e) => e.caller === "main");
      expect(mainCalls.some((e) => e.callee === "helper")).toBe(true);

      tree.delete();
      parser.delete();
    });

    it("extracts multiple calls from one function", () => {
      const { tree, parser, root } = parse(`
void foo() {}
void bar() {}

int main() {
    foo();
    bar();
}
`);
      const result = extractor.extractCallGraph(root);

      const mainCalls = result.filter((e) => e.caller === "main");
      expect(mainCalls).toHaveLength(2);
      expect(mainCalls.some((e) => e.callee === "foo")).toBe(true);
      expect(mainCalls.some((e) => e.callee === "bar")).toBe(true);

      tree.delete();
      parser.delete();
    });

    it("extracts calls inside namespace functions", () => {
      const { tree, parser, root } = parse(`
int baz(int x) { return x; }

namespace ns {
    void inner() {
        baz(42);
    }
}
`);
      const result = extractor.extractCallGraph(root);

      expect(result.some((e) => e.caller === "inner" && e.callee === "baz")).toBe(true);

      tree.delete();
      parser.delete();
    });

    it("reports correct line numbers for calls", () => {
      const { tree, parser, root } = parse(`
int main() {
    foo();
    bar();
}
`);
      const result = extractor.extractCallGraph(root);

      expect(result).toHaveLength(2);
      expect(result[0].lineNumber).toBe(3);
      expect(result[1].lineNumber).toBe(4);

      tree.delete();
      parser.delete();
    });

    it("ignores calls outside of functions (no caller)", () => {
      const { tree, parser, root } = parse(`
int x = compute();
`);
      const result = extractor.extractCallGraph(root);

      // Top-level initializers have no enclosing function
      expect(result).toHaveLength(0);

      tree.delete();
      parser.delete();
    });

    it("tracks member function calls (field_expression)", () => {
      const { tree, parser, root } = parse(`
void process() {
    obj.method();
}
`);
      const result = extractor.extractCallGraph(root);

      expect(result).toHaveLength(1);
      expect(result[0].caller).toBe("process");
      expect(result[0].callee).toBe("method");

      tree.delete();
      parser.delete();
    });

    it("qualifies out-of-class method callers with their class (issue #732)", () => {
      const { tree, parser, root } = parse(`
void first() {}
void second() {}

void Alpha::run() {
    first();
}

void Beta::run() {
    second();
}
`);
      const result = extractor.extractCallGraph(root);

      expect(result.filter((e) => e.caller === "Alpha::run").map((e) => e.callee)).toEqual(["first"]);
      expect(result.filter((e) => e.caller === "Beta::run").map((e) => e.callee)).toEqual(["second"]);
      expect(result.some((e) => e.caller === "run")).toBe(false);

      tree.delete();
      parser.delete();
    });

    it("qualifies inline class method callers with their class", () => {
      const { tree, parser, root } = parse(`
struct Store {
    void refresh() {
        helper();
    }
};
`);
      const result = extractor.extractCallGraph(root);

      expect(result).toContainEqual({ caller: "Store::refresh", callee: "helper", lineNumber: 4 });

      tree.delete();
      parser.delete();
    });

    it("does not inherit the enclosing class for methods of an unnamed nested struct", () => {
      const { tree, parser, root } = parse(`
struct Outer {
    struct {
        void refresh() {
            helper();
        }
    } inner;
};
`);
      const result = extractor.extractCallGraph(root);

      expect(result).toContainEqual({ caller: "refresh", callee: "helper", lineNumber: 5 });
      expect(result.some((e) => e.caller === "Outer::refresh")).toBe(false);

      tree.delete();
      parser.delete();
    });

    it("still qualifies methods of a named nested class with their class", () => {
      const { tree, parser, root } = parse(`
struct Outer {
    struct Inner {
        void refresh() {
            helper();
        }
    };
};
`);
      const result = extractor.extractCallGraph(root);

      expect(result).toContainEqual({ caller: "Inner::refresh", callee: "helper", lineNumber: 5 });

      tree.delete();
      parser.delete();
    });

    it("tracks named and unnamed nested unions without inheriting the outer owner", () => {
      const { tree, parser, root } = parse(`void helper();
struct Outer {
    union Inner {
        void refresh() { helper(); }
    };
    union {
        void prune() { helper(); }
    } nested;
    void keep() { helper(); }
};
`);
      expect(extractor.extractCallGraph(root)).toEqual([
        { caller: "Inner::refresh", callee: "helper", lineNumber: 4 },
        { caller: "prune", callee: "helper", lineNumber: 7 },
        { caller: "Outer::keep", callee: "helper", lineNumber: 9 },
      ]);

      tree.delete();
      parser.delete();
    });

    it("does not qualify inline friend functions with the enclosing class", () => {
      const { tree, parser, root } = parse(`
struct Store {
    friend void refresh(Store) {
        helper();
    }
};
`);
      const result = extractor.extractCallGraph(root);

      expect(result).toContainEqual({ caller: "refresh", callee: "helper", lineNumber: 4 });
      expect(result.some((e) => e.caller === "Store::refresh")).toBe(false);

      tree.delete();
      parser.delete();
    });
  });

  // ---- Comprehensive C++ test ----

  describe("comprehensive C++ file", () => {
    it("handles the full C++ test scenario from the spec", () => {
      const { tree, parser, root } = parse(`#include <iostream>
#include "config.h"

class Server {
public:
    std::string host;
    int port;

    void start();
    int getPort() { return port; }
};

void Server::start() {
    std::cout << "starting" << std::endl;
}

namespace utils {
    int add(int a, int b) {
        return a + b;
    }
}
`);
      const result = extractor.extractStructure(root);

      // Imports: 2 includes
      expect(result.imports).toHaveLength(2);
      expect(result.imports[0].source).toBe("iostream");
      expect(result.imports[1].source).toBe("config.h");

      // Classes: Server
      expect(result.classes).toHaveLength(1);
      expect(result.classes[0].name).toBe("Server");
      expect(result.classes[0].properties).toEqual(["host", "port"]);
      expect(result.classes[0].methods).toContain("start");
      expect(result.classes[0].methods).toContain("getPort");

      // Functions: getPort (inline), start (out-of-class), add (namespace)
      expect(result.functions).toHaveLength(3);
      const fnNames = result.functions.map((f) => f.name).sort();
      expect(fnNames).toEqual(["add", "getPort", "start"]);

      // add() params
      const addFn = result.functions.find((f) => f.name === "add");
      expect(addFn?.params).toEqual(["a", "b"]);
      expect(addFn?.returnType).toBe("int");

      // getPort() inline
      const getPortFn = result.functions.find((f) => f.name === "getPort");
      expect(getPortFn?.params).toEqual([]);
      expect(getPortFn?.returnType).toBe("int");

      // Exports: Server, start, getPort, add (all non-static/public)
      const exportNames = result.exports.map((e) => e.name).sort();
      expect(exportNames).toContain("Server");
      expect(exportNames).toContain("start");
      expect(exportNames).toContain("getPort");
      expect(exportNames).toContain("add");

      tree.delete();
      parser.delete();
    });
  });

  describe("extractStructure - declarations without a body", () => {
    const names = (code: string) => {
      const { tree, parser, root } = parse(code);
      const result = extractor.extractStructure(root);
      tree.delete();
      parser.delete();
      return result;
    };

    it("extracts prototypes with params, return type and line", () => {
      const { functions, exports } = names(`
int add(int a, int b);
void noop(void);
`);
      expect(functions.map(f => [f.name, f.owner, f.lineRange, f.returnType])).toEqual([
        ["add", "", [2, 2], "int"],
        ["noop", "", [3, 3], "void"],
      ]);
      expect(functions[0].params).toEqual(["a", "b"]);
      expect(exports.map(e => e.name)).toEqual(["add", "noop"]);
    });

    it("unwraps pointer and reference return types", () => {
      const { functions } = names(`char *dup(const char *s);
char **split(char *s);
int &ref(void);
`);
      expect(functions.map(f => f.name)).toEqual(["dup", "split", "ref"]);
    });

    it("extracts every declarator of a single declaration", () => {
      const { functions } = names("int first(void), second(void);\n");
      expect(functions.map(f => f.name)).toEqual(["first", "second"]);
    });

    it("does not treat variables or function pointers as functions", () => {
      const { functions } = names(`int count;
int *ptr;
int (*callback)(int);
`);
      expect(functions).toEqual([]);
    });

    it("does not export static prototypes", () => {
      const { functions, exports } = names("static int hidden(void);\n");
      expect(functions.map(f => f.name)).toEqual(["hidden"]);
      expect(exports).toEqual([]);
    });

    it("prefers the definition when a prototype is in the same file", () => {
      const { functions, exports } = names(`int helper(void);
int main(void) { return helper(); }
int helper(void) {
  return 1;
}
`);
      expect(functions.map(f => [f.name, f.lineRange])).toEqual([
        ["main", [2, 2]],
        ["helper", [3, 5]],
      ]);
      expect(exports.map(e => e.name)).toEqual(["main", "helper"]);
    });

    it("preserves different signatures across conditional branches", () => {
      const { functions } = names(`#ifdef A
int shared(int a);
#else
int shared(long a);
#endif
`);
      expect(functions.map(f => f.name)).toEqual(["shared", "shared"]);
    });

    it("deduplicates matching signatures without dropping overloads or other namespaces", () => {
      const { functions } = names(`int run(int value);
int run(double value);
int run(int input) { return input; }
namespace Other { int run(int value); }
int run(double renamed);
int run(int *value);
`);
      expect(functions.map(fn => fn.lineRange)).toEqual([[3, 3], [2, 2], [4, 4], [6, 6]]);
    });

    it("retains a free prototype beside an inline method with the same signature", () => {
      const { functions } = names('struct Worker { int run(int value) { return value; } };\nint run(int value);');
      expect(functions.map(fn => [fn.name, fn.owner])).toEqual([["run", "Worker"], ["run", ""]]);
    });

    it("reads declarations inside include guards and extern C blocks", () => {
      const { functions, classes, imports } = names(`#ifndef API_H
#define API_H
#include <stddef.h>

#ifdef __cplusplus
extern "C" {
#endif

struct Point { int x; };
int plain(void);
extern int ext_fn(void);

#ifdef __cplusplus
}
#endif

#if defined(X)
int in_if(void);
#elif defined(Y)
int in_elif(void);
#else
int in_else(void);
#endif

#endif
`);
      expect(functions.map(f => f.name).sort()).toEqual(
        ["ext_fn", "in_elif", "in_else", "in_if", "plain"],
      );
      expect(classes.map(c => c.name)).toEqual(["Point"]);
      expect(imports.map(i => i.source)).toEqual(["stddef.h"]);
    });

    it("reads a single-line extern C declaration", () => {
      const { functions } = names('extern "C" int c_api(void);\n');
      expect(functions.map(f => f.name)).toEqual(["c_api"]);
    });

    it("extracts export-macro decorated prototypes", () => {
      const { functions } = names("API_EXPORT int decorated(int a);\n");
      expect(functions.map(f => f.name)).toEqual(["decorated"]);
    });
  });

  describe("definitions returning pointers or references", () => {
    const analyze = (code: string) => {
      const { tree, parser, root } = parse(code);
      const structure = extractor.extractStructure(root);
      const calls = extractor.extractCallGraph(root);
      tree.delete();
      parser.delete();
      return { ...structure, calls };
    };

    it("extracts free functions with params and return type", () => {
      const { functions, exports } = analyze(`char *dup(const char *s) { return 0; }
char **split(char *s) {
  return 0;
}
int &ref(void) { static int x; return x; }
`);
      expect(functions.map(f => [f.name, f.owner, f.lineRange])).toEqual([
        ["dup", "", [1, 1]],
        ["split", "", [2, 4]],
        ["ref", "", [5, 5]],
      ]);
      expect(functions[0].params).toEqual(["s"]);
      expect(functions[0].returnType).toBe("char");
      expect(exports.map(e => e.name)).toEqual(["dup", "split", "ref"]);
    });

    it("attributes calls to the enclosing function", () => {
      const { calls } = analyze(`char *outer(void) {
  return inner();
}
`);
      expect(calls.map(c => [c.caller, c.callee])).toEqual([["outer", "inner"]]);
    });

    it("extracts inline and out-of-class methods", () => {
      const { functions, classes } = analyze(`class Server {
public:
  char *name() { return 0; }
};
char *Server::path() { return 0; }
`);
      expect(functions.map(f => [f.name, f.owner])).toEqual([
        ["name", "Server"],
        ["path", "Server"],
      ]);
      expect(classes[0].methods).toEqual(["name", "path"]);
    });

    it("keeps the definition over its prototype", () => {
      const { functions } = analyze(`char *dup(const char *s);
char *dup(const char *s) {
  return 0;
}
`);
      expect(functions.map(f => [f.name, f.lineRange])).toEqual([["dup", [2, 4]]]);
    });

    it("does not export static definitions", () => {
      const { functions, exports } = analyze("static char *hidden(void) { return 0; }\n");
      expect(functions.map(f => f.name)).toEqual(["hidden"]);
      expect(exports).toEqual([]);
    });
  });

  // ---- Comprehensive pure C test ----

  describe("comprehensive pure C file", () => {
    it("handles pure C code with structs and functions", () => {
      const { tree, parser, root } = parse(`#include <stdio.h>
#include "helper.h"

struct Point {
    int x;
    int y;
};

void print_point(struct Point* p) {
    printf("(%d, %d)", p->x, p->y);
}

int main() {
    struct Point p = {1, 2};
    print_point(&p);
    return 0;
}
`);
      const result = extractor.extractStructure(root);

      // Imports: 2 includes
      expect(result.imports).toHaveLength(2);
      expect(result.imports[0].source).toBe("stdio.h");
      expect(result.imports[0].specifiers).toEqual(["stdio.h"]);
      expect(result.imports[1].source).toBe("helper.h");

      // Classes: Point (struct mapped to class)
      expect(result.classes).toHaveLength(1);
      expect(result.classes[0].name).toBe("Point");
      expect(result.classes[0].properties).toEqual(["x", "y"]);
      expect(result.classes[0].methods).toEqual([]);

      // Functions: print_point and main
      expect(result.functions).toHaveLength(2);
      const fnNames = result.functions.map((f) => f.name).sort();
      expect(fnNames).toEqual(["main", "print_point"]);

      // print_point params
      const printFn = result.functions.find((f) => f.name === "print_point");
      expect(printFn?.params).toEqual(["p"]);
      expect(printFn?.returnType).toBe("void");

      // main params
      const mainFn = result.functions.find((f) => f.name === "main");
      expect(mainFn?.params).toEqual([]);
      expect(mainFn?.returnType).toBe("int");

      // Exports: non-static functions + struct name
      const exportNames = result.exports.map((e) => e.name);
      expect(exportNames).toContain("Point");
      expect(exportNames).toContain("print_point");
      expect(exportNames).toContain("main");

      // Call graph
      const calls = extractor.extractCallGraph(root);

      // print_point calls printf
      const printCalls = calls.filter((e) => e.caller === "print_point");
      expect(printCalls.some((e) => e.callee === "printf")).toBe(true);

      // main calls print_point
      const mainCalls = calls.filter((e) => e.caller === "main");
      expect(mainCalls.some((e) => e.callee === "print_point")).toBe(true);

      tree.delete();
      parser.delete();
    });

    it("handles pure C code without any classes or structs", () => {
      const { tree, parser, root } = parse(`
#include <stdlib.h>

int factorial(int n) {
    if (n <= 1) return 1;
    return n * factorial(n - 1);
}

int main() {
    int result = factorial(5);
    return 0;
}
`);
      const result = extractor.extractStructure(root);

      // No classes in pure C without structs
      expect(result.classes).toHaveLength(0);

      // Functions
      expect(result.functions).toHaveLength(2);
      expect(result.functions[0].name).toBe("factorial");
      expect(result.functions[0].params).toEqual(["n"]);
      expect(result.functions[1].name).toBe("main");

      // Call graph: factorial is recursive, main calls factorial
      const calls = extractor.extractCallGraph(root);
      expect(calls.some((e) => e.caller === "factorial" && e.callee === "factorial")).toBe(true);
      expect(calls.some((e) => e.caller === "main" && e.callee === "factorial")).toBe(true);

      tree.delete();
      parser.delete();
    });
  });

  // ---- Include guards & templates ----
  //
  // Regression: real C/C++ headers wrap their contents in an `#ifndef … #endif`
  // include guard (a `preproc_ifdef` node) and frequently declare templated
  // classes/functions (`template_declaration` nodes). Neither was traversed, so
  // guard-wrapped and/or templated declarations were silently dropped — leaving
  // most header files with zero extracted symbols.

  describe("extractStructure - include guards and templates", () => {
    it("extracts declarations wrapped in an #ifndef include guard", () => {
      const { tree, parser, root } = parse(`
#ifndef FOO_H
#define FOO_H
class Foo {
public:
    void bar();
};
void freeFn() {}
#endif
`);
      const result = extractor.extractStructure(root);

      expect(result.classes.map((c) => c.name)).toContain("Foo");
      expect(result.classes[0].methods).toContain("bar");
      expect(result.functions.map((f) => f.name)).toContain("freeFn");

      tree.delete();
      parser.delete();
    });

    it("extracts a top-level templated class", () => {
      const { tree, parser, root } = parse(`
template <typename T>
class Vec {
public:
    void push(T item);
    T pop();
};
`);
      const result = extractor.extractStructure(root);

      const vec = result.classes.find((c) => c.name === "Vec");
      expect(vec).toBeDefined();
      expect(vec!.methods).toContain("push");
      expect(vec!.methods).toContain("pop");

      tree.delete();
      parser.delete();
    });

    it("extracts a templated class nested in a namespace", () => {
      const { tree, parser, root } = parse(`
namespace util {
template <class T>
class Queue {
public:
    void enqueue(T item);
    T dequeue();
};
}
`);
      const result = extractor.extractStructure(root);

      expect(result.classes.map((c) => c.name)).toContain("Queue");

      tree.delete();
      parser.delete();
    });

    it("extracts a templated member method (definition inside a class)", () => {
      const { tree, parser, root } = parse(`
class Logger {
public:
    void plain();
    template <typename T>
    void log(T msg) {}
};
`);
      const result = extractor.extractStructure(root);

      // The templated method must appear in both the class method list and
      // the flat functions list (with a body it is a function_definition).
      expect(result.classes[0].methods).toContain("log");
      expect(result.functions.map((f) => f.name)).toContain("log");

      tree.delete();
      parser.delete();
    });

    it("extracts a top-level templated free function", () => {
      const { tree, parser, root } = parse(`
template <typename T>
T identity(T x) {
    return x;
}
`);
      const result = extractor.extractStructure(root);

      expect(result.functions.map((f) => f.name)).toContain("identity");

      tree.delete();
      parser.delete();
    });

    it("combines include guard + namespace + templates (real-header shape)", () => {
      const { tree, parser, root } = parse(`
#ifndef QUEUE_H
#define QUEUE_H
namespace util {
template <class T>
class Queue {
public:
    void enqueue(T item);
    template <typename U>
    void emplace(U&& u) {}
};
}
#endif
`);
      const result = extractor.extractStructure(root);

      const q = result.classes.find((c) => c.name === "Queue");
      expect(q).toBeDefined();
      expect(q!.methods).toContain("enqueue");
      expect(q!.methods).toContain("emplace");

      tree.delete();
      parser.delete();
    });
  });
});
