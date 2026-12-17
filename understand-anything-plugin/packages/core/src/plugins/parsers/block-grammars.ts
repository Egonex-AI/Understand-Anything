import { createRequire } from "node:module";
import type { Language, Node, Parser as ParserInstance, Tree } from "web-tree-sitter";

const require = createRequire(import.meta.url);

export const BLOCK_GRAMMARS = {
  shell: "tree-sitter-bash/tree-sitter-bash.wasm",
  terraform: "@tree-sitter-grammars/tree-sitter-hcl/tree-sitter-hcl.wasm",
  protobuf: "tree-sitter-wasm/proto/tree-sitter-proto.wasm",
} as const;

const languages = new Map<keyof typeof BLOCK_GRAMMARS, Language>();
let Parser: typeof ParserInstance;
let initialization: Promise<void> | undefined;

export function initializeBlockGrammars(): Promise<void> {
  initialization ??= (async () => {
    const module = await import("web-tree-sitter");
    Parser = module.Parser;
    await Parser.init();
    for (const [name, specifier] of Object.entries(BLOCK_GRAMMARS)) {
      languages.set(name as keyof typeof BLOCK_GRAMMARS, await module.Language.load(require.resolve(specifier)));
    }
  })();
  return initialization;
}

/** 每次分析独立持有解析器和语法树，调用者负责释放语法树。 */
export function parseBlocks(language: keyof typeof BLOCK_GRAMMARS, content: string): Tree {
  if (!languages.has(language)) throw new Error(`Initialize block grammars before parsing ${language}`);
  const parser = new Parser();
  parser.setLanguage(languages.get(language)!);
  try {
    const tree = parser.parse(content);
    if (!tree) throw new Error(`Unable to parse ${language} source`);
    return tree;
  } finally {
    parser.delete();
  }
}

export function blockLineRange(node: Node): [number, number] {
  return [node.startPosition.row + 1, node.endPosition.row + 1];
}
