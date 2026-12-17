import { describe, expect, it } from "vitest";
import { parseJsoncObject } from "../jsonc.js";
import { JSONConfigParser } from "../plugins/parsers/json-parser.js";

describe("shared JSONC grammar", () => {
  it.each(["\n", "\r", "\r\n"])("preserves values, references, and ranges with newline %j", newline => {
    const text = '\uFEFF' + [
      '{', '// "$ref": "./ignored.json"',
      '"compilerOptions": {"paths": {"@/*": ["src/*",]},},',
      '"\\u0024ref": "./schema.json#/a",',
      '"pattern": "https://x/[a,]/*value*/",', '}',
    ].join(newline);
    expect(parseJsoncObject(text)).toEqual({
      compilerOptions: { paths: { "@/*": ["src/*"] } },
      $ref: "./schema.json#/a", pattern: "https://x/[a,]/*value*/",
    });
    const parser = new JSONConfigParser();
    expect(parser.analyzeFile("tsconfig.json", text).sections).toEqual([
      { name: "compilerOptions", level: 1, lineRange: [3, 3] },
      { name: "$ref", level: 1, lineRange: [4, 4] },
      { name: "pattern", level: 1, lineRange: [5, 5] },
    ]);
    expect(parser.extractReferences("tsconfig.json", text)).toEqual([
      { source: "tsconfig.json", target: "./schema.json#/a", referenceType: "schema", line: 4 },
    ]);
  });

  it.each(['{"a":1} /* unterminated', '{"a":1', '{"a": tru}', '{"a":1} garbage', '']) (
    "rejects partial parses for %j", text => {
      expect(() => parseJsoncObject(text, "config.jsonc")).toThrow(/config.jsonc:/);
      expect(() => new JSONConfigParser().analyzeFile("config.jsonc", text)).toThrow(/config.jsonc:/);
    },
  );
});
