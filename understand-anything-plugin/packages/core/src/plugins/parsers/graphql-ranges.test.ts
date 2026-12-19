import { describe, expect, it } from "vitest";
import { GraphQLParser } from "./graphql-parser.js";

describe("GraphQL definition boundaries", () => {
  const parser = new GraphQLParser();

  it("keeps braceless definitions, next-line bodies and directive objects separate", () => {
    const source = `scalar Date
union Result =
  User
  | Team
type User
{
  id: ID!
  name: String @tag(config: { pattern: "}" })
}
type Team { id: ID! }`;
    expect(parser.analyzeFile("schema.graphql", source).definitions).toEqual([
      { name: "Date", kind: "scalar", fields: [], lineRange: [1, 1] },
      { name: "Result", kind: "union", fields: [], lineRange: [2, 4] },
      { name: "User", kind: "type", fields: ["id", "name"], lineRange: [5, 9] },
      { name: "Team", kind: "type", fields: ["id"], lineRange: [10, 10] },
    ]);
  });

  it("ignores descriptions and preserves multiline endpoint arguments", () => {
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
    const result = parser.analyzeFile("schema.graphql", source);
    expect(result.definitions?.map(item => item.name)).toEqual(["User"]);
    expect(result.endpoints).toEqual([
      { method: "Query", path: "search", lineRange: [6, 8] },
      { method: "Query", path: "count", lineRange: [9, 9] },
    ]);
  });

  it("resolves explicit roots and their extensions", () => {
    const result = parser.analyzeFile("schema.graphql", `schema { query: Root }
type Root { search: String }
type Query { ordinary: String }
extend type Root { count: Int }`);
    expect(result.endpoints?.map(endpoint => [endpoint.method, endpoint.path]))
      .toEqual([["Query", "search"], ["Query", "count"]]);
    expect(result.definitions?.map(definition => definition.name)).toEqual(["Query"]);
  });

  it("accepts comment-only documents and reports invalid syntax", () => {
    expect(parser.analyzeFile("empty.graphql", "# no definitions\n").definitions).toEqual([]);
    expect(() => parser.analyzeFile("invalid.graphql", "type Broken {")).toThrow();
  });
});
