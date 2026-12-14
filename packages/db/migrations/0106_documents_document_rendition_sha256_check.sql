-- 0106 — T-0408 (security review of T-0119/T-0392, finding I-3; DL-1516). Owner: packages/modules/documents.
-- Locally numbered 0106 (0105 is taken by T-0130 in this round); the lead renumbers at merge.
--
-- app.document_rendition (0103) checks the sha256 column's format only. This adds a CHECK that it
-- is the hex SHA-256 of content, so a stored hash always verifies its bytes. Additive and
-- forward-only: the 0103 format CHECK stays; the constraint is added NOT VALID (no long lock on
-- add) and then validated, so rows stored before 0106 are checked too. VALIDATE reads rows and
-- changes none, so the table's immutable trigger is not involved. sha256(bytea) is built in
-- (PostgreSQL ≥ 11) and immutable; no function is created.

ALTER TABLE app.document_rendition
  ADD CONSTRAINT document_rendition_sha256_matches_content
  CHECK (sha256 = encode(sha256(content), 'hex')) NOT VALID;
ALTER TABLE app.document_rendition
  VALIDATE CONSTRAINT document_rendition_sha256_matches_content;
