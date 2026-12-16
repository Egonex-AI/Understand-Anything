// Shared by the browser and Node entry points; keep this module free of I/O.
export const CJK = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
const CJK_RUN = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+/gu;
const STOP_WORDS = new Set(
  "how what does do is are the in to when where why after happen happens a an and or of for with can could would should work works please explain me my this that".split(" "),
);
const CHINESE_STOP_WORDS = /为什么|什么|怎么|如何|哪些|哪里|发生|之后|以后|的|了|吗|呢/gu;
let cachedSegmenter: Intl.Segmenter | undefined;

export function normalizeIdentifier(value: string): string {
  return value.normalize("NFKC").toLowerCase().replace(/\\/g, "/");
}

export function tokenize(value: string): string[] {
  const text = value.normalize("NFKC");
  const tokens: string[] = [];
  const segmenter = typeof Intl.Segmenter === "function"
    ? (cachedSegmenter ??= new Intl.Segmenter("zh", { granularity: "word" }))
    : undefined;

  for (const run of text.match(CJK_RUN) ?? []) {
    const words = new Set<string>();
    if (segmenter) {
      for (const part of segmenter.segment(run)) {
        if (part.isWordLike) words.add(part.segment.toLowerCase());
      }
    }
    const characters = Array.from(run);
    if (characters.length === 1) words.add(run);
    for (let i = 0; i < characters.length - 1; i++) {
      words.add(characters[i] + characters[i + 1]);
    }
    tokens.push(...words);
  }

  for (const identifier of text.replace(CJK_RUN, " ").match(/[\p{L}\p{N}_./\\:-]+/gu) ?? []) {
    const parts = new Set<string>([normalizeIdentifier(identifier)]);
    for (const segment of identifier.split(/[/\\:]+/)) {
      if (segment) parts.add(normalizeIdentifier(segment));
      const split = segment
        .replace(/(\p{Lu})(\p{Lu}\p{Ll})/gu, "$1 $2")
        .replace(/([\p{Ll}\p{N}])(\p{Lu})/gu, "$1 $2")
        .split(/[^\p{L}\p{N}]+/u);
      for (const part of split) if (part) parts.add(part.toLowerCase());
    }
    tokens.push(...parts);
  }
  return tokens;
}

export function tokenizeQuery(query: string): string[] {
  const filtered = tokenize(query.replace(CHINESE_STOP_WORDS, " "))
    .filter((term) => !STOP_WORDS.has(term));
  return [...new Set(filtered.length ? filtered : tokenize(query))];
}
