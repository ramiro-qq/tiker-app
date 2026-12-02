# 探知 V2：基于证据、标签与 Skill 的学习工作流技术方案

日期：2026-11-26。状态：用户已确认，V2 实现已落地；验证范围及剩余发布验收见 [实施记录](implementation-report.md)。

本方案替代旧的固定「意图 → 一轮搜索 → 大纲 → 整份生成」设计。现有代码仍按旧流程运行，本文及示例文件不代表功能已上线。

## 1. 目标与设计结论

让探知成为能够按领域研究资料、用正文证据编写学习材料、积累纠错经验的本地学习工作台。

必须实现：

1. 使用 LangChain 自定义模型适配层，统一流式调用、结构化结果、工具调用、取消与预算；使用 LangGraph 组织可暂停、可恢复的工作流。
2. 学习任务必须明确目标并确定一个主类别标签；不明确时持续澄清，不能擅自选择。
3. 通过标签匹配已启用 Skill，支持多个 Skill 组合，以及上传、删除、启用、禁用、版本追溯。
4. 工作流以 Markdown 保存到用户本地；既能直接编辑，又能根据自然语言要求生成修改；保存初始模板，支持一键重置。
5. 每次生成正文前读取有大小上限的本地记忆文件；经验按时间追加，超限从最早条目开始淘汰。
6. 无对应领域 Skill 时使用兜底学习 Skill，覆盖掘金、GitHub、百度、头条等检索渠道；无法取得可靠证据时暂停，不退回模型常识教材。
7. 从知识点、原文片段到材料段落建立可追溯关系，并以确定性检查与语义复核共同控制交付。

可靠性目标是「有来源、可核对、有边界、能纠错」。LangChain 只提供编排与调用基础；Skill 只提供方法，均不能单独保证事实正确。模型依然负责分类、阅读分析、组织解释，来源事实必须受到证据约束。语义判断也可能误判，产品不得显示“绝对正确”或把评分包装为准确率。

## 2. 当前基础与接入方案

### 2.1 已核查的工程基础

- React/TypeScript 前端，Tauri 2 + Rust 后端，当前没有 LangChain/Node sidecar。
- 前端 `src/features/Learning.tsx` 驱动三段 IPC；`src/shared/agent/` 已封装取消、进度和 custom 模型选择。
- Rust `src-tauri/src/agent/` 已具备公开网页读取、GitHub 内容解析、链接下钻和来源约束，可继续复用。
- 当前 completion 主要处理文字 Chat Completions；不能假设已经支持 tool_calls、工具消息、JSON Schema 或 LangChain 消息协议。
- 会话和文档位于资料库 `.tiker/content.json`；模型与凭据继续由现有模型配置管理。新增运行数据不强塞进整库 JSON。
- 插件页目前是浏览器剪藏插件页面；新增 Skill 管理应扩展此页，保留原剪藏功能与底部插件入口。

### 2.2 接入方案比较

| 方案 | 优点 | 代价 | 结论 |
| --- | --- | --- | --- |
| TypeScript LangChain/LangGraph sidecar + Rust 能力宿主 | 契合现有 TS 类型；复用 Rust 网页、凭据、归档；运行边界清晰 | 增加 Node 运行时打包与双向 IPC | 推荐 |
| Python LangChain/LangGraph sidecar | Python 研究工具生态丰富 | 增加 Python 发行、协议类型和跨平台维护负担 | 当前没有必须使用 Python 的需求 |
| WebView 内直接运行 LangChain | 少一个后台进程 | 页面生命周期影响任务；网络和凭据边界更复杂；不利于持久化恢复 | 不采用 |

推荐方案使用 LangChain JS、`@langchain/core`、`@langchain/langgraph`、Zod、YAML 解析器及本地 SQLite checkpoint 适配。具体依赖版本在实现阶段验证兼容后锁定，不以文档中的 latest 作为可复现版本。

sidecar 交付为应用随包的固定 Node 可执行文件与构建后的 JS 资源，不要求用户安装 Node，不依赖 `npx` 或系统 PATH。由 Rust 按固定资源路径启动，通过标准输入输出通信，不开放本地 HTTP 端口。Tauri externalBin 支持随应用携带外部二进制；本项目的签名、体积和目标平台仍须实际打包验收。[Tauri 官方说明](https://v2.tauri.app/develop/sidecar/)

## 3. 分层、调用链与边界

```mermaid
flowchart TD
    UI[探知会话 / 插件 Skill 管理 / 工作流编辑] --> HOST[Rust IPC 与运行宿主]
    HOST <--> GRAPH[LangGraph 工作流控制器]
    GRAPH --> DOMAIN[意图分类 / 标签匹配 / 研究 / 编写 / 检查节点]
    DOMAIN --> SKILLS[Skill 注册与按需加载]
    DOMAIN --> LC[LangChain 模型与工具接口]
    LC --> MODEL[自定义 TikerChatModel]
    MODEL --> HOST
    LC --> TOOLS[工具注册表]
    TOOLS --> HOST
    HOST --> IO[模型网关 / 公开网页 / GitHub / 文件与归档]
    GRAPH --> STORE[本地工作流版本 / 记忆 / checkpoint / 证据]
```

| 层级 | 组件 | 职责 |
| --- | --- | --- |
| 产品交互层 | 会话、进度、材料预览、Skill/工作流/记忆管理 | 展示任务标签、命中 Skill、真实操作、证据缺口与待回答问题 |
| 应用宿主层 | Rust `explore` commands / sidecar supervisor | 生命周期、固定工具权限、模型解析、文件读写、归档、取消 |
| 编排层 | WorkflowCompiler + LangGraph | 编译本地 Markdown，路由、重试预算、暂停恢复、版本固定 |
| 领域层 | GoalRouter / TagMatcher / SkillResolver / Researcher / Writer / Reviewer | 每个节点输入输出有 Schema；不同职责不共享无限聊天上下文 |
| 能力层 | LangChain `TikerChatModel` + `tool()` registry | 统一模型与真实工具调用；按需读取 Skill 资源 |
| 数据层 | Markdown + 证据文件 + SQLite checkpoints | 人可编辑的配置与机器状态分离；保存可复核的来源和结果 |

### 3.1 自定义 LangChain 模型封装

`TikerChatModel` 继承 `BaseChatModel`，实现 `_generate`、`_streamResponseChunks`、`_llmType`，并实现 `bindTools`、结构化输出适配。工具执行不藏进模型 HTTP transport，由工具调度层执行。[BaseChatModel 参考](https://reference.langchain.com/javascript/langchain-core/language_models/chat_models/BaseChatModel)

完整调用链：领域节点 → LangChain Runnable/Agent → TikerChatModel → sidecar 发出 `host.model.invoke` → Rust 解析已有 custom 模型与凭据 → 实际网关 → 标准化 AIMessage/Chunk → 节点。Rust transport 是网络后端，编排、消息协议和工具绑定属于 LangChain 封装。

模型请求合同包含 `callId/runId/modelId/messages/tools/responseSchema/stream/deadline`；返回区分 `text_delta/tool_call_delta/usage/finish/error`。必须完整保存工具调用 ID、分片参数及 ToolMessage 关联，不能把工具调用退化成普通字符串。

- 所有文字角色默认使用探知当前选中的同一个可用 custom 模型，不新增模型管理入口，也不因角色名称自动切换模型。
- 模型能力档案区分 streaming、native tools、native structured output、上下文预算。网关端点兼容不等于实际具备这些能力；首次使用或配置变化时探测并缓存能力。
- 支持原生工具调用时可使用局部研究 Agent。否则由模型输出受 Zod 校验的结构化行动计划，LangGraph 调度同一组真实工具；界面标明兼容执行模式，不能伪称原生 tool calling。
- 不支持原生结构化输出时采用 JSON + Schema 校验，最多修复一次。仍不合法则停止当前节点，不执行猜测出来的参数。
- 继承现有连接/空闲/总时限与提前取消语义，增加 token/调用数预算；重试只由一个策略层决定，避免 LangChain、Rust 与工作流各自叠加重试。
- API Key 不进入前端、Skill、工作流、记忆或运行日志；sidecar 只收到 modelId 和规范化结果，凭据留在 Rust 宿主。
- 上下文按节点构建：目标卡、相关记忆、当前 Skill、相关证据块、当前章节与必要前文摘要。不发送全部历史、所有 Skill 和所有来源全文；上下文预算不足时分页取证或拆分节点，不能悄悄裁掉引用证据。

LangChain 工具使用有输入 Schema 的真实函数注册，Skill 的调用采用 `load_skill`/`read_skill_resource` 渐进加载模式；这是自定义 Skill 注册服务，不宣称 LangChain 会自动执行任意 SKILL.md。[工具文档](https://docs.langchain.com/oss/javascript/langchain/tools) · [Skills 模式](https://docs.langchain.com/oss/javascript/langchain/multi-agent/skills)

### 3.2 工具注册表

| 工具 | 输入重点 | 输出与约束 |
| --- | --- | --- |
| `search_web` | query、channel、domains、language、limit | 候选 URL/标题/摘要；摘要不能直接作为事实证据 |
| `fetch_page` | source URL、版本或目标段落 | 实际正文、最终 URL、状态、内容哈希、读取时间；复用公开 URL/重定向检查 |
| `read_github` | repo、ref、path | README/文档/源文件及 commit；仓库名或 star 数不是技术证据 |
| `load_skill` | skillId、固定版本 | 正文方法和 manifest；只允许本轮已解析且仍启用的 Skill |
| `read_skill_resource` | skillId、相对资源路径 | references/assets 内容；路径限制在对应 Skill 根目录 |
| `read_learning_memory` | libraryId、tagIds | revision、全局/匹配经验；由每个正文节点强制调用 |
| `get_evidence` | claimId 或 chunkIds | 原文片段和来源元数据，禁止只返回先前 AI 摘要 |
| `check_material` | draftId、claimMap | 确定性检查结果与待语义复核项 |

`publish_material`、`write_memory`、`activate_workflow`、Skill 管理是宿主应用操作，不对网页内容或研究 Agent 暴露。模型可以建议修改，但不能借工具修改自己的证据门槛。

V1 工具集不执行外部 Skill 的脚本，不运行任意 shell、不安装 npm/pip、不写业务项目。技能包可包含 scripts 作为待支持资源，但导入预检必须明确显示其执行需求；依赖脚本才可工作的 Skill 标为 `incompatible`，不能显示“启用成功但实际忽略”。代码案例默认未执行，不得写成实测通过；隔离代码执行器作为后续独立能力，不是本版质量门槛的虚构组成。

### 3.3 Sidecar 通信与故障恢复

- 双向 JSON-RPC 2.0、UTF-8 NDJSON，消息 ID 与 `runId/callId` 唯一；stdout 仅协议，stderr 脱敏日志。
- 控制消息上限 1 MiB；正文通过分片事件或宿主分配的 artifactId 读取，禁止任意绝对路径引用。
- 父进程持续收发，不能在等待模型返回时阻塞工具/取消消息；限制队列长度并使用背压。
- 子进程退出后，运行标记 interrupted，清理模型请求；重启后从 checkpoint 恢复，已完成工具调用按幂等键复用。
- Rust 不根据子进程任意消息执行系统命令，只分派已注册宿主方法。
- 同一会话一次只允许一个运行；全应用默认同时运行 2 个任务；库切换后旧任务事件不得写入新资料库。

## 4. 标签体系与澄清规则

### 4.1 知识类型与任务标签

维护应用级本地 `taxonomy.json`，初始类别如下。一个任务只有一个用于调度的 `primaryTagId`，可以有多个 `secondaryTagIds`，避免 monorepo、微前端、开源项目混在无层级字符串里。

| 主标签示例 | 父类别 | 典型目标 |
| --- | --- | --- |
| `frontend.monorepo` | 前端工程 | workspace、依赖组织、构建缓存 |
| `frontend.microfrontend` | 前端架构 | 子应用集成、隔离、通信 |
| `backend.scheduling` | 后端工程 | 定时触发、补偿、分布式调度 |
| `database.redis` | 数据存储 | 数据类型、缓存、持久化与一致性 |
| `ai.rag` | AI 应用 | 检索、重排、生成与评估 |
| `ai.agent` | AI 应用 | 工具调用、状态、编排与约束 |
| `opensource.project-study` | 项目研究 | 某个仓库架构与关键实现 |
| `general.technical-learning` | 通用技术 | 确认具体目标后，暂未细分的知识类型 |

父级稳定 ID 为 `frontend`、`backend`、`database`、`ai`、`opensource`、`general`；父级可绑定 Skill，任务优先选择叶子标签。每项包含稳定 ID、名称、定义、别名、正反例、父级。`redius` 可作为 redis 的拼写候选；只有结合上下文消歧后才能规范化。用户学“Redis 定时任务”时，先区分缓存本身、延迟队列、任务调度目标；主标签按最终学习目标确定，其他作为次标签。

分类顺序：精确别名/规则召回 → 模型对现有候选分类并给出文本依据 → 判断歧义 → 用户确认。可选关键词索引，不把 embedding 设为必需服务。

`matchScore` 仅是调度排序分数，不显示为正确概率。初始自动匹配条件为得分 ≥ 0.80、第一第二候选差 ≥ 0.15，且没有目标/对象/版本的实质歧义；这些值必须通过标注集校准。模型自报“很确信”不能覆盖歧义规则。

### 4.2 澄清交互

- 非学习输入：保存到 awaiting_goal，只邀请用户补充想弄懂的知识、方法或项目；不进入搜索。
- 标签不确定：每轮提出 1～3 个影响最大的问题或候选方向，保存原始目标和已有回答；等待回答期间不消耗模型运行时限。
- 回答后重新匹配，直到能确定类型；不设置“问满三次就自动选第一项”。用户随时可取消或直接选定候选标签。
- 需要通用类别时，说明“目标已明确，但还没有细分类别”，让用户确认通用技术标签或创建新标签；不能用通用标签掩盖目标不清。
- 没有 Skill 与标签不确定是两个问题：标签已明确但无 Skill，应直接走兜底，不反复追问用户。
- 标签创建支持用户手动添加、模型提议后保存；重命名不改变 ID，删除被引用标签需重映射或保留 tombstone，历史运行快照不变。

## 5. Skill 扩展、组合与管理

### 5.1 包格式与上传

兼容 `SKILL.md` 的 YAML frontmatter + Markdown 结构；领域绑定放入应用侧 `skill.json`，避免要求第三方都遵循 Tiker 私有字段。标准基础结构见 [Agent Skills 规范](https://agentskills.io/specification)。

```text
frontend-learning/
  SKILL.md
  skill.json          # Tiker 的版本、标签、角色、工具和来源配置
  references/         # 可选：站点说明、检查清单
  assets/             # 可选：教材模板
```

`skill.json` 字段：`schemaVersion/id/version/kind/tags/priority/requiredTools/sourcePolicy/resources`。kind 为 `domain`、`research`、`writing`、`review`、`illustration`；启用状态属于 registry，不写进可分发包。

支持三种导入：单个 SKILL.md、包含它的目录、ZIP 包。缺少 skill.json 时读取基础元数据，再由用户绑定标签和角色，生成本地映射。上传只是本机导入，不上传到远程服务器。

预检限制：ZIP ≤ 10 MiB、解包 ≤ 30 MiB、≤ 200 文件、SKILL.md ≤ 64 KiB、文本资源单文件 ≤ 256 KiB。拒绝绝对路径、`..` 越界、符号链接、重复规范化路径及压缩炸弹；在临时目录检查后原子安装。单独上传但引用了未提供资源时给出错误，不能静默启用。

### 5.2 管理行为

- 插件页增加「学习 Skills」区域，与现有浏览器剪藏插件共存；按标签、角色、内置/上传、启用状态筛选。
- 列表显示名称、描述、标签、版本、能力兼容、启用状态；详情展示站点、工具需求与文件内容。
- 上传成功后可直接启用兼容的文档型 Skill；不增加每次运行审批。存在不兼容能力时明确阻止启用并说明原因。
- 用户 Skill 可删除；内置 Skill 可禁用但不能删除安装包资源。内置 fallback 属于可禁用项，若所有匹配及兜底都被禁用则暂停并提示启用，绝不绕过用户开关。
- 同 ID 新版本采用显式更新，记录内容哈希；同 ID/版本不同内容不能静默覆盖。
- 启用作用于后续解析；禁用后运行中未开始的该 Skill 步骤暂停并重新匹配，已产出的证据保留来源记录。删除先禁用并解除引用，正在执行该 Skill 的调用取消，包从活动目录删除；历史运行中的不可变快照按运行保留策略保留，不再参与匹配。
- 运行固定版本、hash、标签绑定与路由结果；更新 Skill 不偷偷改变正在写的章节。

### 5.3 匹配和组合

优先级：用户为本任务显式选择 → 主标签精确匹配 → 父类别匹配 → 通用兜底。同级先按配置优先级、标签特异性排序；同分且策略冲突时请用户选择，不能随机选。

每轮最多 1 个主领域 Skill、2 个补充研究 Skill、1 个写作 Skill、1 个复核 Skill；配图为可选的单独后置 Skill。超出时按目标相关性裁剪，并记录未选原因；不把所有 Skill 正文拼入 system prompt。

来源策略合并：指定 URL 的范围约束优先；被阻止站点取并集；优选站点去重排序；工具权限取宿主允许、工作流允许和当前 Skill 请求的交集。写作口吻可覆盖通用写作偏好，证据和交付门槛不可覆盖。

Skill 加载并非完成调研：运行记录必须区分 matched、loaded、tool_executed、evidence_collected。只有实际 tool receipt 才显示“已搜索/已读取”。

### 5.4 初始内置包

首批规划：`general-learning`（兜底）、`frontend-learning`、`backend-learning`、`database-learning`、`ai-learning`、`opensource-project-learning`、`material-writing`、`evidence-review`。子领域后续可增量细分，无需修改主工作流代码。

示例已附：[前端学习 Skill](skills/frontend-learning/SKILL.md)及其 [manifest](skills/frontend-learning/skill.json)、[兜底学习 Skill](skills/general-learning/SKILL.md)及其 [manifest](skills/general-learning/skill.json)。这些是方案样例，不是本机已安装 Skill。

## 6. 本地 Markdown 工作流

### 6.1 存储、编译与修改

工作流由一个 Markdown 文件中的三部分组成：frontmatter 元信息、唯一 `yaml workflow` 围栏中的可执行 DSL、正文中明确命名的节点说明。WorkflowCompiler 只读取指定 DSL 和其中引用的说明，不把整篇自然语言交给模型自由决定执行顺序。

DSL 只能引用 NodeRegistry 中已注册的节点和 ConditionRegistry 中的条件；参数经 Schema 检查，不允许 eval、JavaScript 表达式或任意脚本。用户能调整研究顺序、来源偏好、章节模板和有限预算；不能移除读取记忆、分类确认、证据检查、最终校验和发布边界。

初始模板由应用资源携带，首次复制到本地 `workflow.initial.md`；`workflow.md` 是当前可编辑版本。应用内初始副本有内容哈希与只读标志，损坏时从随包模板恢复。升级附带新版模板时保存为新候选，不自动覆盖用户当前版本与最初模板。

用户提出“以后讲前端时先看中文官方文档，再看掘金案例”等要求时，控制器识别为流程修改请求，模型生成差异草案 → 编译/门槛检查 → 展示改动摘要 → 用户点击应用后原子保存并增 revision。这是持久修改的应用操作；普通学习任务不需要审批。单次要求也可只形成 task override，不污染全局。

直接编辑文件时做相同编译验证；不合法的文件保留为待修复草稿，并继续使用最近一次有效版本，同时显示错误。必须展示“当前编辑文件未生效”，不能让用户误以为修改已执行。

一键重置只需点击「重置工作流」：备份当前版本，恢复首次安装模板并生成新 revision；提供撤销。重置不删除 Skill、标签、记忆或材料，不改变进行中任务的固定版本。另设“采用随当前应用提供的新模板”，避免与恢复最初版本混淆。

### 6.2 默认状态流程

```mermaid
flowchart TD
    START[读取有效工作流与记忆] --> GOAL[学习意图识别]
    GOAL -->|不是学习或目标不清| ASK[请用户补充目标]
    ASK -->|回答| GOAL
    GOAL -->|学习目标| TAG[匹配主标签和次标签]
    TAG -->|有歧义| CLARIFY[提问并保存断点]
    CLARIFY -->|回答| TAG
    TAG -->|已确定| SKILL[解析并加载已启用 Skill]
    SKILL --> PLAN[知识问题拆解与研究计划]
    PLAN --> SEARCH[检索 / 读取 / 记录原文证据]
    SEARCH --> GATE[核对核心知识证据与版本冲突]
    GATE -->|有缺口且未超预算| SEARCH
    GATE -->|缺口无法补齐| WAIT[暂停或确认缩小学习范围]
    WAIT -->|补充来源或调整目标| PLAN
    GATE -->|证据满足| OUTLINE[以证据覆盖决定大纲]
    OUTLINE --> MEM[重新读取记忆]
    MEM --> WRITE[按章编写草稿与 claimMap]
    WRITE --> REVIEW[确定性检查和语义复核]
    REVIEW -->|可修复且有预算| MEM
    REVIEW -->|需补证据且有预算| SEARCH
    REVIEW -->|仍不满足| WAIT
    REVIEW -->|章节通过| NEXT{还有章节?}
    NEXT -->|有| MEM
    NEXT -->|无| FINAL[整合 / 去重 / 引用与边界检查]
    FINAL -->|通过| PUBLISH[发布新材料版本]
    FINAL -->|未通过| WAIT
    PUBLISH --> MEMORY[追加已确认纠错经验]
```

LangGraph 的工作流和 Agent 模式可以组合；外层图固定关键门槛，研究节点内允许模型受限选择工具，不使用完全自由的多 Agent 讨论来代替证据。[工作流说明](https://docs.langchain.com/oss/javascript/langgraph/workflows-agents)

### 6.3 执行预算与可恢复状态

默认每次运行：研究最多 3 轮、抓取最多 36 页、正文来源最多 20 份、每轮检索 6 次、每章改写 2 次、文字模型调用总计 60 次、活跃运行总计 20 分钟。搜索/读取并发最多 4。等待用户不计活跃时间。工作流可以下调；上调不超过宿主上限：5 轮、60 页、30 份来源、10 次检索/轮、3 次改写/章、100 次模型调用、30 分钟活跃时间。

来源正文保存全文及分块，供按需读取；网页原始响应仍限制 2 MB。每个节点有独立输入 token 预算，默认正文生成输入最多 16k tokens、输出目标最多 4k tokens，必须适配所选模型的已知上下文上限；上限未知时采用保守配置并显示未知，不依赖服务端截断。全文超限需分页提取相关 chunk，不能将模型摘要当成唯一证据。

达到预算返回 `needs_sources/needs_scope_change/budget_exhausted`，展示哪些已完成、哪些未证实，保留草稿。用户继续时创建有新预算的 attempt，沿用有效证据；不会后台无限循环。

LangGraph checkpointer 用本地 SQLite 持久化 `libraryId/sessionId/runId` 状态与等待问题；不能使用仅内存 MemorySaver 冒充重启恢复。SQLite checkpoint 适配在 P0 验证，使用与锁定 LangGraph 版本匹配的适配器；若含原生模块，必须作为目标平台资源随包交付并在安装包中加载验证，不能假设 JS bundler 会自动包含。状态包含工作流/标签/Skill hash、目标、证据索引、大纲、章节状态、预算、错误、待回答问题及 artifactId，正文大对象存文件。

恢复 `interrupt` 节点可能重执行节点代码，因此提问前后的写操作、工具动作、材料发布必须幂等。模型或网页请求取消后不得把迟到事件写回状态。[持久化](https://docs.langchain.com/oss/javascript/langgraph/persistence) · [中断恢复](https://docs.langchain.com/oss/javascript/langgraph/interrupts)

## 7. 调研、证据与材料可靠性

### 7.1 搜索不是证据

兜底 Skill 需实际生成以下渠道的搜索任务：

| 渠道 | 用途 | 执行方式 |
| --- | --- | --- |
| 掘金 `juejin.cn` | 中文实践、踩坑、案例 | 搜索引擎站点限定，获取候选后读取正文 |
| GitHub `github.com` | README、文档、实现、版本 | 搜索 + 公开 GitHub 内容接口，记录 ref/commit |
| 百度 | 中文广域检索 | 搜索适配器；不可用时以可用搜索引擎进行相同目标检索并记录降级 |
| 头条 `toutiao.com` | 中文解释与交叉线索 | 站点检索，正文读取成功才可引用 |
| 官方/原始资料 | API、版本行为、原理依据 | 根据主题发现项目官网、文档、规范或原始论文，再实际读取 |

搜索服务实现与站点清单解耦。现有 DuckDuckGo/Bing 可作为首批适配基础；百度 adapter 的真实可用性必须单独验收，不承诺一定能抓取。掘金/头条的动态内容、反爬、登录限制可能导致失败，进度如实显示，切换公开可读资料；不能编造已访问记录，不绕过登录。

在可用预算内轮转渠道，避免某个站点占满抓取额度。主领域 Skill 命中时用它的站点与检索方法；兜底四渠道不会被硬塞进所有领域任务。用户指定来源时默认只在来源及其公开链接范围内研究，扩展到外部资料需明确标为补充范围，不能替代指定正文。

### 7.2 数据合同

| 对象 | 必须字段 |
| --- | --- |
| LearningTask | taskId、goal、原文、用户基础/深度、primaryTagId、secondaryTagIds、澄清记录、status |
| SourceDocument | sourceId、requestedUrl、finalUrl、title、publisher、retrievedAt、declaredVersion、commit、contentHash、正文路径、读取结果、指定入口归属 |
| EvidenceChunk | chunkId、sourceId、标题路径、正文范围、原文、正文 hash |
| KnowledgeClaim | claimId、具体知识结论、适用版本、essential、证据 chunkIds、status、冲突说明 |
| StudySection | sectionId、目标、前置依赖、claimIds、例子来源、完成检查项 |
| DraftClaimMap | draftVersion、段落 ID/文本范围、claimId、chunkIds、事实/解释/示例类别 |
| ReviewFinding | findingId、类型、严重度、段落、依据、修复动作、修复后复核结果 |
| RunManifest | runId、workflow/taxonomy/Skill/model 标识、记忆 revision、预算与 receipts、发布版本 |

区分 `observed`（已读取原文）、`supported`（经审查可支持结论）、`conflicting`、`missing`。原文存在不代表结论已经成立；AI 摘要不能作为独立来源回引。相同作者转载、镜像及相同正文 hash 视作同源，不计算为两份独立佐证。

### 7.3 证据门槛

- 每个 essential 知识点至少有可读取原文支持；指定来源任务每个指定入口都必须有符合目标的实质正文，否则暂停。
- 稳定概念优先官方、规范、维护者文档或原始论文；社区材料用于解释、案例和局限，不因站点名自动视作权威。
- API、安装步骤、配置参数、版本行为：必须有对应版本的官方文档或仓库实现。只有社区转述不足以交付为确定步骤。
- 一般实践建议缺少第一手来源时，需要至少两份可追溯、内容独立且版本相容的来源，仍标明为社区经验；比较、性能和数值不能由“多数文章这么说”升级为事实。
- 性能数字、兼容性断言与争议结论必须保留测试条件或原始依据；资料冲突未解决时并列说明并阻止把它写成唯一结论。非必学争议可明确延期，不影响剩余有证据范围的发布。
- 资料不够时补检索，仍不够则请求正文/来源或缩小目标。用户同意缩小后重算 essential 集合，不能悄悄删掉缺证据章节。
- 不启用旧的“没有来源就根据模型已有知识生成完整教材”路径。模型可写通俗解释，但与来源观点区分，不能引入未经证实的新事实。

### 7.4 逐章编写与复核

先根据知识问题和证据覆盖构造大纲，不固定 4～10 章或强制一份 5000 字。默认一份连贯材料，但通过多个章节节点逐步生成，按范围拆分文件。每章输入相关原文块、已通过章节摘要、统一术语表、Skill 方法和当前记忆。

章内按主题需要组织：学习后能做什么 → 术语解释 → 工作机制 → 来源支持的具体例子 → 适用/不适用条件 → 易错点 → 自测及答案依据。不给非代码主题强塞代码，不用目录概述代替教学。自测题与目标对应；答案能回到证据，不只让模型自由评判“应该懂了”。

检查分两层：

1. 确定性检查：来源与 chunk 存在、hash/范围对应、引用 ID 可解析、essential 覆盖完整、版本字段齐全、Markdown AST/链接/代码围栏有效、文档安全、重复段落、记忆规则的可执行检查器通过。
2. 语义复核：逐条比对事实与原文是否支持、是否错误推导、是否把社区经验写成规范、解释是否跳步、案例能否说明该知识、自测能否测到目标。Reviewer 只看到目标、草稿和原文证据，不把 Writer 的“自评通过”当依据。

同一模型复核不构成独立事实验证。不能据此宣称“多模型交叉核验”；只有多个独立来源才算交叉取证。新草稿每次改写后重新建立 claimMap，不能复用失效的段落位置。

发布必须满足 essential 覆盖 100%、全部事实段落具备可解析映射、无 unresolved blocker、无伪造来源/实测、最终格式检查通过。这里的 100% 是检查覆盖率，不是事实准确率。确定性与语义两层结果都写入质量报告；无法判定的条目标为需确认。

界面流式显示的是“编写中/待核验草稿”；通过发布事务后才成为 ready。配图在正文通过后执行，失败不影响有证据正文；图中数字、步骤和术语也必须来自该章，不能靠配图掩盖正文缺口。

## 8. 本地记忆文件与容量淘汰

### 8.1 定位和格式

每个资料库维护一个 `.tiker/explore/memory.md`，只保存可操作的纠错经验与明确偏好，不保存完整对话，不充当知识事实库。不同资料库不自动共享，避免把项目特例变成全局常识。

文件为受控 Markdown：frontmatter 保存 schema/revision；每条有稳定 id、时间、tagIds、触发问题、避免规则、checkerId（可选）、依据、状态。示例见 [memory.initial.md](templates/memory.initial.md)。

### 8.2 每次生成必须读取

任务开始先读取一次，**每个章节的首次生成、局部改写、追问重写、最终整合生成前都再次读当前文件**，记录 revision/hash。对启用条目先做确定性标签过滤：全局规则和匹配当前标签/父类的规则都进入 ContextBuilder，不能只靠模型挑“看起来有关”的记忆。

全文硬上限 64 KiB（UTF-8，含格式），最多 128 条、单条最多 2 KiB。正文调用为记忆预留 token 预算；适用条目装不下时拆小生成单元或暂停提示整理，不能无声省略规则后声称“已读取并应用全部记忆”。默认模型的记忆输入预算目标为 8k tokens，实际需通过 tokenizer/保守估算核算。

记忆可见性不等于保证不再犯错。能形式化的规则绑定内置 checkerId，在交付前强制执行；其余经验进入 Writer/Reviewer 检查清单，报告遵循结果和未能自动判定项。checkerId 只能引用注册代码，记忆文件不能注入执行脚本。

### 8.3 追加、淘汰与并发

写入来源只允许：用户明确纠正/偏好、工具确定性发现并已定位的问题、经修复复核确认的问题。单次网络偶发失败记录在运行日志，不自动形成“永远不访问某站点”；模型未经证实的猜测不能写成永久记忆。

按创建时间升序存储，新条目追加在末尾。重复规则更新内容和 lastSeen，不移动创建顺序；纠正旧规则先移除失效规则再追加新规则。写入前计算序列化字节数，超过 64 KiB 或 128 条就逐条移除最前面的完整条目，直到两项均满足；单条超过 2 KiB 则拒绝写入并要求压缩，不切半条。没有“固定置顶不淘汰”的记忆例外，产品强制规则另存代码。

读写通过资料库锁 + revision CAS + 临时文件原子替换；冲突时重读、合并并重新执行淘汰。损坏文件先保存损坏副本，尝试最近有效备份，无法恢复则暂停生成并提供重置入口，不悄悄当作空记忆。

保留最近一份 memory.md.bak（同样 ≤ 64 KiB）；UI 显示当前大小、条目数、最近淘汰记录，支持查看、编辑、删除、启停和清空。按运行保存的记忆快照有独立保留期限，不回流活跃记忆。FIFO 意味着旧经验终将失效，这是用户要求的容量机制；常见基础约束应固化到系统规则或内置 Skill。

最终发布前发现记忆 revision 变化时，针对新生效规则重做受影响检查；不必把已生成全文无条件重写。

## 9. 本地目录、版本与同步

```text
<app_data>/explore/
  taxonomy.json
  skills/registry.json
  skills/user/<skillId>/<version>/...
  builtin-manifest.json

<library>/.tiker/explore/
  workflow.initial.md             # 首次模板本地副本
  workflow.md                     # 当前编辑文件
  workflows/<hash>.md             # 有效与历史版本
  memory.md
  memory.md.bak
  state.sqlite                    # checkpointer 与幂等记录
  runs/<runId>/manifest.json
  runs/<runId>/events.jsonl
  runs/<runId>/sources/...
  runs/<runId>/evidence.json
  runs/<runId>/drafts/...
  runs/<runId>/review.json
```

内置 Skill 和初始工作流原件属于随包只读资源；registry 可以禁用，不直接修改应用安装资源。Skill 库为应用级，工作流和纠错记忆按资料库隔离；当前库可在工作流中排除某个已启用 Skill，但不能启用全局禁用项。

本版新增运行目录、Skill、工作流和记忆默认本机保存，不加入现有 GitHub 内容同步；最终已发布材料仍复用原有内容同步协议。另行导出配置包时显式选择范围，不包含模型凭据、个人绝对路径、未经选择的运行正文；导入 Skill 必须重新验证。

运行快照只留必要版本和证据，默认最近 30 天且最多 1 GiB；先删除最早的已结束且未被材料依赖的运行。已发布材料保留自己的 evidence bundle 直到材料删除，不能被缓存清理破坏引用；此类占用单独显示。磁盘不足时暂停新抓取，不能先删证据再保留“已核验”标识。

## 10. 交互与兼容迁移

- 探知输入区保留现有模型原位选择，只允许配置中可用 custom 模型；不恢复齿轮、旧要求描述和模型管理入口。
- 任务信息展示已确认标签、选用 Skill、工作流版本和证据状况；过程展示公开操作记录，不显示模型内部推理。
- 工作流编辑、版本、重置及记忆管理放到插件页「探知配置」区域，探知页可打开对应管理视图；这是学习流程配置，不是旧要求描述设置弹框。
- 标签不确定时在会话中提问；来源不足时显示缺口和补充入口；没有启用的 fallback 时直接说明，不假装自动完成。
- 保持主菜单「搜索 → 探知 → 收藏 → 文档」、固定折叠图标及底部插件/设置位置；插件入口继续进入原插件页面，浏览器剪藏内容保留。
- 所有新增控件遵守现有 outline/模拟焦点框禁令，使用背景、文字/图标颜色表达焦点；保留 Tab、Enter、Space、Escape。
- 历史材料保留，标为旧流程生成，不追认 V2 证据检查。旧 requirements 字段仍忽略。
- 改写使用新 draftVersion；只有新材料通过发布事务才替换当前 ready 版本，失败与停止保留旧材料。归档仍调用现有幂等实现。
- 发布采用 `runId + draftVersion` 幂等键：先落盘草稿与证据、记录准备发布，再写 content.json，最后标记完成；重启按日志核对，不重复发布或留下半个证据包。

## 11. 实施拆分与验收

下表是架构方案的落地顺序，不是已执行的开发记录。先验证运行时接入，再做流程，不以 UI 演示代替实际证据链。

| 阶段 | 主要交付 | 受影响位置 | 独立验收 |
| --- | --- | --- | --- |
| P0 运行时接入 | sidecar 打包、双向协议、TikerChatModel、能力探测、取消 | 新 `agent-runtime/`；Rust 新 `explore/runtime.rs`、`model_bridge.rs`；tauri bundle 配置 | 真实 custom 网关文字/流式/原生工具/兼容工具；断流取消；目标平台随包启动 |
| P1 配置资源 | Skill 注册/导入/开关/删除，标签，workflow 编译/版本/重置，memory 读写/FIFO | 新 `agent-runtime/src/{skills,workflow,memory,tags}/`；Rust 新 `explore/config.rs`；插件页组件 | 导入有效包、拒绝越界包；开关即时生效；无效 workflow 不激活；精确 FIFO 与并发 |
| P2 研究工作流 | 澄清、标签匹配、Skill 解析、工具调研、checkpoint | 新 `agent-runtime/src/{graph,nodes,tools}/`；复用 Rust research/pages/crawl | 多轮回答后恢复；明确标签无 Skill 走 fallback；四渠道实际调用记录与失败降级 |
| P3 证据教材 | claim ledger、证据驱动大纲、逐章编写/复核/补查、发布事务 | 新 `agent-runtime/src/{evidence,material,review}/`；Rust 新 publish 适配 | 无证据禁止 ready；引用错配阻断；版本冲突、改写、记忆新规则检查；旧材料保留 |
| P4 产品迁移 | 新 IPC、进度状态、管理界面、历史兼容、配图后置 | `src/shared/agent/`、`src/features/Learning.tsx`、`src/features/Plugins.tsx` | 不改变模型与导航约束；重启恢复；导出归档同步回归；真实材料人工验收 |

新目录建议按职责拆分：

```text
agent-runtime/src/
  protocol/                 # 双向消息与取消
  models/                   # TikerChatModel、能力与结构化结果
  graph/                    # State、图编译和 checkpoint 适配
  workflow/                 # Markdown/DSL 解析与验证
  tags/                     # 分类候选和澄清
  skills/                   # registry、解析、匹配、版本快照
  tools/                    # LangChain 工具与宿主调用桥
  evidence/                 # 原文分块、claim ledger、引用映射
  material/                 # 大纲、章节、整合与发布合同
  review/                   # 确定性检查和语义复核
  memory/                   # 读取、过滤、FIFO、revision
```

测试矩阵必须包含：

1. 意图与标签标注集：monorepo/微前端/调度/Redis/RAG/Agent/项目研究、错拼、复合目标、非学习输入、歧义直到确认。
2. Skill 生命周期：文档型第三方包、缺资源、脚本依赖、同版本冲突、启停/删除与正在运行任务、fallback 禁用。
3. 工作流：未知节点/条件、绕过必需门槛、无界环、无效参数、外部编辑损坏、自然语言差异应用、重置与撤销。
4. 记忆：每次生成确实重读；UTF-8 字节边界；64 KiB/128 条；最旧条目先淘汰；重复规则顺序；CAS 冲突、备份恢复、不可截断必需规则。
5. 来源：搜索摘要无正文、动态页、付费预览、原文无关、转帖去重、部分读取、重定向私网、版本冲突、指定入口不足。
6. 材料：存在引用但论断不受支持、虚构测试结果、核心知识缺漏、改写后引用范围失效、Markdown 解析错误、流式草稿误标 ready。
7. 运行：并发与库切换、停止后迟到事件、进程崩溃、澄清等待重启、发布中断及预算耗尽。

发布门槛：确定性回归全通过；至少 30 个固定研究样本用于比较旧/新流程，另做 7 类各至少 1 个真实网络+真实模型端到端验收。每份材料人工核对至少 10 条事实（不足 10 条则全部）、所有 essential 点和所有高风险版本/数值断言，不能发现无依据核心结论、伪引用或虚构实测；普通事实抽样错误必须修复后重验。检索渠道受限样本需验证暂停/降级状态，不能算正常生成成功。

对教学效果，人工检查“术语首次解释、机制与例子对应、步骤有预期结果、误区说明原因、自测答案有依据”。记录缺陷数量、证据缺口处理率、耗时与调用成本，不用模型自评分替代人工验收。

执行项目已有 `npm run test:agent`、新增 runtime/配置/证据测试、Rust 测试及 `npm run build`；所有界面变更检查点击、Tab、弹框自动聚焦的 computed outline/box-shadow，并运行 `npm run check:focus-styles`。跨平台发布前验证对应安装包，而非仅 dev server。

## 12. 场景走读与设计边界

### 场景 A：学习 monorepo

用户输入“我会 React，想理解 monorepo 如何管理依赖并做构建缓存”。识别 `frontend.monorepo`，加载前端领域 Skill；从学习问题出发找到对应 workspace/构建工具官方资料，掘金作案例补充。不能把某一工具功能写成所有 monorepo 的固有能力。章节生成前读取记忆，按同一示例逐步解释依赖图、任务图、缓存边界，再复核引用。

### 场景 B：学习 Redis 定时任务

先询问目标是了解 Redis 过期机制、实现延迟队列还是分布式调度。若确认延迟队列，主标签为调度、次标签为 Redis；加载后端与数据补充 Skill。若记忆有“不得承诺过期通知精确定时”，生成与复核都检查此项，来源不足则不提供可靠性承诺。

### 场景 C：已知标签但没有 Skill

用户确认学习某个新的存储引擎，已创建相应标签但没有专用 Skill。触发 general-learning，搜索官方/原始资料以及掘金、GitHub、百度、头条线索；某站无法读正文则记录失败。若只能得到几条转载标题，暂停并请求来源，不生成似是而非的介绍。

### 本版明确边界

- 包含外部 Skill 上传和使用，不包含任意第三方代码执行或在线 Skill 市场。
- 包含本地 Markdown 工作流调整，不包含任意自然语言自动执行和任意代码图节点。
- 包含学习经验文件，不把用户个人 Codex 记忆当成本产品文件，也不在本次方案任务中修改任何实际用户记忆。
- 包含原文证据和语义复核，仍需承认来源本身可能错误、模型可能误读；通过可追溯和阻断规则降低风险。
- 运行时架构、参数和包格式均为本方案的推荐设计，需要实现验证；资料站点与网关能力不保证永远可用。

## 13. 附件与资料

- [默认工作流模板](templates/workflow.initial.md)
- [初始记忆模板](templates/memory.initial.md)
- [前端 Skill](skills/frontend-learning/SKILL.md) / [manifest](skills/frontend-learning/skill.json)
- [兜底 Skill](skills/general-learning/SKILL.md) / [manifest](skills/general-learning/skill.json)
- 当前源码依据：`src/shared/agent/README.md`、`src-tauri/src/agent/{learning,prompts,completion,validation,research,crawl}.rs`、`src/features/{Learning,Plugins}.tsx`、`docs/storage-layout.md`。

外部框架资料为编写方案时核对的官方文档，实施时仍需锁定版本并通过接入测试。
