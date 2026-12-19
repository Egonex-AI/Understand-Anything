import { describe, it, expect, beforeAll } from "vitest";
import { TreeSitterPlugin } from "./tree-sitter-plugin.js";
import { parse as parseSfc, compileScript } from "@vue/compiler-sfc";

describe("TreeSitterPlugin", () => {
  let plugin: TreeSitterPlugin;

  beforeAll(async () => {
    plugin = new TreeSitterPlugin();
    await plugin.init();
  });

  describe("analyzeFile", () => {
    it("retains import-equals names and CommonJS mode without collecting JSX text", () => {
      const result = plugin.analyzeFile("client.tsx", `
import helper = require('./helper.cjs');
import Local = Namespace.Local;
const view = <pre>import fake = require('./fake.cjs')</pre>;
`);
      expect(result.imports).toEqual([{ source: "./helper.cjs", specifiers: ["helper"], lineNumber: 2, isRequire: true }]);
    });

    it("should extract function declarations from TypeScript", () => {
      const code = `
function greet(name: string): string {
  return "Hello " + name;
}

function add(a: number, b: number): number {
  return a + b;
}
`;
      const result = plugin.analyzeFile("test.ts", code);

      expect(result.functions).toHaveLength(2);
      expect(result.functions[0].name).toBe("greet");
      expect(result.functions[0].params).toEqual(["name"]);
      expect(result.functions[0].returnType).toBe("string");
      expect(result.functions[0].lineRange[0]).toBeGreaterThan(0);

      expect(result.functions[1].name).toBe("add");
      expect(result.functions[1].params).toEqual(["a", "b"]);
      expect(result.functions[1].returnType).toBe("number");
    });

    it("should extract arrow functions assigned to variables", () => {
      const code = `
const multiply = (a: number, b: number): number => a * b;
const log = (msg: string) => { console.log(msg); };
`;
      const result = plugin.analyzeFile("test.ts", code);

      expect(result.functions).toHaveLength(2);
      expect(result.functions[0].name).toBe("multiply");
      expect(result.functions[0].params).toEqual(["a", "b"]);
      expect(result.functions[0].returnType).toBe("number");

      expect(result.functions[1].name).toBe("log");
      expect(result.functions[1].params).toEqual(["msg"]);
    });

    it("should extract class declarations with methods and properties", () => {
      const code = `
class Calculator {
  private value: number;
  public name: string;

  constructor(initial: number) {
    this.value = initial;
  }

  add(n: number): number {
    return this.value + n;
  }

  subtract(n: number): number {
    return this.value - n;
  }
}
`;
      const result = plugin.analyzeFile("test.ts", code);

      expect(result.classes).toHaveLength(1);
      const cls = result.classes[0];
      expect(cls.name).toBe("Calculator");
      expect(cls.methods).toContain("constructor");
      expect(cls.methods).toContain("add");
      expect(cls.methods).toContain("subtract");
      expect(cls.properties).toContain("value");
      expect(cls.properties).toContain("name");
      expect(cls.lineRange[0]).toBeGreaterThan(0);
    });

    it("should extract import statements with specifiers and source", () => {
      const code = `
import { foo, bar } from './utils';
import * as path from 'path';
import type { MyType } from './types';
import defaultExport from './module';
`;
      const result = plugin.analyzeFile("test.ts", code);

      expect(result.imports).toHaveLength(4);

      expect(result.imports[0].source).toBe("./utils");
      expect(result.imports[0].specifiers).toEqual(["foo", "bar"]);
      expect(result.imports[0].lineNumber).toBeGreaterThan(0);

      expect(result.imports[1].source).toBe("path");
      expect(result.imports[1].specifiers).toEqual(["* as path"]);

      expect(result.imports[2].source).toBe("./types");
      expect(result.imports[2].specifiers).toEqual(["MyType"]);

      expect(result.imports[3].source).toBe("./module");
      expect(result.imports[3].specifiers).toEqual(["defaultExport"]);
    });

    it("should extract export names", () => {
      const code = `
export function greet(name: string): string {
  return "Hello " + name;
}

export const add = (a: number, b: number): number => a + b;

export class Logger {}

const helper = () => true;
export { helper };
`;
      const result = plugin.analyzeFile("test.ts", code);

      const exportNames = result.exports.map((e) => e.name);
      expect(exportNames).toContain("greet");
      expect(exportNames).toContain("add");
      expect(exportNames).toContain("Logger");
      expect(exportNames).toContain("helper");
      expect(result.exports.length).toBe(4);
    });

    it("should extract default exports", () => {
      const code = `
export default class AppController {}
`;
      const result = plugin.analyzeFile("test.ts", code);

      expect(result.classes).toHaveLength(1);
      expect(result.classes[0].name).toBe("AppController");

      const exportNames = result.exports.map((e) => e.name);
      expect(exportNames).toContain("default");
    });

    it("should handle export with aliases", () => {
      const code = `
const originalName = () => true;
export { originalName as renamedExport };
`;
      const result = plugin.analyzeFile("test.ts", code);

      const exportNames = result.exports.map((e) => e.name);
      expect(exportNames).toContain("renamedExport");
    });

    it("should handle arrow functions without parameters", () => {
      const code = `
const noParams = () => { return 42; };
const withReturn = () => "hello";
`;
      const result = plugin.analyzeFile("test.ts", code);

      expect(result.functions).toHaveLength(2);
      expect(result.functions[0].name).toBe("noParams");
      expect(result.functions[0].params).toEqual([]);
      expect(result.functions[1].name).toBe("withReturn");
      expect(result.functions[1].params).toEqual([]);
    });

    it("should extract functions from JavaScript files", () => {
      const code = `
function hello() {
  return "world";
}

const double = (x) => x * 2;
`;
      const result = plugin.analyzeFile("test.js", code);

      expect(result.functions).toHaveLength(2);
      expect(result.functions[0].name).toBe("hello");
      expect(result.functions[0].params).toEqual([]);

      expect(result.functions[1].name).toBe("double");
      expect(result.functions[1].params).toEqual(["x"]);
    });

    it("should handle a comprehensive TypeScript file", () => {
      const code = `
import { EventEmitter } from 'events';
import type { Config } from './config';

export interface Options {
  timeout: number;
}

export class Server extends EventEmitter {
  private port: number;

  constructor(port: number) {
    super();
    this.port = port;
  }

  start(): void {
    console.log("Starting on port " + this.port);
  }

  stop(): Promise<void> {
    return Promise.resolve();
  }
}

export function createServer(port: number): Server {
  return new Server(port);
}

export const DEFAULT_PORT = 3000;
`;
      const result = plugin.analyzeFile("server.ts", code);

      expect(result.imports.length).toBeGreaterThanOrEqual(2);
      expect(result.classes).toHaveLength(1);
      expect(result.classes[0].name).toBe("Server");
      expect(result.classes[0].methods).toContain("constructor");
      expect(result.classes[0].methods).toContain("start");
      expect(result.classes[0].methods).toContain("stop");
      expect(result.classes[0].properties).toContain("port");

      expect(result.functions.some((f) => f.name === "createServer")).toBe(true);

      const exportNames = result.exports.map((e) => e.name);
      expect(exportNames).toContain("Server");
      expect(exportNames).toContain("createServer");
    });
  });

  describe("resolveImports", () => {
    it("should resolve relative imports to absolute paths", () => {
      const code = `
import { foo } from './utils';
import { bar } from '../shared/helpers';
import * as path from 'path';
`;
      const result = plugin.resolveImports("/project/src/index.ts", code);

      expect(result).toHaveLength(3);

      // Relative imports should be resolved
      expect(result[0].source).toBe("./utils");
      expect(result[0].resolvedPath).toContain("utils");
      expect(result[0].specifiers).toEqual(["foo"]);

      expect(result[1].source).toBe("../shared/helpers");
      expect(result[1].resolvedPath).toContain("shared");
      expect(result[1].specifiers).toEqual(["bar"]);

      // External packages keep their original path
      expect(result[2].source).toBe("path");
      expect(result[2].resolvedPath).toBe("path");
      expect(result[2].specifiers).toEqual(["* as path"]);
    });
  });

  describe("Vue SFC imports", () => {
    it.each([
      ["unterminated declaration", "export const value = 1", false],
      ["trailing line comment", "export const value = 1 // module scope", false],
      ["setup before declaration", "export const value = 1", true],
      ["setup before trailing comment", "export const value = 1 // module scope", true],
    ])("isolates same-line script blocks: %s", (_name, moduleSource, setupFirst) => {
      const moduleBlock = `<script>${moduleSource}</script>`;
      const setupBlock = "<script setup>import { helper } from './helper'; const run = () => helper();</script>";
      const code = `<template><div>🦉</div></template>${setupFirst ? setupBlock + moduleBlock : moduleBlock + setupBlock}`;
      const parsed = parseSfc(code, { filename: "Compact.vue" });
      expect(parsed.errors).toEqual([]);
      expect(compileScript(parsed.descriptor, { id: "compact" }).content).toContain("./helper");
      const strict = plugin.analyzeFileStrict("Compact.vue", code);
      const full = plugin.analyzeFileFull("Compact.vue", code);
      expect(strict.status).toBe("succeeded");
      expect(strict.structure).toEqual(full.structure);
      expect(full.structure).toEqual(plugin.analyzeFile("Compact.vue", code));
      expect(full.structure.imports).toMatchObject([{ source: "./helper", lineNumber: 1 }]);
      expect(full.structure.exports).toMatchObject([{ name: "value", lineNumber: 1 }]);
      expect(full.structure.functions).toMatchObject([{ name: "run", lineRange: [1, 1] }]);
      expect(strict.symbolEvidence?.functions).toContainEqual({ name: "run", scope: { kind: "file" }, lineRange: [1, 1] });
      expect(strict.symbolEvidence?.coverage.gaps).toEqual([]);
      expect(full.callGraph).toEqual([{ caller: "run", callee: "helper", lineNumber: 1 }]);
      expect(plugin.extractCallGraph("Compact.vue", code)).toEqual(full.callGraph);
      expect(plugin.resolveImports("Compact.vue", code)).toMatchObject([{ source: "./helper" }]);
    });

    it("keeps automatic semicolon insertion within its own script block", () => {
      const code = '<script>export const values = []</script>\n<script setup>[1].forEach(value => console.log(value))</script>';
      const strict = plugin.analyzeFileStrict("App.vue", code);
      expect(strict.status).toBe("succeeded");
      expect(strict.structure?.exports).toMatchObject([{ name: "values", lineNumber: 1 }]);
      expect(strict.symbolEvidence?.coverage.gaps).toEqual([]);
    });

    it("retains source positions and declaration evidence from independent script scopes", () => {
      const code = '<script>function shared() { return first(); }</script>\r\n<template>🦉</template><script setup>function shared() { return second(); }</script>';
      const strict = plugin.analyzeFileStrict("App.vue", code);
      expect(strict.status).toBe("succeeded");
      expect(strict.symbolEvidence?.functions).toEqual([
        { name: "shared", scope: { kind: "file" }, lineRange: [1, 1] },
        { name: "shared", scope: { kind: "file" }, lineRange: [2, 2] },
      ]);
      expect(plugin.analyzeFileFull("App.vue", code).callGraph).toEqual([
        { caller: "shared", callee: "first", lineNumber: 1 },
        { caller: "shared", callee: "second", lineNumber: 2 },
      ]);
    });

    it.each([
      '<script>function broken(</script><script setup>function valid() {}</script>',
      '<script>function valid() {}</script><script setup>function broken(</script>',
    ])("rejects syntax errors in either independent script block: %s", code => {
      const result = plugin.analyzeFileStrict("Broken.vue", code);
      expect(result).toEqual({ status: "failed", structure: null, symbolEvidence: null });
    });

    it("preserves source positions and TSX syntax across script blocks", () => {
      const code = '<template><div>🦉</div></template>\n<script lang="tsx">\nimport { helper } from "./helper";\nexport function render() { return helper(<div/>); }\n</script>\n<script setup lang="tsx">\nconst run = () => helper();\n</script>';
      const result = plugin.analyzeFileFull("App.vue", code);
      expect(result.structure.imports).toMatchObject([{ source: "./helper", lineNumber: 3 }]);
      expect(result.structure.functions).toMatchObject([
        { name: "render", lineRange: [4, 4] },
        { name: "run", lineRange: [7, 7] },
      ]);
      expect(result.callGraph).toEqual(expect.arrayContaining([
        { caller: "render", callee: "helper", lineNumber: 4 },
        { caller: "run", callee: "helper", lineNumber: 7 },
      ]));
    });

    it.each([
      ["script", `<script>
import { useCounter } from "./useCounter";
</script>`],
      ["script setup", `<script setup>
import { useCounter } from "./useCounter";
</script>`],
      ["TypeScript script setup", `<script setup lang="ts">
import { useCounter } from "./useCounter";
const count: number = 1;
</script>`],
    ])("extracts imports from %s blocks", (_name, code) => {
      const result = plugin.resolveImports("/project/src/App.vue", code);

      expect(result.map((imp) => imp.source)).toEqual(["./useCounter"]);
    });

    it("extracts imports from both script and script setup blocks", () => {
      const code = `<script>
import { helper } from "./helper";
</script>
<script setup lang="ts">
import { useCounter } from "./useCounter";
</script>`;
      const result = plugin.resolveImports("/project/src/App.vue", code);

      expect(result.map((imp) => imp.source)).toEqual(["./helper", "./useCounter"]);
    });

    it("returns no imports for SFCs without script or with an empty script", () => {
      for (const code of [
        `<template><div>No imports</div></template>`,
        `<script setup lang="ts">
</script><template><div /></template>`,
      ]) {
        expect(plugin.resolveImports("/project/src/App.vue", code)).toEqual([]);
      }
    });

    it("extracts Vue imports during combined analysis", () => {
      const code = `<template><div /></template>
<script setup lang="ts">
import { useCounter } from "./useCounter";
</script>`;
      const result = plugin.analyzeFileFull("/project/src/App.vue", code);

      expect(result.structure.imports.map((imp) => imp.source)).toEqual(["./useCounter"]);
    });
  });

  describe("extractCallGraph", () => {
    it("should extract function calls within functions", () => {
      const code = `
function greet(name: string): string {
  return formatMessage("Hello " + name);
}

function formatMessage(msg: string): string {
  return msg.trim();
}

function main() {
  const result = greet("World");
  console.log(result);
}
`;
      const result = plugin.extractCallGraph!("test.ts", code);

      expect(result.length).toBeGreaterThan(0);

      const greetCall = result.find(
        (e) => e.caller === "main" && e.callee === "greet",
      );
      expect(greetCall).toBeDefined();

      const formatCall = result.find(
        (e) => e.caller === "greet" && e.callee === "formatMessage",
      );
      expect(formatCall).toBeDefined();
    });
  });

  describe("analyzeFileFull", () => {
    const code = `
import { helper } from "./helper";

export function greet(name: string): string {
  return formatMessage("Hello " + name);
}

function formatMessage(msg: string): string {
  return msg.trim();
}

export class Greeter {
  greet(name: string): string {
    return greet(name);
  }
}
`;

    it("produces exactly the same output as analyzeFile + extractCallGraph", () => {
      const separate = {
        structure: plugin.analyzeFile("test.ts", code),
        callGraph: plugin.extractCallGraph!("test.ts", code),
      };
      const full = plugin.analyzeFileFull("test.ts", code);

      expect(full).toEqual(separate);
      // Guard against vacuous equality — both sides must be non-trivial
      expect(full.structure.functions.length).toBeGreaterThan(0);
      expect(full.structure.classes.length).toBeGreaterThan(0);
      expect(full.structure.imports.length).toBeGreaterThan(0);
      expect(full.callGraph.length).toBeGreaterThan(0);
    });

    it("is stable across repeated calls (cached parser reuse)", () => {
      const first = plugin.analyzeFileFull("test.ts", code);
      const second = plugin.analyzeFileFull("test.ts", code);
      expect(second).toEqual(first);
    });

    it("returns empty results for unsupported extensions", () => {
      const full = plugin.analyzeFileFull("styles.xyz", "body { color: red; }");
      expect(full.structure).toEqual({
        functions: [],
        classes: [],
        imports: [],
        exports: [],
      });
      expect(full.callGraph).toEqual([]);
    });

    it("returns fresh arrays per call — mutating one result cannot leak into the next", () => {
      const first = plugin.analyzeFileFull("styles.xyz", "whatever");
      first.structure.functions.push({
        name: "injected",
        lineRange: [1, 1],
        params: [],
      });
      first.callGraph.push({ caller: "a", callee: "b", lineNumber: 1 });

      const second = plugin.analyzeFileFull("styles.xyz", "whatever");
      expect(second.structure.functions).toEqual([]);
      expect(second.callGraph).toEqual([]);
    });
  });

  describe("analyzeFileStrict", () => {
    it("distinguishes unsupported syntax and parse errors from valid empty files", () => {
      expect(plugin.analyzeFileStrict("test.xyz", "function f() {}").status).toBe("unsupported");
      expect(plugin.analyzeFileStrict("test.ts", "class Broken {").status).toBe("failed");
      const empty = plugin.analyzeFileStrict("test.ts", "// intentionally empty\n");
      expect(empty.status).toBe("succeeded");
      expect(empty.structure?.functions).toEqual([]);
    });

    it.each([
      ["an arrow chain", "export const make =\n    (a: string) =>\n    (b: string) => {\n        return a + b;\n    };\n", [1, 5]],
      ["a function expression", "export const make =\n    function (a: string) {\n        return a;\n    };\n", [1, 4]],
    ])("keeps file scope when %s starts on the line after `=`", (_name, code, lineRange) => {
      const result = plugin.analyzeFileStrict("test.ts", code);
      expect(result.status).toBe("succeeded");
      expect(result.symbolEvidence?.functions).toEqual([
        { name: "make", scope: { kind: "file" }, lineRange },
      ]);
      expect(result.symbolEvidence?.coverage.gaps).toEqual([]);
    });

    it("uses the same extractor and preserves evidence of unextracted members", () => {
      const code = "class A { run() {} callback = () => {}; }";
      const strict = plugin.analyzeFileStrict("test.ts", code);
      expect(strict.status).toBe("succeeded");
      expect(strict.structure).toEqual(plugin.analyzeFile("test.ts", code));
      expect(strict.structure?.classes[0].methods).toEqual(["run"]);
      expect(strict.symbolEvidence?.coverage.gaps).toContainEqual(expect.objectContaining({ scope: { kind: "class", name: "A" }, name: "callback" }));
    });

    it("binds a multiline exported arrow to its direct declarator's file scope", () => {
      const code = "export const keep =\n  (value: number): number => value;\n";
      const strict = plugin.analyzeFileStrict("test.ts", code);
      expect(strict.status).toBe("succeeded");
      const structural = strict.structure?.functions.find(fn => fn.name === "keep");
      expect(structural?.lineRange).toEqual([1, 2]);
      expect(strict.symbolEvidence?.functions).toContainEqual({
        name: "keep", scope: { kind: "file" }, lineRange: [1, 2],
      });
      expect(strict.symbolEvidence?.coverage.gaps.some(gap => gap.name === "keep")).toBe(false);
    });

    it.each(["const", "export const", "var"])("matches multiline expressions in a %s declaration", prefix => {
      const strict = plugin.analyzeFileStrict("test.ts", `${prefix} first =\n  () => 1,\n  second =\n  function () { return 2; };`);
      expect(strict.status).toBe("succeeded");
      expect(strict.symbolEvidence?.functions).toEqual([
        { name: "first", scope: { kind: "file" }, lineRange: [1, 4] },
        { name: "second", scope: { kind: "file" }, lineRange: [1, 4] },
      ]);
      expect(strict.symbolEvidence?.coverage.gaps).toEqual([]);
    });

    it("retains scoped evidence for same-line duplicate declarations", () => {
      const strict = plugin.analyzeFileStrict("test.js", "function f() {} function f() {}");
      expect(strict.status).toBe("succeeded");
      expect(strict.symbolEvidence?.functions.filter(fn => fn.name === "f")).toEqual([
        { name: "f", scope: { kind: "file" }, lineRange: [1, 1] },
        { name: "f", scope: { kind: "file" }, lineRange: [1, 1] },
      ]);
    });

    it.each(["test.js", "test.jsx", "test.ts", "test.tsx"])("exposes unresolved computed and escaped names in %s", (filePath) => {
      for (const code of [
        'class A { ["r" + "un"]() {} keep() {} }',
        String.raw`class A { r\u0075n() {} keep() {} }`,
        String.raw`class A { "r\u0075n"() {} keep() {} }`,
        'class A { keep() {} }; A.prototype["r" + "un"] = function() {};',
        'class A { keep() {} }; A.prototype[key] ||= function() {};',
        'class A { keep() {} }; ({method: A.prototype[key]} = obj);',
        String.raw`class A { keep() {} }; A.prototype.r\u0075n = function() {};`,
        'class A { keep() {} }; Object.defineProperty(A.prototype, "r" + "un", { value() {} });',
        'class A { keep() {} }; Reflect.defineProperty(A.prototype, "r" + "un", { value() {} });',
        'const define = Object.defineProperty; define(A.prototype, key, { value() {} });',
        'const { defineProperty: define } = Object; define(A.prototype, key, { value() {} });',
        'Object["define" + "Property"](A.prototype, key, { value() {} });',
        'Reflect.set(A.prototype, "r" + "un", function() {});',
        'Object.assign(A.prototype, descriptors);',
      ]) {
        const result = plugin.analyzeFileStrict(filePath, code);
        expect(result.status).toBe("succeeded");
        expect([...(result.symbolEvidence?.effects ?? []), ...(result.symbolEvidence?.coverage.gaps ?? [])].length).toBeGreaterThan(0);
      }
      expect(plugin.analyzeFileStrict(filePath, String.raw`function keep(r\u0075n) { return r\u0075n; }`)
        .symbolEvidence?.effects).toEqual([]);
      expect(plugin.analyzeFileStrict(filePath, 'class A { keep() { return this["x" + "y"]; } }')
        .symbolEvidence?.effects).toEqual([]);
    });
  });

  describe("plugin metadata", () => {
    it("should have correct name", () => {
      expect(plugin.name).toBe("tree-sitter");
    });

    it("should support typescript and javascript", () => {
      expect(plugin.languages).toContain("typescript");
      expect(plugin.languages).toContain("javascript");
    });
  });
});
