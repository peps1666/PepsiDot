import type Database from 'better-sqlite3';

export function migrateV5(db: Database.Database) {
  db.transaction(() => db.exec(`
CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,                                          -- 首轮消息自动提炼标题，支持用户手动重命名
  kind TEXT NOT NULL DEFAULT 'user' CHECK(kind IN ('user', 'system')), -- 区分用户会话与 cron/heartbeat/webhook
  privacy_mode TEXT NOT NULL DEFAULT 'PUBLIC' CHECK(privacy_mode IN ('PUBLIC', 'STRICT_LOCAL')),
  pinned INTEGER NOT NULL DEFAULT 0,
  archived INTEGER NOT NULL DEFAULT 0,
  title_custom INTEGER NOT NULL DEFAULT 0,
  draft_text TEXT NOT NULL DEFAULT '',                          -- 未发送输入草稿，关闭重开不丢失
  last_message_preview TEXT NOT NULL DEFAULT '',
  turn_count INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS sessions_sort ON sessions(archived, kind, pinned DESC, updated_at DESC);

-- 2. 长对话压缩摘要检查点表（按隐私作用域隔离，解决关闭重开/重启后 context.summary 丢失问题）
CREATE TABLE IF NOT EXISTS session_summaries (
  session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  privacy_scope TEXT NOT NULL CHECK(privacy_scope IN ('PUBLIC', 'STRICT_LOCAL')),
  summary_text TEXT NOT NULL,
  compacted_until_seq INTEGER NOT NULL,                         -- 已压缩到的 transcript.seq 水位线
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (session_id, privacy_scope)
);

-- 3. 邮箱监听增量水位表（保证重启/断网/休眠不漏读、不重复轰炸旧邮件）
CREATE TABLE IF NOT EXISTS mail_watermarks (
  account_id TEXT NOT NULL,
  folder TEXT NOT NULL,
  uidvalidity TEXT NOT NULL,
  last_uid INTEGER NOT NULL,
  last_sync_at INTEGER NOT NULL,
  last_error TEXT,
  PRIMARY KEY (account_id, folder)
);

-- 4. 邮箱有效信息摘要与去重记录表（默认不永久明文存超大原始正文与附件）
CREATE TABLE IF NOT EXISTS mail_events (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  folder TEXT NOT NULL,
  uid INTEGER NOT NULL,
  uidvalidity TEXT NOT NULL,
  message_id TEXT NOT NULL,
  from_addr TEXT NOT NULL,
  subject TEXT NOT NULL,
  received_at INTEGER NOT NULL,
  privacy_level TEXT NOT NULL CHECK(privacy_level IN ('STANDARD', 'SENSITIVE', 'STRICT_LOCAL')),
  is_valuable INTEGER NOT NULL DEFAULT 0,
  urgency TEXT NOT NULL DEFAULT 'normal' CHECK(urgency IN ('low', 'normal', 'urgent')),
  category TEXT NOT NULL DEFAULT 'general',
  title TEXT NOT NULL DEFAULT '',
  summary_json TEXT NOT NULL DEFAULT '[]',                      -- JSON string[]: 2~4 条核心要点
  action_items_json TEXT NOT NULL DEFAULT '[]',                 -- JSON string[]: 待办事项与截止时间
  notified INTEGER NOT NULL DEFAULT 0,
  linked_session TEXT,                                          -- 用户点击“转入对话跟进”后关联的 session_id
  created_at INTEGER NOT NULL,
  UNIQUE (account_id, message_id),
  UNIQUE (account_id, folder, uidvalidity, uid)
);
CREATE INDEX IF NOT EXISTS mail_events_recent ON mail_events(is_valuable, received_at DESC);

-- 5. 自动回填历史 turns 已有会话至 sessions 表（幂等）
INSERT OR IGNORE INTO sessions (id, title, kind, privacy_mode, turn_count, created_at, updated_at)
SELECT
  session,
  CASE WHEN session = 'main' THEN '主会话' ELSE session END,
  CASE WHEN session LIKE 'cron:%' OR session LIKE 'webhook:%' OR session IN ('heartbeat', 'consolidation') THEN 'system' ELSE 'user' END,
  CASE WHEN session LIKE 'private-%' THEN 'STRICT_LOCAL' ELSE 'PUBLIC' END,
  COUNT(DISTINCT turns.id),
  COALESCE(unixepoch(MIN(tr.at))*1000,unixepoch()*1000),
  COALESCE(unixepoch(MAX(tr.at))*1000,unixepoch()*1000)
FROM turns LEFT JOIN transcript tr ON turns.id=tr.turn
GROUP BY session;


CREATE INDEX IF NOT EXISTS transcript_turn_seq ON transcript(turn,seq);
CREATE INDEX IF NOT EXISTS transcript_turn_start ON transcript(turn,seq) WHERE kind='event';
CREATE INDEX IF NOT EXISTS mail_pending ON mail_events(account_id,folder,received_at) WHERE is_valuable=1 AND notified=0;
CREATE UNIQUE INDEX IF NOT EXISTS mail_linked_session ON mail_events(linked_session) WHERE linked_session IS NOT NULL;
CREATE TRIGGER IF NOT EXISTS turns_session_create BEFORE INSERT ON turns BEGIN
  INSERT OR IGNORE INTO sessions(id,title,kind,privacy_mode,created_at,updated_at)
  VALUES(NEW.session,CASE WHEN NEW.session='main' THEN '主会话' ELSE NEW.session END,
    CASE WHEN NEW.session LIKE 'cron:%' OR NEW.session LIKE 'webhook:%' OR NEW.session IN ('heartbeat','consolidation') THEN 'system' ELSE 'user' END,
    CASE WHEN NEW.session LIKE 'private-%' THEN 'STRICT_LOCAL' ELSE 'PUBLIC' END,unixepoch()*1000,unixepoch()*1000);
END;
UPDATE sessions SET last_message_preview=COALESCE((
  SELECT substr(json_extract(tr.body,'$.text'),1,120) FROM turns t JOIN transcript tr ON tr.turn=t.id
  WHERE t.session=sessions.id AND tr.kind='message' AND json_extract(tr.body,'$.role') IN ('user','assistant')
  ORDER BY tr.seq DESC LIMIT 1),'');
PRAGMA user_version = 5;
  `))();
}
