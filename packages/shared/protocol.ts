export const version = '1.1.0';
export const privacyLevels = ['PUBLIC', 'SENSITIVE', 'STRICT_LOCAL'] as const;
export const targetChannels = ['web', 'all_im', 'feishu', 'telegram'] as const;

export type SessionSummary = {
  id: string; title: string; kind: 'user' | 'system'; privacy_mode: 'PUBLIC' | 'STRICT_LOCAL';
  pinned: number; archived: number; draft_text: string; last_message_preview: string;
  turn_count: number; created_at: number; updated_at: number;
};
export type MailNotification = { type: 'notification'; source: 'mail'; digestId: string;
  urgency: 'normal' | 'urgent'; title: string; summary: string[] };
export type Privacy = typeof privacyLevels[number];
export type Slot = 'main' | 'fast' | 'heartbeat' | 'private';
export type Priority = 'P0' | 'P1' | 'P2' | 'P3';
export type TargetChannel = typeof targetChannels[number];
export type BackgroundTurn = {
  kind: 'cron' | 'heartbeat' | 'webhook';
  ceiling: 'L0' | 'L1';
  allowL2?: boolean;
  localOnly?: boolean;
};
export type ToolCall = { id: string; name: string; input: unknown };
export type Message =
  | { role: 'user' | 'system'; text: string }
  | { role: 'assistant'; text: string; calls?: ToolCall[] }
  | { role: 'tool'; text: string; call: ToolCall };

export type Mutation = {
  id: string;
  path: string;
  beforeHash: string | null;
  afterHash: string;
  diff: string;
  status: 'writing' | 'applied' | 'undoing' | 'undone' | 'failed' | 'uncertain';
};
export type Conflict = { before: string | null; after: string; current: string | null };
export type ApprovalItem = {
  id: string;
  name: string;
  input: unknown;
  hash: string;
  idempotencyKey?: string | null;
  resultSummary?: string | null;
  status: 'PENDING' | 'APPROVED' | 'DISPATCHING' | 'DENIED' | 'DONE' | 'FAILED' | 'EXPIRED' | 'PENDING_VERIFICATION';
};
export type Ticket = { id: string; turn: string; expiresAt: number; items: ApprovalItem[] };
export type MemoryKind = 'fact' | 'preference' | 'episode' | 'person' | 'todo_context';
export type MemoryPrivacy = Privacy | 'STANDARD';
export type MemoryDraft = { kind: MemoryKind; content: string; importance: number; privacy_level: MemoryPrivacy };
export type MemoryRecord = MemoryDraft & { id: string; status: 'active' | 'superseded' | 'archived'; updated_at: number };
export type DoneMeta = { slot?: string; provider?: string; model?: string; totalUsd?: number; durationMs?: number;
  contextTokens?: number; maxContextTokens?: number; compacted?: boolean };
export type SyncEvent = { type: 'sync'; topic: 'sessions' | 'memories' | 'skills' | 'schedule' | 'approvals' |
  'profiles' | 'apps' | 'workspace'; session?: string; action?: string };
export type Event = { at?: string } & (
  | { type:'BROWSER_HANDOFF'; turn:string; reason:string; url:string }
  | { type: 'start'; turn: string; text: string; requestId?: string }
  | { type: 'delta' | 'error' | 'steer'; turn: string; text: string }
  | { type: 'tool'; turn: string; call: ToolCall }
  | { type: 'tool_result'; turn: string; call: ToolCall; text: string }
  | { type: 'mutation'; turn: string; mutation: Mutation }
  | { type: 'approval'; turn: string; ticket: Ticket }
  | { type: 'privacy'; turn: string; privacy: Privacy }
  | { type: 'done'; turn: string; status: 'finished' | 'cancelled' | 'failed' | 'interrupted'; meta?: DoneMeta }
);
