import type { LanguageConfig } from "../types.js";

export const vueConfig = {
  id: "vue",
  displayName: "Vue",
  extensions: [".vue"],
  treeSitter: {
    wasmPackage: "tree-sitter-typescript",
    wasmFile: "tree-sitter-typescript.wasm",
  },
  concepts: ["components", "composition API", "script setup"],
  filePatterns: {
    entryPoints: ["src/App.vue"],
    barrels: [],
    tests: ["*.test.vue", "*.spec.vue"],
    config: [],
  },
} satisfies LanguageConfig;
