import type Database from 'better-sqlite3';

export function migrateV3(db: Database.Database) {
  db.transaction(() => db.exec(`
    CREATE TABLE IF NOT EXISTS scheduled_jobs (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      kind TEXT NOT NULL CHECK(kind IN ('cron', 'once', 'heartbeat')),
      cron_expr TEXT,
      timezone TEXT NOT NULL DEFAULT 'Asia/Shanghai',
      prompt TEXT NOT NULL,
      session_key TEXT NOT NULL,
      target_channel TEXT NOT NULL DEFAULT 'all_im',
      permission_ceiling TEXT NOT NULL DEFAULT 'L1' CHECK(permission_ceiling IN ('L0', 'L1')),
      allow_l2_approval INTEGER NOT NULL DEFAULT 0,
      urgency TEXT NOT NULL DEFAULT 'normal' CHECK(urgency IN ('normal', 'urgent')),
      misfire_policy TEXT NOT NULL DEFAULT 'catchup_within_window',
      catchup_window_sec INTEGER NOT NULL DEFAULT 14400,
      requires_network INTEGER NOT NULL DEFAULT 1,
      next_run_at INTEGER NOT NULL,
      last_run_at INTEGER,
      next_retry_at INTEGER,
      retry_count INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active', 'paused', 'waiting_network', 'completed'))
    );

    CREATE TABLE IF NOT EXISTS job_runs (
      id TEXT PRIMARY KEY,
      job_id TEXT NOT NULL REFERENCES scheduled_jobs(id),
      turn_id TEXT REFERENCES turns(id),
      scheduled_at INTEGER NOT NULL,
      started_at INTEGER NOT NULL,
      finished_at INTEGER,
      is_catchup INTEGER NOT NULL DEFAULT 0,
      missed_runs INTEGER NOT NULL DEFAULT 0,
      notified INTEGER NOT NULL DEFAULT 0,
      outcome TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS outbound_outbox (
      id TEXT PRIMARY KEY,
      target_channel TEXT NOT NULL,
      defer_reason TEXT NOT NULL CHECK(defer_reason IN ('offline', 'dnd')),
      urgency TEXT NOT NULL DEFAULT 'normal' CHECK(urgency IN ('normal', 'urgent')),
      payload_json TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL,
      retry_count INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending', 'delivered', 'merged', 'expired'))
    );

    CREATE TABLE IF NOT EXISTS usage_ledger (
      id TEXT PRIMARY KEY,
      turn_id TEXT REFERENCES turns(id),
      slot TEXT NOT NULL,
      priority TEXT NOT NULL CHECK(priority IN ('P0', 'P1', 'P2', 'P3')),
      provider TEXT NOT NULL,
      model TEXT NOT NULL,
      input_tokens INTEGER NOT NULL DEFAULT 0,
      output_tokens INTEGER NOT NULL DEFAULT 0,
      cached_tokens INTEGER NOT NULL DEFAULT 0,
      estimated_max_usd REAL NOT NULL,
      actual_usd REAL,
      status TEXT NOT NULL CHECK(status IN ('reserved', 'settled', 'released')),
      billing_date TEXT NOT NULL,
      billing_month TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS usage_billing_day ON usage_ledger(billing_date, status);
    CREATE INDEX IF NOT EXISTS usage_billing_month ON usage_ledger(billing_month, status);

    CREATE TABLE IF NOT EXISTS webhook_events (
      hook_id TEXT NOT NULL,
      event_id TEXT NOT NULL,
      received_at INTEGER NOT NULL,
      PRIMARY KEY (hook_id, event_id)
    );

    CREATE TABLE IF NOT EXISTS turn_traces (
      turn_id TEXT PRIMARY KEY REFERENCES turns(id),
      session TEXT NOT NULL,
      privacy TEXT NOT NULL,
      slot TEXT NOT NULL,
      recalled_memory_ids_json TEXT NOT NULL,
      prompt_snapshot_json TEXT NOT NULL,
      tool_steps_json TEXT NOT NULL,
      total_usd REAL NOT NULL DEFAULT 0,
      duration_ms INTEGER NOT NULL,
      created_at INTEGER NOT NULL
    );

    PRAGMA user_version = 3;
  `))();
}
