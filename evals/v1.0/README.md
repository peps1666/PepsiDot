# v1.0 黄金评测

从仓库根目录先执行 `pnpm build`，再运行：

```sh
pnpm exec vitest run evals/v0.3 evals/v0.6 evals/v0.9 evals/v1.0 --maxWorkers=2
```

命令运行 01–34 共 34 题。29–34 覆盖 P1 委派与隐私传播、独立 Vault、浏览器拦截与接管、表单审批、夜间整理及加密备份恢复。Windows 夹具使用 Edge，其他系统先通过 `pnpm exec playwright install chromium` 安装测试浏览器。运行 `pnpm test` 还会执行 3 道基础探针。

第 34 题在当前机器的空目录回归 CLI 恢复链路。独立机器、虚拟机或容器须额外按照《5 分钟快速上手指南》的迁移步骤执行，并核对路线图列出的恢复资产。
