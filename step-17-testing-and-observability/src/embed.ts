/**
 * Embeddings helper for Workers AI (@cf/baai/bge-m3, 1,024 dimensions)
 * plus a deterministic, network-free test embedder for unit tests and CI.
 *
 * Why question and passages MUST use the same model:
 * Each embedding model maps text into its own private coordinate space.
 * Vectors from different models (or different dimensions) are geometrically
 * incompatible: cosine distance between a bge-m3 vector and a different model's
 * vector is meaningless noise.
 */

export const EMBEDDING_MODEL = "@cf/baai/bge-m3" as const;
export const EMBEDDING_DIMENSIONS = 1024 as const;
export const DEFAULT_SIMILARITY_THRESHOLD = 0.55;
export const TEST_EMBEDDER_SIMILARITY_THRESHOLD = 0.22;

export function getDefaultSimilarityThreshold(env?: EmbedEnv): number {
  return isTestEmbedderEnabled(env)
    ? TEST_EMBEDDER_SIMILARITY_THRESHOLD
    : DEFAULT_SIMILARITY_THRESHOLD;
}

export interface EmbedEnv {
  AI?: Ai;
  USE_TEST_EMBEDDER?: string;
}

/**
 * Validates that a vector is an array of exactly 1,024 finite numbers.
 * Fails loudly on any mismatch so bad vectors never enter pgvector.
 */
export function assertValidEmbedding(
  vector: unknown,
  label: string = "embedding"
): asserts vector is number[] {
  if (!Array.isArray(vector)) {
    throw new Error(`Invalid ${label}: expected number[], got ${typeof vector}`);
  }
  if (vector.length !== EMBEDDING_DIMENSIONS) {
    throw new Error(
      `Invalid ${label} dimensions: expected ${EMBEDDING_DIMENSIONS}, got ${vector.length}`
    );
  }
  for (let i = 0; i < vector.length; i++) {
    const val = vector[i];
    if (typeof val !== "number" || !Number.isFinite(val)) {
      throw new Error(`Invalid ${label}[${i}]: expected finite number, got ${String(val)}`);
    }
  }
}

export function isTestEmbedderEnabled(env?: EmbedEnv): boolean {
  const fromEnv = env?.USE_TEST_EMBEDDER;
  if (fromEnv === "1" || fromEnv === "true") return true;
  if (fromEnv === "0" || fromEnv === "false") return false;
  if (typeof process !== "undefined" && process.env) {
    const fromProc = process.env.USE_TEST_EMBEDDER;
    if (fromProc === "1" || fromProc === "true") return true;
  }
  return false;
}

function fnv1aHash(str: string, seed: number): number {
  let h = seed >>> 0;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

const TEST_SYNONYMS: Record<string, string> = {
  reduction: "discount",
  approve: "approval",
  approved: "approval",
  buyer: "customer",
  box: "item",
  signoff: "approval",
  rep: "representative",
};

function stemToken(token: string): string {
  let t = token;
  if (t.length > 5 && t.endsWith("ing")) t = t.slice(0, -3);
  else if (t.length > 4 && t.endsWith("ies")) t = t.slice(0, -3) + "y";
  else if (t.length > 4 && t.endsWith("es")) t = t.slice(0, -2);
  else if (t.length > 4 && t.endsWith("ed")) t = t.slice(0, -2);
  else if (t.length > 3 && t.endsWith("s")) t = t.slice(0, -1);
  return TEST_SYNONYMS[t] ?? t;
}

/**
 * Deterministic, network-free 1,024-dimensional test embedder for unit tests and CI.
 * Uses signed feature hashing over stemmed words, word bigrams, and character 4-grams
 * so overlapping terms produce high cosine similarity while unrelated text stays low.
 */
export function testEmbedText(text: string): number[] {
  const vec = new Array<number>(EMBEDDING_DIMENSIONS).fill(0);
  const cleaned = text.toLowerCase().replace(/[^a-z0-9\s]/g, " ");
  const rawTokens = cleaned.split(/\s+/).filter((t) => t.length > 0);

  if (rawTokens.length === 0) {
    vec[0] = 1;
    return vec;
  }

  const tokens = rawTokens.map(stemToken);

  const addFeature = (feature: string, weight: number) => {
    const idx = fnv1aHash(feature, 0x811c9dc5) % EMBEDDING_DIMENSIONS;
    const sign = (fnv1aHash(feature, 0x9e3779b9) & 1) === 0 ? 1 : -1;
    vec[idx] += sign * weight;
  };

  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    addFeature(`w:${tok}`, 1.0);
    if (i + 1 < tokens.length) {
      addFeature(`b:${tok}_${tokens[i + 1]}`, 0.5);
    }
    if (tok.length >= 4) {
      for (let j = 0; j <= tok.length - 4; j++) {
        addFeature(`c:${tok.slice(j, j + 4)}`, 0.25);
      }
    }
  }

  let normSq = 0;
  for (let i = 0; i < EMBEDDING_DIMENSIONS; i++) {
    normSq += vec[i] * vec[i];
  }
  const norm = Math.sqrt(normSq);
  if (norm === 0) {
    vec[0] = 1;
    return vec;
  }
  for (let i = 0; i < EMBEDDING_DIMENSIONS; i++) {
    vec[i] = vec[i] / norm;
  }

  assertValidEmbedding(vec, "testEmbedding");
  return vec;
}

/**
 * Generates 1,024-dimensional embeddings for an array of texts using Workers AI
 * (`@cf/baai/bge-m3`), or the deterministic test embedder when `USE_TEST_EMBEDDER=1`.
 */
export async function embed(texts: string[], env?: EmbedEnv): Promise<number[][]> {
  if (texts.length === 0) {
    return [];
  }

  if (isTestEmbedderEnabled(env)) {
    return texts.map((t) => testEmbedText(t));
  }

  if (!env?.AI) {
    throw new Error(
      "Workers AI binding (env.AI) is not configured. Add '\"ai\": { \"binding\": \"AI\" }' to wrangler.jsonc or set USE_TEST_EMBEDDER=1 for offline tests."
    );
  }

  const response = (await env.AI.run(EMBEDDING_MODEL, {
    text: texts,
  })) as { data?: unknown };

  if (!response || !Array.isArray(response.data)) {
    throw new Error(
      `Workers AI ${EMBEDDING_MODEL} returned an unexpected payload without 'data' array.`
    );
  }

  if (response.data.length !== texts.length) {
    throw new Error(
      `Workers AI ${EMBEDDING_MODEL} returned ${response.data.length} embeddings for ${texts.length} input(s).`
    );
  }

  const vectors: number[][] = [];
  for (let i = 0; i < response.data.length; i++) {
    const vec = response.data[i];
    assertValidEmbedding(vec, `embedding[${i}]`);
    vectors.push(vec);
  }

  return vectors;
}

/**
 * Convenience helper to embed a single string and validate its 1,024 dimensions.
 */
export async function embedOne(text: string, env?: EmbedEnv): Promise<number[]> {
  const [vector] = await embed([text], env);
  assertValidEmbedding(vector, "singleEmbedding");
  return vector;
}

/**
 * Formats a validated 1,024-dimensional vector for pgvector SQL parameter binding (`$1::vector(1024)`).
 */
export function formatPgVector(vector: number[]): string {
  assertValidEmbedding(vector, "pgvector");
  return `[${vector.join(",")}]`;
}

/**
 * Splits a policy document into one passage per rule, preserving exact 1-based line numbers
 * for source citations. Skips blank lines and markdown `#` headings.
 */
export function splitPolicyPassages(
  text: string
): Array<{ line: number; content: string }> {
  const lines = text.split(/\r?\n/);
  const passages: Array<{ line: number; content: string }> = [];

  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (!trimmed) continue;
    if (trimmed.startsWith("#")) continue;
    passages.push({
      line: i + 1,
      content: trimmed,
    });
  }

  return passages;
}
