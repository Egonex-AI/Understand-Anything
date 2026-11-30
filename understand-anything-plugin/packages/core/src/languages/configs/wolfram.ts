import type { LanguageConfig } from "../types.js";

export const wolframConfig = {
  id: "wolfram",
  displayName: "Wolfram Language",
  extensions: [".wl", ".m", ".wls"],
  concepts: ["expressions", "pattern matching", "symbolic evaluation", "contexts", "packages", "usage messages"],
  filePatterns: {
    entryPoints: ["*.wls", "Kernel/init.wl", "Kernel/init.m"],
    barrels: [],
    tests: ["Tests/**/*.wlt"],
    config: ["PacletInfo.wl", "PacletInfo.m"],
  },
} satisfies LanguageConfig;
