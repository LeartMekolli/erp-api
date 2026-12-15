-- Full-text search on chat messages: an expression index instead of a generated column, which Prisma
-- cannot describe and would otherwise try to drop. Queries use to_tsvector('simple', body) exactly.
ALTER TABLE chat_message DROP COLUMN search;

CREATE INDEX chat_message_search_idx ON chat_message USING GIN (to_tsvector('simple', body));
