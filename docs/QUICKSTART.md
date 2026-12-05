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
