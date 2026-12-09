-- Migration 0007: pgvector Extension, Policy Documents & Passages, Product Description Embeddings
-- Enables pgvector inside the same Neon database and enforces forced Row-Level Security.

-- 1. Enable pgvector extension
CREATE EXTENSION IF NOT EXISTS vector;

-- 2. Policy Documents (metadata per company document)
CREATE TABLE IF NOT EXISTS policy_documents (
  org_id VARCHAR(64) NOT NULL,
  document_id VARCHAR(128) NOT NULL,
  title VARCHAR(255) NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (org_id, document_id)
);

-- 3. Policy Passages (one row per numbered rule, with 1,024-dim bge-m3 embedding)
CREATE TABLE IF NOT EXISTS policy_passages (
  org_id VARCHAR(64) NOT NULL,
  document_id VARCHAR(128) NOT NULL,
  line INTEGER NOT NULL CHECK (line > 0),
  content TEXT NOT NULL,
  embedding vector(1024) NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (org_id, document_id, line),
  CONSTRAINT fk_policy_passages_document FOREIGN KEY (org_id, document_id)
    REFERENCES policy_documents (org_id, document_id) ON DELETE CASCADE
);

-- 4. Add description and description_embedding to products
ALTER TABLE products ADD COLUMN IF NOT EXISTS description TEXT;
ALTER TABLE products ADD COLUMN IF NOT EXISTS description_embedding vector(1024);

-- 5. Enable and FORCE Row-Level Security on policy_documents and policy_passages
ALTER TABLE policy_documents ENABLE ROW LEVEL SECURITY;
ALTER TABLE policy_documents FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS tenant_isolation_policy ON policy_documents;
CREATE POLICY tenant_isolation_policy ON policy_documents
  FOR ALL
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE policy_passages ENABLE ROW LEVEL SECURITY;
ALTER TABLE policy_passages FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS tenant_isolation_policy ON policy_passages;
CREATE POLICY tenant_isolation_policy ON policy_passages
  FOR ALL
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

-- 6. Grant least-privilege DML to connector role and close TRUNCATE gap
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE policy_documents, policy_passages TO stockroom_app;
REVOKE TRUNCATE ON TABLE policy_documents, policy_passages FROM PUBLIC, stockroom_app, CURRENT_USER;
