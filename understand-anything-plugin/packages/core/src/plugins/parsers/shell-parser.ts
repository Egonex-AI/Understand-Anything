import type { AnalyzerPlugin, StructuralAnalysis, ReferenceResolution } from "../../types.js";
import { blockLineRange, parseBlocks } from "./block-grammars.js";

export class ShellParser implements AnalyzerPlugin {
  name = "shell-parser";
  languages = ["shell", "jenkinsfile"];

  analyzeFile(_filePath: string, content: string): StructuralAnalysis {
    const functions: StructuralAnalysis["functions"] = [];
    const tree = parseBlocks("shell", content);
    try {
      for (const node of tree.rootNode.descendantsOfType("function_definition")) {
        const name = node.childForFieldName("name");
        const body = node.childForFieldName("body");
        if (!name || body?.type !== "compound_statement" || node.hasError) continue;
        functions.push({ name: name.text, lineRange: blockLineRange(node), params: [] });
      }
    } finally {
      tree.delete();
    }
    return { functions, classes: [], imports: [], exports: [] };
  }

  extractReferences(filePath: string, content: string): ReferenceResolution[] {
    const refs: ReferenceResolution[] = [];
    const tree = parseBlocks("shell", content);
    try {
      for (const command of tree.rootNode.descendantsOfType("command")) {
        if (!["source", "."].includes(command.childForFieldName("name")?.text ?? "")) continue;
        const argument = command.childForFieldName("argument");
        if (!argument || !["word", "string", "raw_string"].includes(argument.type) || argument.hasError) continue;
        if (argument.descendantsOfType(["expansion", "simple_expansion", "command_substitution"]).length) continue;
        const target = argument.type === "word" ? argument.text : argument.text.slice(1, -1);
        refs.push({ source: filePath, target, referenceType: "file", line: command.startPosition.row + 1 });
      }
    } finally {
      tree.delete();
    }
    return refs;
  }
}
