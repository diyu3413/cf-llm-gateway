-- Optional confirmed transcription duration, aggregated by key to keep reads
-- bounded by the number of keys rather than by historical transcription calls.
-- The existing event ledger remains the idempotency and reset anchor.
CREATE TABLE IF NOT EXISTS gw_usage_audio_duration (
  key_id TEXT PRIMARY KEY,
  audio_ms INTEGER NOT NULL CHECK (audio_ms >= 0),
  duration_reports INTEGER NOT NULL CHECK (duration_reports > 0)
);
