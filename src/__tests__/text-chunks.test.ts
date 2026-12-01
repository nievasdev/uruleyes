/**
 * Splitting long texts (rulings) into chunks for the embedding model (text-chunks.ts, R-146).
 * The edges matter: a chunk exactly at the limit stays whole, one character more splits it.
 */
import { describe, it, expect } from "vitest";
import { splitIntoChunks } from "../comun/text-chunks";

const MAX = 20;
const HALF_MAX = 10;
const JUST_UNDER_HALF_MAX = 9;
const SENTENCE_LENGTH = 8;
const DEFAULT_MAX = 1200;
const SMALL_TAIL_LIMIT = 200;

/** A word of `length` copies of `letter`, to build texts of exact sizes. */
function word(letter: string, length: number): string {
  return letter.repeat(length);
}

describe("splitIntoChunks", () => {
  describe("empty input", () => {
    it.each([["empty", ""], ["blank lines", "   \n\n   "]])("gives no chunks for %s", (_case, text) => {
      expect(splitIntoChunks(text, MAX)).toEqual([]);
    });
  });

  describe("paragraphs", () => {
    it("keeps a short text as one chunk, trimmed", () => {
      expect(splitIntoChunks("  short text  ", MAX)).toEqual(["short text"]);
    });

    it("joins paragraphs with a line break while they fit", () => {
      expect(splitIntoChunks("aaaa\nbbbb", MAX)).toEqual(["aaaa\nbbbb"]);
    });

    it("keeps two paragraphs together when they add up exactly to the limit", () => {
      const first = word("a", HALF_MAX);
      const second = word("b", JUST_UNDER_HALF_MAX);

      expect(splitIntoChunks(`${first}\n${second}`, MAX)).toEqual([`${first}\n${second}`]);
    });

    it("starts a new chunk when one more character would not fit", () => {
      const first = word("a", HALF_MAX);
      const second = word("b", HALF_MAX);

      expect(splitIntoChunks(`${first}\n${second}`, MAX)).toEqual([first, second]);
    });

    it("drops empty and blank lines between paragraphs", () => {
      expect(splitIntoChunks("aaaa\n\n   \nbbbb", MAX)).toEqual(["aaaa\nbbbb"]);
    });

    it("keeps a paragraph exactly at the limit whole", () => {
      const paragraph = word("a", MAX);

      expect(splitIntoChunks(paragraph, MAX)).toEqual([paragraph]);
    });

    it("keeps a paragraph exactly at the limit untouched, even with sentence breaks inside", () => {
      const paragraph = `${word("a", SENTENCE_LENGTH)}.  ${word("b", JUST_UNDER_HALF_MAX)}`;

      expect(splitIntoChunks(paragraph, MAX)).toEqual([paragraph]);
    });

    it("uses 1,200 characters as the default limit", () => {
      const paragraph = word("a", DEFAULT_MAX);

      expect(splitIntoChunks(`${paragraph}\nb`)).toEqual([paragraph, "b"]);
    });
  });

  describe("a paragraph longer than the limit", () => {
    it("is split by sentences, rejoined with '. ' while they fit", () => {
      expect(splitIntoChunks("aaaa. bbbb. cccccccccc dddddd", MAX)).toEqual(["aaaa. bbbb", "cccccccccc dddddd"]);
    });

    it("closes the pending chunk before it, and starts fresh after it", () => {
      const [a, b, c] = ["a", "b", "c"].map(letter => word(letter, SENTENCE_LENGTH));
      const text = `before\n${a}. ${b}. ${c}\nafter`;

      expect(splitIntoChunks(text, MAX)).toEqual(["before", `${a}. ${b}`, `${c}\nafter`]);
    });

    it("keeps two sentences together when they add up exactly to the limit", () => {
      const [a, b] = ["a", "b"].map(letter => word(letter, JUST_UNDER_HALF_MAX));
      const text = `${a}. ${b}. c`;

      expect(splitIntoChunks(text, MAX)).toEqual([`${a}. ${b}`, "c"]);
    });

    it("drops empty sentences", () => {
      const [a, b] = ["a", "b"].map(letter => word(letter, MAX - SENTENCE_LENGTH));

      expect(splitIntoChunks(`${a}. . ${b}`, MAX)).toEqual([a, b]);
    });

    it("cuts a sentence longer than the limit hard, every `limit` characters, trimming each cut", () => {
      const lastCut = word("c", MAX - "  ".length);
      const sentence = `${word("a", MAX)}${word("b", MAX)}  ${lastCut}`;

      expect(splitIntoChunks(sentence, MAX)).toEqual([word("a", MAX), word("b", MAX), lastCut]);
    });

    it("closes the pending sentences before a sentence that must be cut hard", () => {
      const text = `short. ${word("a", MAX + 1)}`;

      expect(splitIntoChunks(text, MAX)).toEqual(["short", word("a", MAX), "a"]);
    });

    it("never leaves an empty cut", () => {
      const text = `${word("a", MAX)}${" ".repeat(MAX)}${word("b", MAX)}`;

      expect(splitIntoChunks(text, MAX)).toEqual([word("a", MAX), word("b", MAX)]);
    });
  });

  describe("a small last chunk", () => {
    it("is merged into the previous one when both fit", () => {
      const previous = word("a", DEFAULT_MAX - SMALL_TAIL_LIMIT);
      const tail = word("b", SMALL_TAIL_LIMIT - 1);

      expect(splitIntoChunks(`${previous}. ${tail}`)).toEqual([`${previous}\n${tail}`]);
    });

    it("is not merged when it is not small (200 characters or more)", () => {
      const previous = word("a", DEFAULT_MAX - SMALL_TAIL_LIMIT - 1);
      const tail = word("b", SMALL_TAIL_LIMIT);

      expect(splitIntoChunks(`${previous}. ${tail}`)).toEqual([previous, tail]);
    });

    it("is merged when the result is exactly at the limit", () => {
      const tail = word("b", SMALL_TAIL_LIMIT - 1);
      const previous = word("a", DEFAULT_MAX - tail.length - 1);

      expect(splitIntoChunks(`${previous}. ${tail}`)).toEqual([`${previous}\n${tail}`]);
    });

    it("stays on its own when merging would exceed the limit", () => {
      const tail = word("b", SMALL_TAIL_LIMIT - 1);
      const previous = word("a", DEFAULT_MAX - tail.length);

      expect(splitIntoChunks(`${previous}. ${tail}`)).toEqual([previous, tail]);
    });

    it("is never merged into nothing: a single small chunk stays as it is", () => {
      expect(splitIntoChunks("tiny")).toEqual(["tiny"]);
    });

    it("does not merge small chunks in the middle, only at the end", () => {
      const big = word("a", DEFAULT_MAX);
      const text = `${big}\nsmall\n${big}`;

      expect(splitIntoChunks(text)).toEqual([big, "small", big]);
    });
  });
});
