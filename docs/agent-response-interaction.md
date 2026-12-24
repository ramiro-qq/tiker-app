# 快读与探知的响应交互

## 参考依据

| 来源 | 观察 | 在 Tiker 中的应用 |
| --- | --- | --- |
| [OpenAI Codex Prompting Guide](https://developers.openai.com/cookbook/examples/gpt-5/codex_prompting_guide) | 将工作中的简短说明与最终答复分成不同阶段 | 当前动作、最近完成项和最终正文分层展示，模型请求参数与响应统计留在明细里 |
| [OpenAI 介绍 Codex 的跨设备工作方式](https://openai.com/index/work-with-codex-from-anywhere/) | 用户在任务进行时查看进度，完成后检查产物 | 任务过程可展开，快读正文和探知已核验材料沿用预览与下载入口 |
| [Cursor Plan Mode](https://cursor.com/blog/plan-mode) | 支持查看、修改计划和澄清目标 | 探知展示实际学习目标，最新计划可展开，选学条目单独标注。此版本仅查看，修改方向仍通过对话完成 |

## 信息层级

- 执行中显示当前动作、耗时和简短上下文。并行核对的多个分组同时可见。只有公开的工作流事件进入进度视图。
- 点击动作查看详细过程。最新计划有独立入口，历史计划保留在过程里。模型请求详情单独折叠，失败的请求仍可从提醒入口找到。
- 提醒与任务结果分别表达。单一来源读取失败不会将整轮标记为失败。需要用户补充目标或来源时保留明确的等待状态。
- 快读使用同一条消息更新正文。用户上翻后暂停自动跟随，完成时保留正文及滚动位置，不强制打开预览。点击“回到最新”恢复跟随。
- 探知只展示通过现有证据审核的材料。原始模型推理和未核验草稿不进入正文。

## 实现与检查

事件先通过 [AI SDK UI 消息流](https://ai-sdk.dev/docs/reference/ai-sdk-ui/read-ui-message-stream) 聚合，再由 [presentation.ts](../src/shared/agent/presentation.ts) 选取当前动作、计划和技术信息。[ResponseProgress.tsx](../src/shared/agent/ResponseProgress.tsx) 负责两个页面的交互。展示层不额外请求模型。

执行 npm run test:agent、npm run test:quick-read 和 npm run build。浏览器回归覆盖展开计划、查看模型请求、筛选提醒、停止后忽略迟到事件、长文阅读及会话恢复。真实供应商的响应速度和内容质量需要单独验证。
