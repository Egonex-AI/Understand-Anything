import type { AnalyzerPlugin, CallGraphEntry, DefinitionInfo, StructuralAnalysis } from "../../types.js";

interface Token {
  text: string;
  start: number;
  end: number;
  line: number;
  endLine: number;
  startsLine: boolean;
  symbol: boolean;
  literal?: string;
  bareImport?: string;
  close?: number;
}

type Argument = { start: number; end: number };

const delimiters = new Map([["[", "]"], ["{", "}"], ["(", ")"], ["<|", "|>"]]);
const assignments = new Set(["=", ":="]);
const continuations = new Set([
  ...assignments, "+", "-", "*", "/", "^", ",", "::", "<<", "->", ":>", "/;", "<>", "&&", "||",
]);

const tokenPattern = [
  /^#![^\r\n]*/,
  /\(\*/,
  /"(?<literal>(?:\\[\s\S]|[^"\\])*)"/,
  // An unterminated string consumes the rest of the input as one token.
  /"(?:\\[\s\S]|[^"\\])*\\?$/,
  /<<[ \t]*(?<bareImport>[\p{L}\p{N}$`/\\.!_:\-*~?]+)/u,
  /(?<symbol>`?[\p{L}$][\p{L}\p{N}$]*(?:`[\p{L}$][\p{L}\p{N}$]*)*`?)/u,
  /\\(?:\r\n?|\n)|\s+/,
  /:=|::|===|=!=|=\.(?!\d)|==|!=|<=|>=|->|:>|\/;|<>|&&|\|\||<<|<\||\|>/,
  /./,
].map(pattern => pattern.source).join("|");

function countNewlines(text: string): number {
  return (text.match(/\r\n?|\n/g) ?? []).length;
}

function* tokenize(content: string): Generator<Token> {
  const pattern = new RegExp(tokenPattern, "uy");
  const commentDelimiter = /\(\*|\*\)/g;
  let line = 1;
  let startsLine = false;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(content)) !== null) {
    const [text] = match;
    if (text === "(*") {
      commentDelimiter.lastIndex = pattern.lastIndex;
      let depth = 1;
      let delimiter: RegExpExecArray | null;
      while (depth > 0 && (delimiter = commentDelimiter.exec(content)) !== null) {
        depth += delimiter[0] === "(*" ? 1 : -1;
      }
      const end = depth === 0 ? commentDelimiter.lastIndex : content.length;
      const newlines = countNewlines(content.slice(match.index, end));
      startsLine ||= newlines > 0;
      line += newlines;
      pattern.lastIndex = end;
      continue;
    }

    const endLine = line + countNewlines(text);
    if (/^\s|^#!/.test(text)) {
      startsLine ||= endLine > line;
    } else if (!/^\\[\r\n]/.test(text)) {
      yield {
        text,
        start: match.index,
        end: pattern.lastIndex,
        line,
        endLine,
        startsLine,
        symbol: match.groups?.symbol !== undefined,
        literal: match.groups?.literal?.replace(/\\(["\\])/g, "$1"),
        bareImport: match.groups?.bareImport,
      };
      startsLine = false;
    }
    line = endLine;
  }
}

function* statements(content: string): Generator<Token[]> {
  let tokens: Token[] = [];
  const stack: number[] = [];
  for (const token of tokenize(content)) {
    const previous = tokens[tokens.length - 1];
    const newline = previous && token.startsLine &&
      !continuations.has(previous.text) && !assignments.has(token.text);
    if (stack.length === 0 && (token.text === ";" || newline)) {
      if (tokens.length > 0) yield tokens;
      tokens = [];
      if (token.text === ";") continue;
    }

    const open = stack[stack.length - 1];
    if (delimiters.has(token.text)) {
      stack.push(tokens.length);
    } else if (open !== undefined && delimiters.get(tokens[open].text) === token.text) {
      tokens[open].close = tokens.length;
      stack.pop();
    }
    tokens.push(token);
  }
  if (tokens.length > 0) yield tokens;
}

function argumentsOf(tokens: Token[], open: number): Argument[] {
  const end = tokens[open]?.close;
  if (end === undefined || end === open + 1) return [];
  const args: Argument[] = [];
  let start = open + 1;
  for (let i = start; i < end; i++) {
    if (tokens[i].text === ",") {
      args.push({ start, end: i });
      start = i + 1;
    } else {
      i = tokens[i].close ?? i;
    }
  }
  args.push({ start, end });
  return args;
}

function singleToken(tokens: Token[], arg: Argument | undefined): Token | undefined {
  return arg && arg.end === arg.start + 1 ? tokens[arg.start] : undefined;
}

function addImport(analysis: StructuralAnalysis, source: string | undefined, lineNumber: number): void {
  if (source) analysis.imports.push({ source, specifiers: [], lineNumber });
}

function extractImports(tokens: Token[], analysis: StructuralAnalysis): void {
  for (let i = 0; i < tokens.length; i++) {
    const { text, line, bareImport } = tokens[i];
    if (bareImport !== undefined || text === "<<") {
      addImport(analysis, bareImport ?? tokens[i + 1]?.literal, line);
    } else if (tokens[i + 1]?.text === "[") {
      if (text === "Needs" || text === "Get") {
        const [first, second] = argumentsOf(tokens, i + 1);
        // Needs may supply a specific file in place of context lookup.
        const target = text === "Needs" && second ? second : first;
        if (singleToken(tokens, first)?.literal !== undefined) {
          addImport(analysis, singleToken(tokens, target)?.literal, line);
        }
      } else if (text === "BeginPackage") {
        const [, dependencies] = argumentsOf(tokens, i + 1);
        if (!dependencies) continue;
        const { start, end } = dependencies;
        if (tokens[start]?.text === "{" && tokens[start].close === end - 1) {
          for (const dependency of argumentsOf(tokens, start)) {
            const token = singleToken(tokens, dependency);
            if (token) addImport(analysis, token.literal, token.line);
          }
        } else {
          addImport(analysis, singleToken(tokens, dependencies)?.literal, line);
        }
      }
    }
  }
}

function extractContext(
  tokens: Token[],
  definitions: DefinitionInfo[],
  contexts: DefinitionInfo[],
  lineRange: [number, number],
): void {
  const [head, open] = tokens;
  if (open?.text !== "[" || open.close !== tokens.length - 1) return;
  const parent = contexts[contexts.length - 1];
  if (head.text === "BeginPackage" || head.text === "Begin") {
    const [first] = argumentsOf(tokens, 1);
    const name = singleToken(tokens, first)?.literal;
    if (!name?.endsWith("`")) return;
    const definition = {
      name: parent && name.startsWith("`") ? parent.name + name.slice(1) : name,
      kind: head.text === "BeginPackage" ? "package" : "context",
      lineRange,
      fields: [],
    };
    definitions.push(definition);
    contexts.push(definition);
  } else if (open.close === 2 && (
    (head.text === "EndPackage" && parent?.kind === "package") ||
    (head.text === "End" && parent?.kind === "context")
  )) {
    parent.lineRange[1] = lineRange[1];
    contexts.pop();
  }
}

function isPrivateSymbol(name: string, currentContext: string): boolean {
  const qualifier = name.slice(0, name.lastIndexOf("`") + 1);
  const context = qualifier.startsWith("`") ? currentContext + qualifier.slice(1) : qualifier || currentContext;
  return context.split("`").includes("Private");
}

/** Extract common Wolfram source forms without evaluating the file. */
export class WolframParser implements AnalyzerPlugin {
  name = "wolfram-parser";
  languages = ["wolfram"];

  analyzeFile(filePath: string, content: string): StructuralAnalysis {
    return this.analyzeFileFull(filePath, content).structure;
  }

  extractCallGraph(filePath: string, content: string): CallGraphEntry[] {
    return this.analyzeFileFull(filePath, content).callGraph;
  }

  analyzeFileFull(_filePath: string, content: string): { structure: StructuralAnalysis; callGraph: CallGraphEntry[] } {
    const definitions: DefinitionInfo[] = [];
    const structure: StructuralAnalysis = { functions: [], classes: [], imports: [], exports: [], definitions };
    const contexts: DefinitionInfo[] = [];
    const callGraph: CallGraphEntry[] = [];

    for (const tokens of statements(content)) {
      const [head, next, third, fourth] = tokens;
      const last = tokens[tokens.length - 1];
      const lineRange: [number, number] = [head.line, last.endLine];
      extractImports(tokens, structure);
      extractContext(tokens, definitions, contexts, lineRange);

      if (!head.symbol) continue;
      if (next?.text === "::" && third?.text === "usage" && fourth?.text === "=" && tokens[4]?.literal !== undefined) {
        const context = contexts[contexts.length - 1]?.name ?? "";
        if (!isPrivateSymbol(head.text, context)) {
          structure.exports.push({ name: head.text, lineNumber: head.line });
        }
      } else if (next && assignments.has(next.text) && tokens.length > 2) {
        definitions.push({ name: head.text, kind: "variable", lineRange, fields: [] });
      } else if (next?.text === "[" && next.close !== undefined && third?.text !== "[") {
        let assignment = next.close + 1;
        if (tokens[assignment]?.text === "/;") {
          // Skip the guard, including any assignments nested inside it.
          const guardStart = assignment + 1;
          assignment = (tokens[guardStart]?.close ?? guardStart) + 1;
          while (assignment < tokens.length && !assignments.has(tokens[assignment].text)) {
            assignment = (tokens[assignment].close ?? assignment) + 1;
          }
        }
        const bodyStart = assignment + 1;
        if (bodyStart >= tokens.length || !assignments.has(tokens[assignment].text)) continue;
        const args = argumentsOf(tokens, 1);
        const target = singleToken(tokens, args[0]);
        if (head.text === "Options" && args.length === 1 && target?.symbol) {
          definitions.push({ name: target.text, kind: "options", lineRange, fields: [] });
          continue;
        }
        const params = args.filter(({ start, end }) => start < end)
          .map(({ start, end }) => content.slice(tokens[start].start, tokens[end - 1].end));
        structure.functions.push({ name: head.text, lineRange, params });
        for (let i = bodyStart; i + 1 < tokens.length; i++) {
          const callee = tokens[i];
          if (callee.symbol && tokens[i + 1].text === "[" && tokens[i + 2]?.text !== "[") {
            callGraph.push({ caller: head.text, callee: callee.text, lineNumber: callee.line });
          }
        }
      }
    }

    return { structure, callGraph };
  }
}
