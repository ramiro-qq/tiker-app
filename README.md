# Tiker

**[Tiker 官网 · tiker.traesite.cn](https://tiker.traesite.cn/)**

本地优先的 AI 学习桌面应用。收藏网页，快读文章，用探知学习新主题，再把成果存为可搜索的 Markdown 文档。

[快速开始](#快速开始) · [核心功能](#核心功能) · [版本与升级](#版本与升级) · [模型与隐私](#模型与隐私) · [开发与许可](#开发与许可)

## 快速开始

1. **安装**：在 [GitHub Releases](https://github.com/ramiro-qq/tiker-app/releases) 的 Assets 中选择对应系统和架构的安装包。
2. **配置 AI**：在「设置 → 模型配置」添加自定义模型并测试连接。
3. **开始使用**：用浏览器扩展保存网页，或在「探知」输入想学的主题。

[使用指南](docs/getting-started.md) · [文档目录](docs/README.md) · [反馈问题](https://github.com/ramiro-qq/tiker-app/issues)

## 核心功能

| 功能 | 可以做什么 |
| --- | --- |
| 收藏 | 收藏网页，核对 AI 建议的标题、简介、目录和标签后保存。 |
| 快读 | 阅读单篇文章或多页教程，查看处理进度，预览或下载笔记。 |
| 探知 | 围绕学习目标检索资料、核对来源，生成可下载或归档的学习材料。 |
| 文档 | 编辑 Markdown、思维导图和白板，拖拽调整目录和顺序，预览 PDF、表格与图片。 |
| 搜索 | 用关键词、目录或标签找回资料。 |

<details>
<summary>查看界面设计稿（示例内容，非实机截图）</summary>

![收藏目录](docs/images/collections-library.webp)
![探知学习材料](docs/images/explore-materials.webp)
![文档阅读](docs/images/document-reader.webp)

</details>

## 版本与升级

### v0.1.5 新变化

- 点击侧栏底部「设置」上方的「插件」，即可下载「Tiker 一键收藏」并查看 Chrome 和 Edge 的安装步骤。页面只显示下载和安装说明。
- 安装后，点击浏览器工具栏的 Tiker 图标，或右键选择「一键收藏」，即可将当前网页的链接和标题填入收藏任务。

### v0.1.4 新变化

- 快读可切换「单页快读」和「整站快读」，运行中可查看当前阶段、工具和技能调用。
- 探知分批加载历史消息，打开长会话时先显示最近 20 轮。
- 思维导图支持搜索并插入表情，编辑时可查看最近保存时间。
- 桌面端按需读取文档正文，增量更新文档和归档收藏的搜索索引。

**升级前请先退出 Tiker（包括托盘进程），备份整个资料库（含隐藏目录）、应用数据目录和外部附件。** 回退时需同时恢复旧版应用和对应备份。[查看备份与恢复说明](docs/storage-layout.md)

### v0.1.3 新变化

- **文档**：新增思维导图和白板编辑器，支持离线加载白板字体。
- **系统托盘**：新增系统托盘，可在设置中选择关闭窗口时的行为。
- **预览与速读**：优化预览错误提示，修复速读的网站范围校验和超时处理问题。

### v0.1.2 新变化

- **发布**：桌面安装包附件名统一为 `Tiker-<版本>-<平台>.<格式>`，浏览器扩展固定为 `Tiker-clipper.zip`。
- **签名与公证**：流水线支持通过仓库 Secrets 自动启用 Apple 开发者签名与公证，未配置时不影响现有构建。
- **macOS 首次打开**：Release 说明补充首次打开指引与 `xattr` 处理方式。

### v0.1.1 新变化

- **探知与速读**：在输入区切换自定义模型；速读分开展示摘要和笔记正文。
- **资料管理**：网格浏览已归档收藏，拖拽整理文档或通过菜单移动文件。
- **升级提醒**：已移除 GitHub 授权和跨设备同步。先确认各设备的改动已保存，再[备份资料库和本机配置](docs/storage-layout.md)，手动安装新版。

### 下载选择

桌面源码 **0.1.5**，收藏扩展 **1.0.5**。安装包以 [Releases 附件](https://github.com/ramiro-qq/tiker-app/releases) 为准，详见[更新记录](CHANGELOG.md)。附件文件名带版本号，例如 `Tiker-0.1.5-macos-arm64.dmg`、`Tiker-0.1.5-windows-x64.exe`；浏览器扩展固定为 `Tiker-clipper.zip`，校验清单为 `SHA256SUMS.txt`。

- macOS：按芯片选择 Apple Silicon 或 Intel 版 DMG。应用尚未做 Apple 签名与公证，首次打开如提示「未打开 Tiker」或无法验证开发者，先点「完成」（不要点「移到废纸篓」），再到「系统设置 → 隐私与安全性」拉到最下方点「仍要打开」；也可将 Tiker 拖入「应用程序」后执行 `xattr -dr com.apple.quarantine /Applications/Tiker.app`。
- Windows x64：EXE 或 MSI；Linux x64：AppImage、DEB 或 RPM。

## 模型与隐私

- 探知默认使用首个可用的自定义模型；收藏使用设置中的默认模型。
- 资料库保存在本机。模型配置和 API Key 以**明文**保存在本机 `model.json`，请勿分享。
- 使用 AI 时，相关问题、网页或资料内容会发送给所选模型服务。请先确认内容适合发送。

[隐私说明](docs/privacy.md) · [安全报告](SECURITY.md)

## 开发与许可

### 本地运行

准备 Node.js 22.23+（推荐 24 LTS）、npm、Rust stable 和 [Tauri 2 系统依赖](https://v2.tauri.app/start/prerequisites/)。

```sh
npm ci
npm run tauri dev
```

仅预览前端用 `npm run dev`。更多见[贡献指南](CONTRIBUTING.md)和[发布流程](docs/releasing.md)。

### 许可

本仓库尚未指定项目级开源许可证。公开源码不代表允许任意再分发，依赖和字体见[第三方说明](THIRD-PARTY-NOTICES.md)。
