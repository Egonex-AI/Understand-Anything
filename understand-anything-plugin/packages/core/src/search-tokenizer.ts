// Shared by the browser and Node entry points; keep this module free of I/O.
export const CJK = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
const CJK_RUN = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+/gu;
const STOP_WORDS = new Set(
  "how what does do is are the in to when where why after happen happens a an and or of for with can could would should work works please explain me my this that".split(" "),
);
const CJK_STOP_WORDS = new Set([
  "为什么", "什么", "怎么", "如何", "哪些", "哪里", "发生", "之后", "以后",
  "的", "了", "吗", "呢", "会", "后", "是", "在",
]);
let cachedSegmenter: Intl.Segmenter | undefined;

export function normalizeIdentifier(value: string): string {
  return value.normalize("NFKC").toLowerCase().replace(/\\/g, "/");
}

function addCjkBigrams(target: Set<string>, text: string, filterStopWords: boolean): void {
  const characters = Array.from(text);
  if (characters.length === 1) {
    if (!filterStopWords || !CJK_STOP_WORDS.has(text)) target.add(text);
    return;
  }
  for (let i = 0; i < characters.length - 1; i++) {
    const bigram = characters[i] + characters[i + 1];
    if (!filterStopWords || !CJK_STOP_WORDS.has(bigram)) target.add(bigram);
  }
}

function tokenizeInternal(value: string, filterStopWords: boolean): string[] {
  const text = value.normalize("NFKC");
  const tokens: string[] = [];
  const segmenter = typeof Intl.Segmenter === "function"
    ? (cachedSegmenter ??= new Intl.Segmenter("zh", { granularity: "word" }))
    : undefined;

  for (const run of text.match(CJK_RUN) ?? []) {
    const words = new Set<string>();
    if (segmenter) {
      for (const part of segmenter.segment(run)) {
        if (!part.isWordLike) continue;
        const word = part.segment.toLowerCase();
        if (filterStopWords && CJK_STOP_WORDS.has(word)) continue;
        words.add(word);
        if (filterStopWords) addCjkBigrams(words, word, true);
      }
      if (!filterStopWords) addCjkBigrams(words, run, false);
    } else {
      addCjkBigrams(words, run, filterStopWords);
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
    for (const part of parts) {
      if (!filterStopWords || !STOP_WORDS.has(part)) tokens.push(part);
    }
  }
  return tokens;
}

export function tokenize(value: string): string[] {
  return tokenizeInternal(value, false);
}

export function tokenizeQuery(query: string): string[] {
  const filtered = tokenizeInternal(query, true);
  return [...new Set(filtered.length ? filtered : tokenize(query))];
}
