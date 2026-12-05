# 自定义 Skill 开发手册

在 `~/.pepsidot/skills/<name>/SKILL.md` 创建技能。名称以小写字母或数字开头，可包含小写字母、数字与连字符，最多 41 个字符。目录名与 Frontmatter 的 `name` 一致。

```markdown
---
name: research-notes
description: 读取工作区中的研究笔记，整理待办和引用
privacy_floor: PUBLIC
---

# 整理研究笔记

1. 读取用户指定的文件。
2. 列出尚未解决的问题，保留文件出处。
3. 在对话中返回整理结果。
```

`description` 用于模型发现技能，`privacy_floor` 可填 `PUBLIC`、`SENSITIVE` 或 `STRICT_LOCAL`。正文写清输入、操作顺序和预期输出。技能是声明式 Markdown；如果明确依赖联网或外部 MCP，在 Frontmatter 设置 `requires_network: true`。仅本地回合不能激活这些技能。

启动网关后，发送「使用 research-notes 整理指定文件」，在工作台的工具记录里确认 `activate_skill`。用样例文件检查回复是否完成正文规定的步骤。若由 PepsiDot 创建或改写技能，请它发起 `skill_save`，在审批卡片确认 Diff 后保存。

官方种子技能包括 `morning-briefing`、`article-archiver`、`git-weekly-report`、`workspace-organizer` 和 `deep-research`。备份会保存自定义技能目录及其 Markdown。
