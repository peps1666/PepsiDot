import type Database from 'better-sqlite3';

export function migrateV2(db: Database.Database) {
  db.transaction(() => db.exec(`
    ALTER TABLE turns ADD COLUMN extract_status TEXT NOT NULL DEFAULT 'pending';
    ALTER TABLE approval_tickets ADD COLUMN expires_at INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE approval_items ADD COLUMN decided_by_channel TEXT;
    ALTER TABLE approval_items ADD COLUMN decided_at INTEGER;
    ALTER TABLE approval_items ADD COLUMN idempotency_key TEXT;
    ALTER TABLE approval_items ADD COLUMN result_summary TEXT;
    ALTER TABLE outbound_audit ADD COLUMN egress_mode TEXT;
    CREATE TABLE channel_dedup (
      channel TEXT NOT NULL, external_message_id TEXT NOT NULL, received_at INTEGER NOT NULL,
      PRIMARY KEY(channel, external_message_id)
    );
    CREATE TABLE memories (
      id TEXT PRIMARY KEY, kind TEXT NOT NULL CHECK(kind IN ('fact','preference','episode','person','todo_context')),
      content TEXT NOT NULL, tokens_cjk TEXT NOT NULL,
      privacy_level TEXT NOT NULL DEFAULT 'STANDARD' CHECK(privacy_level IN ('PUBLIC','STANDARD','SENSITIVE','STRICT_LOCAL')),
      importance REAL NOT NULL DEFAULT 0.5, source_turn_id TEXT REFERENCES turns(id),
      status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active','superseded','archived')),
      superseded_by TEXT, access_count INTEGER NOT NULL DEFAULT 0,
      last_accessed_at INTEGER, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
    );
    CREATE VIRTUAL TABLE memories_fts USING fts5(tokens_cjk, content='memories', content_rowid='rowid',
      tokenize='unicode61 remove_diacritics 2');
    CREATE TRIGGER memory_insert AFTER INSERT ON memories BEGIN
      INSERT INTO memories_fts(rowid,tokens_cjk) VALUES (new.rowid,new.tokens_cjk);
    END;
    CREATE TRIGGER memory_delete AFTER DELETE ON memories BEGIN
      INSERT INTO memories_fts(memories_fts,rowid,tokens_cjk) VALUES ('delete',old.rowid,old.tokens_cjk);
    END;
    CREATE TRIGGER memory_update AFTER UPDATE OF tokens_cjk ON memories BEGIN
      INSERT INTO memories_fts(memories_fts,rowid,tokens_cjk) VALUES ('delete',old.rowid,old.tokens_cjk);
      INSERT INTO memories_fts(rowid,tokens_cjk) VALUES (new.rowid,new.tokens_cjk);
    END;
    CREATE TABLE memory_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE INDEX pending_extract ON turns(extract_status,status);
    CREATE UNIQUE INDEX approval_idempotency ON approval_items(idempotency_key);
    PRAGMA user_version = 2;
  `))();
}
