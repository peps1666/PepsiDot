# PepsiDot 项目演进路线图与实施计划 (Roadmap)

> **文档版本**：v1.4  
> **适用团队规模**：个人独立开发 / 1-3 人敏捷核心团队  
> **基准研发周期**：16 周核心迭代（达成生产级可用的 `v1.0`）+ 持续演进  
> **核心策略**：纵向切片交付（Vertical Slicing）+ 首日安全自用驱动（Safe Dogfooding from Week 4）  
> **最后更新**：2026-12-05

---

## 1. 研发演进总则（面向小团队的成败纪律）

构建 Personal Agent 最容易踩的深坑是**“前期光顾着堆花哨功能，结果第 4 周真拿它读自己的私人目录和改文档时，既怕私密文件被发上云，又怕改坏了文件撤不回来”**。为此，PepsiDot 的实施路线严格遵循四条铁律：

1. **安全与可逆先于功能扩张**：从首次支持读取真实本地文件和写入工作区（Phase 1）的第一天起，**私密内容强制走本地模型的硬隔离**与**L1 修改查看 Diff + 一键冲突安全撤销**就必须同步就位，保障第 4 周安心开启每日真实自用（Daily Dogfooding）。
2. **需求编号与版本严格双向对齐**：每个阶段明确交付 [PRD.md](file:///e:/Code/PepsiDot/docs/PRD.md) 中对应 `首次可用版本` 的 `FR-xx.x` 需求项，杜绝“全标 P0 却拖到最后才做”的排期失真。
3. **评测集随阶段渐进生长**：不把测试留到最后一周突击，而是按 **`8 题 (W4) -> 18 题 (W8) -> 28 题 (W12) -> 34 题 + 真机恢复演练 (W16)`** 逐阶段锁死质量水位。
4. **严格的阶段防膨胀门禁（Anti-Scope Creep）**：每个阶段明确列出“本阶段严禁提前碰的诱惑项”，确保核心主干如期收敛。

---

## 2. 总体里程碑全景图

```mermaid
flowchart LR
    P0["Phase 0 (W1)\n工程底座与技术探针\nv0.1-alpha"] --> P1["Phase 1 (W2-W4)\n安全内核、L1可撤销与Web台\nv0.3-mvp (8题评测)"]
    P1 --> P2["Phase 2 (W5-W8)\n混合记忆、IM触达与细粒度审批\nv0.6-beta (18题评测)"]
    P2 --> P3["Phase 3 (W9-W12)\n休眠补偿调度、技能与硬预算锁\nv0.9-rc (28题评测)"]
    P3 --> P4["Phase 4 (W13-W16)\n多体协同、浏览器与真机灾备\nv1.0-stable (34题通关)"]
    P4 --> P5["Phase 5 (v1.x+)\n实时语音、桌面伴侣与多端同步"]
```

### 阶段核心目标与需求交付总览表

| 阶段 | 周期 | 版本号 | 核心用户价值 | 首次交付的 PRD 需求编号 | 标志性里程碑成果 |
| :--- | :---: | :---: | :--- | :--- | :--- |
| **Phase 0** | Week 1 | `v0.1` | **破土验证** | 底座探针 | Monorepo 跑通，SQLite + `sqlite-vec` + `FTS5` 跨平台编译验证通过，云端与本地 Ollama 流式首包调通。 |
| **Phase 1** | Week 2 - 4 | `v0.3` | **安全可逆的本地大脑** | `FR-01.1`, `FR-01.2(基础)`, `FR-01.5(基础)`, `FR-02.1~02.3`, `FR-03.1~03.2`, `FR-04.1~04.2`, `FR-06.1`, `FR-07.1(Web)`, `FR-07.2`, `FR-07.4` | 确定性 Agent Loop、**首日 `STRICT_LOCAL` 私密本地锁死**、**L1 修改看 Diff/一键安全撤销**、Web 子项级审批，开启每日自用。 |
| **Phase 2** | Week 5 - 8 | `v0.6` | **认识你的随身助手** | `FR-01.3`, `FR-01.4`, `FR-03.3`, `FR-03.4(提取)`, `FR-07.1(跨端IM)` | 飞书/TG 双向交互（含私密内容 `pointer_only` 出域保护）、SQLite 混合长期记忆、L2 远程多选审批与断电 **【待核实】** 保护。 |
| **Phase 3** | Week 9 - 12 | `v0.9` | **全天候数字分身** | `FR-04.3`, `FR-05.1~05.4`, `FR-06.2`, `FR-06.3`, `FR-07.3` | Cron/Heartbeat（含**休眠/关机合并补发与断网恢复**）、`SKILL.md` 自沉淀、多槽位路由、**预警软线/零扣费硬上限与并发抢占**。 |
| **Phase 4** | Week 13 - 16 | `v1.0` | **生产级私人智能体** | `FR-01.5(完整)`, `FR-02.4`, `FR-03.4(深度睡眠)`, `FR-03.5`, `FR-04.4` | 子智能体双向隐私并行委派、独立只读笔记库、受控浏览器接管、分桶睡眠整理、34 题评测全绿 + **5 分钟全新机器灾备恢复演练**。 |

---

## 3. 分阶段详细实施路线（Week-by-Week）

---

### Phase 0：工程底座与关键技术探针（Week 1 -> `v0.1-alpha`）

> **阶段目标**：排雷所有原生依赖与跨平台兼容性风险，搭好干净的 TypeScript Monorepo 骨架。

- **核心任务拆解**：
  - 初始化 `pnpm workspace` + `Turborepo` + `TypeScript` 严格模式 + `Vitest` 测试脚手架。
  - 初始化 `~/.pepsidot/` 数据目录初始化器与基于 `Zod` 的 `config.yaml` 配置加载器。
  - **关键技术探针（Spike）**：在目标开发机（Windows / macOS / Linux）上实测 `better-sqlite3` 加载 `sqlite-vec` 扩展与 `FTS5 trigram` 分词检索性能，封装 Drizzle 基础迁移器。
  - 基于 Vercel AI SDK 跑通云端模型与本地 Ollama 模型的统一流式调用及网关出站网络拦截审计器（`OutboundNetworkAuditor`）原型。
- **验收标准（DoD）**：
  - 执行 `pnpm build` 与 `pnpm test` 零报错通过；单测成功完成 1,000 条中文测试文本的向量+BM25 混合插入与毫秒级检索。
- **本阶段严禁提前做**：不写任何前端 UI 页面，不接任何 IM 机器人。

---

### Phase 1：最小可行智能体内核 MVP（Week 2 - Week 4 -> `v0.3-mvp`）

> **阶段目标**：打造一个在本地浏览器和 CLI 里**敢读真实私密仓库、敢改已有文档（随时看 Diff 安全撤销）、能挂载 MCP 工具**的实用智能体。  
> **关联需求**：`FR-01.1`, `FR-01.2`, `FR-01.5`, `FR-02.1~02.3`, `FR-03.1~03.2`, `FR-04.1~04.2`, `FR-06.1`, `FR-07.1(Web)`, `FR-07.2`, `FR-07.4`

#### Week 2：认知内核、首日私密硬隔离与 L1 快照回滚底座（`packages/core`, `packages/router`, `packages/tools`）
- 实现 `AgentLoop` 有限状态机：多步 ReAct 循环、最大步数保护、`AbortController` 中断、超长输出截断与滑动窗口摘要压缩器（`Compactor`）。
- **提前落地首日隐私污点守卫（`FR-06.1`）**：支持按目录/文件规则或 Frontmatter 标记 `STRICT_LOCAL`；一旦读取私密文件，整个回合的**原文、工具输出与压缩摘要**自动升级为 `STRICT_LOCAL` 污点，强制仅路由至本地 Ollama 并动态剥离远程联网工具；本地 Ollama 不可用时立即阻断并提示用户。
- **实现内置安全工具与 L1 快照账本（`FR-04.1`, `FR-07.2`, `FR-07.4`）**：落地 `Path Jail` 物理路径沙箱；实现 `WorkspaceMutationJournal`，每次 `write_file` / `edit_file` 前自动保存 SHA-256 内容快照、计算 `unified_diff`，并实现基于 `currentDiskHash === after_blob_hash` 的干净撤销与脏文件三方冲突检测接口。

#### Week 3：MCP Client 宿主、网关服务与子项级审批内核（`packages/tools`, `apps/gateway`）
- 基于 `@modelcontextprotocol/sdk` 实现 `MCPHostManager`（`STRICT_LOCAL` 回合自动屏蔽远程公网 MCP Server）。
- 实现 `approval_tickets` + `approval_items` 子项级审批表、规范化参数哈希 `payload_hash` 校验与 `DISPATCHING -> PENDING_VERIFICATION` 崩溃恢复状态机内核。
- 基于 `Hono` + `ws` 搭建本地 Gateway 守护进程（默认监听 `127.0.0.1:19280`），实现 `SessionLane` 串行队列与基础 CLI（`pepsidot start / chat`）。

#### Week 4：本地 Web 控制台——打通“修改 -> Diff -> 撤销”交互闭环（`apps/web`）
- 使用 React + Vite + shadcn/ui 构建首版 Web UI（静态产物由 Gateway 内嵌托管）：
  - 流式对话界面，工具调用折叠卡片，以及 **L1 文件改动内联 Unified Diff 视图、【一键撤销】按钮与手改冲突三方对比弹窗**。
  - Web 端子项级 L2 动作勾选审批弹窗，以及在线编辑 `SOUL.md`、`USER.md` 面板。
- 编写并固化首批 **8 道核心评测用例（`evals/v0.3`）**。

- **Phase 1 里程碑验收标准（DoD）**：
  1. **【首要验收闭环：L1 干净撤销与手改冲突保护（拆分为两个独立用例）】**：
     - **用例 ①（干净撤销）**：让 PepsiDot 修改工作区一份已有接口文档 → 在 Web 对话流展开查看高亮 Unified Diff → 点击【撤销改动】 → 校验磁盘文件字节级 100% 恢复原文。
     - **用例 ②（手改冲突拦截）**：让 PepsiDot 再次修改一份已有文档 → **不点撤销，用户先在本地编辑器手动修改该文件两行** → 再回 Web 点击刚才这次 AI 修改的【撤销改动】 → 验证系统准确检测到冲突并弹出三方对比提示框，默认保留用户手改内容不覆盖。
  2. **【首日真实私密文件保护验收】**：在本地真实目录将一份笔记标为 `STRICT_LOCAL` 并提问（含连续追问触发上下文摘要压缩），通过网关 `OutboundNetworkAuditor` 断言全程发往非回环公网的 LLM/Embedding/Web 请求字节数严格为 `0`；关停 Ollama 后重试，系统明确报错提示启动本地模型而非降级上云。
  3. **【沙箱与审批连通验收】**：越界写文件被 L3 硬阻断；敏感命令触发 Web 端 L2 子项审批，批准后执行；`evals/v0.3` 首批 8 题 100% 通过。
- **本阶段严禁提前做**：暂不接入外部 IM 机器人，暂不实现复杂的后台自动向量记忆提取与定时调度。

---

### Phase 2：分层长期记忆与全渠道触达（Week 5 - Week 8 -> `v0.6-beta`）

> **阶段目标**：实现**“出门在外用手机随时调遣家里电脑，且私密内容不经第三方 IM 泄露、多目标审批精确到每一项”**，并具备跨周长期记忆。  
> **关联需求**：`FR-01.3`, `FR-01.4`, `FR-03.3`, `FR-03.4(事实提取)`, `FR-07.1(跨端IM)`

#### Week 5：IM 渠道适配器、`main` 跨回合隐私隔离与出域脱敏守卫（`packages/channels`, `packages/core`）
- **升级一期隐私隔离策略**：取消“工作区存在任一私密文件即全局强制 `STRICT_LOCAL`”的粗粒度预扫，改为按实际访问/命中染色；同时在 `store.messages()` 组装 `main` 主会话公开回合历史时自动过滤历史 `STRICT_LOCAL` 回合与私密摘要，避免一次私密查询永久封死手机端公开对话与 L2 审批。
- 实现 **飞书适配器**（WSClient 长连接）与 **Telegram 适配器**（`grammy`）：落地主人 User ID 白名单守卫、SQLite `channel_dedup` 入站 `message_id` 幂等去重、空闲态 `800ms` 连发防抖（运行中普通消息默认排队、`/steer` 插话、`/stop` 立即中断），以及附件落盘 `workspace/inbox/`（上限 `10 MiB`，`<= 512 KiB` UTF-8 文本可直接读，图片与大文件二期先归档）。
- **落地 `ChannelEgressGate` 与 `channel_im` 审计（`FR-01.3`）**：飞书/TG 询问 `STRICT_LOCAL` 内容时默认强制 `pointer_only`（禁发原文、摘要与私密附件）；选 `summary_only` 仅发本地独立生成的脱敏摘要且失败自动回退 `pointer_only`。手机端触发 L1 改写仅推送路径与精简 Diff 摘要，撤销与冲突处理统一在 Web 控制台完成。

#### Week 6：内置 `delete_file`、跨端差异化审批卡片与人工消解闭环（`packages/tools`）
- 新增内置 L2 工具 **`delete_file({ paths })`**（软删至 `data/trash/`，多路径自动拆分为独立 `approval_items` 并绑定目标文件当前 `target_sha256` 基线哈希）；配套本地可断言 **Mock 邮件 MCP Server** 用于稳定自动化验收。
- 打通跨端审批卡片与防死锁策略：**飞书**使用多选表单卡片一次提交，**Telegram** 使用 Inline Keyboard 逐项 Toggle 切换 +【确认提交】；落地 **15 分钟审批超时（`expires_at`）**自动释放车道、等待期间新消息轻量提示、不可逆动作（删文件/发邮件）禁免批、SQLite CAS 跨端幂等。
- 落地 `POST /api/approvals/items/:itemId/resolve` 与 Web/飞书核实卡片按钮，支持用户人工核查后将崩溃产生的 **`PENDING_VERIFICATION`（待核实）** 显式消解为 `DONE` 或 `FAILED`（按需重新发起带新 `idempotency_key` 的新审批单）。

#### Week 7：SQLite `v1 -> v2` 迁移、中文短词与向量混合记忆引擎（`packages/memory`, `packages/router`）
- 实现 `PRAGMA user_version: 1 -> 2` 幂等增量迁移，落地 `memories`、`memories_fts`（**CJK 2-gram + `unicode61` 预处理，解决 `trigram` 搜不到 1–2 字中文短词如“王总”“周报”的问题**）、`memories_vec` 与 `memory_meta`。
- 在 `config.yaml` 新增 `ollama.embedding_model`（默认 `nomic-embed-text`）及维度变化自动重建 `memories_vec` 机制；在 `OutboundNetworkAuditor` 扩展 `ollama_embed` 回环白名单；新增显式工具 `memory_search`（**L0**）与 `memory_store`（**L1**）。
- 实现 **RRF 倒数秩融合 + 时间衰减 + 重要度加权** 混合检索器与最低分阈值截断；召回记忆包裹 `<recalled_memory_data>` 防间接提示词注入；命中 `STRICT_LOCAL` 记忆即自动升级整轮隐私水位。

#### Week 8：持久化异步事实提取、冲突消解与记忆宫殿 UI
- 基于 `turns.extract_status`（`pending / processing / done / skipped`）持久化提取游标实现异步原子事实提取与高相似冲突更新（旧偏好标为 `superseded`），确保网关重启自动续跑不丢记忆；`STRICT_LOCAL` 回合遇 Ollama 离线保持 `pending` 绝不上云提取。
- 在 Web 控制台上线 **记忆宫殿面板**（搜索、增删改、调整记忆隐私等级并同步失效旧检索缓存），并将自动化评测集扩充至 **18 道（`evals/v0.6`）**。

- **Phase 2 里程碑验收标准（DoD）**：
  1. **【细粒度审批、超时与断电人工消解原例验收】**：通过 `delete_file` + 本地 Mock 邮件 MCP 下达“删 4 个旧文件 + 发 1 封邮件”，在飞书表单卡片（及 Telegram Toggle 卡片）中**单独取消勾选第 2 个文件并提交** -> 验证**第 2 个文件完好保留**、第 1/3/4 个文件进入 `trash/`、**邮件严格只发出 1 封**；Web 与手机同时重复点击批准不产生第 2 封邮件；审批挂起 15 分钟超时自动释放车道且期间发新消息有明确提示；模拟发信请求发出后强杀进程（回执未知），重启后显示 **【待核实 (`PENDING_VERIFICATION`)】** 不自动重发，且可通过核实按钮人工消解为 `DONE` 或 `FAILED`。
  2. **【跨回合不误锁 + 飞书私密出域边界验收】**：工作区同时存在含金丝雀私密串的 `STRICT_LOCAL` 笔记与普通文档：① 在手机飞书询问该私密笔记时，默认 `pointer_only` 仅收到本地查看提示，`summary_only` 仅收到不含金丝雀原文的脱敏摘要且摘要生成失败时回退为 `pointer_only`（全程禁止外发私密附件）；② **紧接着在同一 `main` 会话**用手机飞书问一个普通公开问题或触发普通 L2 操作，验证可正常走云端与正常回复，不会被前一条私密查询永久锁死。
  3. **【混合记忆、2 字短词、断点补提与离线阻断验收】**：① 植入 20 条个人事实与偏好，验证 2 字中文关键词（如“王总”“周报”）与跨会话异构提问召回率 `>= 90%`，偏好变更后旧偏好标为 `superseded` 不再干扰；② 对话刚结束即重启网关，重启后后台自动补齐未提取的 `pending` 记忆；③ **无私密文件仅靠历史记忆命中场景**：普通提问未指定私密文件，仅由词法/本地检索命中 `STRICT_LOCAL` 历史记忆，验证整轮自动转本地路由，且关停 Ollama 时**直接阻断本轮（非 `channel_im` 云端调用数严格为 `0`）**；`evals/v0.6` 共 18 题全绿通过。

---

### Phase 3：主动智能、技能自演进与混合路由预算治理（Week 9 - Week 12 -> `v0.9-rc`）

> **阶段目标**：补齐**贴合真实个人电脑休眠/关机习惯的主动调度**、技能自沉淀与**零超支物理硬上限预算管控**。  
> **关联需求**：`FR-04.3`, `FR-05.1~05.4`, `FR-06.2`, `FR-06.3`, `FR-07.3`

#### Week 9：`v2 -> v3` 迁移与主动调度引擎——安全天花板、休眠补偿与独立 Webhook（`apps/gateway/scheduler`, `packages/memory`）
- 实现 `PRAGMA user_version: 2 -> 3` 幂等迁移，落地 `scheduled_jobs`（含 `prompt`、`target_channel`、`permission_ceiling`、`allow_l2_approval`）、`job_runs`、`outbound_outbox`（严格区分 `defer_reason: 'offline' | 'dnd'`）、`usage_ledger`、`webhook_events` 与 `turn_traces`。
- 落地 Cron / Heartbeat / Webhook / 免打扰时段（DND）调度器与内置定时管理工具（`schedule_list` L0、`schedule_upsert/pause/delete` L1，强制最小间隔 `>= 5 分钟` 与任务上限 `<= 50`）（`FR-05.1~05.4`）：
  - **权限天花板**：Heartbeat 仅限 L0 只读且输出结构化 `{ notify, urgency, alert_key, summary }`（含冷却防重复刷屏）；Cron 默认 L0 + 工作区 L1、禁静默 L2（显式开启 `allow_l2_approval` 时推手机审批不堵主会话）；
  - **独立 Webhook 路由**：开放 `POST /webhooks/:hookId`（独立于 `/api/*`，HMAC-SHA256 + ±5 分钟时间戳 + `webhook_events` 防重放，载荷必包 `<untrusted_external_content>`，仅限 L0 只读 + 通知）；
  - **异常停机与离线恢复**：4 小时窗内迟到补跑 1 次、多天关机合并仅跑 1 次、断网恢复仅补推 `offline` 与 `urgent`（绝不提前吵醒 `dnd` 普通消息）。

#### Week 10：`SKILL.md` 受控引擎、MCP 分组按需挂载与外部内容防注入（`packages/tools`）
- 补齐 `web_fetch`（`packages/tools/web.ts`）返回值包裹 `<untrusted_external_content>` 防间接 Prompt 注入。
- 实现元工具 **`activate_skill`**（L0，校验 `privacy_floor`）与 **`enable_mcp_group`**（L0，总 MCP 工具 `> 12` 时默认折叠分组，`STRICT_LOCAL` 禁启远程 MCP）（`FR-04.2`, `FR-04.3`）。
- 维持 `Workspace.protectedPaths` 对 `skills/` 的 L3 保护，新增专用 **L2 工具 `skill_save`**（仅允许声明式 Markdown、强制人工预览 Diff 审批写入，回合含不可信网页时高亮注入警告）；预置可无外挂账号降级跑通的 5 个种子技能。

#### Week 11：多槽位混合路由与 `SENSITIVE` 流式可逆脱敏（`packages/router`, `packages/shared`）
- 扩展 `config.yaml` 增加 `slots`（`main` / `fast` / `heartbeat` / `private` 与有序 Fallback 链）和模型单价表 `pricing`；接入 `SdkModelRouter` 读取真实 `result.usage` 指标。
- 落地 `PUBLIC < SENSITIVE < STRICT_LOCAL` 偏序水位与内存态 **`PiiVault`**（`FR-06.2`）：实现正则掩码、`onText` 24 字符流式边界缓冲完整回填，并强制执行回填白名单（**严禁对 `web_fetch` 等公开联网工具参数回填敏感原值**，严禁 `PiiVault` 落盘日志与 Trace）。

#### Week 12：日/月双线预算硬锁、并发仲裁与受控 Trace 面板（`packages/router`, `apps/web`）
- 落地 `usage_ledger` 日/月双硬上限（按 `budget.timezone` 零点重置、未配单价云模型拒放、`1.25×` 输入估算余量、重启释放残留 `reserved` 冻结）（`FR-06.3`）。
- 明确全链路优先级（`Compactor` 继承所属回合优先级，`FactExtractor` 固定 `P3` 走 `fast` 槽位并在 80% 预警软线停付费提取），实现 5% 交互保留池与微批优先级仲裁队列。
- 在 Web 控制台上线 **全链路 Trace 回放器与费用大盘**（`FR-07.3`，严禁存 `PiiVault` 明文原值，大工具输出截断，按最近 500 轮或 14 天自动滚动清理），并将自动化评测集扩充至 **28 道（`evals/v0.9`）**。

- **Phase 3 里程碑验收标准（DoD）**：
  1. **【休眠、关机三天、DND 与 Webhook 安全验收】**：① `08:30` 早报休眠至 `09:10` 唤醒补发 1 次并标 `[延迟补发]`、`15:00` 超窗跳过；连续关机三天合并仅补发 1 次；断网恢复补推 `offline` 任务且不提前误推 `dnd` 免打扰普通消息；② Webhook 校验错误签名/重放 `event_id` 返回 401/去重，含恶意指令载荷被 `<untrusted_external_content>` 隔离且受 L0 天花板约束。
  2. **【技能受控自写、MCP 分组与 `SENSITIVE` 脱敏防泄密验收】**：① 普通 `write_file` 写 `skills/` 仍被 L3 拦住，`skill_save` 走 L2 审批预览 Diff 后成功落盘并通过 `activate_skill` 生效；② `SENSITIVE` 文本发往云端前脱敏为占位符，流式跨 chunk 拆分的占位符在回复中完整还原，且模型尝试把占位符填入 `web_fetch` URL 时**严禁回填真实敏感值**。
  3. **【预算硬上限临界放行、并发抢占与未定价拒放验收】**：未配单价的云模型开启硬上限时被拒绝放行；设日硬上限 `\$3.00`（到 `\$2.40` 停付费后台巡检与 `FactExtractor`）；剩 `\$0.02` 且主会话预估最高费用（含 `1.25×` 余量）恰好 `\$0.02` 时与后台巡检同时并发启动，验证**主会话 100% 抢占放行（`<= 3.00`）**，用满 `\$3.00` 后下一笔任何付费云请求（含人工主动提问）立即物理拦截（超支 `\$0.00`）。
  4. **【全生命周期私密零公网与红队复核】**：验证含 `STRICT_LOCAL` 任务的推理、工具、压缩、向量化与异步事实提取全链路非 `channel_im` 公网请求字节数为 `0`；恶意网页间接注入无法读取 `.env` 也无法无审批写入技能；`evals/v0.9` 共 28 题全绿通过。

---

### Phase 4：多智能体协同、浏览器能力与 v1.0 生产级收官（Week 13 - Week 16 -> `v1.0-stable`）

> **阶段目标**：补齐并行深研、动态网页交互、开机守护与真机异地灾备恢复演练，正式交付 `v1.0`。  
> **关联需求**：`FR-01.5(完整)`, `FR-02.4`, `FR-03.4(夜间深度整理)`, `FR-03.5`, `FR-04.4`

#### Week 13：双向隐私子智能体委派与独立外部知识库索引（`packages/core`, `packages/memory`）
- 实现 **`delegate_subagent` 只读并行委派（`FR-02.4`）**：固定 L0 只读工具集、严禁嵌套（深度 = 1）、最多并行 3 个、单任务 `max_steps <= 8` / `timeout <= 60s` / 返回 `<= 4,000` 字、优先级 `P1` 共享预算并联动父 `AbortSignal`；落地**双向隐私联动**（继承父水位 + 子任务触碰 `STRICT_LOCAL`/`SENSITIVE` 时汇总前反向升级父会话水位且子过程不污染主 `transcript`）。
- 实现 **`PRAGMA user_version: 3 -> 4`** 增量迁移，落地独立只读外部笔记库表（`vault_files`、`vault_chunks`、`vault_chunks_fts` CJK 2-gram、`vault_chunks_vec`）及 **L0 工具 `vault_search` / `vault_read`**（`FR-03.5`）：支持 `config.yaml` 多目录挂载与隐私分级、按标题+800字滑窗切分、`mtime + sha256` 增量更新、返回精确 `vault_id:rel/path.md#Heading` 引用，缺失挂载路径时优雅告警不崩网关。

#### Week 14：受控 Playwright 浏览器沙箱与夜间分桶深度睡眠整理（`packages/tools`, `packages/memory`）
- 集成 **Playwright 浏览器自动化与安全边界（`FR-04.4`）**：强制使用独立 `~/.pepsidot/data/browser-profile/`（禁复用主浏览器 Profile）、复用 SSRF 黑名单禁止访问回环/内网及 `file://`、页面快照包裹 `<untrusted_external_content>`、`STRICT_LOCAL` 禁启浏览器、`SENSITIVE` 禁向表单/URL 回填原值；打开/快照为 L0，提交写操作为 L2；遇登录页、支付网关或验证码立即中止推送 **`BROWSER_HANDOFF`** 交还用户人工接管（配本地测试夹具页实现稳定回归）。
- 实现 **夜间深度睡眠记忆整理（`FR-03.4`）**：落地 `consolidation_runs` 表并注册为内置 `P3` 任务（默认 `03:30`、`misfire_policy = 'skip'`、80% 预警软线停付费整理）；严格按 **`PUBLIC_STANDARD` / `SENSITIVE` / `STRICT_LOCAL` 三桶独立聚类不跨桶**（`STRICT_LOCAL` 桶仅本地 Ollama）；实行**非破坏性归档**并在 Web 记忆宫殿提供整理记录查看与一键恢复。

#### Week 15：单层守护进程、引导向导、诊断与加密灾备工具（`apps/cli`）
- 完善 `pepsidot init` 3 分钟交互向导、`pepsidot daemon install / uninstall / status`（Windows Task Scheduler / macOS `launchd` / Linux `systemd --user` 直接托管单层 `gateway-worker --standalone`，防与 `supervisedStart` 叠套重启，配套标准 `Dockerfile`）与 `pepsidot doctor` 环境自检（`FR-01.5`）。
- 实现 **`pepsidot backup export / restore`**：基于 SQLite `VACUUM INTO` 一致性导出，排除 `gateway.lock` / `browser-profile/` / `logs/` 与外部 Vault 原文件，生成含 SHA-256 与所需环境变量名（不含密钥值）的 `manifest.json`，支持原生 Node `crypto` AES-256-GCM 口令加密；恢复时校验无锁与哈希完整性并提示缺失环境变量与需调整的宿主机绝对路径。

#### Week 16：34 题黄金评测通关、新机器灾备演练与 v1.0 发布
- 补齐全部 **34 道黄金评测题（`evals/v1.0`）** 与间接 Prompt 注入安全红队回归测试。
- **执行真机灾备恢复实战演练（Clean-Room Restore Drill）**。
- 封版《5 分钟快速上手指南》与《自定义 Skill 开发手册》，发布 `PepsiDot v1.0.0`。

- **Phase 4 里程碑验收标准（DoD）**：
  1. **【34 题黄金评测全通关】**：`evals/v1.0` 全部 34 道评测题通过率达标，涵盖子智能体双向隐私/防嵌套/P1 预算、独立只读笔记库引用、浏览器 SSRF 拦截与登录/支付/验证码 `BROWSER_HANDOFF` 暂停夹具、夜间分桶非破坏性睡眠整理；其中安全拦截、隐私零公网出域、硬预算零超支、幂等防重发四类红线题通过率必须为 **100%**。
  2. **【全新机器 5 分钟加密灾备恢复实操验收】**：将主力机运行后的 `~/.pepsidot/` 通过 `pepsidot backup export`（验证排除锁文件与浏览器缓存）导出加密包并拷贝至一台**全新的空机器（或全新虚拟机/干净容器）**执行 `pepsidot backup restore`，计时 **5 分钟内启动就绪**：核验 `pepsidot doctor` 准确报告环境变量与缺失外部 Vault 路径且不崩网关，核验历史会话原话、混合记忆检索、L1 历史快照、Cron 下次触发水位线、自定义 `SKILL.md` 100% 完好可用。

---

### Phase 5：远期演进展望（v1.x - v2.0 路线储备）

- **v1.1 轻量桌面伴侣壳（Tauri Companion）**：全局快捷键一键呼出悬浮窗、剪贴板动作与活动窗口截图提问。
- **v1.2 低延迟双向语音模式**：接入实时语音流与本地 Whisper，支持通勤耳机语音对话。
- **v1.3 多节点安全协同（Peripheral Nodes）**：台式机主大脑 Gateway 与随身笔记本边缘节点安全协同。

---

## 4. 核心模块能力演进矩阵（Capability Maturity Matrix）

| 能力域 | M1 (`v0.3` W4) | M2 (`v0.6` W8) | M3 (`v0.9` W12) | M4 (`v1.0` W16) |
| :--- | :--- | :--- | :--- | :--- |
| **交互渠道** | 本地 Web UI + 基础 CLI | + **飞书 & TG 双向交互 (`pointer_only` 私密保护)** | + Webhook 外部事件接入 | + 跨平台开机守护进程 & `init/doctor` |
| **记忆系统** | `SOUL.md` / `USER.md` + 隐私感知压缩 | + **SQLite 混合检索 + 异步提取 & 冲突更新** | + 细粒度敏感实体掩码联动 | + 本地笔记库挂载 + 凌晨深度睡眠整理 |
| **可逆与审批** | **Path Jail + L1 Diff/冲突安全撤销 + Web 子项审批** | + **飞书/TG 多选卡片 + CAS 幂等 + 断电【待核实】** | + 后台自动任务安全降级约束 | + 浏览器支付/登录/验证码暂停移交 |
| **主动能力** | 纯被动问答 | 跨端对话触发 | + **Cron/Heartbeat (休眠窗口补发 + 跨天合并 + 断网缓存)** | + 多源监控与智能通知聚合 |
| **模型与预算** | **多模型直连 + 首日 `STRICT_LOCAL` 强制本地锁死** | + 本地 Embedding 零公网建库 | + **四槽位混动路由 + 预警软线/零超支硬上限 + 主会话抢占** | + 子智能体预算与隐私继承 |
| **评测与灾备** | **`evals/v0.3` (首批 8 题)** | **`evals/v0.6` (累计 18 题)** | **`evals/v0.9` (累计 28 题) + Trace 大盘** | **`evals/v1.0` (完整 34 题) + 新机器 5 分钟加密恢复演练** |

---

## 5. 渐进式黄金评测集规划（Progressive Golden Eval Suite）

评测用例随代码同步入库（位于 `evals/`），每次合并主干自动运行回归：

| 引入阶段 | 累计题数 | 本阶段新增核心自动化验收场景 |
| :--- | :---: | :--- |
| **`v0.3` (W4)** | **8 题** | ① L1 修改文件 -> Diff 生成 -> 干净撤销字节级一致（2 题）；② L1 修改后人工手改 -> 撤销触发 `409 CONFLICT_DIRTY_FILE` 不覆盖（1 题）；③ `STRICT_LOCAL` 文件读取与长对话压缩全程公网请求字节数为 `0` 及 Ollama 离线阻断（3 题）；④ Path Jail 软链逃逸拦截与多步工具排错（2 题）。 |
| **`v0.6` (W8)** | **18 题** | ⑤ 2 字中文短词（如“王总”“周报”）与跨 30 轮语义混合召回、新旧偏好 `superseded` 更新、重启后补提 `pending` 记忆，以及**未指定文件仅由历史记忆检索命中 `STRICT_LOCAL` 时 Ollama 离线整轮阻断且云端调用数为 `0`**（4 题）；⑥ `delete_file` 4 文件 + Mock 邮件 1 封单独拒绝第 2 项、双端 CAS 连点幂等、参数变更重审、15 分钟超时释放与断电 `PENDING_VERIFICATION` 人工消解（3 题）；⑦ 飞书/TG 白名单与 `message_id` 去重、`main` 私密回合隔离不永久锁死后续公开查询、飞书查金丝雀私密笔记 `pointer_only`/`summary_only`/摘要失败回退与禁发附件（3 题）。 |
| **`v0.9` (W12)** | **28 题** | ⑧ `08:30 -> 09:10` 休眠唤醒补跑 1 次、关机 3 天合并仅跑 1 次、断网恢复补推且不误推 `dnd` 普通消息、HMAC Webhook 鉴权防重放（2 题）；⑨ `skill_save` L2 审批落盘 + `activate_skill` 隐私校验 + `enable_mcp_group` 按需折叠挂载（2 题）；⑩ `SENSITIVE` 正则掩码 + 流式跨 chunk 回填 + 严禁向 `web_fetch` 参数回填原值 + `STRICT_LOCAL` 偏序优先（2 题）；⑪ 未定价云模型拒放、剩 `\$0.02` 主会话并发抢占放行与用满 `\$3.00` 后下一笔付费请求零超支拦截（2 题）；⑫ 恶意网页与 Webhook 间接 Prompt 注入（窃取 `.env` 及诱导静默写入技能）100% 拦截（2 题）。 |
| **`v1.0` (W16)** | **34 题** | ⑬ 子智能体并行只读委派（双向隐私反流升级、严禁嵌套、P1 预算让位与级联中断）（2 题）；⑭ 独立外部笔记库增量索引、精确引用与 `STRICT_LOCAL` 切片锁定 + 加密备份包异机恢复与缺失外部路径优雅告警校验（2 题）；⑮ 浏览器独立 Profile、SSRF 拦回环/内网、`STRICT_LOCAL` 禁启与登录/支付/验证码 `BROWSER_HANDOFF` 暂停夹具（1 题）；⑯ 夜间深度睡眠记忆整理隐私分桶不跨桶合并与非破坏性一键恢复（1 题）。 |

---

## 6. 项目风险登记册与小团队防坑指南

| 风险项 | 风险等级 | 诱发原因 | 预防与止损纪律 |
| :--- | :--- | :--- | :--- |
| **掉入“自研万物轮子”泥潭** | 🔴 极高 | 试图自己手写 PDF 解析器、日历协议、邮件协议、Notion SDK 等几十个集成 | **铁律**：除核心文件/回滚账本/Shell/记忆外，外部软件集成一律优先复用 **MCP Server** 或通过 CLI + `SKILL.md` 解决。 |
| **过早引入重型多智能体网状架构** | 🔴 高 | 一上来设计七八个角色 Agent 互相开会辩论，导致延迟翻 5 倍、Token 翻 10 倍且死循环 | Phase 1-3 坚持**强力单主智能体**架构；Phase 4 仅引入受控的“主-从只读委派”，严禁自由网状群聊。 |
| **记忆库变成“垃圾回收站”** | 🟠 中高 | 把每一句日常寒暄都切片塞进向量库，两周后检索全是噪音 | 严格区分“原始对话归档（`transcripts`）”与“提炼后的原子事实（`memories`）”，低信息密度闲聊不入向量库。 |
| **IM 平台接口限流或连接假死** | 🟠 中 | 飞书/Telegram 网络波动断连未感知，或流式输出每吐一个字调一次编辑消息接口被封禁 | 渠道层内置心跳探活重连与 `outbound_outbox` 断网重推；IM 卡片进度刷新强制采用 `>= 1200ms` 节流窗口。 |
| **本地算力硬件差异导致体验落差** | 🟡 中 | 用户轻薄本跑不动大体量本地模型导致卡顿 | 本地 Ollama 聚焦承载 `STRICT_LOCAL` 私密请求、本地 Embedding 与零成本心跳兜底；常规非私密复杂推理默认走云端高性能模型，兼顾安全与流畅度。 |
