---
schemaVersion: 1
revision: 0
maxBytes: 65536
maxEntries: 128
maxEntryBytes: 2048
---

# 探知学习记忆

本文件是空的初始模板。真实运行只追加已确认的纠错经验，按创建时间从旧到新排列。容量包括本文件所有 UTF-8 字节。max 字段只能在宿主允许范围内下调，不能通过编辑文件解除硬上限。

当前没有记忆条目。首次运行不预填模型推测出的“用户曾经犯过的问题”。

## 条目协议

每条格式为二级标题 `## memory:<id>` 加一个 `yaml memory-entry` 块；说明文字不解释为记忆。parser 对重复 ID、非法字段或不完整条目报错，不把坏文件当空文件。

条目字段：id、createdAt、lastSeenAt、tagIds、status（enabled/disabled）、problem、rule、checkerId（可空）、basis（user_correction/deterministic_check/confirmed_review）、evidenceRef（可空）。全局规则使用 tagIds: ["*"]。

写入以整个条目为单位，单条超过 2048 字节时拒绝并提示缩短。所有状态的条目均计入 128 条及 65536 字节上限；超出从创建时间最早的完整条目开始移除，直到两项均符合。文件头和协议说明为固定开销，不参与条目淘汰。
