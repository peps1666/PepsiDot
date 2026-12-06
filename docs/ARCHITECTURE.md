# PepsiDot 技术路线与技术框架设计文档

> **文档版本**：v1.6  
> **适用范围**：PepsiDot 核心引擎、网关守护进程、渠道适配器、实时连接器与 Web 控制台  
> **核心技术栈**：TypeScript 全栈同构 (Node.js 22 LTS) + Hono + Vercel AI SDK + MCP + SQLite (`sqlite-vec` + `FTS5`) + ImapFlow + React  
> **最后更新**：2026-12-06

---

## 1. 技术路线总纲与选型哲学

针对 **“Local-First 本地常驻网关 + 全渠道触达 + 1-3 人敏捷团队”** 的项目定位，PepsiDot 的技术路线遵循 **“内核透明可控、存储极简内嵌、生态协议标准、算力智能混动”** 四大工程准则。

### 1.1 关键技术路线选型对比与决策依据

| 核心命题 | 备选方案 | PepsiDot 最终路线 | 选型核心理由（面向 1-3 人团队的工程权衡） |
| :--- | :--- | :--- | :--- |
| **开发语言与工程栈** | Python 后端 + TS 前端 / Rust 核心 | **TypeScript 全栈同构 (pnpm Monorepo)** | MCP 官方 SDK、Telegram/飞书 SDK、Playwright 自动化及 React 前端在 TS 生态下天然一体；前后端与网关共享同一套 `Zod` 类型契约，消除跨语言胶水成本。 |
| **进程与部署拓扑** | 多微服务拆分 (Docker Swarm/K8s) | **模块化单体守护进程 (Modular Monolith Daemon)** | 个人智能体服务单一主人，并发量低但链路深；单进程内原子事务管理预算锁、会话车道与快照回滚，零网络序列化损耗，空闲内存可控在 `100MB` 级。 |
| **Agent 编排框架** | 重型黑盒框架 (如早期重封装链式框架) | **Vercel AI SDK 底座 + 自研轻量确定性状态机** | 统一多模型流式协议用成熟 SDK，但**核心推理循环、隐私污点传播、上下文裁剪、子项级 HITL 挂起审批必须自研掌控（约 600-900 行核心代码）**，避免黑盒抽象排障灾难。 |
| **记忆与向量存储** | PostgreSQL + Milvus/Qdrant + Redis | **单文件 SQLite + `sqlite-vec` + `FTS5` + Markdown** | 彻底告别“装个私人助手还要先配三个数据库容器”的劝退体验；SQLite 开启 WAL 后单库即可承载关系事务、全文 BM25、本地向量、审批单与调度水位线，单目录拷贝即完成备份。 |
| **工具扩展机制** | 硬编码内置插件集 | **标准 MCP Host + `SKILL.md` 声明式技能包** | MCP 直接复用开源社区数千个现成工具 Server；`SKILL.md` 用 Markdown 自然语言沉淀组合工作流，让智能体自己也能写技能扩展自己。 |
| **模型推理架构** | 纯云端调用 / 纯本地硬扛 | **隐私与预算双约束混合路由 (Cloud API + 本地 Ollama)** | 首日即具备私密文件本地锁死能力：日常复杂规划用顶级云端模型保体验，私密数据、超硬上限降级与高频心跳走本地 Ollama 零成本零出域。 |

---

## 2. 总体系统架构设计

### 2.1 分层技术架构全景图

PepsiDot 采用清晰的**六层同心架构**，以本地 **Gateway Control Plane（网关控制平面）** 为中枢连接所有输入触点与底层能力：

```mermaid
flowchart TB
    subgraph L1_Access["1. 接入适配层 (Channel & Client Layer)"]
        WebApp["React Web 控制台 (HTTP/WS)"]
        TG["Telegram Adapter (grammY)"]
        Feishu["飞书 Adapter (Lark WS 长连接)"]
        CLI["PepsiDot CLI (终端客户端)"]
        Webhook["外部事件 Webhook 接收器"]
    end

    subgraph L2_Gateway["2. 网关控制平面 (Gateway Control Plane - Hono + WS)"]
        Auth["鉴权与发送者白名单守卫"]
        Normalizer["消息信封归一化 & 渠道出域脱敏守卫 (ChannelEgressGate)"]
        SessionMgr["会话串行车道队列 (Session Lanes)"]
        Scheduler["持久化调度引擎 (Cron / Heartbeat / 休眠合并补偿 / Outbox)"]
    end

    subgraph L3_Cognitive["3. 智能体认知运行时 (Agent Runtime Core)"]
        CtxBuilder["动态上下文组装器 + 隐私污点水位追踪器"]
        AgentLoop["ReAct + Plan 确定性状态机"]
        SubagentMgr["子智能体派生池 (Isolated Workers)"]
        Compactor["隐私感知滑动摘要压缩器"]
    end

    subgraph L4_Memory["4. 分层记忆与知识引擎 (Memory & Knowledge Engine)"]
        ProfileMD["白盒画像热加载 (SOUL.md / USER.md)"]
        HybridSearch["RRF 混合检索引擎 (BM25 + Cosine + 时间衰减)"]
        Consolidator["异步事实提取与睡眠整理 Worker"]
        SQLiteDB[("本地 SQLite 主库\n(WAL + FTS5 + sqlite-vec)")]
    end

    subgraph L5_Execution["5. 协议工具、回滚账本与审批护栏层 (Tooling & Guardrail Layer)"]
        SkillLoader["SKILL.md 渐进式技能加载器"]
        PolicyEngine["L0-L3 策略拦截 & Path Jail 物理路径沙箱"]
        MutationJournal["L1 写操作快照账本与三方冲突回滚器"]
        ApprovalHub["L2 子项级 CAS 审批中心 & 断电待核实恢复器"]
        ToolsAndMCP["内置工具 & MCP Client 连接池"]
    end

    subgraph L6_Models["6. 混合模型路由与预算锁层 (Hybrid Model Router)"]
        PrivacyGate["STRICT_LOCAL 硬隔离网关 & SENSITIVE 掩码器"]
        QuotaLedger["预冻结预算账本 (预警软线 + 零超支硬上限 + 优先级抢占)"]
        CloudProviders["云端模型 (Anthropic / OpenAI / Gemini / DeepSeek)"]
        LocalOllama["本地推理与向量 (Ollama / 本地 ONNX Embedding)"]
        NetAuditor["网关出站公网审计拦截器 (OutboundNetworkAuditor)"]
    end

    L1_Access <--> Auth
    Auth <--> Normalizer
    Normalizer <--> SessionMgr
    Scheduler --> SessionMgr
    SessionMgr <--> AgentLoop
    AgentLoop <--> CtxBuilder
    AgentLoop --> SubagentMgr
    AgentLoop --> Compactor
    CtxBuilder <--> ProfileMD
    CtxBuilder <--> HybridSearch
    HybridSearch <--> SQLiteDB
    Consolidator <--> SQLiteDB
    AgentLoop --> SkillLoader
    AgentLoop --> PolicyEngine
    PolicyEngine --> MutationJournal
    MutationJournal <--> SQLiteDB
    PolicyEngine --> ApprovalHub
    ApprovalHub <--> SQLiteDB
    ApprovalHub <--> Normalizer
    PolicyEngine --> ToolsAndMCP
    AgentLoop --> PrivacyGate
    PrivacyGate --> QuotaLedger
    QuotaLedger --> LocalOllama
    QuotaLedger --> NetAuditor
    NetAuditor --> CloudProviders
```

### 2.2 端到端核心交互时序（多目标子项审批 + 断电保护闭环）

以下时序展示了 PRD 场景 4（同时触发“删 4 个文件 + 发 1 封邮件”，用户在手机端仅拒绝删第 2 个文件）的精确原子流转：

```mermaid
sequenceDiagram
    autonumber
    actor User as 用户 (飞书手机端)
    participant Adapter as 飞书 Adapter
    participant Loop as Agent Loop 状态机
    participant Hub as ApprovalHub & SQLite WAL
    participant Tools as 文件回收站 & 邮件 MCP

    User->>Adapter: "清理下载目录旧安装包，并给王总发下周会议确认邮件"
    Adapter->>Loop: 归一化进入 main 串行车道执行
    Loop->>Loop: L0 扫描列出 4 个待删文件与邮件草稿
    Loop->>Hub: 拦截 L2 动作，拆解为 5 个独立子项 (item_1..4 删文件, item_5 发邮件)
    Note over Hub: 计算每个子项的规范化 payload_hash 并落盘 PENDING
    Hub->>Adapter: 推送多选交互审批卡片 (默认全选，可逐项取消)
    User->>Adapter: 取消勾选 item_2 (第2个文件)，点击【提交审批】
    Adapter->>Hub: CAS 原子更新: item_1,3,4,5=APPROVED, item_2=REJECTED
    Note over Hub: 若用户在 Web 端重复点击，CAS 影响行数为 0 直接幂等忽略
    Hub->>Hub: 执行 item_1,3,4 前落盘 DISPATCHING -> 移入 trash/ -> 更新 SUCCEEDED
    Hub->>Hub: 执行 item_5 前落盘 DISPATCHING (含 idempotency_key)
    Hub->>Tools: 调用 send_email(王总)
    alt 正常收到发信回执
        Tools-->>Hub: 返回 message_id
        Hub->>Hub: 更新 item_5 = SUCCEEDED
        Hub-->>Loop: 汇总结果 (1,3,4 已删, 2 用户拒绝保留, 邮件已发 1 次)
    else 请求发出后断电崩溃，重启未见回执
        Hub->>Hub: 启动自检发现 item_5 停留在 DISPATCHING -> 转为 PENDING_VERIFICATION
        Hub->>Adapter: 推送告警卡片：【待核实】断电前已发出发信请求但回执未知，绝不自动重发
    end
```

---

## 3. 核心技术栈清单（Tech Stack Matrix）

| 领域模块 | 选型组件 / 库 | 版本基线 | 选型说明与职责 |
| :--- | :--- | :--- | :--- |
| **运行时与包管理** | **Node.js LTS** + **pnpm** + **Turborepo** | Node `>= 22.x` | 原生支持现代 ES 特性、稳定的原生插件生态（`better-sqlite3` 零兼容问题），Monorepo 高效构建。 |
| **类型与配置校验** | **TypeScript** + **Zod** | TS `5.7+` / Zod `3.24+` | 全链路严格类型检查；用同一份 Zod Schema 同时生成运行时校验、配置文件 Schema 与 LLM Tool JSON Schema。 |
| **网关通信层** | **Hono** + **ws** | Hono `4.x` | 极轻量、零冗余依赖、完美契合 Web Standards，同时暴露 REST API、SSE 流与 WebSocket 控制通道。 |
| **LLM 统一协议层** | **Vercel AI SDK Core (`ai`)** | `4.x / 5.x` | 屏蔽 OpenAI / Anthropic / Google / Ollama 流式输出与 Tool Calling 格式差异，保持核心编排层干净。 |
| **工具协议标准** | **`@modelcontextprotocol/sdk`** | 官方最新稳定版 | 标准 MCP Client 与 Server 实现，支持 `StdioClientTransport` 与 `StreamableHTTPClientTransport`。 |
| **本地数据库与检索** | **`better-sqlite3`** + **`sqlite-vec`** + **Drizzle ORM** | SQLite `3.46+` | 同步高性能 C++ 绑定（单进程内零竞态开启原子事务）；`FTS5` 负责精确词法检索，`sqlite-vec` 负责本地 KNN 向量检索。 |
| **本地差异与快照** | **`diff` (jsdiff)** + **Node `crypto` SHA-256** | `7.x` | 计算标准 Unified Diff 供前端渲染，基于 SHA-256 内容寻址存储修改前文件快照以支撑 L1 撤销与冲突比对。 |
| **本地 Embedding** | **Ollama (`nomic-embed-text` / `bge-m3`)** 或 **`@huggingface/transformers`** | ONNX 本地量化 | 默认零 API 成本本地向量化，确保含 `STRICT_LOCAL` 记忆建库与检索全程零公网请求。 |
| **IM 渠道接入** | **`grammy`** (Telegram) + **`@larksuiteoapi/node-sdk`** (飞书) | 官方推荐版 | 飞书采用 **WebSocket 长连接模式（WSClient）**，Telegram 采用 Long Polling，家庭内网无需公网 IP 即可双向收发与卡片审批。 |
| **实时邮箱监听 (`v1.1`)** | **`imapflow`** + **`mailparser`** | 纯 TS/JS 稳定版 | 零原生 C++ 编译依赖；原生支持 `IMAP IDLE` 长连接实时推送、`UIDVALIDITY` 校验、TLS 安全连接及多编码（UTF-8/GBK）MIME 正文解析，兼容 QQ / 163 / Gmail / Outlook / 企业邮箱。 |
| **定时与任务调度** | **`croner`** + 自研持久化补偿器 | `9.x` | `croner` 负责在线内存触发，配合 SQLite 持久化调度水位线处理合盖休眠、跨天关机合并补发与断网退避重试。 |
| **前端 Web 控制台** | **React 19** + **Vite** + **Tailwind CSS v4** + **shadcn/ui** + **Zustand** | 现代轻量栈 | 编译后静态产物直接由网关 Hono 进程内嵌托管（生产环境无需单独部署 Nginx）。 |
| **日志、观测与测试** | **Pino** + **Vitest** + **Playwright** | - | Pino 结构化脱敏日志；Vitest 承载单元测试与 34 题黄金评测集自动化回归。 |

---

## 4. 工程目录与运行时数据目录设计

严格实行**“代码逻辑目录（Code Repo）”**与**“用户数字资产目录（User Home State）”**完全解耦设计，升级代码绝不污染个人数据。

### 4.1 Monorepo 代码仓库结构 (`e:/Code/PepsiDot`)

```text
PepsiDot/
├── apps/
│   ├── gateway/                 # 核心常驻守护进程入口（组装模块、调度补偿、托管静态 Web、出站网络审计）
│   ├── web/                     # React 本地控制台前端（对话台、右侧历史栏、Diff 撤销器、记忆宫殿、已连接应用页、Trace 大盘）
│   └── cli/                     # 命令行控制工具 (`pepsidot init | start | chat | daemon | doctor`)
├── packages/
│   ├── shared/                  # 跨前后端共享的 Zod Schemas、消息协议、隐私与权限枚举、错误码
│   ├── core/                    # 认知内核：AgentLoop 状态机、隐私污点水位追踪器、ContextBuilder、Compactor
│   ├── router/                  # 混合模型路由器、STRICT_LOCAL 硬隔离门禁、预冻结预算账本、敏感实体掩码器
│   ├── memory/                  # SQLite Schema (v1~v5 迁移)、会话持久化、FTS5+sqlite-vec 混合检索、Markdown 同步器、记忆整合任务
│   ├── tools/                   # 内置核心工具、L1 快照回滚账本、L2 子项级 ApprovalHub、MCP Host、SKILL 引擎
│   ├── channels/                # 渠道插件与出域脱敏守卫：ChannelEgressGate、Web、Telegram、Feishu
│   └── connectors/              # (v1.1) 已连接应用注册表 (ConnectorRegistry)、IMAP 实时邮箱监听与零工具摘要提取器
├── docs/                        # 项目核心文档 (PRD.md, ARCHITECTURE.md, ROADMAP.md)
├── evals/                       # 分阶段渐进累积的 Golden Eval Suite 自动化评测集 (8 -> 18 -> 28 -> 34 题)
├── scripts/                     # 跨平台守护进程安装脚本与真机灾备恢复校验脚本
├── pnpm-workspace.yaml
├── turbo.json
└── package.json
```

### 4.2 用户本地数据与工作区目录 (`~/.pepsidot/`)

```text
~/.pepsidot/                     # 单一可移植资产包（备份此目录到新机器 5 分钟满血恢复）
├── config.yaml                  # 全局主配置（模型槽位、隐私路径规则、IM 出域策略、预警线/硬上限预算）
├── SOUL.md                      # 智能体人格、沟通语气与行为底线（人类可读可改）
├── USER.md                      # 主人画像、职业背景、核心人脉、固定偏好
├── HEARTBEAT.md                 # 周期性心跳巡检事项清单
├── skills/                      # 已安装与自沉淀的技能包目录
├── data/
│   ├── pepsidot.db              # SQLite 核心数据库 (WAL 模式：会话、记忆、快照账本、审批子项、调度水位、账单、知识库索引)
│   ├── snapshots/               # L1 写操作前置文件快照池（按 SHA-256 内容寻址去重存储，支撑一键撤销）
│   ├── trash/                   # L1 撤销新建文件及 L2 删除文件的安全软删除回收区（默认保留 30 天可恢复）
│   ├── transcripts/             # 按日期归档的 JSONL 原始对话流备份
│   └── browser-profile/         # Playwright 独立隔离浏览器 Profile（不复用系统主浏览器，backup 默认排除）
├── logs/                        # 自动轮转的脱敏运行日志
└── workspace/                   # 默认授权给智能体读写的沙箱工作目录（L1 安全区）
    └── inbox/                   # 二期飞书/Telegram 入站附件落盘目录（按 YYYYMMDD 归档，上限 10 MiB）
```

---

## 5. 核心子系统深度设计

### 5.1 网关控制平面、会话车道与渠道出域脱敏守卫

#### 1. 会话串行车道、入站幂等去重与运行中消息语义
- **串行车道（Session Lanes）**：每个 `sessionKey`（如 `main`、`private`、`cron:morning-briefing`）绑定独立 FIFO 内存队列，单会话严格串行防上下文竞态，跨会话互不阻塞。
- **入站消息幂等去重（At-Least-Once 防重跑）**：飞书 WSClient 与 Telegram Long Polling 在断线重连时可能重投同一 `message_id`。网关在消息进入防抖队列前先写 SQLite `channel_dedup(channel, external_message_id, received_at)`（联合主键），冲突即直接静默丢弃。
- **防抖合并与运行中消息规则**：
  - **空闲态连发防抖（`800ms`）**：仅合并空闲态下同一发送者连续发送的纯文本短消息；遇到 `/stop`、`/cancel` 或携带附件的消息立即截断防抖窗口即时处理。
  - **运行中消息语义**：当前会话有 Turn 运行时，新到达的普通文本消息默认进入 `SessionLane` 排队等待下一轮（保持回合语义清晰）；仅显式发送 `/steer <补充内容>`（或 Web 端点击【追加补充】）时注入当前运行中 Turn；`/stop`、`/cancel` 永远走旁路高优通道立即触发 `AbortController.abort()`。
  - **等待 L2 审批期间防干等**：若当前 Turn 挂起等待审批，用户发来新普通消息时网关即时回复轻量提示（告知待审批单剩余有效时间及 `/cancel` 取消指令），不让手机端黑屏干等。
- **IM 入站附件落盘边界（`v0.6`）**：手机端发来的文件按 `workspace/inbox/YYYYMMDD/<msg_id>-<sanitized_name>` 经 `Workspace.resolve` 路径净化落盘，单附件大小上限 `10 MiB`。其中 `<= 512 KiB` 的 UTF-8 文本/代码/Markdown 文件可直接用 `read_file` 读取并触发 `privacy_rules` 校验；图片（PNG/JPG/WebP）与非文本大文件二期默认落盘并返回路径元信息，不强绑定云端多模态 Vision。

#### 2. 跨公网 IM 渠道出域守卫（`ChannelEgressGate`）
当用户在飞书或 Telegram 上查询本地私密笔记时，即使本地推理零上云，回复若原样发给飞书服务器也会造成第三方平台留存泄露。所有出站消息（含文本与文件附件）在进入 `ChannelAdapter.send()` 前必经 `ChannelEgressGate`，并写入 `outbound_audit`（`kind = 'channel_im'`）：

```typescript
// packages/channels/src/egress-gate.ts
const POINTER_NOTICE =
  '🔒 已在本地完成私密内容检索与处理。因触发 STRICT_LOCAL 出域保护，正文、摘要与附件未发送至当前 IM 渠道，请打开本地 Web 控制台查看完整结果。';

export function filterOutboundByPrivacy(params: {
  turnWatermark: PrivacyLevel;
  channel: ChannelType;
  rawReply: string;
  attachments?: string[];
  localRedactedSummary?: string | null; // 由本地 Ollama 单独生成的脱敏摘要（剥离原文敏感值）
  egressPolicy?: 'pointer_only' | 'summary_only' | 'allow_full';
}): OutboundPayload {
  const { turnWatermark, channel, rawReply, attachments = [], localRedactedSummary, egressPolicy = 'pointer_only' } = params;

  // 本地回环渠道（Web 控制台 / 本地 CLI）不受第三方公网传输限制
  if (channel === 'web' || channel === 'cli' || turnWatermark !== 'STRICT_LOCAL') {
    return { mode: 'full', text: rawReply, attachments };
  }

  // STRICT_LOCAL 回合通过第三方公网 IM 外发时，默认一律剥离本地文件附件（attachments = []）
  if (egressPolicy === 'pointer_only') {
    return { mode: 'redacted_pointer', text: POINTER_NOTICE, attachments: [] };
  }

  // 仅发脱敏摘要档：必须使用独立生成的 localRedactedSummary；生成失败/为空时安全回退为 pointer_only
  if (egressPolicy === 'summary_only') {
    const cleanSummary = localRedactedSummary?.trim();
    if (!cleanSummary) {
      return { mode: 'redacted_pointer', text: POINTER_NOTICE, attachments: [] };
    }
    return { mode: 'summary_only', text: `[🔒 私密摘要外发审计]\n${cleanSummary}`, attachments: [] };
  }

  // 显式允许全文档：仅在用户配置 allow_full 时放行正文（仍禁止自动上传命中私密规则的文件附件）
  return { mode: 'allow_full', text: `[🔒 私密全文外发审计]\n${rawReply}`, attachments: [] };
}
```
- **IM 端 L1 变更展示边界**：手机 IM 端触发 L1 文件修改后，网关仅推送改动文件路径、增删行数与精简 Diff 摘要（引导至本地 Web 控制台）；一键撤销与脏文件三方冲突对比统一在本地 Web 控制台完成。

---

### 5.2 智能体认知内核与单向隐私污点传播（Taint Propagation）

认知内核采用确定性有限状态机，并在整个 Turn 生命周期内维护一个**单向只升不降的隐私水位寄存器（`turnPrivacyWatermark`）**：

```mermaid
stateDiagram-v2
    [*] --> AssembleContext: 收到请求，计算初始隐私水位 (输入/会话/命中记忆最大值)
    AssembleContext --> CompactContext: Token > 75% 窗口上限 (压缩模型继承当前隐私水位!)
    CompactContext --> PlanAndGenerate
    AssembleContext --> PlanAndGenerate

    PlanAndGenerate --> FinalizeTurn: 纯文本回复
    PlanAndGenerate --> InterceptToolCalls: 输出 1..N 个 ToolCall

    InterceptToolCalls --> BlockedByPolicy: L3 禁区 或 STRICT_LOCAL 下调公网工具
    BlockedByPolicy --> PlanAndGenerate: 返回阻断原因

    InterceptToolCalls --> SuspendedForApproval: 命中 L2 拆分子项挂起审批
    SuspendedForApproval --> ExecuteTools: 存在已批准子项
    SuspendedForApproval --> PlanAndGenerate: 全部拒绝或附修改意见

    InterceptToolCalls --> ExecuteTools: L0 只读 / L1 写前打快照后执行
    ExecuteTools --> UpgradeTaint: 若读取了 STRICT_LOCAL 文件，水位立即升至 STRICT_LOCAL
    UpgradeTaint --> PlanAndGenerate: 剥离远程公网工具后继续下一轮推理 (步数 < 25)

    FinalizeTurn --> EgressAndPostProcess: 经 ChannelEgressGate 过滤下发回复
    EgressAndPostProcess --> [*]: 异步提取记忆 (继承本轮最高隐私水位，强制本地向量化)
```

- **精准触发与跨回合私密隔离（一期升级至二期关键收敛）**：
  1. **按实际访问/命中精准染色（取消工作区全盘预扫误伤）**：保留 `workspace.isPrivate(path, body)` 规则，但**不再因为工作区某处存放了私密文件就把无关公开回合全局标为 `STRICT_LOCAL`**。仅当本轮用户输入显式私密、画像标为私密、工具实际触碰私密文件/目录，或记忆检索命中 `STRICT_LOCAL` 记忆时触发 `taint()`；同一模型响应内严格先执行本地读写再执行外部工具，确保零并发泄露。
  2. **本轮衍生数据同级保护**：一旦本轮水位为 `STRICT_LOCAL`：① 后续所有推理轮次、② `CompactContext` 摘要生成、③ `AsyncPostProcess` 事实提取与 Embedding 计算，**100% 强制路由至本地 Ollama**；④ 本回合动态卸载公网联网工具及远程 MCP。
  3. **`main` 主会话跨回合隔离（防永久锁死手机端）**：`store.messages(session, currentPrivacy)` 组装公开新回合历史时，**自动过滤 `turns.privacy = 'STRICT_LOCAL'` 的历史回合原文与私密压缩摘要**。既确保私密对话绝不会借由后续公开回合的历史上下文泄露上云，又保证一次私密查询后 `main` 手机端公开对话与 L2 审批依然可用；需持续追问私密上下文时切入独立 `private` 会话或 Web 持续私密模式。

#### 5.2.1 只读并行子智能体委派协议（`delegate_subagent`）
- **双向隐私传播（继承 + 反向回流）**：子智能体启动时继承父 Turn 当前最高隐私水位（父为 `STRICT_LOCAL` 时子进程立即锁死本地 Ollama 且禁联网/远程 MCP）；子任务执行途中若触碰 `STRICT_LOCAL` 或 `SENSITIVE` 文件/笔记切片，其结果返回父会话前必须**同步触发 `parent.upgrade(child.privacy)` 反向升级父 Turn 水位**（并合并进父 Turn 的内存 `PiiVault`），杜绝父会话把包含私密内容的子报告发往云端。
- **确定性护栏与预算协同**：
  - **仅限 L0 只读工具集**：子智能体禁止调用任何 L1/L2 写工具、`memory_store` 或 `skill_save`，且**硬性禁止嵌套调用 `delegate_subagent`（最大深度 = 1）**。
  - **配额与生命周期**：单次委派最多并行 `3` 个子任务；单子任务硬上限 `max_steps <= 8`、`timeout <= 60s`、返回报告截断 `<= 4,000` 字；优先级固定 **`P1`** 共享同一 `BudgetLedger`（自动受日/月硬上限约束并让位于 5% `P0` 交互保留池）；绑定父 Turn `AbortSignal`，用户中断时瞬间级联终止所有子任务。
  - **上下文干净隔离**：子智能体完整过程消息不写入主会话 `transcript`，仅将子任务耗时、模型花费与精炼结论记入父 Turn `turn_traces`。

---

### 5.3 四层记忆架构与 RRF 混合检索引擎

#### 5.3.1 四层记忆模型映射

| 层级 | 存储介质 | 读写机制 | 解决的核心问题 |
| :--- | :--- | :--- | :--- |
| **L1 核心身份记忆** | `~/.pepsidot/SOUL.md` & `USER.md` | 常驻固定前缀（最大化命中 KV Cache），文件监听热重载 | 我是谁？主人是谁？长期核心偏好是什么？ |
| **L2 工作记忆** | 内存态 + `messages` + `session_summaries` | 滑动窗口 + 继承隐私水位的检查点摘要 | 当前正在干的这件事进展到哪一步了？ |
| **L3 情景与语义记忆** | SQLite `memories` + `memories_fts` + `memories_vec` | 异步原子事实提取 + 冲突状态流转 + RRF 混合检索 | 过去聊过的项目细节、人脉信息或已演进的习惯是什么？ |
| **L4 程序性记忆** | `~/.pepsidot/skills/*/SKILL.md` | 目录索引常驻，命中意图按需加载全文 SOP | 这类特定任务主人的标准办事流程是什么？ |

#### 5.3.2 SQLite 记忆 Schema、`user_version: 1 -> 2` 迁移与中文短词检索设计

一期已固化 `PRAGMA user_version = 1`（`turns`、`transcript`、`workspace_mutations`、`approval_tickets`、`approval_items`、`outbound_audit`）。二期通过幂等增量迁移升级至 **`PRAGMA user_version = 2`**：

```sql
-- 1. 一期既有表增量扩展
ALTER TABLE turns ADD COLUMN extract_status TEXT NOT NULL DEFAULT 'pending'; -- pending | processing | done | skipped
ALTER TABLE approval_tickets ADD COLUMN expires_at INTEGER NOT NULL DEFAULT 0;
ALTER TABLE approval_items ADD COLUMN decided_by_channel TEXT;
ALTER TABLE approval_items ADD COLUMN decided_at INTEGER;
ALTER TABLE approval_items ADD COLUMN idempotency_key TEXT;
ALTER TABLE approval_items ADD COLUMN result_summary TEXT;

-- 2. IM 入站消息幂等去重表
CREATE TABLE IF NOT EXISTS channel_dedup (
  channel TEXT NOT NULL,
  external_message_id TEXT NOT NULL,
  received_at INTEGER NOT NULL,
  PRIMARY KEY (channel, external_message_id)
);

-- 3. 长期记忆主表（原子事实、偏好、人脉、事件）
CREATE TABLE IF NOT EXISTS memories (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK(kind IN ('fact', 'preference', 'episode', 'person', 'todo_context')),
  content TEXT NOT NULL,                  -- 独立无指代歧义的原子陈述句
  tokens_cjk TEXT NOT NULL,               -- CJK 2-gram + 单字/英文词元预处理索引串（解决 trigram 搜不到 2 字中文词问题）
  privacy_level TEXT NOT NULL DEFAULT 'STANDARD' CHECK(privacy_level IN ('PUBLIC', 'STANDARD', 'SENSITIVE', 'STRICT_LOCAL')),
  importance REAL NOT NULL DEFAULT 0.5,
  source_turn_id TEXT REFERENCES turns(id),
  status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active', 'superseded', 'archived')),
  superseded_by TEXT,
  access_count INTEGER NOT NULL DEFAULT 0,
  last_accessed_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

-- 4. 支持 1-2 字中文短词与英文精确词元的 FTS5 全文表（零外部 C++ 分词器依赖）
CREATE VIRTUAL TABLE IF NOT EXISTS memories_fts USING fts5(
  tokens_cjk,
  content='memories',
  content_rowid='rowid',
  tokenize='unicode61 remove_diacritics 2'
);

-- 5. Embedding 模型元数据表（记录模型与维度；切换模型维度变化时自动重建 memories_vec 并重算向量）
CREATE TABLE IF NOT EXISTS memory_meta (
  key TEXT PRIMARY KEY,                   -- embedding_model | embedding_dim
  value TEXT NOT NULL
);

-- 6. 本地向量虚拟表（维度按 config.yaml 中 ollama.embedding_model 实际探测值创建，如 nomic-embed-text=768 / bge-m3=1024）
CREATE VIRTUAL TABLE IF NOT EXISTS memories_vec USING vec0(
  memory_id TEXT PRIMARY KEY,
  embedding FLOAT[768]
);
```

- **解决 `FTS5 trigram` 搜不到 2 字中文词（如“王总”“周报”“预算”）**：写入 `memories.tokens_cjk` 与构建查询串时，采用纯 TS 预处理函数将连续中文切分为相邻 **2-gram**（`>= 2` 字）并保留英文/数字原词元（如 `"给王总发周报"` → `"给王 王总 总发 发周 周报"`），配合 `unicode61` 分词器，零外部依赖即可 100% 精准命中 1–2 字人名、短语与英文专有名词。
- **Embedding 配置与维度变更自愈**：`config.yaml` 的 `ollama` 节新增 `embedding_model`（默认 `nomic-embed-text`，回环走 `ollama_embed`）；可选启用进程内 `@huggingface/transformers` 本地 ONNX 模型。启动检测 `memory_meta` 中模型名或维度变更时，自动重建 `memories_vec` 并在后台批量重算。

#### 5.3.3 混合检索评分、异步持久化提取与防注入约束
对查询 $q$，分别从 `memories_vec`（本地向量）与 `memories_fts`（CJK 2-gram + 英文 BM25）各取 Top-30 候选，计算倒数秩融合（RRF）并叠加时间新鲜度与重要度（默认权重 $\alpha = 0.65, \beta = 0.20, \gamma = 0.15, k = 60$，低于最低相关度阈值 `minScore` 的噪音候选直接截断丢弃，单轮注入总预算上限 `2,000 Tokens`）：

$$
\text{Score}(m, q) = \alpha \cdot \left( \frac{1}{k + \text{rank}_{\text{vec}}(m)} + \frac{1}{k + \text{rank}_{\text{fts}}(m)} \right) + \beta \cdot \text{Importance}(m) + \gamma \cdot e^{-\lambda \cdot \Delta t_{\text{days}}(m)}
$$

- **隐私联动与离线阻断精确边界（Fail-Closed）**：即使本轮用户未指定任何私密文件，只要进程内同步执行的 `memories_fts`（无需 Ollama 即可运行）或可用的本地向量检索 Top-K 命中任一条 `privacy_level = 'STRICT_LOCAL'` 的记忆，组装器**立即将当前 Turn 的 `turnPrivacyWatermark` 锁定升级为 `STRICT_LOCAL`**。若此时本地 Ollama 离线，路由器**直接阻断本轮并提示启动本地模型**，严禁跳过私密记忆发往云端（云端调用数严格为 `0`）。（注：若未启用进程内 ONNX Embedding 且 Ollama 离线，离线阻断由 `memories_fts` 词法索引兜底；如需“断 Ollama 仍可纯语义拦截零字面重叠的私密记忆”，开启进程内 ONNX Embedding 模式即可。）
- **持久化异步提取与防污染**：每轮结束后不阻塞主回复，后台 Worker 扫描 `turns.status = 'finished' AND extract_status = 'pending'` 进行原子事实提取与高相似冲突更新（旧偏好标为 `superseded`），进程重启自动续跑不丢任务。若 Turn 为 `STRICT_LOCAL` 且 Ollama 离线，保持 `extract_status = 'pending'` 等待本地模型恢复，绝不降级调用云端提取。
- **记忆防间接提示词注入与工具分级**：召回记忆注入上下文时统一包裹 `<recalled_memory_data>...</recalled_memory_data>` 数据隔离标签，系统指令明确禁止执行记忆文本内的命令或提权指令；显式记忆工具定级为 `memory_search`（**L0**）、`memory_store`（**L1**，可在记忆宫殿检视与删除）；在记忆宫殿将某条记忆隐私上调为 `STRICT_LOCAL` 时同步失效关联检索缓存。

#### 5.3.4 外部本地知识库独立索引（`PRAGMA user_version: 3 -> 4`）与夜间分桶睡眠整理

为避免几千段外部 Obsidian Markdown 切片污染原子 `memories` 表及记忆宫殿，四期通过 **`PRAGMA user_version: 3 -> 4`** 建立独立只读知识库索引表与夜间整理可逆账本：

```sql
-- 1. 挂载的外部 Markdown 知识库文件追踪表（基于 mtime + sha256 增量同步）
CREATE TABLE IF NOT EXISTS vault_files (
  id TEXT PRIMARY KEY,
  mount_id TEXT NOT NULL,                 -- 对应 config.yaml 中 vaults[].id
  rel_path TEXT NOT NULL,                 -- 相对挂载根的规范化路径
  mtime_ms INTEGER NOT NULL,
  sha256 TEXT NOT NULL,
  privacy_level TEXT NOT NULL CHECK(privacy_level IN ('PUBLIC', 'STANDARD', 'SENSITIVE', 'STRICT_LOCAL')),
  indexed_at INTEGER NOT NULL,
  UNIQUE (mount_id, rel_path)
);

-- 2. 知识库切片主表（按 Markdown 标题 + 800 字滑窗 / 120 字重叠切分）
CREATE TABLE IF NOT EXISTS vault_chunks (
  id TEXT PRIMARY KEY,
  file_id TEXT NOT NULL REFERENCES vault_files(id) ON DELETE CASCADE,
  chunk_index INTEGER NOT NULL,
  heading TEXT NOT NULL DEFAULT '',       -- 所属标题路径，用于生成 vault_id:rel/path.md#Heading 引用
  content TEXT NOT NULL,
  tokens_cjk TEXT NOT NULL,
  privacy_level TEXT NOT NULL CHECK(privacy_level IN ('PUBLIC', 'STANDARD', 'SENSITIVE', 'STRICT_LOCAL'))
);

-- 3. 知识库 FTS5 词法索引（与 memories_fts 同款 CJK 2-gram + unicode61）
CREATE VIRTUAL TABLE IF NOT EXISTS vault_chunks_fts USING fts5(
  tokens_cjk,
  content='vault_chunks',
  content_rowid='rowid',
  tokenize='unicode61 remove_diacritics 2'
);

-- 4. 知识库独立向量虚拟表（维度跟随 memory_meta 中 embedding_dim 同步创建/重建）
CREATE VIRTUAL TABLE IF NOT EXISTS vault_chunks_vec USING vec0(
  chunk_id TEXT PRIMARY KEY,
  embedding FLOAT[768]
);

-- 5. 夜间深度睡眠记忆整理日志表（支持一键回溯与非破坏性恢复）
CREATE TABLE IF NOT EXISTS consolidation_runs (
  id TEXT PRIMARY KEY,
  privacy_bucket TEXT NOT NULL CHECK(privacy_bucket IN ('PUBLIC_STANDARD', 'SENSITIVE', 'STRICT_LOCAL')),
  started_at INTEGER NOT NULL,
  finished_at INTEGER,
  archived_ids_json TEXT NOT NULL,        -- 本次被归档合并的旧记忆 ID 列表（非物理删除，可一键恢复）
  created_ids_json TEXT NOT NULL,         -- 本次生成的综合洞察记忆 ID 列表
  status TEXT NOT NULL CHECK(status IN ('succeeded', 'skipped_budget', 'skipped_offline', 'failed', 'reverted'))
);

PRAGMA user_version = 4;
```

- **外部知识库配置与安全只读访问**：`config.yaml` 新增 `vaults: [{ id, path, privacy, include_globs }]`。每个切片的最终隐私取 `higherPrivacy(vault.privacy, fileFrontmatter, globalPrivacyRules)`；`vault_search` 与 `vault_read` 固定为 **L0 只读工具**（严禁放松 `Workspace` 写入沙箱），命中 `STRICT_LOCAL` 切片即刻触发 `upgrade('STRICT_LOCAL')`；跨机恢复后若原外部 `vault.path` 不存在，启动时记录清晰告警并跳过该挂载，绝不阻断网关启动。
- **夜间深度睡眠记忆整理（隐私分桶 + 非破坏性）**：
  - 复用三期调度器注册为内置 `P3` 低优任务（默认每日 `03:30`、`misfire_policy = 'skip'`、路由至 `fast` 槽位并在 80% 预警软线自动跳过付费整理）。
  - **严格按隐私桶隔离**：`PUBLIC_STANDARD`、`SENSITIVE`、`STRICT_LOCAL` 三个桶完全分批独立聚类，**严禁跨桶合并**；`STRICT_LOCAL` 桶强制仅由本地 Ollama 执行（离线记 `skipped_offline` 待次日）。
  - **非破坏性可逆**：零散重复的旧 `episode` 仅标为 `archived/superseded` 并记录于 `consolidation_runs`，支持在 Web 记忆宫殿查看每次整理记录并一键回滚恢复。

---

### 5.4 工具生态：分组按需 MCP 宿主与受控 `SKILL.md` 引擎

#### 5.4.1 两级工具暴露与元工具契约（防 Schema Token 膨胀）
- **常驻核心工具组**：保留高频基础工具及两个 **L0 元工具**：
  - `activate_skill({ name })`（**L0**）：读取 `~/.pepsidot/skills/<name>/SKILL.md` 全文注入当前回合上下文；加载前强校验 Frontmatter 的 `privacy_floor`（若当前回合为 `STRICT_LOCAL` 而技能依赖联网/外部 MCP，直接拒绝激活并说明原因）。
  - `enable_mcp_group({ server_name })`（**L0**）：当所有已配置 MCP Server 的工具总数超过阈值（默认 `> 12`）时，系统提示词仅列出各 Server 名称、简述与工具数；模型按需调用 `enable_mcp_group` 后，再将该 Server 的完整 Tool Schema 挂载入本轮后续步骤（`STRICT_LOCAL` 下严禁激活任何非本地远程 MCP）。
- **受控技能自沉淀（`skill_save`，保留一期 `skills/` 路径防护）**：
  - 维持一期 `Workspace.protectedPaths` 对 `~/.pepsidot/skills/` 的 L3 硬拦截不变，普通 `write_file` 严禁直接修改技能目录。
  - 新增专用受控工具 **`skill_save({ name, description, privacy_floor, body })`（定级 L2）**：校验技能名正则（`^[a-z0-9][a-z0-9-]{0,40}$`），生成标准 `SKILL.md` Diff 预览推送至审批单，经用户人工批准后由网关受控写入 `~/.pepsidot/skills/<name>/SKILL.md`。**硬安全红线**：仅允许写声明式 Markdown，严禁写任意可执行脚本绕过命令白名单；若当前回合读取过 `<untrusted_external_content>`（网页或 Webhook），审批卡片强制高亮风险提示，防止外部恶意网页静默植入持久化技能。
- **官方 5 个种子技能**：`morning-briefing`、`article-archiver`、`git-weekly-report`、`workspace-organizer`、`deep-research`，均基于内置工具与可选 MCP 设计，无外部第三方账号配置时亦可本地降级跑通。

#### 5.4.2 受控 Playwright 浏览器沙箱与人工接管协议（`BROWSER_HANDOFF`）
- **隔离 Profile 与 SSRF 硬防线**：浏览器实例强制绑定 `~/.pepsidot/data/browser-profile/`（**严禁复用宿主机日常 Chrome/Edge 主 Profile**）；导航前强制执行与 `web.ts` 一致的 SSRF 拦截规则，禁止访问 `127.0.0.1` / `[::1]` / 私有局域网段（如 `192.168.x.x`、`10.x.x.x`）及 `file://` 本地协议。
- **隐私与注入约束**：页面 Accessibility Snapshot 与正文提取结果一律包裹 `<untrusted_external_content>`；**`STRICT_LOCAL` 回合动态禁启全部浏览器工具**；`SENSITIVE` 回合**严禁向网页输入框或 URL 参数回填 `PiiVault` 敏感原值**。
- **分级操作与强接管中断**：打开公开页面与读取快照定级 **L0**，表单提交/按钮写操作定级 **L2 审批**；检测到登录页、支付网关页或人机验证（CAPTCHA / Turnstile）时，**立即中止自动化操作并返回 `BROWSER_HANDOFF` 挂起状态**，通知用户在可见浏览器窗口人工完成后再继续。

---

### 5.5 混合模型路由器、`SENSITIVE` 可逆脱敏、双线预算锁与公网审计器

#### 5.5.1 多槽位路由决策流与 `config.yaml` 三期扩展
`config.yaml` 新增 `slots`（`main` / `fast` / `heartbeat` / `private` 槽位及有序 Fallback 链）、`pricing`（每个云模型的 `input_per_1m` / `output_per_1m` / `cached_input_per_1m` 单价表）、`budget`（`daily_hard_cap_usd`、`monthly_hard_cap_usd`、`soft_warn_ratio: 0.8`、`interactive_reserve_ratio: 0.05`、`timezone: 'Asia/Shanghai'`）、`dnd` 与 `webhooks` 配置节。

```mermaid
flowchart TD
    Req["推理请求 (TaskSlot + Priority + PrivacyLevel)"] --> CheckPriv{"Privacy == STRICT_LOCAL?"}
    CheckPriv -- "是 (绝密污点)" --> LocalStrict["强制路由本地 Ollama\n(未启动则直接阻断报错，绝不上云)"]

    CheckPriv -- "否" --> CheckPrice{"已配云模型单价?"}
    CheckPrice -- "未配单价且开启硬上限" --> RejectUnpriced["拒绝未定价云模型放行\n(提示补齐 pricing 或切本地 Ollama)"]

    CheckPrice -- "已定价" --> CheckHardCap{"已消费 + 已冻结 + 本次最高费用(1.25×余量) > min(日上限, 月上限)?"}
    CheckHardCap -- "是 (> 硬上限，拒绝超支)" --> HardStopPaid["物理阻断一切付费云 API (含低价云模型与主会话)\n若本地 Ollama 可用则免费接管并标注，否则停机提示提额"]

    CheckHardCap -- "否 (<= 硬上限，额度够用)" --> CheckSoft{"已超预警软线 (80%) 或 进入最后 5% 保留池?"}
    CheckSoft -- "是且请求为后台任务 (P2/P3)" --> BgDowngrade["暂停付费调用：转本地免费 Ollama 或跳过/延后"]
    CheckSoft -- "否 或 请求为主会话 (P0)" --> MaskCheck{"Privacy == SENSITIVE?"}

    MaskCheck -- "是" --> Masker["内存态 PiiVault 正则脱敏 -> 发云端 -> 流式缓冲回填"]
    MaskCheck -- "否" --> Dispatch["优先级仲裁 Pre-Hold -> 按槽位+Fallback分发 -> 按 usage 实结退补"]
    Masker --> Dispatch
```

#### 5.5.2 `SENSITIVE` 可逆脱敏引擎（`PiiVault`、流式分片缓冲与回填红线）
- **严格偏序合并**：`PUBLIC < SENSITIVE < STRICT_LOCAL`。当会话命中 `privacy_rules_sensitive` 路径、`privacy: sensitive` Frontmatter、`privacy_level = 'SENSITIVE'` 记忆或检出手机号/身份证/银行卡/API Key 样式时升为 `SENSITIVE`；若同一回合同时命中 `STRICT_LOCAL`，**无条件取最高级 `STRICT_LOCAL` 锁死本地，绝不脱敏上云**。
- **内存态隔离与流式边界缓冲**：`PiiVault` 映射表（如 `<PHONE_1> -> 138xxxx0001`）**仅驻留当前 Turn 内存，回合结束立即销毁，严禁落盘进 `transcript`、日志或明文 Trace**。流式输出（`onText`）遇到 `<` 开头且匹配占位符前缀（如跨 chunk 拆分的 `<PH` + `ONE_1>`）时，启用最多 `24` 字符的短边界缓冲，凑齐完整占位符还原后再下发给前端/IM。
- **严格回填目标白名单（防工具参数回填泄密）**：仅允许对**返回给主人的最终回复文本**与**本地工具 / 经用户显式审批通过的 L2 工具参数**执行占位符回填；**严禁对 `web_fetch` 等公开联网查询工具的参数回填敏感原值**（保持占位符或直接拦截），杜绝云端模型借联网请求将敏感值外泄。

#### 5.5.3 预冻结账本（`usage_ledger`）与并发临界额度抢占机制
为彻底杜绝“设了 `\$3.00` 日硬上限，并发或估算误差跑成 `\$3.08`”的超支漏洞，同时确保最后一笔刚好够用的额度可正常花完，路由器采用单进程同步内存锁 + SQLite `usage_ledger` 持久化账本：
1. **未定价拒放、日/月双限与 `1.25×` 估算余量**：开启硬上限时，目标云模型必须在 `config.yaml` 的 `pricing` 中配置输入/输出单价（否则拒绝放行）。日预算与月预算均按 `budget.timezone`（默认 `Asia/Shanghai`）零点重置，每次校验取更严约束 `effectiveCap = min(dailyRemaining, monthlyRemaining)`。发出请求前计算本次最高预估费用 `maxCost = estimatedInputTokens * 1.25 * inputPrice + maxOutputTokens * outputPrice`（`1.25×` 余量覆盖中英文/JSON Tokenizer 差异）；仅当 **`spent + frozen + maxCost > hardCap`** 时拒绝放行；等于或小于上限（如剩 `\$0.02` 且 `maxCost = \$0.02`）则放行并持久化 `status = 'reserved'`，流结束后读取 `result.usage` 按真实账单 `actualCost` 更新为 `settled` 并退还差额。进程崩溃重启时，自动释放所有残留 `reserved` 冻结记录（并记审计告警）。
2. **全链路隐藏调用优先级归属与微批并发仲裁**：
   - 严格四级优先级：**`P0 用户主动交互主会话 (含回合内 Compactor 摘要压缩)` > `P1 用户派生子智能体` > `P2 Cron 定时任务` > `P3 Heartbeat 巡检与后台 FactExtractor 异步事实提取`**。
   - **双层并发保障**：常态下最后 `5%` 额度划为交互保护保留池，仅对 `P0` 开放（`P2/P3` 提前退让本地 Ollama 或暂停）；即使在 `interactive_reserve_ratio = 0` 的极端并发压测中，路由器内置**同步微批优先级仲裁队列（按 `P0 < P1 < P2 < P3` 排序出队）**，确保同一事件循环内 `main` 主会话与 `heartbeat` 后台巡检同时争抢最后 `\$0.02` 额度时，**`P0 主会话` 100% 胜出锁定该笔额度**，`P3` 自动降级至本地 Ollama 或记录 `SKIPPED_BUDGET_CAP` 跳过。

#### 5.5.4 网关出站公网审计器（`OutboundNetworkAuditor`）
在网关进程启动时统一收口封装 HTTP/HTTPS Agent 与 `fetch` 拦截层：
- **本地回环与私网白名单扩展（`v1.0.1`）**：允许 `kind ∈ {'ollama', 'ollama_summary', 'ollama_embed', 'local_llm', 'local_summary', 'local_embed'}` 且目标为 `127.0.0.1` / `[::1]`（或显式开启 `allow_private_lan: true` 后的 RFC1918 私有局域网端点，严格匹配配置 `origin` 且禁止重定向 `redirect: 'error'`）通过并记公网字节 `0`。
- **渠道出站审计（`kind = 'channel_im'`）**：飞书/Telegram 业务消息与卡片发送统一记入 `outbound_audit`（记录 `turn`、`privacy`、`egress_mode` 与外发字节数），确保自动化测试可精准断言 `STRICT_LOCAL` 回合下非 `channel_im` 公网请求字节数为 `0`，且 `channel_im` 绝不含私密原文特征串或本地附件。
- **硬阻断**：当上下文处于 `STRICT_LOCAL` 执行态时，除上述白名单外一切发往公网的 LLM/Embedding/Web/远程 MCP 连接直接在传输层抛错拦截并落盘审计。

#### 5.5.5 通用本地推理后端适配规范（`v1.0.1`：Strata / OpenAI-Compatible 解耦设计）

`v1.0.0` 原生将本地对话与向量强绑定于 Ollama 专属端点（`/api/show`、`/api/embed`、`/api/tags`）。为原生适配 **Strata（默认 `http://127.0.0.1:8080/v1`，专注千问等大型 MoE 生成推理且默认不内置 `/v1/embeddings`）** 以及 vLLM / llama.cpp / LM Studio 等本地引擎，`v1.0.1` 在完全向下兼容旧 `ollama` 配置的基础上，将**本地对话**与**本地向量**拆分为两个独立配置节：

1. **`config.yaml` 新增结构（以 Strata 默认千问配置为例）**：

```yaml
# 1. 本地对话后端（替代或并存旧 ollama 节；private 槽位与预算硬上限兜底均优先读此节）
local_llm:
  provider: openai_compatible        # ollama | openai_compatible
  base_url: http://127.0.0.1:8080/v1 # Strata 默认端口 8080；允许带 /v1 路径
  model: qwen                        # 支持 strata / qwen 或含斜杠的 HuggingFace ID（如 Qwen/Qwen3-...）
  api_key_env: STRATA_API_KEY        # 可选；Strata 本机默认免密，未配置时 SDK 传占位值 "not-needed"
  allow_private_lan: false           # 默认仅限本机回环；设为 true 后仅允许配置好的 RFC1918 私网 IP

# 2. 本地向量后端（与 local_llm 彻底解耦，解决 Strata 主进程无 /v1/embeddings 的问题）
local_embedding:
  provider: none                     # ollama | openai_compatible | none
  # 方案 A（默认零依赖）：设为 none -> 跳过向量化，由 SQLite CJK 2-gram FTS5 零报错承担记忆与 Vault 检索
  # 方案 B（搭配独立 Embedding 侧车如 llama-server）：
  # provider: openai_compatible
  # base_url: http://127.0.0.1:8081/v1
  # model: bge-m3
  # 方案 C（继续复用本机轻量 Ollama 跑向量）：
  # provider: ollama
  # url: http://127.0.0.1:11434
  # model: nomic-embed-text
```

2. **5 个核心模块改造边界（完全复用现有 `@ai-sdk/openai-compatible` 与隐私审计链）**：
   - **`packages/shared/config.ts`**：新增 `local_llm` 与 `local_embedding` Schema（未填写时自动从既有 `ollama` 节回退映射，100% 兼容旧配置）；放宽 `openai_compatible` 的 `base_url` 允许 `/v1` 路径及模型名允许 `/`；`slots.private.primary` 及各槽位 `modelChoice` 支持 `provider: 'local_openai'`（指向 `local_llm`）。
   - **`packages/router/models.ts`**：对 `provider: 'local_openai'` 跳过 Ollama 专属 `POST /api/show`，改为探活 `GET <base_url>/models`（失败降级试探 `GET <origin>/health`），通过 `@ai-sdk/openai-compatible` 直连 `POST <base_url>/chat/completions`（完整保留千问 OpenAI 兼容 Tool Calling 与流式输出）；`BudgetLedger` 将 `local_openai` 同等视为免费本地模型（费用 `0`、不受付费硬上限阻断）。
   - **`packages/router/embeddings.ts`**：按 `local_embedding.provider` 分发——`ollama` 保持 `/api/embed`；`openai_compatible` 走标准 `POST <base_url>/embeddings` 解析 `data[].embedding`；`none` 直接返回 `undefined` 让 `Memories` / `Vaults` 零报错平滑运行在 CJK 2-gram FTS5 模式（且 `rebuild()` 不再轮询刷错误日志）。
   - **`packages/router/network.ts`**：`OutboundNetworkAuditor` 扩展 `local_llm` / `local_summary` / `local_embed` 审计类别，严格比对配置 `localOrigin`，回环/已授权私网地址在 `STRICT_LOCAL` 下放行并计公网字节 `0`。
   - **`apps/cli/maintenance.ts`**：`pepsidot init` 支持选择本地引擎类型（`Strata / OpenAI 兼容` 或 `Ollama`）；`pepsidot doctor` 针对 `openai_compatible` 探测 `<origin>/health` 与 `<base_url>/models`，若 `local_embedding.provider === 'none'` 明确显示“向量已关闭，当前使用本地词法检索”。

---

### 5.6 主动调度引擎、`user_version: 2 -> 3` 迁移与后台安全边界

个人笔记本经常合盖休眠、周末关机或遇到路由器断网，单纯依赖内存 `setInterval` 或普通 Cron 必然漏跑或唤醒后疯狂刷屏。PepsiDot 设计了基于 SQLite 水位线的状态补偿调度器，并严格限制无人值守后台任务的权限天花板：

#### 5.6.1 SQLite `PRAGMA user_version: 2 -> 3` 增量迁移表结构

```sql
-- 1. 定时与周期任务表（含完整执行指令、目标推送渠道、权限上限与重试水位）
CREATE TABLE IF NOT EXISTS scheduled_jobs (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  kind TEXT NOT NULL CHECK(kind IN ('cron', 'once', 'heartbeat')),
  cron_expr TEXT,                                               -- once 任务可为空，使用 next_run_at
  timezone TEXT NOT NULL DEFAULT 'Asia/Shanghai',
  prompt TEXT NOT NULL,                                         -- 唤醒隔离会话时执行的完整任务指令
  session_key TEXT NOT NULL,                                    -- 隔离会话键，如 cron:morning-briefing
  target_channel TEXT NOT NULL DEFAULT 'all_im',                -- web | feishu | telegram | all_im
  permission_ceiling TEXT NOT NULL DEFAULT 'L1' CHECK(permission_ceiling IN ('L0', 'L1')),
  allow_l2_approval INTEGER NOT NULL DEFAULT 0,                 -- 0=默认禁 L2, 1=命中 L2 推手机审批且不阻塞主会话
  urgency TEXT NOT NULL DEFAULT 'normal' CHECK(urgency IN ('normal', 'urgent')),
  misfire_policy TEXT NOT NULL DEFAULT 'catchup_within_window', -- skip | catchup_once | catchup_within_window
  catchup_window_sec INTEGER NOT NULL DEFAULT 14400,            -- 默认 4 小时有效补偿窗
  requires_network INTEGER NOT NULL DEFAULT 1,
  next_run_at INTEGER NOT NULL,
  last_run_at INTEGER,
  next_retry_at INTEGER,
  retry_count INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active', 'paused', 'waiting_network', 'completed'))
);

-- 2. 调度执行历史表（支持可观测回放与 Heartbeat 冷却去重）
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
  outcome TEXT NOT NULL                                         -- succeeded | silent_ok | skipped_expired | skipped_budget | failed
);

-- 3. 出站投递箱（严格区分断网待补发 offline 与免打扰待合并 dnd！）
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

-- 4. 预算预冻结与实结账本（重启自动释放未完成 reserved 记录）
CREATE TABLE IF NOT EXISTS usage_ledger (
  id TEXT PRIMARY KEY,
  turn_id TEXT REFERENCES turns(id),
  slot TEXT NOT NULL,                                           -- main | fast | heartbeat | private
  priority TEXT NOT NULL CHECK(priority IN ('P0', 'P1', 'P2', 'P3')),
  provider TEXT NOT NULL,
  model TEXT NOT NULL,
  input_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  cached_tokens INTEGER NOT NULL DEFAULT 0,
  estimated_max_usd REAL NOT NULL,
  actual_usd REAL,
  status TEXT NOT NULL CHECK(status IN ('reserved', 'settled', 'released')),
  billing_date TEXT NOT NULL,                                   -- 按 budget.timezone 计算的 YYYY-MM-DD
  billing_month TEXT NOT NULL,                                  -- 按 budget.timezone 计算的 YYYY-MM
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS usage_billing_day ON usage_ledger(billing_date, status);
CREATE INDEX IF NOT EXISTS usage_billing_month ON usage_ledger(billing_month, status);

-- 5. 外部 Webhook 事件防重放去重表
CREATE TABLE IF NOT EXISTS webhook_events (
  hook_id TEXT NOT NULL,
  event_id TEXT NOT NULL,
  received_at INTEGER NOT NULL,
  PRIMARY KEY (hook_id, event_id)
);

-- 6. 全链路执行 Trace 快照表（仅本地 Web 可查，严禁存 PiiVault 原值，滚动保留最近 500 轮或 14 天）
CREATE TABLE IF NOT EXISTS turn_traces (
  turn_id TEXT PRIMARY KEY REFERENCES turns(id),
  session TEXT NOT NULL,
  privacy TEXT NOT NULL,
  slot TEXT NOT NULL,
  recalled_memory_ids_json TEXT NOT NULL,
  prompt_snapshot_json TEXT NOT NULL,                           -- 已脱敏且大工具返回已截断
  tool_steps_json TEXT NOT NULL,
  total_usd REAL NOT NULL DEFAULT 0,
  duration_ms INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);

PRAGMA user_version = 3;
```

#### 5.6.2 后台入口安全天花板、Webhook 隔离与定时工具护栏
- **Heartbeat 巡检协议**：仅开放 **L0 只读工具**，要求模型输出结构化 JSON `{ notify: boolean, urgency: 'normal' | 'urgent', alert_key?: string, summary: string }`；`notify = false` 时记 `silent_ok` 零打扰结束，同 `alert_key` 在冷却窗（默认 6 小时）内不重复告警。
- **Cron 权限与防失控护栏**：Cron 默认天花板为 `L0 + 工作区 L1`，默认禁止 L2（显式配置 `allow_l2_approval: true` 时推手机审批且与 `main` 车道隔离不互堵）。内置工具 `schedule_list`（**L0**）、`schedule_upsert / pause / delete`（**L1**），强制校验最小周期 `>= 5 分钟`、总任务数上限 `<= 50`，开启 `allow_l2_approval` 需人工确认。
- **Webhook 路由独立隔离（不削弱 `/api/*` 本地同源保护）**：新增独立前缀 `POST /webhooks/:hookId`，免除 `x-pepsidot` 与同源 `Origin` 校验，改用 **HMAC-SHA256 签名 + `X-PepsiDot-Timestamp`（±5 分钟窗）+ `webhook_events(hook_id, event_id)` 去重** 鉴权；网关依旧只监听 `127.0.0.1`，公网接入通过 Tailscale Funnel / Cloudflare Tunnel **仅映射 `/webhooks/*`**。入站载荷包裹 `<untrusted_external_content>`，权限默认锁死在 **L0 只读 + 通知推送**。
- **DND 与断网投递箱严格解耦**：网络连接恢复时，投递箱只补推 `defer_reason = 'offline'` 或 `urgency = 'urgent'` 的消息；`defer_reason = 'dnd'` 的普通消息在免打扰时段内（即使网络正常）绝不提前推送，待免打扰结束合并入次日晨报一次性下发。

#### 5.6.3 三大典型异常场景的确定性恢复算法
每次守护进程启动、系统从操作系统休眠唤醒（检测时钟跳变 `Date.now() - lastTick > 60_000`）以及每分钟常规 Tick 时，执行水位对账（Reconciliation）：

1. **短时休眠迟到开机（例：设了 `08:30` 早报，`09:10` 才开机）**：
   - 对账发现 `now (09:10) > next_run_at (08:30)`，迟到时长 `40 分钟 <= catchup_window_sec (4 小时)`。
   - 立即触发 **1 次**补跑，向隔离会话注入元数据 `{ isCatchUp: true, scheduledAt: '08:30' }`（推送标题带 `[延迟补发 · 原定 08:30]`），并原子推进 `next_run_at` 至明日 `08:30`。若下午 `15:00` 才开机（超过 4 小时窗口），则记一条 `SKIPPED_WINDOW_EXPIRED` 日志，直接将 `next_run_at` 推进至明日 `08:30`，不在傍晚发过时早报。
2. **连续关机多天后开机（例：连续关机三天后周一 `09:00` 开机）**：
   - 根据 Cron 推算发现过去 72 小时错过了周六、周日、周一共 **3 个**触发周期。
   - **强制去重合并（Coalescing）**：无论错过了多少个历史周期，同一任务**最多只入队 1 次当前时刻的补偿运行**（附带 `{ missedRuns: 3, sinceTimestamp }` 供智能体按需汇总周末积压信息），并在单事务内直接将 `next_run_at` 跨过所有历史点更新为周二 `08:30`，彻底杜绝连发三条旧早报或连跑几十次心跳。
3. **准点唤醒但处于断网状态**：
   - 触发前执行轻量连通性探针：若 `requires_network = 0`（纯本地文件整理 + 本地 Ollama），照常执行并将结果写入 `outbound_outbox`，待飞书/TG 长连接重连成功后自动按序补推（未过期消息）。
   - 若 `requires_network = 1` 且当前断网，任务转入 `waiting_network` 状态，按 `1m -> 5m -> 15m -> 60m` 指数退避重试并监听网卡恢复事件；一旦在 `catchup_window_sec` 内恢复联网立即补跑 1 次，超出有效窗则自动放弃本次并推进至下一周期。

---

### 5.7 安全护栏、L1 冲突安全回滚账本与 L2 子项级审批架构

#### 5.7.1 三道基础物理防线
- **Path Jail 真实路径监牢**：`fs.realpathSync` 解析软链接后比对授权目录白名单，禁读 `.ssh`、`.env` 与系统凭据目录。
- **子进程环境变量净化**：执行外部命令或 MCP 子进程时剥离网关自身 `API_KEY` / `APP_SECRET` 等敏感环境变量。
- **外部不可信内容隔离**：`web_fetch`（`packages/tools/web.ts`）抓取的网页正文、Webhook 入站载荷与外部邮件在返回给模型前统一包裹 `<untrusted_external_content>...</untrusted_external_content>` 边界标签，防止间接 Prompt 注入提权读取 `.env` 或静默触发 `skill_save` / L2 外发。

#### 5.7.2 L1 写操作快照账本与三方冲突检测回滚（`WorkspaceMutationJournal`）
为了让用户在第 4 周日常自用时就敢放手让智能体改本地文档，所有 L1 文件修改/新建均执行**先快照、后落盘、带冲突校验撤销**：

```sql
CREATE TABLE workspace_mutations (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  turn_id TEXT NOT NULL,
  tool_name TEXT NOT NULL,
  op_type TEXT NOT NULL CHECK(op_type IN ('modify', 'create', 'rename', 'soft_delete')),
  target_path TEXT NOT NULL,
  before_blob_hash TEXT,                  -- 修改前原文快照 SHA-256 (create 时为 NULL)
  after_blob_hash TEXT NOT NULL,          -- AI 写入完成后的文件 SHA-256
  unified_diff TEXT NOT NULL,             -- 供前端直接高亮展示的标准 Diff
  status TEXT NOT NULL DEFAULT 'applied', -- applied | undone
  created_at INTEGER NOT NULL,
  undone_at INTEGER
);
```

- **一键撤销与脏文件冲突保护流程（Undo Protocol）**：
  1. 用户在 Web 对话流查看某次修改的 `unified_diff`，点击【撤销此改动】。
  2. 后端计算目标文件当前磁盘实时哈希 `currentDiskHash`：
     - **无冲突干净回滚（`currentDiskHash === after_blob_hash`）**：说明 AI 改完后文件未被外部改动。若是 `modify` 则从 `~/.pepsidot/data/snapshots/<before_blob_hash>` 原子写回原文；若是 `create` 则将新建文件移入 `data/trash/`，更新 `status = 'undone'`，校验恢复后哈希与 `before_blob_hash` 100% 一致。
     - **人工并发修改冲突拦截（`currentDiskHash !== after_blob_hash`）**：说明用户随后在编辑器里手改过该文件！接口立即返回 `409 CONFLICT_DIRTY_FILE`，携带 `{ beforeText, aiAfterText, currentDiskText }` 供 Web UI 弹出三方对比视图，由用户显式选择【取消撤销保留手改版】或【将当前手改版自动另存为 `.bak` 后恢复原文】。

#### 5.7.3 L2 子项级审批单、参数哈希重审与 `PENDING_VERIFICATION` 状态机

```sql
CREATE TABLE approval_tickets (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  turn_id TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'PENDING', -- PENDING | RESOLVED | EXPIRED
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE approval_items (
  id TEXT PRIMARY KEY,
  ticket_id TEXT NOT NULL REFERENCES approval_tickets(id),
  item_index INTEGER NOT NULL,
  tool_name TEXT NOT NULL,
  target_summary TEXT NOT NULL,           -- 如 "删除 ~/Downloads/old-2.dmg (620MB)" 或 "发邮件给 wang@example.com"
  normalized_args_json TEXT NOT NULL,
  payload_hash TEXT NOT NULL,             -- sha256(canonicalJson(tool_name, normalized_args, target_baseline_hash))
  decision TEXT NOT NULL DEFAULT 'PENDING' CHECK(decision IN ('PENDING', 'APPROVED', 'REJECTED')),
  decided_by_channel TEXT,                -- web | feishu | telegram
  decided_at INTEGER,
  exec_state TEXT NOT NULL DEFAULT 'NOT_STARTED'
    CHECK(exec_state IN ('NOT_STARTED', 'SKIPPED', 'DISPATCHING', 'SUCCEEDED', 'FAILED', 'PENDING_VERIFICATION')),
  idempotency_key TEXT NOT NULL UNIQUE,
  result_summary TEXT
);
```

1. **内置 `delete_file`（L2 软删）与逐目标独立裁决**：新增内置 L2 工具 `delete_file({ paths: string[] })`，入审批单时将多个路径自动展开为独立的 `approval_items`，并在每个子项的 `normalized_args_json` 中绑定目标文件当时的 `target_sha256` 基线哈希（防批准后文件被调包）；批准后原子移入 `~/.pepsidot/data/trash/<item_id>-<basename>`，用户取消勾选第 2 个文件即令 `item_2.decision = 'REJECTED'`（`exec_state = 'SKIPPED'`）。
2. **飞书 vs Telegram 差异化交互协议 & 禁免批红线**：
   - **飞书**：原生多选表单卡片（默认全选 + 单次【提交审批】按钮）一次提交 `selected` 映射。
   - **Telegram**：Inline Keyboard 不支持多选表单，采用**状态化切换卡片（Toggle + Confirm）**——每项按钮点击仅原地刷新消息切换选中态，点击底部【确认提交】才触发 CAS 提交执行。
   - **高危动作禁止免批**：`delete_file`、对外发信/发群消息等不可逆外部副作用操作硬性禁止加入“本会话同类免批”白名单。
3. **参数篡改重审、15 分钟超时释放与跨端 CAS 幂等**：
   - 放行执行前再次校验 `payload_hash`，任何参数变更必然触发全新审批单。
   - 每张 `approval_tickets` 写入 `expires_at`（默认 `+15 分钟`），`ApprovalHub.wait()` 超时自动将剩余 `PENDING` 置为 `EXPIRED`、释放 `SessionLane` 并向用户发超时通知。
   - 飞书/Telegram/Web 任何一端提交均执行 `UPDATE approval_items SET decision = ?, decided_by_channel = ?, decided_at = ? WHERE id = ? AND decision = 'PENDING'`，仅 `changes === 1` 生效，重复点击幂等忽略并刷新双端卡片为只读态。
4. **断电未知回执防重发与 `PENDING_VERIFICATION` 人工消解闭环**：
   - 执行前落盘 WAL `exec_state = 'DISPATCHING'`（携带 `idempotency_key`），收到回执才改为 `SUCCEEDED`；崩溃重启扫描所有 `DISPATCHING` 自动转为 **`PENDING_VERIFICATION`（待核实）** 绝不自动重发。
   - 提供 `POST /api/approvals/items/:itemId/resolve` 接口及 Web/飞书核实卡片按钮，允许用户人工核查外部系统（如检查邮箱发件箱）后将其显式标记为 **`DONE`（确认已生效）** 或 **`FAILED`（确认未生效，可另行发起带新 `idempotency_key` 的新审批单）**。

---

### 5.8 `v1.1` 专项架构设计：右侧对话记录与无缝续聊 + 已连接应用中心与邮箱实时监听

针对 `v1.0.1` 实际自用中暴露的两项高频痛点（① 界面右侧缺乏对话历史与大纲栏、关闭浏览器或重启网关后长对话续聊断档；② 缺乏已连接应用全景视图与邮箱实时监听即时提醒），`v1.1` 通过 **`PRAGMA user_version: 4 -> 5`** 统一补齐数据层、连接器层与前端交互层。

#### 5.8.1 SQLite `PRAGMA user_version: 4 -> 5` 增量迁移（`packages/memory/migration-v5.ts`）

```sql
-- 1. 会话元数据主表（取代此前仅从 turns 表 DISTINCT session 隐式推导的做法）
CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,                                          -- 首轮消息自动提炼标题，支持用户手动重命名
  kind TEXT NOT NULL DEFAULT 'user' CHECK(kind IN ('user', 'system')), -- 区分用户会话与 cron/heartbeat/webhook
  privacy_mode TEXT NOT NULL DEFAULT 'PUBLIC' CHECK(privacy_mode IN ('PUBLIC', 'STRICT_LOCAL')),
  pinned INTEGER NOT NULL DEFAULT 0,
  archived INTEGER NOT NULL DEFAULT 0,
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
  UNIQUE (account_id, folder, uid)
);
CREATE INDEX IF NOT EXISTS mail_events_recent ON mail_events(is_valuable, received_at DESC);

-- 5. 自动回填历史 turns 已有会话至 sessions 表（幂等）
INSERT OR IGNORE INTO sessions (id, title, kind, privacy_mode, turn_count, created_at, updated_at)
SELECT
  session,
  CASE WHEN session = 'main' THEN '主会话' ELSE session END,
  CASE WHEN session LIKE 'cron:%' OR session LIKE 'webhook:%' OR session IN ('heartbeat', 'consolidation') THEN 'system' ELSE 'user' END,
  CASE WHEN session LIKE 'private-%' THEN 'STRICT_LOCAL' ELSE 'PUBLIC' END,
  COUNT(*),
  unixepoch() * 1000,
  unixepoch() * 1000
FROM turns
GROUP BY session;

PRAGMA user_version = 5;
```

#### 5.8.2 任务 1 技术方案：右侧对话记录面板与关闭后无缝续聊

1. **后端会话与上下文续聊改造（`packages/memory/store.ts`, `packages/core/agent.ts`, `apps/gateway/server.ts`）**：
   - **显式会话生命周期 API**：
     - `GET /api/sessions?kind=user|system|all&q=&archived=0`：返回结构化 `SessionSummary[]`（按 `pinned DESC, updated_at DESC` 排序，支持按标题、预览及 `transcript` 内容跨会话检索）。
     - `POST /api/sessions`：立即落盘空会话记录（支持指定自定义名称或自动生成 `chat-<shortId>` 及 `privacy_mode`），刷新或关闭页面不再消失。
     - `PATCH /api/sessions/:session`：更新 `title`、`pinned`、`archived`、`draft_text`。
     - `DELETE /api/sessions/:session`：默认软归档；携带 `?purge=1` 时确认级联清理该会话记录（保留 `outbound_audit` 与 `usage_ledger` 审计账本不删）。
     - `GET /api/sessions/:session/history?beforeSeq=&limit=50`：长对话游标分页加载历史事件与关联 `mutations` / `tickets`，WS `snapshot` 首屏默认推送最近 40 轮，避免上千轮历史撑爆内存。
   - **压缩检查点持久化与跨回合隐私隔离**：
     - `AgentLoop.run()` 启动时按当前作用域（`PUBLIC` 读公开检查点；`STRICT_LOCAL` 优先读私密检查点）从 `session_summaries` 恢复 `context.summary`，并仅查询 `transcript.seq > compacted_until_seq` 的增量消息拼入 `context.history`。
     - `Compactor.fit()` 每次压缩完成后，立即在单事务内 upsert `session_summaries`（严格禁止把包含 `STRICT_LOCAL` 污点的压缩摘要写入 `privacy_scope = 'PUBLIC'` 记录）。
     - 每一轮完成时自动更新 `sessions.updated_at`、`turn_count`、`last_message_preview`；首轮自动将首句精简为默认 `title`（`<= 24` 字，不覆盖用户已手动重命名的标题）。
     - 对网关重启中断（`status = 'interrupted'`）的末轮，支持前端一键触发【继续对话】重新入队，并自动带上先前的有效上下文。

2. **前端三栏布局与右侧 `HistoryRail`（`apps/web/src.tsx`, `apps/web/components/chat-view.tsx`, 新增 `apps/web/components/history-rail.tsx`）**：
   - **布局升级**：桌面端（`>= 1100px`）对话页采用「左侧紧凑导航 + 中间主对话流 + **右侧可折叠对话记录栏 `HistoryRail`（宽 `280px–320px`）**」三栏结构；窄屏/移动端通过顶栏按钮切换右侧抽屉。
   - **右侧栏双视图**：
     - **Tab 1「对话记录」**：顶部跨会话搜索框 + 【新建对话】按钮 + 分组列表（置顶 / 今天 / 昨天 / 近 7 天 / 更早），每张卡片展示标题、末句摘要、相对时间、轮次数、私密徽标，提供重命名、置顶和归档操作，已归档会话可恢复或经确认后彻底删除；底部可一键切换显示「后台任务记录（`cron/heartbeat/webhook`）」。
     - **Tab 2「当前大纲」**：列出当前会话内每一轮的用户提问摘要与时间戳，点击平滑滚动并高亮定位到主对话流对应轮次。
   - **关闭后自动恢复**：前端将 `lastActiveSession` 与 `historyRailOpen` 持久化至 `localStorage`（URL 未显式带 `?session=` 时自动回到上次会话）；输入框草稿经 `500ms` 防抖同步至 `PATCH /api/sessions/:session`（同时本地 `localStorage` 兜底），重新打开页面原样恢复会话与未发草稿。

#### 5.8.3 任务 2 技术方案：已连接应用中心（`ConnectorRegistry`）与实时邮箱监听引擎

1. **端到端数据流与零注入安全隔离**：

```mermaid
flowchart LR
    IMAP["外部邮箱服务器\n(QQ / 163 / Gmail / Outlook / 企业邮)"] -- "IMAP IDLE 长连接\n+ 断线退避兜底轮询" --> Watcher["MailWatcher\n(packages/connectors/mail-watcher.ts)"]
    Watcher --> Dedup["UIDVALIDITY + last_uid 水位\n& Message-ID 去重校验"]
    Dedup --> Filter["规则预过滤\n(VIP 白名单 / 显式忽略发件人)"]
    Filter -- "命中过滤垃圾" --> Skip["仅落盘 is_valuable=0\n零模型消耗"]
    Filter -- "待判定新邮件" --> Parse["mailparser MIME 解析\nHTML转纯文本 (<= 256 KiB)\n包裹 untrusted_external_content"]
    Parse --> Digest["Zero-Tool 结构化摘要器\n(禁任何工具调用 · fast / private 槽位\nSENSITIVE 过 PiiVault)"]
    Digest --> DB[("SQLite mail_events\n+ mail_watermarks")]
    Digest -- "is_valuable=true\n(积压>10封自动合并)" --> Notify["Scheduler.notify & Outbox\n(DND/断网解耦 + VIP urgent 穿透)"]
    Notify --> IM["飞书 / Telegram 秒级推送"]
    Notify --> WebPush["Web WS notification\n& 浏览器桌面提醒"]
```

2. **`config.yaml` 新增 `mail` 配置节（`packages/shared/config.ts`）**：

```yaml
mail:
  accounts:
    - id: work-mail                      # 唯一标识 (^[a-z0-9][a-z0-9_-]{0,31}$)
      label: 工作邮箱                     # Web 界面展示名称
      protocol: imap                     # 首期固定 imap (预留 gmail_api / graph_api)
      host: imap.qq.com                  # 如 imap.exmail.qq.com / imap.163.com / imap.gmail.com / outlook.office365.com
      port: 993
      tls: true                          # 强制 TLS 加密传输
      username: me@example.com
      password_env: PEPSIDOT_MAIL_WORK_PASS # 强制从环境变量读取授权码/应用密码，严禁明文写进 config.yaml
      folders: ["INBOX"]                 # 监听目录，默认仅收件箱
      privacy: STANDARD                  # STANDARD | SENSITIVE | STRICT_LOCAL (私密邮箱强制本地模型总结)
      target_channel: all_im             # web | feishu | telegram | all_im
      poll_fallback_minutes: 5           # IDLE 异常或服务端不支持 IDLE 时的兜底增量轮询周期
      digest_batch_threshold: 10         # 断网/休眠恢复后单次积压超过此数量时自动合并为 1 条精选汇总
      vip_senders:                       # 命中发件人/域名必推，默认升级 urgency=urgent 可穿透免打扰
        - "@important-client.com"
        - "boss@company.com"
      ignore_senders:                    # 命中直接静默过滤，零模型费用
        - "noreply@newsletter.example.com"
      ignore_keywords: []                 # 可为模型补充分类关键词，命中后仍由模型判断
```

3. **核心工程约束与安全防线（`packages/connectors/`）**：
   - **`MailWatcher`（`packages/connectors/mail-watcher.ts`）**：
     - 封装 `imapflow` 客户端，每个启用的 `account` 维护独立连接状态机（`connecting -> idle -> syncing -> backoff -> error`），支持 `AbortSignal` 优雅关闭；对不支持 `IDLE` 或长连接静默假死的邮箱服务器（常见于部分企业邮/163），内置 `NOOP` 心跳保活（默认 4 分钟）与 `poll_fallback_minutes` 兜底增量对账。
     - **防历史旧邮件轰炸**：首次连接某 `(account_id, folder)` 在 `mail_watermarks` 无记录时，仅读取当前 `mailbox.uidNext - 1` 写入初始水位线，**不拉取历史存量邮件**；若邮箱 `uidvalidity` 发生变化，重置为新基线并记日志告警，绝不重复推送旧邮件。
     - **网络审计与隐私门禁**：所有 IMAP 连接目标通过 `OutboundNetworkAuditor` 记录 `kind = 'mail_imap'`；严格仅授予 **L0 只读监听权限**（打开邮箱时使用 `readOnly: true`，绝不擅自标记已读、删除或外发回信）。
   - **`MailDigestEngine`（`packages/connectors/mail-digest.ts`）**：
     - 使用 `mailparser` 解析主题、发件人、日期、纯文本正文（优先 `text`，无则安全剥离 HTML `<script>/<style>` 转纯文本，截断上限 `256 KiB`；附件仅提取文件名与大小列表，不自动下载或执行）。
     - 正文强制包裹 `<untrusted_external_content>...</untrusted_external_content>`，调用 `ModelRouter.generate()` 时**`tools: {}` 严格置空（Zero-Tool 沙箱）**，杜绝恶意邮件通过 Prompt 注入触发任何本地或外部工具。
     - 槽位与隐私路由：`account.privacy === 'STRICT_LOCAL'` 强制走 `private` 本地模型槽位（并经 `ChannelEgressGate` 控制 IM 出域）；`SENSITIVE` 先经 `PiiVault` 脱敏再送 `fast` 槽位总结，持久化摘要和提醒保留脱敏值。`STANDARD` 走 `fast` 槽位，云端输入自动脱敏，生成后在摘要中回填已识别值。`STRICT_LOCAL` 本地摘要保留原始联系方式，邮件的 IM 提醒保留本地查看提示。后台摘要以 `P2` 优先级运行，受 `BudgetLedger` 约束。
     - 强约束 Zod 输出解析：`{ is_valuable: boolean, urgency: 'low'|'normal'|'urgent', category: string, title: string, summary: string[], action_items: string[] }`；规则层命中 `vip_senders` 时强制 `is_valuable = true` 且 `urgency = 'urgent'`。`List-Unsubscribe`、退订页脚和 `ignore_keywords` 仅作为模型分类信号。
   - **即时提醒与断网/DND 复用**：
     - 判定为有效新邮件后，组装结构化提醒文案（含邮箱标签、紧急标记、发件人、一句话标题、核心要点与待办清单），调用既有 `Scheduler.notify(account.target_channel, notice)` 投递至飞书 / Telegram（天然复用 `outbound_outbox` 断网补推与免打扰合并机制）；同时向所有在线 Web 客户端广播 `{ type: 'notification', source: 'mail', digestId, urgency, title, summary }`，前端弹出实时提醒横幅并在用户授权后触发浏览器原生 `Notification` 系统通知。
   - **`ConnectorRegistry` 与「已连接应用」接口（`packages/connectors/registry.ts`, `apps/gateway/server.ts`, `apps/web/apps-panel.tsx`）**：
     - 统一聚合 5 类外部连接状态：Channels（Web / CLI / 飞书 / Telegram）、Mail Accounts（在线/重连/错误状态、最近同步时间、累计有效提醒数）、MCP Servers（传输模式、工具数、探测态）、Local Vaults（路径有效性、已索引文件/切片数）、Webhooks & Model Backends。
     - 暴露 REST API：
       - `GET /api/apps`：返回完整已连接应用清单与实时状态；
       - `POST /api/apps/mail/:accountId/test`：一键测试 IMAP 登录与收件箱只读探测；
       - `POST /api/apps/mail/:accountId/sync`：立即触发一次增量同步；
       - `GET /api/mail/digests?accountId=&valuableOnly=1&limit=50`：查询历史有效邮件摘要；
       - `POST /api/mail/digests/:id/chat`：创建（或复用）一个会话并注入该邮件摘要上下文（包裹 `<untrusted_external_content>`），直接跳转到对话页让用户追问或起草回复（实际外发另走 L2 审批）。
     - 前端侧边栏「工作台」区新增 **「已连接应用」** 入口，包含「应用连接全景」与「邮箱有效摘要」双子区，用户无需翻 `config.yaml` 即可一眼看清当前连接了哪些 App、邮箱监听是否在线以及最新提炼的有效邮件。

---

## 6. 部署拓扑与日常运维设计

### 6.1 单机常驻守护方案（防双层重启冲突）

提供统一 CLI 命令 `pepsidot daemon install / uninstall / status`，由宿主操作系统服务管理器**直接托管单层运行入口（`pepsidot gateway-worker --standalone`）**，避免与 `pepsidot start` 内置的 `supervisedStart()` 形成双层守护互抢重启，并提供 `pepsidot daemon status` 检查运行 PID 与 `/api/health` 存活态：
- **Windows**：基于 Windows Task Scheduler（登录自启后台无窗口模式），注册被拒时使用当前用户 Startup 目录，数据默认位于 `%USERPROFILE%\.pepsidot`。
- **macOS**：生成 `~/Library/LaunchAgents/ai.pepsidot.gateway.plist` 由 `launchd` 托管保活。
- **Linux / 家用主机**：生成 `systemd --user` 服务单元，并提供标准 `Dockerfile` 与 `docker-compose.yml`（仅挂载 `~/.pepsidot` 卷）。

### 6.2 远程安全访问与 5 分钟异机灾备恢复协议

- **网关默认监听策略**：`127.0.0.1:19280`（严禁裸奔绑定公网 `0.0.0.0`）。
- **手机端日常交互**：通过 **飞书 / Telegram** 出站长连接通信（零端口暴露，且受 `ChannelEgressGate` 保护私密内容不出域）。
- **异地访问完整 Web 控制台（查看私密内容）**：配合 **Tailscale** 个人虚拟局域网安全直连本地 Web UI。
- **一致性打包与加密灾备（`pepsidot backup export / restore`）**：
  - **导出清单与黑名单**：使用 SQLite `VACUUM INTO` 生成在线一致性单文件快照，连同 `config.yaml`、`SOUL.md`、`USER.md`、`HEARTBEAT.md`、`skills/`、`workspace/`、`data/snapshots/`、`data/trash/`、`data/transcripts/` 打包；**明确排除** `data/gateway.lock`、`data/browser-profile/`、`logs/` 及外部挂载 `vaults` 原文件夹；写入 `manifest.json`（含 `pepsidot_version`、`schema_version`、各文件 SHA-256 校验和，以及当前配置引用到的**环境变量名列表——只记变量名，严禁写入真实密钥值**）；支持基于 Node 原生 `crypto`（`scrypt` + `AES-256-GCM`）的可选口令加密。
  - **恢复与自检联调**：`pepsidot backup restore <archive>` 先校验目标目录未被运行中网关持锁、核验全部 SHA-256 哈希与 `schema_version` 兼容性，还原完毕后自动打印**新机器缺失的环境变量清单及需调整的宿主机绝对路径（`mcp[].command`、`commands[].executable`、`vaults[].path`）**；配合 `pepsidot doctor` 一键检查 Node 版本、`sqlite-vec` 加载、Ollama 连通性、端口占用与目录权限。

---

## 7. 关键技术难点与工程应对预案

| 序号 | 核心工程挑战 | 典型故障表现 | 架构应对策略 |
| :--- | :--- | :--- | :--- |
| **1** | **私密文件读取后的隐式旁路泄露** | 读了私密文件后，后续触发摘要压缩、记忆向量化或发飞书回复时意外走公网 | 单向隐私污点水位 `turnPrivacyWatermark` 全链路继承 + `OutboundNetworkAuditor` 套接字级拦截 + `ChannelEgressGate` 默认 `pointer_only`。 |
| **2** | **AI 改完文件后用户手改引发撤销覆盖事故** | 用户手改了文档，随后误点早前的 AI【撤销】按钮把心血覆盖丢了 | `WorkspaceMutationJournal` 对比 `currentDiskHash` 与 `after_blob_hash`，不一致时强制拦截并弹出三方差异对比确认框。 |
| **3** | **外部副作用操作断电或跨端连点导致重复发信** | 手机和电脑各点一次批准发了两封邮件，或发信中途断电重启又重发一封 | SQLite CAS 原子状态流转保证 At-Most-Once 批准生效；执行前落盘 `DISPATCHING`，崩溃重启转为 `PENDING_VERIFICATION` 交人工核实。 |
| **4** | **笔记本休眠/周末关机导致定时任务漏跑或刷屏** | 早上 9 点开机没收到 8 点半早报，或周一开机连推三条周末早报 | SQLite 持久化 `next_run_at` + 唤醒窗口补偿（4 小时内补跑 1 次）+ 跨多周期自动去重合并（Coalescing）+ 断网 `outbound_outbox` 缓存。 |
| **5** | **高并发或后台巡检击穿日预算硬上限** | 设了每天最多花 3 美元，结果后台任务和主对话同时跑超支扣费 | `Pre-Hold` 预冻结最大开销 + 100% 硬上限物理封死一切付费云接口（仅留本地免费 Ollama）+ 最后额度 `P0 主会话` 优先抢占。 |
| **6** | **跨平台路径与命令兼容性（Windows vs Unix）** | 智能体在 Windows PowerShell 下生成 bash 语法命令报错 | 系统提示词自动注入宿主 OS/Shell 探针，核心文件读写、Diff 与搜索全部由 Node 原生跨平台 API 实现，不依赖裸调外部 Shell。 |
