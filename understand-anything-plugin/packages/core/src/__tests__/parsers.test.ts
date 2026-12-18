import { beforeAll, describe, it, expect } from "vitest";
import { initializeBlockGrammars } from "../plugins/parsers/block-grammars.js";

beforeAll(initializeBlockGrammars);
import { MarkdownParser } from "../plugins/parsers/markdown-parser.js";
import { YAMLConfigParser } from "../plugins/parsers/yaml-parser.js";
import { JSONConfigParser } from "../plugins/parsers/json-parser.js";
import { TOMLParser } from "../plugins/parsers/toml-parser.js";
import { EnvParser } from "../plugins/parsers/env-parser.js";
import { DockerfileParser } from "../plugins/parsers/dockerfile-parser.js";
import { SQLParser } from "../plugins/parsers/sql-parser.js";
import { GraphQLParser } from "../plugins/parsers/graphql-parser.js";
import { ProtobufParser } from "../plugins/parsers/protobuf-parser.js";
import { TerraformParser } from "../plugins/parsers/terraform-parser.js";
import { MakefileParser } from "../plugins/parsers/makefile-parser.js";
import { ShellParser } from "../plugins/parsers/shell-parser.js";
import { registerAllParsers } from "../plugins/parsers/index.js";
import { PluginRegistry } from "../plugins/registry.js";

describe("MarkdownParser", () => {
  const parser = new MarkdownParser();

  it("extracts heading sections", () => {
    const content = "# Title\n\nIntro\n\n## Section A\n\nContent A\n\n### Subsection\n\nContent B";
    const result = parser.analyzeFile("README.md", content);
    expect(result.sections).toHaveLength(3);
    expect(result.sections![0]).toMatchObject({ name: "Title", level: 1 });
    expect(result.sections![1]).toMatchObject({ name: "Section A", level: 2 });
    expect(result.sections![2]).toMatchObject({ name: "Subsection", level: 3 });
  });

  it("extracts YAML front matter as imports", () => {
    const content = "---\ntitle: Test\ntags: [a, b]\n---\n# Content";
    const result = parser.analyzeFile("post.md", content);
    expect(result.imports).toHaveLength(0);
  });

  it("extracts file references", () => {
    const content = "See [guide](./docs/guide.md) and ![img](./assets/logo.png)";
    const refs = parser.extractReferences!("README.md", content);
    expect(refs).toHaveLength(2);
    expect(refs[0]).toMatchObject({ target: "./docs/guide.md", referenceType: "file" });
    expect(refs[1]).toMatchObject({ target: "./assets/logo.png", referenceType: "image" });
  });

  it("skips external URLs in references", () => {
    const content = "[link](https://example.com) and [local](./file.md)";
    const refs = parser.extractReferences!("README.md", content);
    expect(refs).toHaveLength(1);
    expect(refs[0].target).toBe("./file.md");
  });

  it("returns empty sections for empty content", () => {
    const result = parser.analyzeFile("empty.md", "");
    expect(result.sections).toHaveLength(0);
  });

  it("ignores headings inside fenced code blocks", () => {
    // Regression: lines inside ``` blocks that look like shell comments
    // (`# install`, `# build`) used to register as level-1 sections.
    const content = [
      "# Real Title",
      "",
      "Some intro.",
      "",
      "```bash",
      "# install",
      "npm install",
      "# build",
      "npm run build",
      "```",
      "",
      "## Real Section",
    ].join("\n");
    const result = parser.analyzeFile("README.md", content);
    expect(result.sections!.map((s) => s.name)).toEqual(["Real Title", "Real Section"]);
  });

  it("keeps shorter nested fences inside Markdown examples", () => {
    const content = [
      "# Guide",
      "",
      "````markdown",
      "```sh",
      "# not a heading",
      "echo ready",
      "```",
      "````",
      "",
      "## Deploy",
      "Copy the build.",
    ].join("\n");
    expect(parser.analyzeFile("README.md", content).sections).toEqual([
      { name: "Guide", level: 1, lineRange: [1, 9] },
      { name: "Deploy", level: 2, lineRange: [10, 11] },
    ]);
  });

  it("only closes a fence with a matching marker and no info string", () => {
    const content = [
      "~~~ example",
      "~~~ another example",
      "# still in the fence",
      "````",
      "# still in the fence",
      "    ~~~~",
      "# still in the fence",
      "   ~~~~\t",
      "# After fence",
    ].join("\r\n");
    expect(parser.analyzeFile("doc.md", content).sections).toEqual([
      { name: "After fence", level: 1, lineRange: [9, 9] },
    ]);
  });

  it("does not open a backtick fence when its info string contains a backtick", () => {
    const content = "```example with `inline code`\n# A heading";
    expect(parser.analyzeFile("doc.md", content).sections).toEqual([
      { name: "A heading", level: 1, lineRange: [2, 2] },
    ]);
  });

  it.each([
    ["bulleted", "- ```sh", "  echo ready", "  ```"],
    ["numbered", "1. ~~~sh", "   echo ready", "   ~~~"],
  ])("keeps headings after fenced code in a %s list", (_type, opening, body, closing) => {
    const content = ["# Guide", "", opening, body, closing, "", "## Deploy"].join("\n");
    expect(parser.analyzeFile("doc.md", content).sections).toEqual([
      { name: "Guide", level: 1, lineRange: [1, 6] },
      { name: "Deploy", level: 2, lineRange: [7, 7] },
    ]);
  });

  it("re-enters heading detection after the fence closes", () => {
    const content = [
      "```",
      "# fake",
      "```",
      "# After fence",
    ].join("\n");
    const result = parser.analyzeFile("doc.md", content);
    expect(result.sections!.map((s) => s.name)).toEqual(["After fence"]);
  });
});

describe("YAMLConfigParser", () => {
  const parser = new YAMLConfigParser();

  it("extracts top-level key sections", () => {
    const content = "name: my-app\nversion: 1.0\nservices:\n  web:\n    image: node\n  db:\n    image: postgres";
    const result = parser.analyzeFile("config.yaml", content);
    expect(result.sections).toBeDefined();
    expect(result.sections!.length).toBeGreaterThanOrEqual(3);
    expect(result.sections!.map(s => s.name)).toContain("name");
    expect(result.sections!.map(s => s.name)).toContain("services");
  });

  it("handles invalid YAML gracefully", () => {
    const content = "invalid: yaml: content: [[[";
    const result = parser.analyzeFile("broken.yaml", content);
    expect(result.sections).toBeDefined();
  });

  it("declares yaml-flavored special formats so the registry can route them here", () => {
    // Regression: docker-compose / kubernetes / github-actions / openapi
    // were tagged with non-`yaml` ids by LanguageRegistry, so the parser
    // never matched and the file got zero structural extraction.
    expect(parser.languages).toEqual(expect.arrayContaining([
      "yaml", "kubernetes", "docker-compose", "github-actions", "openapi",
    ]));
  });

  it("recognizes quoted top-level keys (e.g. GitHub Actions `\"on\"`)", () => {
    const content = '"on":\n  push:\n    branches: [main]\nname: ci\n';
    const result = parser.analyzeFile(".github/workflows/ci.yml", content);
    expect(result.sections!.map((s) => s.name)).toEqual(expect.arrayContaining(["on", "name"]));
  });

  it("emits one section per entry for array-root YAML documents", () => {
    const content = "- name: alpha\n  port: 80\n- name: beta\n  port: 443\n";
    const result = parser.analyzeFile("list.yaml", content);
    expect(result.sections!.map((s) => s.name)).toEqual(["alpha", "beta"]);
  });
});

describe("JSONConfigParser", () => {
  const parser = new JSONConfigParser();

  it("extracts top-level key sections", () => {
    const content = '{\n  "name": "my-app",\n  "version": "1.0",\n  "dependencies": {}\n}';
    const result = parser.analyzeFile("package.json", content);
    expect(result.sections).toBeDefined();
    expect(result.sections!.map(s => s.name)).toContain("name");
    expect(result.sections!.map(s => s.name)).toContain("dependencies");
  });

  it("extracts $ref references", () => {
    const content = '{\n  "$ref": "./common.json#/defs/User"\n}';
    const refs = parser.extractReferences!("schema.json", content);
    expect(refs).toHaveLength(1);
    expect(refs[0]).toMatchObject({ target: "./common.json#/defs/User", referenceType: "schema" });
  });

  it("skips internal $ref references", () => {
    const content = '{\n  "$ref": "#/definitions/User"\n}';
    const refs = parser.extractReferences!("schema.json", content);
    expect(refs).toHaveLength(0);
  });

  it("rejects invalid JSON with its source filename", () => {
    const content = "not json at all";
    expect(() => parser.analyzeFile("broken.json", content)).toThrow(/broken.json: .* at offset/);
  });

  it("declares json plus the JSON-flavored special formats as supported languages", () => {
    expect(parser.languages).toEqual(["json", "jsonc", "json-schema", "openapi"]);
  });

  it("parses .jsonc files with line and block comments", () => {
    const content = [
      "{",
      "  // top-level comment",
      '  "name": "wrangler",',
      "  /* block",
      "     comment */",
      '  "main": "src/index.ts",',
      '  "compatibility_date": "2024-01-01",',
      "}", // trailing comma above
    ].join("\n");
    const result = parser.analyzeFile("wrangler.jsonc", content);
    const names = result.sections!.map((s) => s.name);
    expect(names).toEqual(["name", "main", "compatibility_date"]);
  });

  it("preserves comment-like sequences inside string values", () => {
    const content = '{\n  "url": "https://example.com//path",\n  "note": "/* not a comment */"\n}';
    const result = parser.analyzeFile("config.jsonc", content);
    expect(result.sections!.map((s) => s.name)).toEqual(["url", "note"]);
  });

  it("uses top-level keys to calculate non-inverted section ranges", () => {
    const content = [
      "{",
      '  "description": "mentions target",',
      '  /* "target" before the nested key */',
      '  "nested": {',
      '    "target": 1',
      "  },",
      '  "\\u0074arget": 2,',
      '  "last": { "target": 3 }',
      "}",
    ].join("\n") + "\n";

    const result = parser.analyzeFile("config.jsonc", content);
    expect(result.sections).toEqual([
      { name: "description", level: 1, lineRange: [2, 2] },
      { name: "nested", level: 1, lineRange: [4, 6] },
      { name: "target", level: 1, lineRange: [7, 7] },
      { name: "last", level: 1, lineRange: [8, 8] },
    ]);
  });

  it("keeps valid ranges for minified JSON", () => {
    const result = parser.analyzeFile("minified.json", '{"a":1,"b":{"c":2},"d":[3,4]}');
    expect(result.sections!.map((section) => section.lineRange)).toEqual([
      [1, 1],
      [1, 1],
      [1, 1],
    ]);
  });

  it("handles JSONC with CR line endings", () => {
    const result = parser.analyzeFile("config.jsonc", '{\r// comment\r"a": 1\r}');
    expect(result.sections).toEqual([
      { name: "a", level: 1, lineRange: [3, 3] },
    ]);
  });
});

describe("TOMLParser", () => {
  const parser = new TOMLParser();

  it("extracts section headers", () => {
    const content = "[package]\nname = \"my-app\"\n\n[dependencies]\nfoo = \"1.0\"\n\n[[bin]]\nname = \"cli\"";
    const result = parser.analyzeFile("Cargo.toml", content);
    expect(result.sections).toBeDefined();
    expect(result.sections!.length).toBe(3);
    expect(result.sections![0].name).toBe("package");
    expect(result.sections![1].name).toBe("dependencies");
    expect(result.sections![2].name).toBe("[[bin]]");
  });
});

describe("EnvParser", () => {
  const parser = new EnvParser();

  it("extracts variable names", () => {
    const content = "# Database config\nDB_HOST=localhost\nDB_PORT=5432\n\n# API\nAPI_KEY=secret123";
    const result = parser.analyzeFile(".env", content);
    expect(result.definitions).toBeDefined();
    expect(result.definitions!).toHaveLength(3);
    expect(result.definitions!.map(d => d.name)).toEqual(["DB_HOST", "DB_PORT", "API_KEY"]);
  });

  it("skips comments and empty lines", () => {
    const content = "# comment\n\nVAR=value";
    const result = parser.analyzeFile(".env", content);
    expect(result.definitions!).toHaveLength(1);
  });
});

describe("DockerfileParser", () => {
  const parser = new DockerfileParser();

  it("extracts FROM stages", () => {
    const content = "FROM node:22-slim AS builder\nRUN npm install\n\nFROM node:22-slim AS runner\nCOPY --from=builder /app /app\nEXPOSE 3000";
    const result = parser.analyzeFile("Dockerfile", content);
    expect(result.services).toBeDefined();
    expect(result.services!).toHaveLength(2);
    expect(result.services![0]).toMatchObject({ name: "builder", image: "node:22-slim" });
    expect(result.services![1]).toMatchObject({ name: "runner", image: "node:22-slim" });
  });

  it("extracts EXPOSE ports", () => {
    const content = "FROM node:22\nEXPOSE 3000 8080\nCMD [\"node\", \"server.js\"]";
    const result = parser.analyzeFile("Dockerfile", content);
    expect(result.services![0].ports).toContain(3000);
    expect(result.services![0].ports).toContain(8080);
  });

  it("extracts steps", () => {
    const content = "FROM node:22\nWORKDIR /app\nCOPY . .\nRUN npm install\nCMD [\"node\", \"start\"]";
    const result = parser.analyzeFile("Dockerfile", content);
    expect(result.steps).toBeDefined();
    expect(result.steps!.length).toBe(5);
  });
});

describe("SQLParser", () => {
  const parser = new SQLParser();

  it("extracts CREATE TABLE definitions with columns", () => {
    const content = `CREATE TABLE users (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  email TEXT UNIQUE
);

CREATE TABLE posts (
  id INTEGER PRIMARY KEY,
  user_id INTEGER,
  title TEXT,
  FOREIGN KEY (user_id) REFERENCES users(id)
);`;
    const result = parser.analyzeFile("schema.sql", content);
    expect(result.definitions).toBeDefined();
    expect(result.definitions!).toHaveLength(2);
    expect(result.definitions![0]).toMatchObject({ name: "users", kind: "table" });
    expect(result.definitions![0].fields).toContain("id");
    expect(result.definitions![0].fields).toContain("name");
    expect(result.definitions![0].fields).toContain("email");
    expect(result.definitions![1]).toMatchObject({ name: "posts", kind: "table" });
  });

  it("extracts CREATE VIEW", () => {
    const content = "CREATE VIEW active_users AS SELECT * FROM users WHERE active = true;";
    const result = parser.analyzeFile("views.sql", content);
    expect(result.definitions!.some(d => d.name === "active_users" && d.kind === "view")).toBe(true);
  });

  it("extracts CREATE INDEX", () => {
    const content = "CREATE UNIQUE INDEX idx_users_email ON users(email);";
    const result = parser.analyzeFile("indexes.sql", content);
    expect(result.definitions!.some(d => d.name === "idx_users_email" && d.kind === "index")).toBe(true);
  });
});

describe("GraphQLParser", () => {
  const parser = new GraphQLParser();

  it("extracts type definitions", () => {
    const content = `type User {
  id: ID!
  name: String!
  email: String!
}

type Post {
  id: ID!
  title: String!
  author: User!
}`;
    const result = parser.analyzeFile("schema.graphql", content);
    expect(result.definitions).toBeDefined();
    expect(result.definitions!).toHaveLength(2);
    expect(result.definitions![0]).toMatchObject({ name: "User", kind: "type" });
    expect(result.definitions![0].fields).toContain("id");
    expect(result.definitions![0].fields).toContain("name");
    expect(result.definitions![1]).toMatchObject({ name: "Post", kind: "type" });
  });

  it("extracts Query/Mutation endpoints", () => {
    const content = `type Query {
  users: [User!]!
  user(id: ID!): User
}

type Mutation {
  createUser(name: String!): User!
}`;
    const result = parser.analyzeFile("schema.graphql", content);
    expect(result.endpoints).toBeDefined();
    expect(result.endpoints!.length).toBeGreaterThanOrEqual(3);
    expect(result.endpoints!.some(e => e.method === "Query" && e.path === "users")).toBe(true);
    expect(result.endpoints!.some(e => e.method === "Mutation" && e.path === "createUser")).toBe(true);
  });

  it("extracts enum definitions", () => {
    const content = "enum Role {\n  ADMIN\n  USER\n  GUEST\n}";
    const result = parser.analyzeFile("schema.graphql", content);
    expect(result.definitions!.some(d => d.name === "Role" && d.kind === "enum")).toBe(true);
  });

  it("does not let a scalar inherit a following type's fields or line range", () => {
    // Arrange — a custom scalar declared above an object type (a ubiquitous
    // pattern, e.g. `scalar DateTime`). scalar has no brace body of its own.
    const content = `scalar DateTime

type User {
  id: ID!
  name: String!
}`;

    // Act
    const result = parser.analyzeFile("schema.graphql", content);

    // Assert — the scalar is body-less: no stolen fields, single-line range.
    const scalar = result.definitions!.find(d => d.name === "DateTime");
    expect(scalar).toMatchObject({ kind: "scalar", lineRange: [1, 1] });
    expect(scalar!.fields).toEqual([]);

    // The following type keeps its own fields and range.
    const user = result.definitions!.find(d => d.name === "User");
    expect(user).toMatchObject({ kind: "type", lineRange: [3, 6] });
    expect(user!.fields).toEqual(["id", "name"]);
  });

  it("does not let a union inherit a following type's fields or line range", () => {
    // Arrange — a union declared above an object type. union has no brace body.
    const content = `union SearchResult = User | Post

type Post {
  id: ID!
  title: String!
}`;

    // Act
    const result = parser.analyzeFile("schema.graphql", content);

    // Assert — the union is body-less: no stolen fields, single-line range.
    const union = result.definitions!.find(d => d.name === "SearchResult");
    expect(union).toMatchObject({ kind: "union", lineRange: [1, 1] });
    expect(union!.fields).toEqual([]);

    // The following type is unaffected.
    const post = result.definitions!.find(d => d.name === "Post");
    expect(post).toMatchObject({ kind: "type", lineRange: [3, 6] });
    expect(post!.fields).toEqual(["id", "title"]);
  });
});

describe("ProtobufParser", () => {
  const parser = new ProtobufParser();

  it("extracts message definitions with fields", () => {
    const content = `message User {
  string name = 1;
  int32 age = 2;
  repeated string emails = 3;
}`;
    const result = parser.analyzeFile("user.proto", content);
    expect(result.definitions).toBeDefined();
    expect(result.definitions!).toHaveLength(1);
    expect(result.definitions![0]).toMatchObject({ name: "User", kind: "message" });
    expect(result.definitions![0].fields).toContain("name");
    expect(result.definitions![0].fields).toContain("age");
    expect(result.definitions![0].fields).toContain("emails");
  });

  it("extracts enum definitions", () => {
    const content = "enum Status {\n  UNKNOWN = 0;\n  ACTIVE = 1;\n  INACTIVE = 2;\n}";
    const result = parser.analyzeFile("status.proto", content);
    expect(result.definitions!.some(d => d.name === "Status" && d.kind === "enum")).toBe(true);
    expect(result.definitions![0].fields).toContain("UNKNOWN");
    expect(result.definitions![0].fields).toContain("ACTIVE");
  });

  it("extracts service RPC methods", () => {
    const content = `service UserService {
  rpc GetUser (GetUserRequest) returns (User);
  rpc CreateUser (CreateUserRequest) returns (User);
}`;
    const result = parser.analyzeFile("service.proto", content);
    expect(result.endpoints).toBeDefined();
    expect(result.endpoints!).toHaveLength(2);
    expect(result.endpoints![0]).toMatchObject({ method: "rpc", path: "UserService.GetUser" });
    expect(result.endpoints![1]).toMatchObject({ method: "rpc", path: "UserService.CreateUser" });
  });
});

describe("TerraformParser", () => {
  const parser = new TerraformParser();

  it("extracts resource blocks", () => {
    const content = `resource "aws_s3_bucket" "main" {
  bucket = "my-bucket"
}

resource "aws_iam_role" "lambda" {
  name = "lambda-role"
}`;
    const result = parser.analyzeFile("main.tf", content);
    expect(result.resources).toBeDefined();
    expect(result.resources!).toHaveLength(2);
    expect(result.resources![0]).toMatchObject({ name: "aws_s3_bucket.main", kind: "aws_s3_bucket" });
    expect(result.resources![1]).toMatchObject({ name: "aws_iam_role.lambda", kind: "aws_iam_role" });
  });

  it("extracts data blocks", () => {
    const content = 'data "aws_ami" "ubuntu" {\n  most_recent = true\n}';
    const result = parser.analyzeFile("data.tf", content);
    expect(result.resources!.some(r => r.name === "data.aws_ami.ubuntu")).toBe(true);
  });

  it("extracts module blocks", () => {
    const content = 'module "vpc" {\n  source = "./modules/vpc"\n}';
    const result = parser.analyzeFile("modules.tf", content);
    expect(result.resources!.some(r => r.name === "module.vpc" && r.kind === "module")).toBe(true);
  });

  it("extracts variables and outputs", () => {
    const content = 'variable "region" {\n  default = "us-east-1"\n}\n\noutput "bucket_arn" {\n  value = aws_s3_bucket.main.arn\n}';
    const result = parser.analyzeFile("variables.tf", content);
    expect(result.definitions).toBeDefined();
    expect(result.definitions!.some(d => d.name === "region" && d.kind === "variable")).toBe(true);
    expect(result.definitions!.some(d => d.name === "bucket_arn" && d.kind === "output")).toBe(true);
  });
});

describe("MakefileParser", () => {
  const parser = new MakefileParser();

  it("extracts make targets", () => {
    const content = "build:\n\tgo build -o bin/app\n\ntest:\n\tgo test ./...\n\nclean:\n\trm -rf bin/";
    const result = parser.analyzeFile("Makefile", content);
    expect(result.steps).toBeDefined();
    expect(result.steps!).toHaveLength(3);
    expect(result.steps!.map(s => s.name)).toEqual(["build", "test", "clean"]);
  });

  it("does not confuse variable assignments with targets", () => {
    const content = "CC := gcc\nCFLAGS := -Wall\n\nbuild:\n\t$(CC) $(CFLAGS) main.c";
    const result = parser.analyzeFile("Makefile", content);
    expect(result.steps!).toHaveLength(1);
    expect(result.steps![0].name).toBe("build");
  });
});

describe("ShellParser", () => {
  const parser = new ShellParser();

  it("extracts function definitions", () => {
    const content = "#!/bin/bash\n\ngreet() {\n  echo \"Hello $1\"\n}\n\nfunction cleanup {\n  rm -rf tmp/\n}";
    const result = parser.analyzeFile("script.sh", content);
    expect(result.functions).toHaveLength(2);
    expect(result.functions[0].name).toBe("greet");
    expect(result.functions[1].name).toBe("cleanup");
  });

  it("extracts source references", () => {
    const content = "#!/bin/bash\nsource ./lib/utils.sh\n. ./lib/config.sh";
    const refs = parser.extractReferences!("script.sh", content);
    expect(refs).toHaveLength(2);
    expect(refs[0]).toMatchObject({ target: "./lib/utils.sh", referenceType: "file" });
    expect(refs[1]).toMatchObject({ target: "./lib/config.sh", referenceType: "file" });
  });
});

// --- Edge case tests ---

describe("SQLParser edge cases", () => {
  const parser = new SQLParser();

  it("handles CREATE TABLE IF NOT EXISTS", () => {
    const content = "CREATE TABLE IF NOT EXISTS users (id INT);";
    const result = parser.analyzeFile("schema.sql", content);
    expect(result.definitions).toBeDefined();
    expect(result.definitions!).toHaveLength(1);
    expect(result.definitions![0]).toMatchObject({ name: "users", kind: "table" });
    expect(result.definitions![0].fields).toContain("id");
  });

  it("handles CREATE OR REPLACE VIEW", () => {
    const content = "CREATE OR REPLACE VIEW active AS SELECT * FROM users;";
    const result = parser.analyzeFile("views.sql", content);
    expect(result.definitions).toBeDefined();
    expect(result.definitions!.some(d => d.name === "active" && d.kind === "view")).toBe(true);
  });

  it("keeps the schema in schema-qualified names", () => {
    const content = `CREATE TABLE public.users (id INT, name TEXT);
CREATE VIEW reporting.active AS SELECT 1;
CREATE INDEX public.idx_name ON public.users (name);`;
    const defs = parser.analyzeFile("schema.sql", content).definitions!;
    expect(defs.map(d => [d.kind, d.name])).toEqual([
      ["table", "public.users"],
      ["view", "reporting.active"],
      ["index", "public.idx_name"],
    ]);
    expect(defs[0].fields).toEqual(["id", "name"]);
  });

  it("strips every quoting style from qualified names", () => {
    const content = `CREATE TABLE "public"."users" (id INT);
CREATE TABLE \`shop\`.\`items\` (id INT);
CREATE TABLE [dbo].[Order Lines] (id INT);`;
    const names = parser.analyzeFile("schema.sql", content).definitions!.map(d => d.name);
    expect(names).toEqual(["public.users", "shop.items", "dbo.Order Lines"]);
  });

  it.each([
    ["CREATE PROCEDURE get_user() BEGIN SELECT 1; END;", "procedure", "get_user"],
    ["CREATE PROC dbo.GetUser AS SELECT 1;", "procedure", "dbo.GetUser"],
    ["CREATE OR ALTER PROCEDURE [dbo].[GetUser] AS SELECT 1;", "procedure", "dbo.GetUser"],
    ["CREATE OR REPLACE PROCEDURE app.sync() LANGUAGE plpgsql AS $$ BEGIN END; $$;", "procedure", "app.sync"],
    ["CREATE DEFINER=`root`@`localhost` PROCEDURE `shop`.`refund`() BEGIN END;", "procedure", "shop.refund"],
    ["CREATE PROCEDURE IF NOT EXISTS cleanup() BEGIN END;", "procedure", "cleanup"],
    ["CREATE FUNCTION add_one(a INT) RETURNS INT RETURN a + 1;", "function", "add_one"],
    ["CREATE OR REPLACE FUNCTION public.touch() RETURNS trigger AS $$ BEGIN END; $$ LANGUAGE plpgsql;", "function", "public.touch"],
    ["CREATE TRIGGER audit AFTER INSERT ON users FOR EACH ROW EXECUTE FUNCTION touch();", "trigger", "audit"],
    ["CREATE OR REPLACE TRIGGER app.audit BEFORE UPDATE ON app.users FOR EACH ROW BEGIN END;", "trigger", "app.audit"],
    ["CREATE CONSTRAINT TRIGGER chk AFTER INSERT ON users FOR EACH ROW EXECUTE FUNCTION f();", "trigger", "chk"],
    ["CREATE TEMP TRIGGER IF NOT EXISTS t1 AFTER DELETE ON users BEGIN SELECT 1; END;", "trigger", "t1"],
  ])("extracts %s", (content, kind, name) => {
    const defs = parser.analyzeFile("routines.sql", content).definitions!;
    expect(defs.filter(d => d.kind === kind).map(d => d.name)).toEqual([name]);
  });

  it("spans routine bodies up to the next top-level statement", () => {
    const content = `CREATE PROCEDURE a()
BEGIN
  SELECT 1;
END;

CREATE TRIGGER b AFTER INSERT ON users
FOR EACH ROW
BEGIN
  SELECT 2;
END;
`;
    const defs = parser.analyzeFile("routines.sql", content).definitions!;
    expect(defs.map(d => [d.name, d.lineRange])).toEqual([
      ["a", [1, 4]],
      ["b", [6, 10]],
    ]);
  });

  it("stops at a DELIMITER or GO line", () => {
    const content = `DELIMITER //
CREATE PROCEDURE a()
BEGIN
  SELECT 1;
END//
DELIMITER ;
CREATE PROCEDURE b() AS SELECT 2
GO
SELECT 3;`;
    const defs = parser.analyzeFile("routines.sql", content).definitions!;
    expect(defs.map(d => [d.name, d.lineRange])).toEqual([
      ["a", [2, 5]],
      ["b", [7, 7]],
    ]);
  });

  const summarize = (content: string) =>
    parser.analyzeFile("x.sql", content).definitions!.map(d => `${d.kind}:${d.name}@${d.lineRange.join("-")}`);

  it("ignores definitions inside comments", () => {
    const content = `-- CREATE TABLE old1 (id INT);
/* CREATE TRIGGER old2 AFTER INSERT ON t
   CREATE PROCEDURE old3() BEGIN END; */
# CREATE VIEW old4 AS SELECT 1;
CREATE TABLE real (id INT);`;
    expect(summarize(content)).toEqual(["table:real@5-5"]);
  });

  it("ignores definitions inside string literals", () => {
    const content = `INSERT INTO log VALUES ('CREATE TABLE fake1 (id INT);');
INSERT INTO log VALUES ('it''s CREATE TABLE fake2 (id INT);');
INSERT INTO log VALUES ('it\\'s CREATE TABLE fake3 (id INT);');
INSERT INTO log VALUES ('-- not a comment');
CREATE TABLE real (id INT);`;
    expect(summarize(content)).toEqual(["table:real@5-5"]);
  });

  it("does not read comment markers inside quoted identifiers", () => {
    expect(summarize('CREATE TABLE "a--b" (id INT);\nCREATE TABLE c (id INT);').map(s => s.split("@")[0]))
      .toEqual(["table:a--b", "table:c"]);
  });

  it("ignores comments and strings when listing columns", () => {
    const content = `CREATE TABLE t (
  id INT, -- first, primary
  /* legacy, unused */
  note TEXT DEFAULT 'a, b);',
  age INT
);`;
    expect(parser.analyzeFile("x.sql", content).definitions![0]).toMatchObject({
      fields: ["id", "note", "age"],
      lineRange: [1, 6],
    });
  });

  it("excludes statements inside a routine body", () => {
    const content = `CREATE PROCEDURE a()
BEGIN
  CREATE TABLE inner_table (id INT);
  CREATE INDEX inner_idx ON inner_table (id);
CREATE VIEW unindented AS SELECT 1;
END;
CREATE TABLE after_routine (id INT);`;
    expect(summarize(content)).toEqual(["table:after_routine@7-7", "procedure:a@1-6"]);
  });

  it("treats dollar-quoted and single-quoted bodies as part of the routine", () => {
    const content = `CREATE FUNCTION a() RETURNS void AS $body$
BEGIN
  CREATE TABLE inner1 (id INT);
END;
$body$ LANGUAGE plpgsql;
CREATE FUNCTION b() RETURNS void AS '
  CREATE TABLE inner2 (id INT);
' LANGUAGE sql;
CREATE TABLE after_routines (id INT);`;
    expect(summarize(content)).toEqual([
      "table:after_routines@9-9",
      "function:a@1-5",
      "function:b@6-8",
    ]);
  });

  it("handles a MySQL DELIMITER $$ script", () => {
    const content = `DELIMITER $$
CREATE PROCEDURE a()
BEGIN
  CREATE TEMPORARY TABLE x (id INT);
  CREATE TABLE y (id INT);
END$$
CREATE TRIGGER b BEFORE INSERT ON t FOR EACH ROW
BEGIN
  SET NEW.a = 1;
END$$
DELIMITER ;
CREATE TABLE after_routines (id INT);`;
    expect(summarize(content)).toEqual([
      "table:after_routines@12-12",
      "procedure:a@2-6",
      "trigger:b@7-10",
    ]);
  });

  it("handles T-SQL batches, transactions and TRY/CATCH", () => {
    const content = `CREATE PROC a AS
  SELECT 1;
  SELECT 2;
GO
CREATE PROC b AS
BEGIN
  BEGIN TRY
    BEGIN TRANSACTION;
    CREATE TABLE inner_table (id INT);
    COMMIT;
  END TRY
  BEGIN CATCH
    ROLLBACK;
  END CATCH
END
GO
CREATE TABLE after_routines (id INT);
GO`;
    expect(summarize(content)).toEqual([
      "table:after_routines@17-17",
      "procedure:a@1-3",
      "procedure:b@5-15",
    ]);
  });

  it("does not end a routine at nested block keywords", () => {
    const content = `CREATE PROCEDURE a()
BEGIN
  IF x THEN
    SELECT CASE WHEN y THEN 1 ELSE 2 END;
  END IF;
  CASE z WHEN 1 THEN SELECT 1; END CASE;
  my_loop: LOOP
    LEAVE my_loop;
  END LOOP;
  BEGIN
    SELECT 1;
  END;
END;
SELECT 2;`;
    expect(summarize(content)).toEqual(["procedure:a@1-13"]);
  });

  it("does not end a routine at keywords in comments or strings", () => {
    const content = `CREATE PROCEDURE a()
BEGIN
  -- END;
  SELECT 'END;';
END;`;
    expect(summarize(content)).toEqual(["procedure:a@1-5"]);
  });

  it("keeps an Oracle declaration section inside the routine", () => {
    const content = `CREATE OR REPLACE PROCEDURE a AS
  v_count INT;
  v_name VARCHAR2(10);
BEGIN
  SELECT 1;
END;
/
CREATE TABLE after_routine (id INT);`;
    expect(summarize(content)).toEqual(["table:after_routine@8-8", "procedure:a@1-6"]);
  });

  it("ends a block-less routine at its first semicolon", () => {
    const content = `CREATE TRIGGER a BEFORE INSERT ON t FOR EACH ROW SET NEW.b = 1;
CREATE TABLE after_routine (id INT);`;
    expect(summarize(content)).toEqual(["table:after_routine@2-2", "trigger:a@1-1"]);
  });

  it("handles CRLF line endings", () => {
    const content = "CREATE PROC a AS\r\n  SELECT 1;\r\nGO\r\n-- CREATE TABLE old (id INT);\r\nCREATE TABLE b (id INT);\r\n";
    expect(summarize(content)).toEqual(["table:b@5-5", "procedure:a@1-2"]);
  });
});

describe("GraphQLParser edge cases", () => {
  const parser = new GraphQLParser();

  it("extracts input type definitions", () => {
    const content = "input CreateUserInput {\n  name: String!\n  email: String!\n}";
    const result = parser.analyzeFile("schema.graphql", content);
    expect(result.definitions).toBeDefined();
    const inputDef = result.definitions!.find(d => d.name === "CreateUserInput");
    expect(inputDef).toBeDefined();
    expect(inputDef!.kind).toBe("input");
    expect(inputDef!.fields).toContain("name");
  });
});

describe("MakefileParser edge cases", () => {
  const parser = new MakefileParser();

  it("does not extract .PHONY as a target", () => {
    const content = ".PHONY: build test\n\nbuild:\n\tgo build\n\ntest:\n\tgo test";
    const result = parser.analyzeFile("Makefile", content);
    expect(result.steps).toBeDefined();
    const targetNames = result.steps!.map(s => s.name);
    expect(targetNames).not.toContain(".PHONY");
    expect(targetNames).toContain("build");
    expect(targetNames).toContain("test");
  });

  it("does not report a variable whose value contains a colon as a target", () => {
    const content = [
      "SRC = main.c util.c",
      "OBJ = $(SRC:.c=.o)",
      "URL = https://example.com/releases",
      "export PATH = /usr/local/bin:$(PATH)",
      "",
      "build: $(OBJ)",
      "\t$(CC) -o app $(OBJ)",
    ].join("\n");
    const result = parser.analyzeFile("Makefile", content);
    expect(result.steps!.map(s => s.name)).toEqual(["build"]);
  });
});

describe("ShellParser edge cases", () => {
  const parser = new ShellParser();

  it("handles function with opening brace on next line", () => {
    const content = "greet()\n{\n  echo \"Hello\"\n}";
    const result = parser.analyzeFile("script.sh", content);
    expect(result.functions).toHaveLength(1);
    expect(result.functions[0].name).toBe("greet");
    expect(result.functions[0].lineRange[1]).toBeGreaterThan(result.functions[0].lineRange[0]);
  });

  it("rejects function-like patterns that lack an opening brace", () => {
    // Regression: pre-2.6.2 the regex matched `name() echo hi` (POSIX
    // one-liner) and `usage()` strings appearing in heredocs as if they
    // were function definitions.
    const content = [
      "name() echo hi",
      "say_usage() # comment, no brace",
      "real_func() {",
      "  echo real",
      "}",
    ].join("\n");
    const result = parser.analyzeFile("script.sh", content);
    expect(result.functions.map((f) => f.name)).toEqual(["real_func"]);
  });

  it("declares jenkinsfile so Groovy-flavored CI configs are routed here", () => {
    expect(parser.languages).toEqual(expect.arrayContaining(["shell", "jenkinsfile"]));
  });
});

describe("TOMLParser edge cases", () => {
  const parser = new TOMLParser();

  it("returns empty sections for empty string", () => {
    const result = parser.analyzeFile("empty.toml", "");
    expect(result.sections).toBeDefined();
    expect(result.sections).toHaveLength(0);
  });

  it("returns empty sections for garbage text", () => {
    const result = parser.analyzeFile("garbage.toml", "this is not toml at all\nrandom garbage 123");
    expect(result.sections).toBeDefined();
    expect(result.sections).toHaveLength(0);
  });
});

describe("DockerfileParser edge cases", () => {
  const parser = new DockerfileParser();

  it("assigns EXPOSE ports to the correct stage in multi-stage build", () => {
    const content = "FROM node:22 AS builder\nRUN npm install\n\nFROM node:22-slim AS runner\nCOPY --from=builder /app /app\nEXPOSE 3000 8080\nCMD [\"node\", \"server.js\"]";
    const result = parser.analyzeFile("Dockerfile", content);
    expect(result.services).toBeDefined();
    expect(result.services!).toHaveLength(2);
    // Ports should be on the runner stage (second stage), not the builder
    expect(result.services![0].ports).toHaveLength(0); // builder has no EXPOSE
    expect(result.services![1].ports).toContain(3000);
    expect(result.services![1].ports).toContain(8080);
  });

  it("includes lineRange for each stage", () => {
    const content = "FROM node:22 AS builder\nRUN npm install\n\nFROM node:22-slim AS runner\nCOPY . .\nCMD [\"node\", \"start\"]";
    const result = parser.analyzeFile("Dockerfile", content);
    expect(result.services).toBeDefined();
    expect(result.services!).toHaveLength(2);
    expect(result.services![0].lineRange).toBeDefined();
    expect(result.services![0].lineRange![0]).toBe(1);
    expect(result.services![1].lineRange).toBeDefined();
    expect(result.services![1].lineRange![0]).toBe(4);
  });
});

describe("EnvParser edge cases", () => {
  const parser = new EnvParser();

  it("does not handle export VAR=value syntax", () => {
    const content = "export DB_HOST=localhost\nAPI_KEY=secret";
    const result = parser.analyzeFile(".env", content);
    // The `export` prefix is not handled — only plain KEY=value is parsed
    const names = result.definitions!.map(d => d.name);
    expect(names).toContain("API_KEY");
    expect(names).not.toContain("DB_HOST");
  });
});

describe("registerAllParsers", () => {
  it.each(["openapi", "swagger"])("routes %s documents by file format", async name => {
    const registry = new PluginRegistry();
    await registerAllParsers(registry);
    expect(registry.getPluginForFile(`${name}.yaml`)?.name).toBe("yaml-config-parser");
    expect(registry.analyzeFile(`${name}.yaml`, "openapi: 3.1.0\npaths: {}\n")?.sections?.map(s => s.name)).toEqual(["openapi", "paths"]);
    expect(registry.getPluginForFile(`${name}.json`)?.name).toBe("json-config-parser");
    expect(registry.analyzeFile(`${name}.json`, '{"openapi":"3.1.0","paths":{}}')?.sections?.map(s => s.name)).toEqual(["openapi", "paths"]);
  });

  it("registers all 12 parsers with a PluginRegistry", async () => {
    const registry = new PluginRegistry();
    await registerAllParsers(registry);
    expect(registry.getPlugins()).toHaveLength(12);
    expect(registry.getSupportedLanguages()).toContain("markdown");
    expect(registry.getSupportedLanguages()).toContain("yaml");
    expect(registry.getSupportedLanguages()).toContain("json");
    expect(registry.getSupportedLanguages()).toContain("toml");
    expect(registry.getSupportedLanguages()).toContain("env");
    expect(registry.getSupportedLanguages()).toContain("dockerfile");
    expect(registry.getSupportedLanguages()).toContain("sql");
    expect(registry.getSupportedLanguages()).toContain("graphql");
    expect(registry.getSupportedLanguages()).toContain("protobuf");
    expect(registry.getSupportedLanguages()).toContain("terraform");
    expect(registry.getSupportedLanguages()).toContain("makefile");
    expect(registry.getSupportedLanguages()).toContain("shell");
  });
});

describe("brace matching ignores strings and comments", () => {
  it("terraform: a closing brace in a string does not end the block", () => {
    const content = `resource "aws_ssm_parameter" "example" {
  name  = "/app/config"
  value = "suffix-}-marker"
  type  = "String"
}`;
    const result = new TerraformParser().analyzeFile("main.tf", content);
    expect(result.resources![0]).toMatchObject({ name: "aws_ssm_parameter.example" });
    expect(result.resources![0].lineRange).toEqual([1, 5]);
  });

  it("terraform: a closing brace in a comment does not end the block", () => {
    const content = `variable "example" {
  # a brace in a comment: }
  type    = string
  default = "x"
}`;
    const result = new TerraformParser().analyzeFile("main.tf", content);
    const def = result.definitions!.find(d => d.name === "example");
    expect(def!.lineRange).toEqual([1, 5]);
  });

  it("protobuf: a closing brace in a comment keeps all fields", () => {
    const content = `message Outer {
  // a closing brace in a comment: }
  string note = 1;
  int32 after_comment = 2;
}`;
    const result = new ProtobufParser().analyzeFile("a.proto", content);
    const msg = result.definitions!.find(d => d.name === "Outer");
    expect(msg!.lineRange).toEqual([1, 5]);
    expect(msg!.fields).toEqual(["note", "after_comment"]);
  });

  it("protobuf: a closing brace in a field option keeps later fields", () => {
    const content = `message Outer {
  string tmpl = 1 [(validate.rules).string.pattern = "^[a-z]}$"];
  int32 after_literal = 2;
}`;
    const result = new ProtobufParser().analyzeFile("a.proto", content);
    const msg = result.definitions!.find(d => d.name === "Outer");
    expect(msg!.fields).toEqual(["tmpl", "after_literal"]);
  });

  it("graphql: a closing brace in a default value keeps all fields", () => {
    const content = `input Config {
  key: String = "a}b"
  count: Int
}`;
    const result = new GraphQLParser().analyzeFile("schema.graphql", content);
    const def = result.definitions!.find(d => d.name === "Config");
    expect(def!.lineRange).toEqual([1, 4]);
    expect(def!.fields).toEqual(["key", "count"]);
  });

  it("graphql: a nested brace does not truncate the line range", () => {
    const content = `type Wrapper {
  nested: Config @constraint(pattern: "{2,4}")
  tail: Int
}`;
    const result = new GraphQLParser().analyzeFile("schema.graphql", content);
    const def = result.definitions!.find(d => d.name === "Wrapper");
    expect(def!.lineRange).toEqual([1, 4]);
  });

  it("graphql: a scalar without a body stays on its own line", () => {
    const content = `scalar DateTime

type User {
  id: ID!
}`;
    const result = new GraphQLParser().analyzeFile("schema.graphql", content);
    const scalar = result.definitions!.find(d => d.name === "DateTime");
    expect(scalar!.lineRange).toEqual([1, 1]);
  });

  it("shell: a closing brace in a string does not end the function", () => {
    const content = `#!/usr/bin/env bash
render() {
  echo "closing brace: }"
  echo "still inside the function"
}`;
    const result = new ShellParser().analyzeFile("x.sh", content);
    const fn = result.functions!.find(f => f.name === "render");
    expect(fn!.lineRange).toEqual([2, 5]);
  });

  it("shell: a closing brace in a comment does not end the function", () => {
    const content = `setup() {
  # trailing brace in a comment: }
  echo hi
}`;
    const result = new ShellParser().analyzeFile("x.sh", content);
    const fn = result.functions!.find(f => f.name === "setup");
    expect(fn!.lineRange).toEqual([1, 4]);
  });

  it("shell: escaped quotes do not swallow the rest of the file", () => {
    const content = `first() {
  echo "an escaped quote \\" and a brace }"
}

second() {
  echo hi
}`;
    const result = new ShellParser().analyzeFile("x.sh", content);
    expect(result.functions!.find(f => f.name === "first")!.lineRange).toEqual([1, 3]);
    expect(result.functions!.find(f => f.name === "second")!.lineRange).toEqual([5, 7]);
  });

  it("shell: a backslash-continued string keeps later line numbers aligned", () => {
    const content = `first() {
  echo "continued \\
line with a brace }"
}

second() {
  echo hi
}`;
    const result = new ShellParser().analyzeFile("x.sh", content);
    expect(result.functions!.find(f => f.name === "first")!.lineRange).toEqual([1, 4]);
    expect(result.functions!.find(f => f.name === "second")!.lineRange).toEqual([6, 8]);
  });
});
