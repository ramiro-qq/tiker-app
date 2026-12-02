# 探知文章配图接入

已替换为 `baoyu-article-illustrator` 1.117.4。完整上游资源位于
`src-tauri/src/agent/skills/baoyu-article-illustrator/`；本机 Codex 也已安装同一版本，下次对话可发现。

## 当前没有生图模型时

生成材料仍正常完成，并默认复用当前文字模型生成 Mermaid 流程示意图、组件架构图或概念关系图。
图解以 `mermaid` 代码块插入对应正文小节，不依赖生图 API Key；架构图使用 flowchart/subgraph，
便于本地渲染。材料预览、编辑器和归档 Markdown 预览均支持本地绘图，离线也可查看。
图解生成失败时保留正文；归档预览遇到语法错误时保留源码并显示提示。
现有历史材料不会自动补图，需要重新生成材料。

Mermaid 是用户明确要求的独立产品分支，不作为 `baoyu-article-illustrator` 的图片输出。
配置完整生图服务后才进入该 skill 的真实图片分支，仍保存插图大纲与逐图提示词。
配置缺失或不完整时使用 Mermaid；实际生图请求失败时保留正文及图片提示词，不自动切换分支。

真实生图分支的工作目录位于应用数据目录的 `illustrations/<随机运行 ID>/`，包含：

- `source.md`：本轮原始正文。
- `outline.md`：插图位置、用途、风格和文件名。
- `prompts/*.md`：每张图完整提示词，包含布局、分区、标签、配色、风格、比例。
- 配置服务后，另有真实 PNG 图片及 `results.json` 成功/失败记录。

当前产品适配使用 `sketch-notes + macaron`、中文短标签、16:9、无水印。
类型按正文选择信息图、流程、对比、框架或时间线。生成材料是自动流程，不在应用内复制
交互式 skill 的逐轮问答；未配置服务时使用独立的 Mermaid 图解分支。
图片嵌入 Markdown，归档和离线阅读无需图片服务继续在线。

## 之后配置真实生图服务

当前后端适配 OpenAI Images API 的 `POST /images/generations`，要求返回
`data[0].b64_json` PNG 图片。接口参考：
https://developers.openai.com/api/reference/resources/images/methods/generate

在**启动桌面应用的进程环境**中配置：

```sh
export TIKER_IMAGE_BASE_URL='https://你的服务地址/v1'
export TIKER_IMAGE_MODEL='你的真实生图模型ID'
# 在本机安全配置 TIKER_IMAGE_API_KEY，不要写入版本库或发送到聊天。
npm run tauri dev
```

三个变量都未配置时使用 Mermaid；只配置一部分时在进度中说明配置不完整并使用 Mermaid。
不会复用当前聊天模型的密钥，也不会默认选择或购买生图服务。
这些变量由后端读取；仅创建前端 Vite `.env` 文件不会为已启动的桌面应用生效。
本次没有新增设置界面，实际服务确定后可再接入设置模块。

调用只传 model、prompt、n=1、size=1536x864、output_format=png，不传旧版
response_format 参数。不支持该尺寸/格式或仅返回图片 URL 的网关会明确报告失败，
不会去抓取未验证的远程资源。每批最多 4 张，每张失败重试一次；已成功的图片保留。
取消材料生成会终止未完成的生图任务。

重试生成材料会创建新的独立工作目录；本次没有实现已有提示词的一键补图入口。
旧的用户材料和归档文件不自动改写。

## 验证

```sh
cargo test --manifest-path src-tauri/Cargo.toml --lib
npm run test:agent
npm run check:focus-styles
npm run build
# 启动 npm run dev 后：
node --test scripts/test-learning-illustrations.mjs scripts/test-learning-markdown.mjs
```

HTTP 测试使用本地服务验证请求和图片响应处理，浏览器用真实 PNG 验证大图片解码和安全清理，并覆盖 Mermaid 流程图、分组架构图的材料/归档渲染和语法错误回退。
没有配置真实生图模型，因此尚未验证线上生图服务及实际文章插图的视觉质量。
