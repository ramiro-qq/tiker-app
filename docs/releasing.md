# 版本与发布

## 版本来源

桌面首版为 `0.1.0`，遵循 `major.minor.patch`，标签为 `v0.1.0`。每次变更版本时同步：

- `package.json`、`package-lock.json` 顶层及根包版本。
- `src-tauri/Cargo.toml`、`src-tauri/Cargo.lock` 中的 `tiker` 包版本。
- `src-tauri/tauri.conf.json`。
- `CHANGELOG.md` 和 README 的当前版本。

先把发布内容写在 `CHANGELOG.md` 的 `Unreleased` 下，再执行 `npm run version:patch`、`npm run version:minor`、`npm run version:major` 或 `npm run version:set -- 0.1.1`。命令会将这些内容转入新版本并同步以上文件，不提交或推送。检查版本说明和差异后，将这些文件随代码一起推送到 main。不要预先手动打标签。

关于页通过 Vite 注入 npm 包版本，GitHub User-Agent 通过 Cargo 包版本生成。运行 `npm run check:version` 检查工程版本、锁文件和变更记录；标签构建还会核对 `GITHUB_REF`。扩展 manifest 当前 `1.0.5` 独立维护，仅当扩展变更时升级。

`com.ai.reader.desktop` 和 `aireader` 协议保持稳定，它们关联现有数据目录、凭据迁移及浏览器唤起；不要为更名或升级版本随意改动。

## 构建候选包

在干净检出中执行：

```sh
npm ci
npm run check:version
npm run check:repository
npm run check:focus-styles
npm run test:extension
npm run test:content
npm run test:explore
npm run prepare:explore
npm run build
cargo test --locked --manifest-path src-tauri/Cargo.toml --lib
npm run tauri build
```

本地 `check:repository` 检查暂存区；CI 检出后检查 Git index 内全部已跟踪文件。它不扫描个人资料库，也不自动清理资料正文。

`.github/workflows/build.yml` 在 PR、版本标签或手动触发时仅构建候选包。推送 main 时比较推送前后的桌面版本，版本不变跳过打包，回退或缺少更新说明会失败。升版时并行构建 macOS arm64 / x64、Windows x64、Linux x64。四项全部成功后，校验并汇总七个安装包、Linux 构建的扩展 ZIP 和统一 SHA256 清单。仅发布任务需要 `contents: write`，使用 GitHub 内置令牌，仓库规则需允许创建版本标签和草稿。

Node 使用 24，Rust 使用 stable，npm / Cargo 锁文件随源码提交。构建所需系统依赖参考 [Tauri 前置要求](https://v2.tauri.app/start/prerequisites/)；流水线结构参考 [官方 GitHub 指南](https://v2.tauri.app/distribute/pipelines/github/)。签名证书、密码和私钥只放受保护的 Secrets 或本机，不进源码。

## 发布前核对

1. 冻结源码提交，版本记录写明完整 commit SHA、版本、时间及平台架构。
2. 从候选产物取得实际安装包，验证安装、启动、升级后资料保留、模型选择、剪藏协议及同步流程。分开记录真实账号/模型验证、模拟测试和未测项。
3. 正式 macOS 包使用维护者稳定签名、公证与装订；Windows 签名状态单独说明。当前流水线未配置正式签名，不得标记为已签名/公证。
4. 检查安装包及扩展内容没有 `.env`、运行配置、个人文档、Token 或签名私钥，核对第三方许可。项目级许可证需维护者选定后再承诺开源分发授权。
5. 从最终分发包计算 SHA256；签名或重新打包后必须重新生成，不沿用旧校验值。
6. 写好版本说明，包括本次变化、平台附件、签名、验证结果、限制与恢复方式。

流水线在本次推送的精确提交创建 `v<版本>` 标签和 **Release 草稿**，写入对应版本更新记录、提交 SHA 和验收提示。暂时性错误可在 Actions 中重跑失败任务；同一提交的草稿只补传缺失附件，已有文件摘要不同或标签指向其他提交时停止。若在创建标签前构建失败，可在修复提交末尾空一行写入 `Release-Retry: v0.1.1`（替换为当前版本），推送 main 重试。标签已创建后若需修改源码，使用更高版本，不移动旧标签。

维护者完成上述验收、更新草稿说明并核对附件后，在 GitHub Releases 点击 **Publish release**，再验证匿名下载。草稿不会出现在公开下载页。桌面附件名带版本号（如 `Tiker-0.1.2-macos-arm64.dmg`、`Tiker-0.1.2-windows-x64.exe`），指定版本使用 `releases/download/v<版本>/Tiker-<版本>-<平台>.<后缀>`；因文件名随版本变化，"最新版"固定直链不可用，页面入口用 `releases/latest`，程序化取最新附件请调 GitHub Releases API。浏览器扩展固定为 `Tiker-clipper.zip`。

## macOS 签名与公证

未签名公证的包在浏览器下载后会被 Gatekeeper 拦截（提示"已损坏"），Release 说明已附 `xattr -dr com.apple.quarantine /Applications/Tiker.app` 临时方案。正式解决需 Apple Developer 账号，在仓库 Settings → Secrets and variables → Actions 配置：

- `APPLE_CERTIFICATE`、`APPLE_CERTIFICATE_PASSWORD`：Developer ID Application 证书（base64）及密码，用于签名；
- `APPLE_ID`、`APPLE_PASSWORD`、`APPLE_TEAM_ID`：Apple ID、App 专用密码与 Team ID，三者齐备后自动公证。

流水线检测到这些 Secrets 后会在 macOS 构建中启用对应能力，无需改工作流；届时同步移除 Release 说明中的临时方案段落并重新核对附件。

## 更新与回退

当前未接入自动更新插件或更新服务；用户从 Releases 手动安装。升级前退出应用并按 [存储布局](storage-layout.md) 备份完整资料库、应用数据和原附件。回退程序不等于回退数据；旧版不保证能读取新版结构，必要时恢复对应版本备份，先保护原数据。

## 文档参考

README 的下载入口、平台矩阵、精确源码、校验值及验证边界组织方式参考 [hongguo-drama README](https://github.com/jackotom/hongguo-drama) 和 [Releases](https://github.com/jackotom/hongguo-drama/releases)。Tiker 使用自己的版本和真实验收记录，不沿用参考项目的版本、签名状态或许可。
