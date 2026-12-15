import { getNodeValue, parseTree, printParseErrorCode, type Node, type ParseError } from "jsonc-parser";

export interface JsoncDocument {
  root: Node;
  value: unknown;
  lineAt: (offset: number) => number;
}

export function parseJsoncDocument(content: string, filename = "JSONC document"): JsoncDocument {
  const errors: ParseError[] = [];
  const text = content.startsWith("\uFEFF") ? ` ${content.slice(1)}` : content;
  const root = parseTree(text, errors, { allowTrailingComma: true, disallowComments: false });
  if (errors.length > 0) {
    const error = errors[0];
    throw new SyntaxError(`${filename}: ${printParseErrorCode(error.error)} at offset ${error.offset}`);
  }
  if (!root) throw new SyntaxError(`${filename}: expected a JSON value`);

  const lineStarts = [0];
  for (const match of content.matchAll(/\r\n|\r|\n/g)) lineStarts.push(match.index + match[0].length);
  const lineAt = (offset: number) => {
    let low = 0;
    let high = lineStarts.length;
    while (low < high) {
      const middle = (low + high) >>> 1;
      if (lineStarts[middle] <= offset) low = middle + 1;
      else high = middle;
    }
    return low;
  };
  return { root, value: getNodeValue(root), lineAt };
}

export function parseJsoncObject(content: string, filename?: string): Record<string, unknown> {
  const document = parseJsoncDocument(content, filename);
  if (document.root.type !== "object") throw new SyntaxError(`${filename ?? "JSONC document"}: expected an object`);
  return document.value as Record<string, unknown>;
}
