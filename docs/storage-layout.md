# Tiker 桌面端存储与恢复

当前桌面实现采用四个独立 SQLite 数据库。原始 [设计稿](plans/storage-v2/README.md) 里的 SQL 用于讨论和试验。实际建表语句由 Rust 和 Agent Runtime 维护。增量结构见 [业务库变更记录](../src-tauri/src/storage/changes.sql) 和 [检索进度](../src-tauri/src/storage/projection.sql)。旧版本文件见 [历史布局](storage-layout-v1.md)。

## 存储边界

| 位置 | 写入方和数据 | 维护 |
|---|---|---|
| 资料库/.tiker/library.sqlite | Rust 管理文档树、正文、探知与快读会话、消息和轮次、生成材料引用、已归档收藏与分类 | 持久数据，随资料库备份 |
| Tauri 应用数据目录/device.sqlite | Rust 管理未归档任务、提取设置、待交接的归档和外部文件授权 | 跨资料库共享。不能作为缓存删除 |
| 资料库/.tiker/explore/state.sqlite | Agent Runtime 管理执行检查点、发布回执、租约和工具缓存 | 随库备份。清理工具缓存时不要删除整个文件 |
| Tauri 缓存目录/资料库路径哈希/search.sqlite | Rust 管理文档与归档摘要的检索投影和 FTS5 trigram 索引 | 可以在退出后删除，重新打开搜索时重建。含正文，按私有数据保护 |

[业务库表](../src-tauri/src/storage/library.sql) · [设备库表](../src-tauri/src/storage/device.sql) · [检索库表](../src-tauri/src/storage/search.sql) · [运行库](../agent-runtime/src/storage/store.mjs)

macOS 上应用数据目录默认位于 `~/Library/Application Support/com.ai.reader.desktop/`，缓存位于 `~/Library/Caches/com.ai.reader.desktop/`。保留模型和应用 JSON 配置、工作流、记忆、运行证据、归档 Markdown 和源文件备份。配置及数据库均应按敏感信息管理。浏览器预览与桌面数据独立。

## 写入和恢复

- 文档树按节点存储，文档正文与会话生成材料共用按 SHA-256 去重的 documents 表。内嵌 xlsx 工作簿以二进制写入 .tiker/objects/哈希前两位/哈希。外部文件继续使用授权路径，需独立备份原件。
- 首次打开只传文档树元数据和首批会话摘要。节点达到 256 个时支持 gzip 传输，WebView 不支持时退回普通 JSON。打开、复制和保留删除撤销记录时读取所需正文。文档和探知写入请求仅携带变更记录的基准值、新值和必要的顺序信息，后端执行三方合并与目录校验。普通编辑和重命名按 ID 写入，目录结构变更校验整棵树，保存回执只发送版本及受影响的节点，跨文件写回保留 content-transaction.json 恢复日志。WebView 的 tiker.content-pending.v2.<资料库ID> 只在有待提交操作时使用，仍受 WebView 容量限制。
- 会话头与 entries 消息分离，未修改的会话通过摘要跳过重写。快读按需还原选中会话。探知按更新时间与 ID 倒序翻页，每次取 30 条会话摘要。打开时读取最近 20 轮消息和该会话的材料。更早消息按 seq 向前翻页。保存只更新当前窗口覆盖的序号，未加载的历史保留。
- 收藏由单实例桌面队列串行处理，启动恢复中断提取。归档先将交接记录和设备队列变更同事务提交，再写资料库，最后删除交接记录。中断后按原库 ID 和路径重放，主键防重复。存在未完成交接时不要移动资料库。
- 节点或归档收藏变化时，SQLite 触发器在业务事务中写入 search_changes，每个实体只保留最新序号。后台按 128 条一批提取文本，索引和进度同事务提交。搜索时先补齐已提交的变更。三个字符起走 trigram，短词按子串检索。后端去重和排序后只返回当前页的 5 条摘要与分类计数。浏览器预览继续用内存匹配。首次建立大索引时，搜索可能等待重建完成。
- 各库独立使用 WAL。业务库、设备库和搜索库启用外键与 FULL 同步。超过容量仅提示，正式文档和会话不会因缓存维护被删除。对象文件暂不自动回收。

## 备份和切换

先等保存完成，退出应用及其后台进程。备份整个资料库（含隐藏目录）、设备数据目录、外部附件以及必要的 WebView 待提交记录。SQLite 主文件和 WAL 配套保留，不能只复制打开中的单个数据库。恢复时用同一批次文件，核对路径与外部授权，清除旧检索缓存后再启动。

业务库和搜索库由 user_version 1 原位升级至 2。不要将旧版 content.json、archives.json 或 conversations.sqlite 混入新库。切回旧版前先另存新数据，退出后同时恢复旧程序与对应旧数据。旧备份不包含新版本产生的修改。


## 隔离性能测试

在 src-tauri 目录运行 `cargo test --lib storage_volume -- --ignored --nocapture`。测试在系统临时目录创建 1 万篇约 1 KiB 的文档、5 万条简短收藏、1000 个会话共 10 万条消息。完成后清理夹具。下表为本机 Rust 调试构建一次运行的 30 次热查询统计，首次索引耗时 4.62 秒，首屏序列化结果约 90 KiB。

| 存储操作 | P50 | P95 |
|---|---:|---:|
| 目录、历史摘要读取和压缩 | 115.74 ms | 138.54 ms |
| 已打开连接读取一篇文档 | 0.063 ms | 0.119 ms |
| 单篇保存 | 1.15 ms | 4.78 ms |
| 长词查询 | 0.78 ms | 1.01 ms |
| 双字查询 | 30.77 ms | 38.67 ms |

不含 WebView 渲染、跨进程传输、模型调用和首次建库。数据体积小于 1 GiB，不能推断超大文件或真实冷启动表现。
