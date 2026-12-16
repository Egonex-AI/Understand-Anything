import { createHash } from "node:crypto";
import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import type { StructuralAnalysis } from "./types.js";
import type { PluginRegistry } from "./plugins/registry.js";

// ---- Fingerprint types ----

export interface FunctionFingerprint {
  name: string;
  owner?: string | null;
  params: string[];
  returnType?: string;
  exported: boolean;
  lineCount: number;
}

export interface ClassFingerprint {
  name: string;
  methods: string[];
  properties: string[];
  exported: boolean;
  lineCount: number;
}

export interface ImportFingerprint {
  source: string;
  specifiers: string[];
}

export interface FileFingerprint {
  filePath: string;
  contentHash: string;
  functions: FunctionFingerprint[];
  classes: ClassFingerprint[];
  imports: ImportFingerprint[];
  exports: string[];
  totalLines: number;
  hasStructuralAnalysis: boolean;
}

export const FINGERPRINT_ANALYSIS_POLICY = "raw-bytes-v2";

export interface FingerprintStore {
  version: "1.0.0";
  analysisPolicy?: typeof FINGERPRINT_ANALYSIS_POLICY;
  gitCommitHash: string;
  generatedAt: string;
  files: Record<string, FileFingerprint>;
}

export interface FingerprintBuildOptions {
  /**
   * Languages whose StructuralAnalysis fields are fully represented by
   * FileFingerprint. Other languages receive content-only fingerprints so a
   * content change is classified as structural when signatures are unavailable.
   */
  structuralFingerprintLanguages?: ReadonlySet<string>;
}

export type ChangeLevel = "NONE" | "CONTENT" | "STRUCTURAL";

export interface FileChangeResult {
  filePath: string;
  changeLevel: ChangeLevel;
  details: string[];
}

export interface ChangeAnalysis {
  fileChanges: FileChangeResult[];
  newFiles: string[];
  deletedFiles: string[];
  structurallyChangedFiles: string[];
  contentChangedFiles: string[];
  unchangedFiles: string[];
}

// ---- Core functions ----

/**
 * Compute SHA-256 content hash for a file's content.
 */
export function contentHash(content: string | Uint8Array): string {
  return createHash("sha256").update(content).digest("hex");
}

/**
 * Extract a structural fingerprint from a file using its tree-sitter analysis.
 * Signatures describe structural changes; the content hash also tracks changes
 * to implementation, comments, and other inputs to semantic graph analysis.
 */
export function extractFileFingerprint(
  filePath: string,
  content: string | Buffer,
  analysis: StructuralAnalysis,
): FileFingerprint {
  const hash = contentHash(content);
  const exportedNames = new Set(analysis.exports.map((e) => e.name));

  const functions: FunctionFingerprint[] = analysis.functions.map((fn) => ({
    name: fn.name,
    ...(fn.owner !== undefined ? { owner: fn.owner } : {}),
    params: [...fn.params],
    returnType: fn.returnType,
    exported: exportedNames.has(fn.name),
    lineCount: fn.lineRange[1] - fn.lineRange[0] + 1,
  }));

  const classes: ClassFingerprint[] = analysis.classes.map((cls) => ({
    name: cls.name,
    methods: [...cls.methods],
    properties: [...cls.properties],
    exported: exportedNames.has(cls.name),
    lineCount: cls.lineRange[1] - cls.lineRange[0] + 1,
  }));

  const imports: ImportFingerprint[] = analysis.imports.map((imp) => ({
    source: imp.source,
    specifiers: [...imp.specifiers],
  }));

  const exports = analysis.exports.map((e) => e.name);

  const totalLines = content.toString().split("\n").length;

  return {
    filePath,
    contentHash: hash,
    functions,
    classes,
    imports,
    exports,
    totalLines,
    hasStructuralAnalysis: true,
  };
}

/**
 * Compare two file fingerprints and determine the change level.
 *
 * - NONE: content hash identical (file unchanged)
 * - CONTENT: content differs but structural signatures match; reanalysis required
 * - STRUCTURAL: signature-level changes detected
 */
export function compareFingerprints(
  oldFp: FileFingerprint,
  newFp: FileFingerprint,
): FileChangeResult {
  const details: string[] = [];

  // Fast path: identical content
  if (oldFp.contentHash === newFp.contentHash) {
    return { filePath: newFp.filePath, changeLevel: "NONE", details: [] };
  }

  // Conservative path: if either fingerprint lacks structural analysis,
  // we cannot verify structure didn't change — classify as STRUCTURAL.
  if (!oldFp.hasStructuralAnalysis || !newFp.hasStructuralAnalysis) {
    return {
      filePath: newFp.filePath,
      changeLevel: "STRUCTURAL",
      details: ["no structural analysis available — conservative classification"],
    };
  }

  // A null receiver is incomplete evidence, not a stable identity. Any content
  // change must reach the source validator even if other signatures match.
  if ([...oldFp.functions, ...newFp.functions].some(fn => fn.owner === null)) {
    return {
      filePath: newFp.filePath,
      changeLevel: "STRUCTURAL",
      details: ["unresolved function ownership — conservative classification"],
    };
  }

  // Compare function signatures
  // Receiver changes matter even when the type is declared in another file.
  // Also conservatively reanalyze changed files with older ownerless evidence.
  const ownership = (functions: FunctionFingerprint[]) => functions
    .map(fn => JSON.stringify([fn.name, fn.owner])).sort();
  if (JSON.stringify(ownership(oldFp.functions)) !== JSON.stringify(ownership(newFp.functions))) {
    details.push("function ownership changed");
  }
  // Functions are identified by (owner, name), not name alone: Go/Rust/C++
  // methods on different receivers routinely share a name (`A::new` and
  // `B::new`), and matching by name paired each one with the wrong
  // counterpart. Same-key overloads are paired in declaration order.
  const oldFuncs = groupFunctions(oldFp.functions);
  const newFuncs = groupFunctions(newFp.functions);

  for (const [key, fns] of newFuncs) {
    if (!oldFuncs.has(key)) {
      details.push(`new function: ${functionLabel(fns[0])}`);
    }
  }
  for (const [key, fns] of oldFuncs) {
    if (!newFuncs.has(key)) {
      details.push(`removed function: ${functionLabel(fns[0])}`);
    }
  }

  // Compare shared functions for signature changes
  for (const [key, newGroup] of newFuncs) {
    const oldGroup = oldFuncs.get(key);
    if (!oldGroup) continue;

    const pairs = Math.min(oldGroup.length, newGroup.length);
    for (let i = 0; i < pairs; i++) {
      const oldFn = oldGroup[i];
      const newFn = newGroup[i];
      const label = functionLabel(newFn);

      if (JSON.stringify(oldFn.params) !== JSON.stringify(newFn.params)) {
        details.push(`params changed: ${label}`);
      }
      if (oldFn.returnType !== newFn.returnType) {
        details.push(`return type changed: ${label}`);
      }
      if (oldFn.exported !== newFn.exported) {
        details.push(`export status changed: ${label}`);
      }
      // Flag large line count changes (>50% growth or shrink)
      if (oldFn.lineCount > 0) {
        const ratio = newFn.lineCount / oldFn.lineCount;
        if (ratio > 1.5 || ratio < 0.5) {
          details.push(`significant size change: ${label} (${oldFn.lineCount} → ${newFn.lineCount} lines)`);
        }
      }
    }
  }

  // Compare class signatures
  const oldClassNames = new Set(oldFp.classes.map((c) => c.name));
  const newClassNames = new Set(newFp.classes.map((c) => c.name));

  for (const name of newClassNames) {
    if (!oldClassNames.has(name)) {
      details.push(`new class: ${name}`);
    }
  }
  for (const name of oldClassNames) {
    if (!newClassNames.has(name)) {
      details.push(`removed class: ${name}`);
    }
  }

  for (const newCls of newFp.classes) {
    const oldCls = oldFp.classes.find((c) => c.name === newCls.name);
    if (!oldCls) continue;

    if (JSON.stringify([...oldCls.methods].sort()) !== JSON.stringify([...newCls.methods].sort())) {
      details.push(`methods changed: ${newCls.name}`);
    }
    if (JSON.stringify([...oldCls.properties].sort()) !== JSON.stringify([...newCls.properties].sort())) {
      details.push(`properties changed: ${newCls.name}`);
    }
    if (oldCls.exported !== newCls.exported) {
      details.push(`export status changed: ${newCls.name}`);
    }
  }

  // Compare imports
  const oldImports = oldFp.imports.map((i) => `${i.source}:${[...i.specifiers].sort().join(",")}`).sort();
  const newImports = newFp.imports.map((i) => `${i.source}:${[...i.specifiers].sort().join(",")}`).sort();

  if (JSON.stringify(oldImports) !== JSON.stringify(newImports)) {
    details.push("imports changed");
  }

  // Compare exports
  const oldExports = [...oldFp.exports].sort();
  const newExports = [...newFp.exports].sort();

  if (JSON.stringify(oldExports) !== JSON.stringify(newExports)) {
    details.push("exports changed");
  }

  if (details.length > 0) {
    return { filePath: newFp.filePath, changeLevel: "STRUCTURAL", details };
  }

  // Content changed but structure is identical
  return {
    filePath: newFp.filePath,
    changeLevel: "CONTENT",
    details: ["content changed; semantic analysis required"],
  };
}

/** Group functions by (owner, name), preserving declaration order. */
function groupFunctions(
  functions: FunctionFingerprint[],
): Map<string, FunctionFingerprint[]> {
  const groups = new Map<string, FunctionFingerprint[]>();
  for (const fn of functions) {
    const key = JSON.stringify([fn.owner ?? null, fn.name]);
    const group = groups.get(key);
    if (group) group.push(fn);
    else groups.set(key, [fn]);
  }
  return groups;
}

function functionLabel(fn: FunctionFingerprint): string {
  return fn.owner ? `${fn.owner}.${fn.name}` : fn.name;
}

/**
 * Build a fingerprint store for a set of files.
 * Files without tree-sitter support get content-hash-only fingerprints
 * (conservative: any change is treated as STRUCTURAL).
 */
export function buildFingerprintStore(
  projectDir: string,
  filePaths: string[],
  registry: PluginRegistry,
  gitCommitHash: string,
  options: FingerprintBuildOptions = {},
): FingerprintStore {
  const files: Record<string, FileFingerprint> = {};

  for (const filePath of filePaths) {
    const absolutePath = join(projectDir, filePath);
    if (!existsSync(absolutePath)) continue;

    const bytes = readFileSync(absolutePath);
    const content = bytes.toString();
    let fingerprintCoversAnalysis = true;
    if (options.structuralFingerprintLanguages !== undefined) {
      const language = registry.getLanguageForFile(filePath, content);
      fingerprintCoversAnalysis =
        language !== null && options.structuralFingerprintLanguages.has(language);
    }
    const analysis = fingerprintCoversAnalysis ? registry.analyzeFile(filePath, content) : null;

    if (analysis && fingerprintCoversAnalysis) {
      files[filePath] = extractFileFingerprint(filePath, bytes, analysis);
    } else {
      // No tree-sitter support: content hash only (conservative)
      files[filePath] = {
        filePath,
        contentHash: contentHash(bytes),
        functions: [],
        classes: [],
        imports: [],
        exports: [],
        totalLines: content.split("\n").length,
        hasStructuralAnalysis: false,
      };
    }
  }

  return {
    version: "1.0.0",
    analysisPolicy: FINGERPRINT_ANALYSIS_POLICY,
    gitCommitHash,
    generatedAt: new Date().toISOString(),
    files,
  };
}

/**
 * Analyze changes between the current state of files and stored fingerprints.
 * Returns a detailed breakdown of what changed and at what level.
 */
export function analyzeChanges(
  projectDir: string,
  changedFiles: string[],
  existingStore: FingerprintStore,
  registry: PluginRegistry,
): ChangeAnalysis {
  const fileChanges: FileChangeResult[] = [];
  const newFiles: string[] = [];
  const deletedFiles: string[] = [];
  const structurallyChangedFiles: string[] = [];
  const contentChangedFiles: string[] = [];
  const unchangedFiles: string[] = [];

  for (const filePath of changedFiles) {
    const absolutePath = join(projectDir, filePath);
    const existedBefore = filePath in existingStore.files;
    const existsNow = existsSync(absolutePath);

    // File was deleted
    if (!existsNow) {
      if (existedBefore) {
        deletedFiles.push(filePath);
        fileChanges.push({
          filePath,
          changeLevel: "STRUCTURAL",
          details: ["file deleted"],
        });
      }
      continue;
    }

    // File is new
    if (!existedBefore) {
      newFiles.push(filePath);
      fileChanges.push({
        filePath,
        changeLevel: "STRUCTURAL",
        details: ["new file"],
      });
      continue;
    }

    // File exists in both — compare fingerprints
    const bytes = readFileSync(absolutePath);
    const content = bytes.toString();
    const analysis = registry.analyzeFile(filePath, content);
    const oldFp = existingStore.files[filePath];

    let newFp: FileFingerprint;
    if (analysis) {
      newFp = extractFileFingerprint(filePath, bytes, analysis);
    } else {
      // No tree-sitter support: content hash only
      newFp = {
        filePath,
        contentHash: contentHash(bytes),
        functions: [],
        classes: [],
        imports: [],
        exports: [],
        totalLines: content.split("\n").length,
        hasStructuralAnalysis: false,
      };
    }

    const result = compareFingerprints(oldFp, newFp);
    fileChanges.push(result);

    switch (result.changeLevel) {
      case "NONE":
        unchangedFiles.push(filePath);
        break;
      case "CONTENT":
        contentChangedFiles.push(filePath);
        break;
      case "STRUCTURAL":
        structurallyChangedFiles.push(filePath);
        break;
    }
  }

  return {
    fileChanges,
    newFiles,
    deletedFiles,
    structurallyChangedFiles,
    contentChangedFiles,
    unchangedFiles,
  };
}
