-- R2 ETag makes unchanged file reads avoid D1/FTS rewrites.
ALTER TABLE files ADD COLUMN etag TEXT NOT NULL DEFAULT '';
