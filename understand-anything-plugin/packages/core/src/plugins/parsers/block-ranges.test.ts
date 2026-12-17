import { beforeAll, describe, expect, it } from "vitest";
import { initializeBlockGrammars } from "./block-grammars.js";

beforeAll(initializeBlockGrammars);
import { GraphQLParser } from "./graphql-parser.js";
import { ProtobufParser } from "./protobuf-parser.js";
import { ShellParser } from "./shell-parser.js";
import { TerraformParser } from "./terraform-parser.js";

describe("grammar-backed block ranges", () => {
  it("omits incomplete block definitions", () => {
    expect(new ShellParser().analyzeFile("file.sh", "broken() { echo hi").functions).toEqual([]);
    expect(new TerraformParser().analyzeFile("main.tf", 'resource "x" "y" {').resources).toEqual([]);
    expect(new ProtobufParser().analyzeFile("api.proto", "message Broken {").definitions).toEqual([]);
  });

  it("uses explicit GraphQL root types and accepts comment-only documents", () => {
    const parser = new GraphQLParser();
    const result = parser.analyzeFile("schema.graphql", `schema { query: Root }
type Root { search: String }
type Query { ordinary: String }
extend type Root { count: Int }`);
    expect(result.endpoints?.map(endpoint => [endpoint.method, endpoint.path])).toEqual([["Query", "search"], ["Query", "count"]]);
    expect(result.definitions?.map(definition => definition.name)).toEqual(["Query"]);
    expect(parser.analyzeFile("empty.graphql", "# no definitions\n").definitions).toEqual([]);
    expect(() => parser.analyzeFile("invalid.graphql", "type Broken {")).toThrow();
  });

  it("keeps multiline GraphQL unions, scalars and directive objects within their own definitions", () => {
    const content = `scalar Date
union Result =
  User
  | Team
type User
{
  id: ID!
  name: String @tag(config: { pattern: "}" })
}
type Team { id: ID! }`;
    expect(new GraphQLParser().analyzeFile("schema.graphql", content).definitions).toEqual([
      { name: "Date", kind: "scalar", fields: [], lineRange: [1, 1] },
      { name: "Result", kind: "union", fields: [], lineRange: [2, 4] },
      { name: "User", kind: "type", fields: ["id", "name"], lineRange: [5, 9] },
      { name: "Team", kind: "type", fields: ["id"], lineRange: [10, 10] },
    ]);
  });

  it("ignores definition-like GraphQL descriptions and keeps multiline endpoint arguments together", () => {
    const source = `"""
type Fake { wrong: ID }
"""
type User { id: ID }
type Query {
  search(
    filter: Filter = { label: "}" }
  ): [User]
  count: Int
}`;
    const result = new GraphQLParser().analyzeFile("schema.graphql", source);
    expect(result.definitions?.map(item => item.name)).toEqual(["User"]);
    expect(result.endpoints).toEqual([
      { method: "Query", path: "search", lineRange: [6, 8] },
      { method: "Query", path: "count", lineRange: [9, 9] },
    ]);
  });

  it("keeps shell parameter expansion, quoted hashes and heredoc braces inside functions", () => {
    const source = `render() {
  echo \${path#*/} \${value##prefix} word#suffix
  cat <<'TEXT'
}
fake() { echo no; }
TEXT
  echo done
}
next() { echo next; }`;
    expect(new ShellParser().analyzeFile("file.sh", source).functions.map(fn => [fn.name, fn.lineRange]))
      .toEqual([["render", [1, 8]], ["next", [9, 9]]]);
  });

  it("ignores Terraform heredoc and block-comment declarations", () => {
    const source = `/* resource "fake" "comment" { } */
resource "local_file" "example" {
  content = <<-TEXT
}
resource "fake" "heredoc" { }
TEXT
  filename = "output.txt"
}
output "path" { value = local_file.example.filename }`;
    const result = new TerraformParser().analyzeFile("main.tf", source);
    expect(result.resources).toEqual([{ name: "local_file.example", kind: "local_file", lineRange: [2, 8] }]);
    expect(result.definitions?.map(item => [item.name, item.lineRange])).toEqual([["path", [9, 9]]]);
  });

  it("keeps protobuf fields and nested definitions separate through options and block comments", () => {
    const source = `message Outer {
  /* } message Fake { string bad = 1; } */
  string value = 1 [(tag) = "}"];
  message Inner { string inside = 1; }
  string after = 2;
}
service API {
  rpc Get (Request) returns (Reply) { option (tag) = "}"; }
}`;
    const result = new ProtobufParser().analyzeFile("api.proto", source);
    expect(result.definitions).toEqual([
      { name: "Outer", kind: "message", fields: ["value", "after"], lineRange: [1, 6] },
      { name: "Outer.Inner", kind: "message", fields: ["inside"], lineRange: [4, 4] },
    ]);
    expect(result.endpoints).toEqual([{ method: "rpc", path: "API.Get", lineRange: [8, 8] }]);
  });
});
