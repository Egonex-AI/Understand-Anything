import { describe, expect, it } from "vitest";
import { WolframParser } from "./wolfram-parser.js";

describe("WolframParser", () => {
  const parser = new WolframParser();

  it("extracts Wolfram package structure, public symbols, definitions and calls", () => {
    const source = [
      'BeginPackage["Example`", {"Dependency`"}];',
      'Foo::usage = "Foo[x] transforms x";',
      'Begin["`Private`"];',
      'Options[Foo] = {Scale -> 2}; limit = 3;',
      'Foo[x_List, opts : OptionsPattern[]] :=',
      '  Module[{scale = OptionValue[Scale]},',
      '    helper[x, scale]',
      '  ];',
      'helper[x_, scale_] := x * scale;',
      "End[];",
      "EndPackage[];",
    ].join("\n");

    const { structure, callGraph } = parser.analyzeFileFull("Example.wl", source);
    expect(structure.exports).toEqual([{ name: "Foo", lineNumber: 2 }]);
    expect(structure.definitions).toEqual([
      { name: "Example`", kind: "package", lineRange: [1, 11], fields: [] },
      { name: "Example`Private`", kind: "context", lineRange: [3, 10], fields: [] },
      { name: "Foo", kind: "options", lineRange: [4, 4], fields: [] },
      { name: "limit", kind: "variable", lineRange: [4, 4], fields: [] },
    ]);
    expect(structure.functions).toEqual([
      { name: "Foo", lineRange: [5, 8], params: ["x_List", "opts : OptionsPattern[]"] },
      { name: "helper", lineRange: [9, 9], params: ["x_", "scale_"] },
    ]);
    expect(structure.imports).toEqual([{ source: "Dependency`", specifiers: [], lineNumber: 1 }]);
    expect(callGraph).toEqual([
      { caller: "Foo", callee: "Module", lineNumber: 6 },
      { caller: "Foo", callee: "OptionValue", lineNumber: 6 },
      { caller: "Foo", callee: "helper", lineNumber: 7 },
    ]);
  });

  it("extracts literal file and context loads in source order", () => {
    const source = [
      "#!/usr/bin/env wolframscript",
      'Needs[ "Pkg`Tools`" ]; Get["./a.wl", CharacterEncoding -> "UTF-8"];',
      'Needs["Other`", "override.m"];',
      '<<Pkg`More`',
      'result = <<"a file.wls";',
      'Get["folder\\"name.wl"];',
      'Get[FileNameJoin[{"a", "b.wl"}]];',
      'Get["dynamic.wl" <> suffix];',
      'Needs["Other`", filename];',
    ].join("\r\n");

    const analysis = parser.analyzeFile("run.wls", source);
    expect(analysis.imports).toEqual([
      { source: "Pkg`Tools`", specifiers: [], lineNumber: 2 },
      { source: "./a.wl", specifiers: [], lineNumber: 2 },
      { source: "override.m", specifiers: [], lineNumber: 3 },
      { source: "Pkg`More`", specifiers: [], lineNumber: 4 },
      { source: "a file.wls", specifiers: [], lineNumber: 5 },
      { source: 'folder"name.wl', specifiers: [], lineNumber: 6 },
    ]);
  });

  it("uses the current context and explicit qualifiers to identify public usage declarations", () => {
    const source = [
      'BeginPackage["Example`"];',
      'Public::usage = "public";',
      'Example`Private`internal::usage = "private";',
      '`Private`relative::usage = "private";',
      'Begin["`Private`"];',
      'helper::usage = "private";',
      '`local::usage = "private";',
      'Example`Qualified::usage = "public";',
      'End[];',
      'Another::usage = "public";',
      'EndPackage[];',
    ].join("\n");

    const analysis = parser.analyzeFile("Example.wl", source);
    expect(analysis.exports).toEqual([
      { name: "Public", lineNumber: 2 },
      { name: "Example`Qualified", lineNumber: 8 },
      { name: "Another", lineNumber: 10 },
    ]);
  });

  it("ignores comments, strings, comparisons, and assignments within a function body", () => {
    const source = [
      '(* one " (* nested *)',
      'Get["fake.m"]; commented[x_] := x *)',
      'text = "x; notASymbol = 1; <<fake.wl\\n[ ]";',
      "z == 2;",
      "items[[1]] = 2;",
      "Pkg`compute[x : {a_, b_}, y_:1] =",
      "  Module[{local}, local = x; y + Pkg`helper[local]]",
      "count = 5",
      'mapping = <|\n  "a" -> 1,\n  "b" -> 2\n|>;',
    ].join("\n");

    const { structure, callGraph } = parser.analyzeFileFull("Example.m", source);
    expect(structure.imports).toEqual([]);
    expect(structure.exports).toEqual([]);
    expect(structure.definitions).toEqual([
      { name: "text", kind: "variable", lineRange: [3, 3], fields: [] },
      { name: "count", kind: "variable", lineRange: [8, 8], fields: [] },
      { name: "mapping", kind: "variable", lineRange: [9, 12], fields: [] },
    ]);
    expect(structure.functions).toEqual([
      { name: "Pkg`compute", lineRange: [6, 7], params: ["x : {a_, b_}", "y_:1"] },
    ]);
    expect(callGraph).toContainEqual({ caller: "Pkg`compute", callee: "Pkg`helper", lineNumber: 7 });
  });

  it("keeps earlier facts when the file ends in an incomplete expression", () => {
    const source = 'kept[x_] := x;\nGet["incomplete.wl';
    const analysis = parser.analyzeFile("Edit.wl", source);
    expect(analysis.functions.map(fn => fn.name)).toEqual(["kept"]);
    expect(analysis.imports).toEqual([]);
  });

  it("ignores UnsameQ and Unset in symbol and function forms", () => {
    const source = ["x =!= y;", "f[x] =!= y;", "x =.;", "f[1] =.;", "decimal=.5;"].join("\n");

    const { structure, callGraph } = parser.analyzeFileFull("Example.wl", source);
    expect(structure.definitions).toEqual([
      { name: "decimal", kind: "variable", lineRange: [5, 5], fields: [] },
    ]);
    expect(structure.functions).toEqual([]);
    expect(callGraph).toEqual([]);
  });

  it("extracts guarded definitions and calls on the right-hand side", () => {
    const source = [
      "f[x_] /; x > 0 := helper[x];",
      "g[x_] /; (value = x) === 1 :=",
      "  helper[x];",
      "h[x_] /; x === 1;",
      "i[x_] /; (value = x);",
    ].join("\n");

    const { structure, callGraph } = parser.analyzeFileFull("Example.wl", source);
    expect(structure.functions).toEqual([
      { name: "f", lineRange: [1, 1], params: ["x_"] },
      { name: "g", lineRange: [2, 3], params: ["x_"] },
    ]);
    expect(callGraph).toEqual([
      { caller: "f", callee: "helper", lineNumber: 1 },
      { caller: "g", callee: "helper", lineNumber: 3 },
    ]);
  });
});
