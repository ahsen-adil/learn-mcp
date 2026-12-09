-- Migration 0008: HNSW Vector Indexes for Cosine Similarity Search
-- Creates approximate nearest-neighbor HNSW indexes on policy_passages and products.
-- At small row counts (< ~1,000 rows per tenant), Postgres prefers a B-tree/Seq Scan
-- + top-N heapsort. HNSW starts to matter at thousands to millions of passages,
-- trading exact scan for sub-millisecond approximate nearest-neighbor lookup.

CREATE INDEX IF NOT EXISTS idx_policy_passages_embedding_hnsw
  ON policy_passages
  USING hnsw (embedding vector_cosine_ops)
  WITH (m = 16, ef_construction = 64);

CREATE INDEX IF NOT EXISTS idx_products_description_embedding_hnsw
  ON products
  USING hnsw (description_embedding vector_cosine_ops)
  WITH (m = 16, ef_construction = 64);
