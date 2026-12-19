# Parser initialization

Register the built-in parsers before analyzing files:

```ts
import { PluginRegistry, registerAllParsers } from "@understand-anything/core";

const registry = new PluginRegistry();
await registerAllParsers(registry);
const result = registry.analyzeFile("main.tf", source);
```

`registerAllParsers` returns a promise. It loads the Bash, HCL and Protobuf WASM grammars before registering the parsers. Initialization failures reject that promise. Importing the core package does not initialize these grammars.

For direct use of `ShellParser`, `TerraformParser` or `ProtobufParser`, call `await initializeBlockGrammars()` once before the first `analyzeFile` or `extractReferences` call. Analysis remains synchronous after initialization. Each analysis releases its parser and syntax tree.

GraphQL uses the `graphql` package's SDL AST. Its syntax errors propagate to the analysis caller. Shell, Terraform and Protobuf use tree-sitter's recovered syntax trees and omit incomplete definitions. They support the syntax recognized by the pinned grammars; shell parsing uses the Bash grammar.
