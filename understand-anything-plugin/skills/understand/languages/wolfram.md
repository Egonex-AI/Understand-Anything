# Wolfram Language Prompt Snippet

## Package Structure

- ``BeginPackage["Pkg`"]`` and `EndPackage[]` delimit a package. ``Begin["`Private`"]`` and `End[]` typically enclose its implementation.
- `Foo::usage = "..."` declares a public symbol. Its definition can appear later in the private block. Use the usage text to describe the public API.
- `f[x_] := expr` defines a delayed rule for calls matching a pattern. `name = expr` assigns a symbol value. `Options[f] = {...}` supplies default options for `f`.

## Graph Relationships

- Use the resolved import map for package loads and source-file dependencies. ``Needs["Pkg`"]``, `Get["path.wl"]`, `<< path.wl`, and the optional dependency list in `BeginPackage` can all load another package.
- The structural result reports package and context extents and symbol and options assignments in `definitions`. Use them to describe the source file and its public and private sections.
- Use `functions` for callable definitions and `callGraph` for direct calls to known project functions. Multiple pattern rules can define the same function. Describe them together when they form one API.
