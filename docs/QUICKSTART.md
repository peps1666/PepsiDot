# 5 分钟快速上手指南

## 安装并启动

准备 Node.js 22.16+、pnpm 9 与本机 Ollama。若当前平台没有 SQLite 的预编译包，Linux 需要 Python 3、make 和 C++ 编译器，Windows 需要 Python 和 Visual Studio C++ Build Tools。先启动 Ollama，再安装配置中的两个模型。

```sh
ollama pull qwen3:4b
ollama pull nomic-embed-text
pnpm install --frozen-lockfile
pnpm build
node dist/apps/cli/index.js init
node dist/apps/cli/index.js doctor
pnpm start
```

向导会确认对话模型、嵌入模型与网关端口。默认数据目录为 `~/.pepsidot`，可用 `PEPSIDOT_HOME` 指向另一目录。服务启动后打开 [本地工作台](http://127.0.0.1:19280)，或另开终端运行 `pnpm chat`。

### 使用 Strata 本地千问模型（`v1.0.1` 适配配置）

若使用 **Strata** 运行本地千问模型（默认监听 `http://127.0.0.1:8080/v1`，默认免 API Key，原生支持 Tool Calling 但默认不内置 `/v1/embeddings`），可在 `~/.pepsidot/config.yaml` 中将本地对话与向量后端解耦配置：

```yaml
local_llm:
  provider: openai_compatible
  base_url: http://127.0.0.1:8080/v1
  model: qwen                        # 按 Strata 实际加载的模型别名或 ID 填写（可用 GET /v1/models 查看）

local_embedding:
  provider: none                     # Strata 未带嵌入侧车时直接用本地 CJK 2-gram 词法检索；也可改为 ollama 或 openai_compatible 接独立嵌入服务
```

启动 Strata 后先确认 `http://127.0.0.1:8080/health` 与 `http://127.0.0.1:8080/v1/models` 返回正常，再运行 `node dist/apps/cli/index.js doctor` 验证连通性。

## 跑一遍常用流程

1. 在数据目录的 `workspace/` 放一份 Markdown 文件，请 PepsiDot 读取并修改。打开差异卡片即可看到改动，使用「撤销改动」恢复。
2. 在「记忆宫殿」添加一条记忆并搜索。重复事件每天 03:30 分桶整理，展开「夜间整理记录」可恢复原记忆。
3. 需要读取外部笔记库时，将以下配置写入 `config.yaml` 并重启。把示例路径换成当前机器上的绝对路径。

```yaml
vaults:
  - id: notes
    path: /home/me/notes
    privacy: STANDARD
    include_globs:
      - "**/*.md"
```

请 PepsiDot 搜索笔记并给出 `notes:目录/文件.md#标题` 引用。需要协同查资料时，可请它并行委派最多三个只读任务。

需要访问网页时先运行 `pnpm exec playwright install chromium`，然后让 PepsiDot 打开公开 HTTPS 页面。提交表单时在工作台审批。遇到登录、支付或验证码时，在弹出的隔离浏览器中接管，完成后回到对话继续。

## 常驻与迁移

使用 `node dist/apps/cli/index.js daemon install` 交给操作系统登录自启，通过 `daemon status` 查看状态或用 `daemon uninstall` 卸载。若已运行 `pnpm start`，先结束该前台进程。Windows 计划任务注册若被拒绝，会自动改用当前用户的「启动」目录。两个入口都可通过 `daemon status` 查看，或用 `daemon uninstall` 移除。

在支持主机网络的 Linux Docker 主机上，可用 `docker compose up -d --build`。Compose 只挂载数据目录，默认使用 `~/.pepsidot`。容器会使用主机回环地址上的 Ollama，工作台仍只监听回环地址。

```sh
node dist/apps/cli/index.js backup export pepsidot.pdb --encrypt
# 把备份拷贝到新机器，在新的空数据目录下恢复
node dist/apps/cli/index.js backup restore pepsidot.pdb
node dist/apps/cli/index.js doctor
pnpm start
```

恢复和导出会提示输入口令。恢复后按照提示补齐环境变量与宿主机路径。检查历史会话、记忆搜索、差异卡片、Cron 下次运行时间和自定义技能。

## 接入 IMAP 邮箱

在 `config.yaml` 添加账户。密码或授权码填到 `password_env` 指定的环境变量中，并确保启动网关的进程能够读取它。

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
      poll_fallback_minutes: 5
      digest_batch_threshold: 10
      vip_senders: ["@example.com"]
      ignore_senders: ["newsletter@example.com"]
```

| 邮箱 | IMAP 主机 | 配置要点 |
| --- | --- | --- |
| QQ | `imap.qq.com` | 开启 IMAP，使用邮箱授权码 |
| 网易 163 / 126 | `imap.163.com` / `imap.126.com` | 开启 IMAP，使用客户端授权码 |
| Gmail | `imap.gmail.com` | 账户允许应用专用密码时使用该密码 |
| Outlook | `outlook.office365.com` | 使用 OAuth2，配置 `access_token_env` 指向已有 IMAP 访问令牌 |

使用 OAuth2 时，用 `access_token_env` 替换 `password_env`。通过邮箱提供商取得带 IMAP 权限的访问令牌。网关读取当前进程中的令牌，更新令牌后重启网关。Windows 桌面或后台自启时，凭证环境变量应由对应启动环境提供。[Microsoft IMAP 设置](https://support.microsoft.com/en-us/outlook/settings-for-imap4-access-to-microsoft-personal-email-accounts) · [Google Gmail IMAP 配置](https://developers.google.com/workspace/gmail/imap/imap-smtp)

已配置的 `ignore_senders` 可在调用模型前过滤指定地址或域名，VIP 优先。邮件的退订头、页脚和可选的 `ignore_keywords` 供模型分类参考。账单、会议邀请和服务告警即使附有退订信息，也可生成提醒。

`STANDARD` 保留摘要中的联系方式，云模型输入仍经网关自动脱敏。`SENSITIVE` 在模型输入、存档与提醒中保留脱敏值。`STRICT_LOCAL` 仅在本地生成和展示摘要中的原始联系方式，IM 提醒提供本地查看提示。

运行 `pepsidot doctor` 或重启网关后进入**已连接应用 → 邮箱监听**，点击**测试连接**和**立即同步**。首次连接以当前邮箱水位为起点。暂停后恢复会增量补拉，超过配置阈值的积压会合并提醒。Web 端可查看**邮箱有效摘要**、开启桌面提醒或将摘要转入对话。私密账户使用本地模型，默认 IM 提醒只提供本地查看提示。
