// Node types (27 total: 5 code + 8 non-code + 3 domain + 5 knowledge + 6 design)
export type NodeType =
  | "file" | "function" | "class" | "module" | "concept"
  | "config" | "document" | "service" | "table" | "endpoint"
  | "pipeline" | "schema" | "resource"
  | "domain" | "flow" | "step"
  | "article" | "entity" | "topic" | "claim" | "source"
  | "page" | "screen" | "component" | "componentSet" | "instance" | "token";

// Edge types (38 total in 9 categories: Structural, Behavioral, Data flow, Dependencies, Semantic, Infrastructure/Schema, Domain, Knowledge, Design)
export type EdgeType =
  | "imports" | "exports" | "contains" | "inherits" | "implements"  // Structural
  | "calls" | "subscribes" | "publishes" | "middleware"              // Behavioral
  | "reads_from" | "writes_to" | "transforms" | "validates"         // Data flow
  | "depends_on" | "tested_by" | "configures"                       // Dependencies
  | "related" | "similar_to"                                         // Semantic
  | "deploys" | "serves" | "provisions" | "triggers"                // Infrastructure
  | "migrates" | "documents" | "routes" | "defines_schema"          // Schema/Data
  | "contains_flow" | "flow_step" | "cross_domain"                  // Domain
  | "cites" | "contradicts" | "builds_on" | "exemplifies" | "categorized_under" | "authored_by" // Knowledge
  | "instance_of" | "variant_of" | "uses_token"; // Design

// Optional knowledge metadata for article/entity/topic/claim/source nodes
export interface KnowledgeMeta {
  wikilinks?: string[];
  backlinks?: string[];
  category?: string;
  content?: string;
}

// Optional domain metadata for domain/flow/step nodes
export interface DomainMeta {
  entities?: string[];
  businessRules?: string[];
  crossDomainInteractions?: string[];
  entryPoint?: string;
  entryType?: "http" | "cli" | "event" | "cron" | "manual";
}

// Optional Figma metadata for page/screen/component/componentSet/instance/token nodes
export interface FigmaMeta {
  fileKey?: string;
  nodeId?: string;            // Figma node id, e.g. "1:23"
  figmaType?: string;         // FRAME | COMPONENT | COMPONENT_SET | INSTANCE | TEXT ...
  thumbnailUrl?: string;      // lazily filled from GET /v1/images
  dimensions?: { width: number; height: number };
  tokenKind?: "color" | "type" | "spacing" | "effect" | "grid";
  tokenValue?: string;        // e.g. "#0A84FF", "16px"
  prototypeTargets?: string[]; // roadmap B — recorded now, edges later
  componentKey?: string;       // roadmap C — recorded now
}

// GraphNode with 27 types: 5 code + 8 non-code + 3 domain + 5 knowledge + 6 design
export interface GraphNode {
  id: string;
  type: NodeType;
  name: string;
  filePath?: string;
  lineRange?: [number, number];
  summary: string;
  tags: string[];
  complexity: "simple" | "moderate" | "complex";
  languageNotes?: string;
  domainMeta?: DomainMeta;
  knowledgeMeta?: KnowledgeMeta;
  figmaMeta?: FigmaMeta;
}

// GraphEdge with rich relationship modeling
export interface GraphEdge {
  source: string;
  target: string;
  type: EdgeType;
  direction: "forward" | "backward" | "bidirectional";
  description?: string;
  weight: number; // 0-1
}

// A human-readable name for a group of nodes inside a layer. The dashboard
// matches it to the container it derives (by member overlap, not by id), so
// the name survives small changes in the derived grouping.
export interface ContainerLabel {
  name: string;
  nodeIds: string[];
}

// Layer (logical grouping)
export interface Layer {
  id: string;
  name: string;
  description: string;
  nodeIds: string[];
  containerLabels?: ContainerLabel[];
}

// TourStep (for learn mode)
export interface TourStep {
  order: number;
  title: string;
  description: string;
  nodeIds: string[];
  languageLesson?: string;
}

// One explained segment of a source file. When the file is a tour stop,
// `tourOrder` links the section back to the TourStep with that order.
export interface CodeLessonSection {
  title: string;
  lineRange: [number, number];
  explanation: string;
  tourOrder?: number;
}

// Per-file learning explanation served from the project data directory
// (`.ua/code-lessons.json`) alongside the knowledge graph.
export interface CodeLessonFile {
  overview: string;
  sections: CodeLessonSection[];
}

// Root document of code-lessons.json, keyed by graph-relative file path.
export interface CodeLessons {
  version: number;
  generatedAt: string;
  files: Record<string, CodeLessonFile>;
}

// ProjectMeta
export interface ProjectMeta {
  name: string;
  languages: string[];
  frameworks: string[];
  description: string;
  analyzedAt: string;
  gitCommitHash: string;
}

// Root KnowledgeGraph
export interface AnalysisFailure {
  stage: "file-analysis" | "structure" | "call-graph" | "architecture" | "tour" | "review";
  filePath?: string;
  message: string;
}

export interface AnalysisReport {
  version: 1;
  runId: string;
  status: "complete" | "partial";
  expectedFiles: string[];
  completedFiles: string[];
  failures: AnalysisFailure[];
  recovery?: Array<{
    filePath: string;
    sourceCommit: string;
    dependentFiles?: string[];
    nodes: Array<Pick<GraphNode, "id" | "type" | "name" | "filePath" | "lineRange">>;
    edges: Array<Pick<GraphEdge, "source" | "target" | "type">>;
  }>;
}

export interface KnowledgeGraph {
  version: string;
  kind?: "codebase" | "knowledge" | "design";
  project: ProjectMeta;
  nodes: GraphNode[];
  edges: GraphEdge[];
  layers: Layer[];
  tour: TourStep[];
  analysis?: AnalysisReport;
}

// Theme configuration (for dashboard customization)
export interface ThemeConfig {
  presetId: string;
  accentId: string;
}

// AnalysisMeta (for persistence)
export interface AnalysisMeta {
  lastAnalyzedAt: string;
  gitCommitHash: string;
  version: string;
  analyzedFiles: number;
  theme?: ThemeConfig;
}

// Project config (for auto-update opt-in and language preference)
export interface ProjectConfig {
  autoUpdate: boolean;
  outputLanguage?: string;
}

// Non-code structural sub-interfaces
export interface SectionInfo {
  name: string;
  level: number;
  lineRange: [number, number];
}

export interface DefinitionInfo {
  name: string;
  /** Parser-reported definition kind. Known values: "table", "view", "index", "procedure", "function", "trigger", "message", "enum", "type", "input", "interface", "union", "scalar", "variable", "output", "resource", "data", "section", "target", "stage" */
  kind: string;
  lineRange: [number, number];
  fields: string[];
}

export interface ServiceInfo {
  name: string;
  image?: string;
  ports: number[];
  lineRange?: [number, number];
}

export interface EndpointInfo {
  method?: string;
  path: string;
  lineRange: [number, number];
}

export interface StepInfo {
  name: string;
  lineRange: [number, number];
}

export interface ResourceInfo {
  name: string;
  kind: string;
  lineRange: [number, number];
}

export interface ReferenceResolution {
  source: string;
  target: string;
  referenceType: string; // "file", "image", "schema", "service"
  line?: number;
}

export interface TypedParameter {
  name: string;
  type: string;
}

export interface TypedField {
  name: string;
  type: string;
  isStatic?: boolean;
}

// Plugin interfaces
export interface StructuralAnalysis {
  functions: Array<{
    name: string;
    lineRange: [number, number];
    params: string[];
    returnType?: string;
    /** Declaring type/scope; empty means free function, null means unresolved.
     * Omitted by extractors that only represent methods in classes[].methods. */
    owner?: string | null;
    typedParams?: TypedParameter[];
    localNames?: string[];
    isStatic?: boolean;
    kind?: "method" | "constructor";
  }>;
  classes: Array<{
    name: string;
    lineRange: [number, number];
    methods: string[];
    properties: string[];
    kind?: "class" | "interface" | "struct" | "record" | "enum" | "delegate";
    isPartial?: boolean;
    typeParameters?: string[];
    namespace?: string;
    fullName?: string;
    baseTypes?: string[];
    primaryConstructorParams?: TypedParameter[];
    fields?: TypedField[];
  }>;
  imports: Array<{
    source: string;
    specifiers: string[];
    lineNumber: number;
    kind?: "namespace" | "alias" | "static";
    isRequire?: boolean;
    isDynamic?: boolean;
    isInclude?: boolean;
    alias?: string;
    isGlobal?: boolean;
    namespace?: string;
    scopeRange?: [number, number];
  }>;
  exports: Array<{ name: string; lineNumber: number; isDefault?: boolean }>;
  typeReferences?: Array<{ name: string; text?: string; namespace: string; scope: string; lineNumber: number; arity?: number; isAttribute?: boolean; isStaticReceiver?: boolean }>;
  // Non-code structural data (all optional for backward compat)
  sections?: SectionInfo[];
  definitions?: DefinitionInfo[];
  services?: ServiceInfo[];
  endpoints?: EndpointInfo[];
  steps?: StepInfo[];
  resources?: ResourceInfo[];
}

export interface ImportResolution {
  source: string;
  resolvedPath: string;
  specifiers: string[];
}

export interface CallGraphEntry {
  caller: string;
  callee: string;
  lineNumber: number;
}

export interface AnalyzerPlugin {
  name: string;
  supportsFile?: (filePath: string) => boolean;
  languages: string[];
  analyzeFile(filePath: string, content: string): StructuralAnalysis;
  resolveImports?(filePath: string, content: string): ImportResolution[];
  extractCallGraph?(filePath: string, content: string): CallGraphEntry[];
  extractReferences?(filePath: string, content: string): ReferenceResolution[];
  /**
   * Optional single-parse fast path returning both structure and call graph.
   * Plugins that parse source (e.g. tree-sitter) can implement this to avoid
   * parsing the same file twice when a caller needs both. Output must equal
   * `analyzeFile` + `extractCallGraph` called separately.
   */
  analyzeFileFull?(
    filePath: string,
    content: string,
  ): { structure: StructuralAnalysis; callGraph: CallGraphEntry[] };
}
