-- 可选 D1 网关用量；USAGE_DB 优先，DB 可共用但只访问 gw_usage_*。
-- Pages 可由显式 D1 选择 lazy init。版本冲突不会覆盖现有数据。
-- 与 src/lib/usage.js 的 USAGE_D1_SCHEMA 保持一致。
CREATE TABLE IF NOT EXISTS gw_usage_meta (
  id INTEGER PRIMARY KEY CHECK (id = 1), schema_version INTEGER NOT NULL,
  generation INTEGER NOT NULL DEFAULT 0, reset_at INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL DEFAULT 0, last_error TEXT NOT NULL DEFAULT '',
  last_error_at INTEGER NOT NULL DEFAULT 0, failed_events INTEGER NOT NULL DEFAULT 0
);
INSERT OR IGNORE INTO gw_usage_meta (id, schema_version) VALUES (1, 1);
CREATE TABLE IF NOT EXISTS gw_usage_events (
  event_id TEXT PRIMARY KEY, generation INTEGER NOT NULL, occurred_at INTEGER NOT NULL,
  key_id TEXT NOT NULL, name TEXT NOT NULL, model TEXT NOT NULL, endpoint TEXT NOT NULL,
  day TEXT NOT NULL, prompt INTEGER NOT NULL, completion INTEGER NOT NULL,
  estimated INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS gw_usage_totals (
  key_id TEXT NOT NULL, model TEXT NOT NULL, endpoint TEXT NOT NULL, day TEXT NOT NULL,
  name TEXT NOT NULL, calls INTEGER NOT NULL, prompt INTEGER NOT NULL,
  completion INTEGER NOT NULL, total INTEGER NOT NULL, estimated_calls INTEGER NOT NULL,
  last_at INTEGER NOT NULL, PRIMARY KEY (key_id, model, endpoint, day)
);
CREATE INDEX IF NOT EXISTS gw_usage_totals_day ON gw_usage_totals(day);
CREATE TABLE IF NOT EXISTS gw_usage_legacy (
  key_id TEXT PRIMARY KEY, name TEXT NOT NULL, calls INTEGER NOT NULL,
  prompt INTEGER NOT NULL, completion INTEGER NOT NULL, total INTEGER NOT NULL,
  estimated_calls INTEGER NOT NULL, last_at INTEGER NOT NULL,
  by_model TEXT NOT NULL, by_endpoint TEXT NOT NULL, imported_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS gw_usage_imports (
  import_id TEXT PRIMARY KEY, token TEXT NOT NULL, generation INTEGER NOT NULL,
  applied INTEGER NOT NULL DEFAULT 0, imported_at INTEGER NOT NULL
);
CREATE TRIGGER IF NOT EXISTS gw_usage_event_insert AFTER INSERT ON gw_usage_events
  WHEN NEW.generation = (SELECT generation FROM gw_usage_meta WHERE id = 1)
    AND NEW.occurred_at >= (SELECT reset_at FROM gw_usage_meta WHERE id = 1)
  BEGIN
    INSERT INTO gw_usage_totals
      (key_id, model, endpoint, day, name, calls, prompt, completion, total, estimated_calls, last_at)
    VALUES (NEW.key_id, NEW.model, NEW.endpoint, NEW.day, NEW.name, 1,
      NEW.prompt, NEW.completion, NEW.prompt + NEW.completion, NEW.estimated, NEW.occurred_at)
    ON CONFLICT (key_id, model, endpoint, day) DO UPDATE SET
      name = CASE WHEN excluded.last_at >= last_at AND excluded.name != '' THEN excluded.name ELSE name END,
      calls = calls + excluded.calls, prompt = prompt + excluded.prompt,
      completion = completion + excluded.completion, total = total + excluded.total,
      estimated_calls = estimated_calls + excluded.estimated_calls, last_at = MAX(last_at, excluded.last_at);
    UPDATE gw_usage_meta SET updated_at = MAX(updated_at, NEW.occurred_at) WHERE id = 1;
  END;
