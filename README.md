# PepsiDot

PepsiDot v1.1.0 是一个本地优先的个人智能体。Web、CLI、飞书和 Telegram 可无缝继续同一会话，结合工作区安全改写与一键撤销、三档隐私隔离、混合长期记忆、定时调度、按需技能、已连接应用中心及 IMAP 邮箱实时监听，在本地与云端模型之间安全协同。

## 启动

[5 分钟快速上手指南](docs/QUICKSTART.md)覆盖向导、自检、常驻和加密备份。技能格式与调试见[自定义 Skill 开发手册](docs/SKILLS.md)。

需要 Node.js 22.16+、pnpm 9 和可调用工具的本机 Ollama 模型。Windows 安装原生 SQLite 依赖时，如果没有可用预编译包，pnpm 会使用 Python 和 Visual Studio C++ Build Tools 编译。

```powershell
pnpm install --frozen-lockfile
pnpm build
pnpm start
```

浏览器打开 [本地工作台](http://127.0.0.1:19280)。另开一个终端运行 `pnpm chat` 进入交互模式，或运行 `pnpm chat --strict "列出工作区文件"` 发送一条私密消息。输入 `/exit` 退出 CLI。

常用运维命令（均可通过 `node dist/apps/cli/index.js <子命令>` 执行）：

- `init` / `doctor`：交互式初始化配置与环境连通性自检
- `daemon install | status | uninstall`：注册、查看或卸载系统登录自启守护进程
- `backup export <file> --encrypt` / `backup restore <file>`：加密导出与跨机灾备恢复

在支持主机网络的 Linux Docker 主机上，也可直接使用 `docker compose up -d --build` 启动容器（默认挂载 `~/.pepsidot` 至 `/data`，仅监听回环地址）。

首次启动会在 `~/.pepsidot/` 创建配置、画像、数据和工作区。设置 `PEPSIDOT_HOME` 可以使用独立的数据目录。配置更改在网关重启后生效，`SOUL.md` 和 `USER.md` 则在下一轮对话自动读取。

默认模型是 `qwen3:4b`。在已有 `qwen3:8b` 的机器上，可以在 `config.yaml` 中指定该标签。Ollama 要在单独的终端中运行。处理私密资料时可用 `OLLAMA_NO_CLOUD=1` 启动 Ollama，关闭服务端云功能。 [Ollama 本地配置说明](https://docs.ollama.com/faq#how-do-i-disable-ollama-s-cloud-features)

```yaml
port: 19280
workspace: workspace
ollama:
  url: http://127.0.0.1:11434
  model: qwen3:8b
  embedding_model: nomic-embed-text
max_steps: 25
context_tokens: 8192
privacy_rules:
  - "**/private/**"
  - "**/*.secret.md"
```

可选添加 `cloud` 配置，指定 `provider`、`model` 和 `key_env`（支持 `openai`、`anthropic`、`gemini` 和 `deepseek`，凭证由对应环境变量读取）。

若使用 **Strata** 等本地 OpenAI 兼容推理服务（`v1.0.1` 起支持将本地对话与嵌入后端解耦），可配置 `local_llm` 与 `local_embedding`（未部署嵌入服务时可设 `provider: none`，直接回退到本地 CJK 2-gram 词法检索）：

```yaml
local_llm:
  provider: openai_compatible
  base_url: http://127.0.0.1:8080/v1
  model: qwen

local_embedding:
  provider: none
```

## Web 工作台、历史续聊与已连接应用

- **历史会话侧栏**：右侧栏持久化保存所有会话（主会话、`research` 专题、私密会话 `private-*`），支持关键词搜索、置顶、归档、按类型筛选与对话大纲跳转；关闭浏览器或重启网关后可无缝续聊。
- **已连接应用中心**：在 Web 端切换至「已连接应用」面板，集中查看并一键探测本地模型、MCP 服务器、飞书/Telegram 渠道及邮箱账户的连接状态。
- **受控浏览器与子智能体**：支持委派最多三个只读并行子任务（自动继承隐私水位），并可通过 Playwright 启动隔离浏览器处理公开网页，遇登录、支付或验证码时交由用户接管。

## 工作区与审批

- 可在输入区勾选「仅本地推理」，或在文件开头使用下列 Frontmatter。明确引用私密文件或检索命中私密记忆时，首个模型请求就走本地 Ollama。通过工具发现私密文件时，结果及后续推理留在本地。后续公开回合自动排除历史私密内容。可新建 `private-*` 专项会话进行连续私密对话。
- 文件修改会生成差异和快照。展开差异卡片后点「撤销改动」。如果磁盘内容已变化，工作台会显示修改前、模型修改后和磁盘当前内容。
- `commands` 配置允许用户为固定程序与参数命名。Agent 可以申请逐项执行这些预设，审批界面会显示完整命令和参数。
- `delete_file` 逐路径审批。获批的文件进入 `data/trash/`，目标在审批前后发生变化时须重新申请。审批有效期 15 分钟。网关重启后，已发出且回执未知的动作可以在 Web 或飞书中标记「确认已生效」或「确认未生效」。
- `mcp` 配置支持 `stdio`、`http` 和 `sse`。条目包括 `name`、`transport`、`command` 及 `args` 或 `url`，可选 `timeout_ms` 与 `permissions`。逐工具权限默认是 `L2`，也可设为 `L0` 或 `L3`。本地 MCP 与预设命令以当前系统用户身份运行，仅应配置自己信任的程序。私密会话会屏蔽这些外部工具。

```yaml
---
privacy: strict_local
---
```

## 飞书与 Telegram

在 `config.yaml` 里填写已开通私聊的机器人。飞书启用机器人能力，并将 `im.message.receive_v1` 及 `card.action.trigger` 配置为长连接。飞书白名单使用应用对应的 `open_id`，Telegram 使用数字用户 ID。应用密钥和 Bot Token 从环境变量读取。

```yaml
channels:
  feishu:
    app_id: cli_xxx
    app_secret_env: PEPSIDOT_FEISHU_SECRET
    owner_id: ou_xxx
  telegram:
    token_env: PEPSIDOT_TELEGRAM_TOKEN
    owner_id: "123456789"
strict_local_channel_egress: pointer_only
```

默认打开主会话。可发送 `/session research` 切换专题，`/private notes` 进入私密会话，`/session` 返回主会话。普通消息排队，`/steer <内容>` 追加到当前任务，`/stop` 立即中断。附件会保存到工作区 `inbox/`，单文件上限 10 MiB。512 KiB 以内 UTF-8 文本可读取，图片及其他文件可归档。

私密回复默认只发本地查看提示。若要启用 `summary_only`，请同时在本地配置中设定 `confirm_strict_local_egress: true`。摘要由本地模型独立生成，失败时仍只发查看提示。私密附件只保存在本地。

## 长期记忆

夜间 03:30 按隐私桶整理重复事件。可在「记忆宫殿 → 夜间整理记录」恢复原记忆。外部 Markdown 笔记可在 `vaults` 配置多个只读挂载，引用格式为 `vault_id:相对路径.md#标题`。

安装配置的本地 Embedding 模型，例如 `ollama pull nomic-embed-text`。打开 Web 侧栏的「记忆宫殿」可以搜索、添加、编辑、删除和调整记忆隐私。后台会自动提取对话中明确给出的事实和偏好，重启后接续未完成的任务。

## 定时任务、心跳与 Webhook

在 Web 侧栏打开「定时任务」，或在主会话中描述需要的时间、任务和通知渠道。支持五字段 Cron 和一次性任务。Cron 最小间隔 5 分钟，默认补偿窗 4 小时。错过多次时只补跑最近一次。可在编辑任务时明确确认是否允许它发起手机 L2 审批。

```yaml
heartbeat:
  interval_minutes: 15
  target_channel: all_im
dnd:
  start: "23:00"
  end: "08:00"
  timezone: Asia/Shanghai
webhooks:
  inbox:
    secret_env: PEPSIDOT_INBOX_SECRET
    prompt: 检查并简要汇报入站事件
    target_channel: web
```

巡检清单写入 `HEARTBEAT.md`。DND 普通通知在免打扰结束后合并，有当天计划晨报时并入晨报。Webhook 使用 `POST /webhooks/inbox`，请求体为含 `event_id` 的 JSON。发送端用密钥对 `timestamp + "." + 原始请求体` 计算 HMAC-SHA256，将十六进制结果和 Unix 时间放入 `X-PepsiDot-Signature` 与 `X-PepsiDot-Timestamp`。远程转发仅映射 `/webhooks/*`。

## IMAP 邮箱实时监听与有效摘要

支持通过 `mail.accounts` 接入多个 IMAP 邮箱（支持密码/授权码 `password_env` 或 OAuth2 `access_token_env`），结合 IMAP IDLE 实时推送与定时轮询兜底、VIP 优先与发件人/关键词过滤，自动提炼邮件摘要与待办事项：

```yaml
mail:
  accounts:
    - id: work-mail
      label: 工作邮箱
      host: imap.qq.com
      port: 993
      tls: true
      username: me@qq.com
      password_env: PEPSIDOT_MAIL_WORK_PASS
      folders: [INBOX]
      privacy: STRICT_LOCAL
      target_channel: all_im
```

- 在 Web 端「已连接应用 → 邮箱有效摘要」可按账户、紧急度与分类筛选摘要，开启桌面提醒横幅，或一键将邮件摘要转入对话跟进。
- 隐私分级：`STANDARD` 对云端模型输入自动脱敏，`SENSITIVE` 在输入与存档中均保留脱敏值，`STRICT_LOCAL` 全程仅在本地模型生成与展示原始摘要（IM 端仅推送本地查看提示）。

## 技能、模型路由与费用

五个种子技能会在首次启动时写入本地技能目录。模型按需加载技能全文。保存技能通过 L2 审批预览 Diff。MCP 工具超过 12 项时按服务器折叠。

`slots` 支持 `main`、`fast`、`heartbeat`、`private`。每个槽位配置一个 `primary` 和按顺序尝试的 `fallback`。空槽位使用原有 `cloud` 与本地 Ollama 配置。敏感路径可用 `privacy_rules_sensitive` 设置，也可在文件 Frontmatter 设 `privacy: sensitive`。

```yaml
slots:
  fast:
    primary: { provider: ollama, model: qwen3:8b }
    fallback: []
budget:
  daily_hard_cap_usd: 3
  monthly_hard_cap_usd: 30
  soft_warn_ratio: 0.8
  interactive_reserve_ratio: 0.05
  timezone: Asia/Shanghai
```

启用硬上限时，为每个要放行的云模型在 `pricing` 配置真实单价。键为 `provider:model` 或模型名，字段为 `input_per_1m`、`output_per_1m` 和可选 `cached_input_per_1m`。在「Trace 与费用」查看已结算费用、冻结额和脱敏后的回合回放。

## 验收

```powershell
pnpm test
```

测试包含 3 项基础探针、42 项黄金评测用例与 `v1.0.1` 兼容回归，覆盖 [一期 8 项](evals/v0.3/phase-one.test.ts)、[二期 10 项](evals/v0.6/phase-two.test.ts)、[三期 10 项](evals/v0.9/phase-three.test.ts)、[四期 6 项](evals/v1.0/phase-four.test.ts)、[4.5 期 8 项](evals/v1.1/phase-four-five.test.ts) 与 [Strata 兼容回归](evals/v1.0.1/strata.test.ts)。Windows 浏览器用例默认使用已安装的 Edge。在 macOS 或 Linux 上，可先执行 `pnpm exec playwright install chromium`。也可用 `PEPSIDOT_BROWSER_CHANNEL` 指定已安装的浏览器渠道。

真实 Ollama 验收使用独立的合成文件与 SQLite 数据。编译后指定已安装的模型，再运行冒烟脚本。

```powershell
$env:PEPSIDOT_OLLAMA_MODEL = 'qwen3:8b'
node evals/v0.3/ollama-smoke.mjs
```

二期的 [真实中文召回用例](evals/v0.6/ollama-memory-smoke.mjs) 会用本地 Embedding 模型对 20 条中文改写查询统计 Top 1、Top 3 和 Top 8，同时报告网关的公网请求字节数。在这批样本上，`qwen3-embedding:0.6b` 的 Top 3 和 Top 8 均命中 20 条，默认 `nomic-embed-text` 的 Top 8 命中 10 条。两次测试的网关公网请求字节数均为 0。可在 `ollama.embedding_model` 中选择模型。

```powershell
$env:PEPSIDOT_EVAL_EMBED_MODEL = 'qwen3-embedding:0.6b'
node evals/v0.6/ollama-memory-smoke.mjs --require-target
```

[路线图](docs/ROADMAP.md) · [需求文档](docs/PRD.md) · [架构](docs/ARCHITECTURE.md)
