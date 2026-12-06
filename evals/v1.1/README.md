# v1.1 黄金评测

在仓库根目录执行：

```sh
pnpm build
pnpm exec vitest run evals/v0.3 evals/v0.6 evals/v0.9 evals/v1.0 evals/v1.1 --maxWorkers=2
```

这条命令运行 01–42 共 42 题。35–42 覆盖 v4→v5 迁移、关闭后续聊、隐私检查点、历史与大纲、应用探测、TLS Mock IMAP、IDLE 和轮询、积压去重、Zero-Tool、飞书与 Telegram 出域保护。夹具证书和密钥只用于回环测试。模型使用脚本或本地兼容 API 夹具，渠道投递进入测试适配器。Windows 使用 Edge，其他平台先执行 `pnpm exec playwright install chromium`。全量 `pnpm test` 还运行基础探针和 v1.0.1 兼容回归。
