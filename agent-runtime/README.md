# Tiker Agent Runtime

固定 Node >=22.23，ESM。`npm ci --include=dev && npm run build && npm test`。构建生成独立 `dist/main.mjs`；随包复制同级 `resources/`，不要求终端用户安装 Node/npm。根项目准备脚本负责目标 Node 二进制。

stdin/stdout 使用双向 JSON-RPC NDJSON；stdout 不写日志。宿主仅提供 `host.model/search/fetch/github`，保管模型凭据并验证公开网络访问。模型只收到 modelId。每条协议消息最多 1 MiB，并发两个任务、每个会话一次一个任务。取消可在等待宿主响应时处理。

快读和探知通过 src/main.mjs 的场景表接入同一个 OpenAI Agents SDK Runner 适配层。快读由 Rust 处理范围、分批与预览，Node 执行每次规划、整理与写作。探知按资料库策略校验业务动作和必要条件，暂停后固定工作流快照和 Skill hash/version。SQLite 沿用 sessions、tool_cache 和 receipts，旧框架专有表不再读取或写入。资料保存在资料库 `.tiker/explore/runs/<runId>/`，包含原始来源、原文 chunks、claim ledger、段落映射和复核报告。

探知将学习偏好、来源约束、学习目标和验收任务带入研究与教学设计。运行时通过 SDK 自定义模型调用宿主，支持原生检索工具与结构化行动计划。未执行工具前端点返回 HTTP 400/422 时可退回结构化规划。SDK 远程追踪关闭。输入超出单节点上下文上限会停止；大批原始证据按页读取，写作与复核按实际引用 chunks 取证。模型错误最多修复一次，禁止隐式无限重试。单次活跃尝试最多 60 次模型调用、250k 累计 token（宿主返回 usage 时使用真实计数，否则按消息字节保守估算），以及 DSL 中不超过宿主上限的研究/抓取/改写预算；用户补充回答后开启新的有限尝试并保留此前 receipts。

来源不足、指定入口无相关证据、API/版本缺少原始版本依据、段落映射不完整或语义复核不通过均不能返回 ready。first-party 判定采用受控的官方域名集或公开仓库版本路径与原文版本信息；不接受模型自己声称 primaryEvidence=true。未列入官方域名集的 API 来源会要求补充，不能自动当作官方。语义复核仍依赖所选模型，不代表独立人工验证。

每次写作、改写和最终整理前重新读记忆。只有明确以“请记住/以后请/纠正/更正/我的偏好”等开头的用户请求，或经修复复核的确定性问题，才能追加记忆。普通学习内容不自动写入纠错规则；记忆不能代替事实来源。

发布为两步：运行返回 prepared receipt 和稳定 turnId 的结果；UI 将材料刷新到资料库后调用 config `run.ack`（sessionId/runId/turnId），才把 receipt 标记 complete。同 turnId 重试重放已准备结果，避免重复生成。失败、暂停和停止不返回替换文件。

存储默认上限 1 GiB，可由宿主环境 `TIKER_EXPLORE_MAX_BYTES`（至少 1 MiB）调整。每线程只保留最近 3 个 checkpoint。运行开始和节点边界执行清理：已结束且不受保护的运行保留最近 20 个/30 天；清除较旧 trace、草稿及工具缓存。活跃/暂停运行和 prepared receipt 始终保留。已确认发布的原始证据、ledger 和材料包始终保留，避免已交付引用失效；达到容量且这些内容无法安全淘汰时暂停新工作，请用户整理材料，不删除证据。SQLite 使用 incremental vacuum 逐步回收空闲页。

测试使用离线宿主 fixture 和真实子进程协议，覆盖来源/语义失败、持久澄清恢复、渠道轮转、指定来源链接下钻、来源版本门槛、段落映射、发布重放/确认、取消、显式纠错及存储清理。它们不代表真实网关和七类真实网站的端到端验收。
