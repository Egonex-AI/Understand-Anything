import type { AnalyzerPlugin, StructuralAnalysis, ReferenceResolution, SectionInfo } from "../../types.js";

/**
 * Parses Markdown files to extract heading sections and local file/image references.
 * Supports ATX-style headings (# through ######) with line range computation.
 * Does not extract code blocks, front matter fields, or external URL references.
 */
export class MarkdownParser implements AnalyzerPlugin {
  name = "markdown-parser";
  languages = ["markdown"];

  analyzeFile(_filePath: string, content: string): StructuralAnalysis {
    const sections = this.extractSections(content);
    return {
      functions: [],
      classes: [],
      imports: [],
      exports: [],
      sections,
    };
  }

  extractReferences(filePath: string, content: string): ReferenceResolution[] {
    const refs: ReferenceResolution[] = [];
    const linkRegex = /!?\[([^\]]*)\]\(([^)]+)\)/g;
    let match;
    while ((match = linkRegex.exec(content)) !== null) {
      const target = match[2];
      if (target.startsWith("http")) continue; // Skip external URLs
      const line = content.slice(0, match.index).split("\n").length;
      refs.push({
        source: filePath,
        target,
        referenceType: match[0].startsWith("!") ? "image" : "file",
        line,
      });
    }
    return refs;
  }

  private extractSections(content: string): SectionInfo[] {
    const sections: SectionInfo[] = [];
    const lines = content.split(/\r?\n/);
    let fence: string | undefined;
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const marker = line.match(/^ {0,3}(`{3,}|~{3,})/);
      if (fence !== undefined) {
        // A shorter or annotated fence can be literal content in a Markdown example.
        if (marker && marker[1][0] === fence[0] && marker[1].length >= fence.length
          && /^[ \t]*$/.test(line.slice(marker[0].length))) {
          fence = undefined;
        }
        continue;
      }
      // Only open fences at column zero. Without parsing list containers,
      // an indented marker could be a list fence's closer, not a new opener.
      if (marker && marker[0] === marker[1]) {
        // Backtick fence info strings may not contain backticks.
        if (marker[1][0] === "~" || !line.slice(marker[0].length).includes("`")) {
          fence = marker[1];
        }
        continue;
      }

      const match = line.match(/^(#{1,6})\s+(.+)/);
      if (match) {
        sections.push({
          name: match[2].trim(),
          level: match[1].length,
          lineRange: [i + 1, i + 1],
        });
      }
    }
    // Fix lineRange end for each section (extends to next heading or EOF)
    for (let i = 0; i < sections.length; i++) {
      const next = sections[i + 1];
      sections[i].lineRange[1] = next ? next.lineRange[0] - 1 : lines.length;
    }
    return sections;
  }
}
