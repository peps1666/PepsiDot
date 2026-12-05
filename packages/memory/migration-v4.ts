import type Database from 'better-sqlite3';

export function migrateV4(db: Database.Database) {
  db.transaction(() => db.exec(`
    CREATE TABLE IF NOT EXISTS vault_files (
      id TEXT PRIMARY KEY,
      mount_id TEXT NOT NULL,
      rel_path TEXT NOT NULL,
      mtime_ms INTEGER NOT NULL,
      sha256 TEXT NOT NULL,
      privacy_level TEXT NOT NULL CHECK(privacy_level IN ('PUBLIC', 'STANDARD', 'SENSITIVE', 'STRICT_LOCAL')),
      indexed_at INTEGER NOT NULL,
      UNIQUE (mount_id, rel_path)
    );

    CREATE TABLE IF NOT EXISTS vault_chunks (
      id TEXT PRIMARY KEY,
      file_id TEXT NOT NULL REFERENCES vault_files(id) ON DELETE CASCADE,
      chunk_index INTEGER NOT NULL,
      heading TEXT NOT NULL DEFAULT '',
      content TEXT NOT NULL,
      tokens_cjk TEXT NOT NULL,
      privacy_level TEXT NOT NULL CHECK(privacy_level IN ('PUBLIC', 'STANDARD', 'SENSITIVE', 'STRICT_LOCAL'))
    );

    CREATE VIRTUAL TABLE IF NOT EXISTS vault_chunks_fts USING fts5(
      tokens_cjk,
      content='vault_chunks',
      content_rowid='rowid',
      tokenize='unicode61 remove_diacritics 2'
    );

    CREATE TABLE IF NOT EXISTS consolidation_runs (
      id TEXT PRIMARY KEY,
      privacy_bucket TEXT NOT NULL CHECK(privacy_bucket IN ('PUBLIC_STANDARD', 'SENSITIVE', 'STRICT_LOCAL')),
      started_at INTEGER NOT NULL,
      finished_at INTEGER,
      archived_ids_json TEXT NOT NULL,
      created_ids_json TEXT NOT NULL,
      status TEXT NOT NULL CHECK(status IN ('succeeded', 'skipped_budget', 'skipped_offline', 'failed', 'reverted'))
    );

    CREATE TRIGGER vault_chunk_insert AFTER INSERT ON vault_chunks BEGIN
      INSERT INTO vault_chunks_fts(rowid,tokens_cjk) VALUES(new.rowid,new.tokens_cjk);
    END;
    CREATE TRIGGER vault_chunk_delete AFTER DELETE ON vault_chunks BEGIN
      INSERT INTO vault_chunks_fts(vault_chunks_fts,rowid,tokens_cjk) VALUES('delete',old.rowid,old.tokens_cjk);
    END;
    CREATE INDEX vault_chunks_file ON vault_chunks(file_id,chunk_index);
    PRAGMA user_version = 4;
  `))();
}
