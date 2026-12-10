import { describe, it, expect } from "vitest";
import evalSuite from "../evals/retrieval.json";
import { SEED_POLICY_DOCUMENTS } from "../db/policies-data.js";
import {
  EMBEDDING_DIMENSIONS,
  TEST_EMBEDDER_SIMILARITY_THRESHOLD,
  splitPolicyPassages,
  testEmbedText,
} from "../src/embed.js";

function cosineSimilarity(a: number[], b: number[]): number {
  let dot = 0;
  for (let i = 0; i < EMBEDDING_DIMENSIONS; i++) {
    dot += a[i] * b[i];
  }
  return dot;
}

describe("Retrieval evaluation set (deterministic test embedder, CI offline)", () => {
  const TEST_EMBEDDER_THRESHOLD = TEST_EMBEDDER_SIMILARITY_THRESHOLD;

  const corpusByOrg = new Map<
    string,
    Array<{ document_id: string; line: number; content: string; vec: number[] }>
  >();

  for (const doc of SEED_POLICY_DOCUMENTS) {
    const passages = splitPolicyPassages(doc.content);
    const list = corpusByOrg.get(doc.orgId) ?? [];
    for (const p of passages) {
      list.push({
        document_id: doc.documentId,
        line: p.line,
        content: p.content,
        vec: testEmbedText(p.content),
      });
    }
    corpusByOrg.set(doc.orgId, list);
  }

  it("achieves 100% found-in-top-3 and 100% correct abstentions on evals/retrieval.json", () => {
    let answerableTotal = 0;
    let foundInTop3 = 0;
    let abstainTotal = 0;
    let correctAbstentions = 0;

    for (const q of evalSuite.questions) {
      const qVec = testEmbedText(q.query);
      const orgPassages = corpusByOrg.get(q.org_id) ?? [];
      const ranked = orgPassages
        .map((p) => ({
          ...p,
          similarity: cosineSimilarity(qVec, p.vec),
        }))
        .sort((a, b) => b.similarity - a.similarity)
        .slice(0, 3)
        .filter((p) => p.similarity >= TEST_EMBEDDER_THRESHOLD);

      if (q.expected.type === "passage") {
        answerableTotal++;
        const hit = ranked.some(
          (p) =>
            p.document_id === q.expected.document_id &&
            p.line === q.expected.line
        );
        if (hit) foundInTop3++;
      } else {
        abstainTotal++;
        if (ranked.length === 0) correctAbstentions++;
      }
    }

    expect(answerableTotal).toBe(10);
    expect(abstainTotal).toBe(2);
    expect(foundInTop3).toBe(answerableTotal);
    expect(correctAbstentions).toBe(abstainTotal);
  });
});
