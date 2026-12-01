/**
 * Splits long texts (rulings run 2k–30k characters) into chunks the embedding model can take
 * (e5-small, ~512 tokens). Articles of law are already small and are embedded whole.
 *
 * Paragraphs are packed together up to the limit; a paragraph longer than the limit is packed by
 * sentences instead, and a sentence still longer is cut hard. A small last chunk is merged into
 * the previous one, because a short tail is not worth an embedding of its own.
 */

const DEFAULT_MAX_CHARS = 1200;
/** A last chunk shorter than this is merged into the previous one, when they fit together. */
const SMALL_TAIL_CHARS = 200;
/** `slice` index of the previous chunk and the tail. */
const LAST_TWO = -2;
const PARAGRAPH_SEPARATOR = "\n";
const SENTENCE_SEPARATOR = ". ";

interface PackingLevel {
  maxChars: number;
  separator: string;
  /** What to do with a piece that alone exceeds the limit. */
  splitOversized: (piece: string) => string[];
}

/** Never returns empty chunks; an empty or blank text gives none. */
export function splitIntoChunks(text: string, maxChars = DEFAULT_MAX_CHARS): string[] {
  const bySentences: PackingLevel = {
    maxChars,
    separator: SENTENCE_SEPARATOR,
    splitOversized: sentence => cutHard(sentence, maxChars),
  };
  const byParagraphs: PackingLevel = {
    maxChars,
    separator: PARAGRAPH_SEPARATOR,
    splitOversized: paragraph => pack(pieces(paragraph, SENTENCE_SEPARATOR), bySentences),
  };
  return mergeSmallTail(pack(pieces(text, PARAGRAPH_SEPARATOR), byParagraphs), maxChars);
}

function pieces(text: string, separator: string): string[] {
  return text.split(separator).map(piece => piece.trim()).filter(piece => piece.length > 0);
}

/** Joins consecutive pieces with the separator while they fit in the limit. */
function pack(items: string[], level: PackingLevel): string[] {
  const chunks: string[] = [];
  let current = "";
  for (const item of items) {
    if (item.length > level.maxChars) {
      chunks.push(...nonEmpty(current), ...level.splitOversized(item));
      current = "";
      continue;
    }
    const joined = current ? `${current}${level.separator}${item}` : item;
    if (joined.length <= level.maxChars) {
      current = joined;
    } else {
      chunks.push(...nonEmpty(current));
      current = item;
    }
  }
  return [...chunks, ...nonEmpty(current)];
}

function nonEmpty(chunk: string): string[] {
  return chunk ? [chunk] : [];
}

/** Cuts every `maxChars` characters, trimming each cut and dropping the blank ones. */
function cutHard(text: string, maxChars: number): string[] {
  if (text.length === 0) return [];
  return [...nonEmpty(text.slice(0, maxChars).trim()), ...cutHard(text.slice(maxChars), maxChars)];
}

function mergeSmallTail(chunks: string[], maxChars: number): string[] {
  const merged = [...chunks];
  while (merged.length > 1 && canMergeTail(merged, maxChars)) {
    const tail = merged.pop() as string;
    merged[merged.length - 1] = `${merged[merged.length - 1]}${PARAGRAPH_SEPARATOR}${tail}`;
  }
  return merged;
}

function canMergeTail(chunks: string[], maxChars: number): boolean {
  const [previous, tail] = chunks.slice(LAST_TWO);
  return tail.length < SMALL_TAIL_CHARS && previous.length + PARAGRAPH_SEPARATOR.length + tail.length <= maxChars;
}
