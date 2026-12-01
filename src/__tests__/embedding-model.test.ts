/**
 * The local embedding model (embedding-model.ts, R-144, R-145): e5 prefixes, bounded batches,
 * one model load per process, where the model is cached. `@huggingface/transformers` is mocked:
 * the real model is never downloaded. The module keeps the loaded model in a singleton, so each
 * test resets modules and imports it again.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import * as os from "os";
import * as path from "path";

const VECTOR_TAIL_LENGTH = 383;
const DEFAULT_BATCH_SIZE = 16;
const CUSTOM_BATCH_SIZE = 32;
const BATCH_FROM_ENV = 4;
const TEXTS_FOR_THREE_BATCHES = 10;
const LAST_BATCH_SIZE = TEXTS_FOR_THREE_BATCHES % BATCH_FROM_ENV;
const SAMPLE_VECTOR = Object.values({ x: 0.1, y: 0.2, z: -0.3 });

interface FakeTransformers {
  pipeline: ReturnType<typeof vi.fn>;
  env: { cacheDir?: string };
  batches: string[][];
  options: unknown[];
}

/** A fake library whose extractor returns, per text, a vector starting with the text's length. */
function mockTransformers(): FakeTransformers {
  const batches: string[][] = [];
  const options: unknown[] = [];
  const extractor = vi.fn(async (texts: string[], callOptions: unknown) => {
    batches.push(texts);
    options.push(callOptions);
    return { tolist: () => texts.map(text => [text.length, ...Array(VECTOR_TAIL_LENGTH).fill(0)]) };
  });
  const fake: FakeTransformers = { pipeline: vi.fn(async () => extractor), env: {}, batches, options };
  vi.doMock("@huggingface/transformers", () => ({ pipeline: fake.pipeline, env: fake.env }));
  return fake;
}

function texts(count: number): string[] {
  return Array.from({ length: count }, (_, index) => `text ${index}`);
}

async function loadModule() {
  return import("../comun/embeddings/embedding-model.js");
}

beforeEach(() => {
  vi.resetModules();
  vi.doUnmock("@huggingface/transformers");
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("embed", () => {
  it("does not even load the model for an empty input", async () => {
    const fake = mockTransformers();
    const { embed } = await loadModule();

    expect(await embed([], "passage")).toEqual([]);
    expect(fake.pipeline).not.toHaveBeenCalled();
  });

  it("loads the e5 model once per process, however many calls", async () => {
    const fake = mockTransformers();
    const { embed } = await loadModule();

    await embed(texts(1), "passage");
    await embed(texts(1), "query");

    expect(fake.pipeline).toHaveBeenCalledOnce();
    expect(fake.pipeline).toHaveBeenCalledWith("feature-extraction", "Xenova/multilingual-e5-small");
  });

  it("asks for mean pooling and normalized vectors", async () => {
    const fake = mockTransformers();
    const { embed } = await loadModule();

    await embed(texts(1), "passage");

    expect(fake.options).toEqual([{ pooling: "mean", normalize: true }]);
  });

  it("caches the model where HF_CACHE_DIR says", async () => {
    vi.stubEnv("HF_CACHE_DIR", "/models");
    const fake = mockTransformers();
    const { embed } = await loadModule();

    await embed(texts(1), "passage");

    expect(fake.env.cacheDir).toBe("/models");
  });

  it("caches the model in the user's home by default (node_modules is not writable in the container)", async () => {
    vi.stubEnv("HF_CACHE_DIR", undefined);
    const fake = mockTransformers();
    const { embed } = await loadModule();

    await embed(texts(1), "passage");

    expect(fake.env.cacheDir).toBe(path.join(os.homedir(), ".cache", "uruleyes-hf"));
  });

  it("prefixes each text with its role and cuts it to the maximum length", async () => {
    const fake = mockTransformers();
    const { embed, MAX_CHARS } = await loadModule();

    await embed(["a".repeat(MAX_CHARS + 1)], "query");

    expect(fake.batches[0][0]).toBe(`query: ${"a".repeat(MAX_CHARS)}`);
  });

  it("makes one call for a batch at the maximum size", async () => {
    const fake = mockTransformers();
    const { embed, MAX_BATCH } = await loadModule();

    await embed(texts(MAX_BATCH), "passage");

    expect(fake.batches.map(batch => batch.length)).toEqual([MAX_BATCH]);
  });

  it("splits a larger input into sequential batches of at most the maximum, keeping the order", async () => {
    const fake = mockTransformers();
    const { embed, MAX_BATCH } = await loadModule();
    const input = Array.from({ length: MAX_BATCH + 1 }, (_, index) => "x".repeat(index + 1));

    const vectors = await embed(input, "passage");

    expect(fake.batches.map(batch => batch.length)).toEqual([MAX_BATCH, 1]);
    expect(vectors.map(vector => vector[0])).toEqual(input.map(text => `passage: ${text}`.length));
  });

  it("takes the maximum batch size from EMBED_BATCH", async () => {
    vi.stubEnv("EMBED_BATCH", String(BATCH_FROM_ENV));
    const fake = mockTransformers();
    const { embed } = await loadModule();

    await embed(texts(TEXTS_FOR_THREE_BATCHES), "passage");

    expect(fake.batches.map(batch => batch.length)).toEqual([BATCH_FROM_ENV, BATCH_FROM_ENV, LAST_BATCH_SIZE]);
  });
});

describe("parseBatchSize", () => {
  it.each([
    { description: "unset", raw: undefined, expected: DEFAULT_BATCH_SIZE },
    { description: "a positive integer", raw: "32", expected: CUSTOM_BATCH_SIZE },
    { description: "an integer followed by garbage", raw: "32abc", expected: CUSTOM_BATCH_SIZE },
    { description: "a decimal (its integer part)", raw: "4.5", expected: BATCH_FROM_ENV },
    { description: "zero (it does not mean 'no limit')", raw: "0", expected: DEFAULT_BATCH_SIZE },
    { description: "negative", raw: "-5", expected: DEFAULT_BATCH_SIZE },
    { description: "not a number", raw: "banana", expected: DEFAULT_BATCH_SIZE },
    { description: "empty", raw: "", expected: DEFAULT_BATCH_SIZE },
  ])("given $description, gives $expected", async ({ raw, expected }) => {
    const { parseBatchSize } = await loadModule();

    expect(parseBatchSize(raw)).toBe(expected);
  });
});

describe("toVectorLiteral", () => {
  it("formats a vector as a pgvector literal", async () => {
    const { toVectorLiteral } = await loadModule();

    expect(toVectorLiteral(SAMPLE_VECTOR)).toBe("[0.1,0.2,-0.3]");
  });

  it("formats the empty vector", async () => {
    const { toVectorLiteral } = await loadModule();

    expect(toVectorLiteral([])).toBe("[]");
  });
});
