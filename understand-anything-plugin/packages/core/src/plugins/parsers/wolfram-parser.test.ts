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
});
