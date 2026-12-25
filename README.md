# DSH Loomy Connect

[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)

简体中文 | [English](README.en.md)

将 **Loomy**、**WorkBuddy** 与 **Trae** 桌面应用内置的文本模型接入 [DeepSeek Harness](https://github.com/deepseek-ai)（DSH），无需 API Key。

插件以只读方式读取各桌面应用落盘的登录态与模型清单，不复制、不上传、不改写任何文件；所有上游请求统一经过限速、并发与熔断护栏，保护账号不被异常流量触发风控。

| 能力 | 位置 | 说明 |
|---|---|---|
| 模型 Provider | 宿主端 | 注册 `loomy` / `workbuddy` / `trae` 三个 provider，模型列表在启动时各自发现 |
| 设置卡片 | 浏览器端 | **设置 → 插件配置** 下分「积分」「模型」「代理来源」三个标签页：积分展示登录态、脱敏手机号与余额；模型列出名称、上下文窗口与倍率；代理来源展示三路登录态、模型数与护栏计数 |
| 上游护栏 | 宿主端 | 每路独立的最小请求间隔、分钟/小时配额、并发上限、429/5xx 退避重试与熔断 |

## 目录

- [功能](#功能)
- [安装](#安装)
- [配置](#配置)
- [账号保护（防封号护栏）](#账号保护防封号护栏)
- [安全边界](#安全边界)
- [已知限制](#已知限制)
- [故障排查](#故障排查)
- [深入文档](#深入文档)
- [许可](#许可)
- [免责声明](#免责声明)
- [致谢](#致谢)

## 功能

- **零配置**：安装启用后，Loomy 的模型直接出现在 DSH 的模型选择器里。
- **模型自动发现**：启动时拉取当前账号可用的模型清单，只纳入支持文本输出的模型。
- **倍率与优惠**：设置卡片的「模型」标签页列出全部模型及各自的积分倍率（如 `x3.0`、限时免费），数据随 Loomy 侧调整而变化。
- **账号与积分**：卡片顶部状态行显示当前登录账号（脱敏手机号），「积分」标签页显示永久积分与每日赠送积分——数值取自 Loomy 自身展示所依赖的同一份数据。
- **模型明细**：设置卡片的「模型」标签页以三列表格列出每个模型的名称、上下文窗口大小（若 Loomy 的清单提供了该字段）与积分倍率，图像模型排在文本模型之后。
- **三路代理来源**：Loomy、WorkBuddy（含 CodeBuddy 桌面登录态）、Trae（CN / SOLO CN / SG / SOLO SG）按已登录的应用自动启用，在 DSH 模型选择器里直接切换额度来源。
- **账号保护**：每路独立限速与配额、并发上限、429/5xx 有界指数退避、连续失败熔断；请求头固定且设备标识稳定，不轮换指纹、不并发跑多账号池。
- **中英双语**：卡片文案跟随 DSH 界面语言。

## 安装

| | |
|---|---|
| **Loomy / WorkBuddy / Trae 桌面应用** | 至少安装并登录其中一个 |
| **DeepSeek Harness** | `>= 0.1.5-rc.1` |
| **Node.js** | `>= 22` |

从 GitHub 安装：

```sh
dsh plugin --profile web add github:wuhaomin/dsh-loomy-connect
dsh web
```

从本地目录安装（开发时推荐，无需发布步骤）：

```sh
dsh plugin --profile web add /绝对路径/dsh-loomy-connect
dsh web
```

验证：

```sh
dsh --profile web --dump-config     # 应出现 llm-loomy / llm-workbuddy / llm-trae 条目
```

`--dump-config` 只组合配置树，不实例化插件。确认插件能否真正启动，需运行 `dsh web` 后检查模型选择器中是否出现 **Loomy**。

## 配置

路径按平台自动探测，一般无需配置。以下覆盖项面向非标准安装。

| 变量 | 覆盖对象 |
|---|---|
| `LOOMY_AUTH_FILE` | Loomy 登录态 `auth-session.json` 路径 |
| `LOOMY_CONFIG_FILE` | Loomy 模型清单 `opencode.json` 路径 |
| `LOOMY_LOCAL_STORAGE_DIR` | Loomy 积分缓存 `Local Storage/leveldb` 目录 |
| `WORKBUDDY_AUTH_FILE` | WorkBuddy 登录态 `workbuddy-desktop.info` 路径 |
| `WORKBUDDY_TOKEN` / `WORKBUDDY_REFRESH_TOKEN` / `WORKBUDDY_UID` / `WORKBUDDY_DOMAIN` | 手动提供 WorkBuddy 凭据（跳过磁盘探测） |
| `TRAE_AUTH_FILE` / `TRAE_EDITION` | Trae `storage.json` 路径与版本（`cn` / `solo` / `sg` / `solo-sg`） |
| `TRAE_TOKEN` / `TRAE_REFRESH_TOKEN` / `TRAE_USER_ID` | 手动提供 Trae IDE 凭据（跳过磁盘探测） |

每项查找的优先级：**插件配置（`authFile` / `configFile` / `workbuddyAuthFile` / `traeAuthFile` / `traeEdition`）→ 环境变量 → 探测到的默认值**。设置卡片中亦可关闭单个 provider（`providers.loomy` / `providers.workbuddy` / `providers.trae`）。

默认路径按 macOS / Windows 顺序探测，取第一个存在的：

| 平台 | 登录态 | 模型清单 | 积分缓存 |
|---|---|---|---|
| Windows | `%APPDATA%/loomy/auth-session.json` | `%APPDATA%/loomy-opencode/opencode.json` | `%APPDATA%/loomy/Local Storage/leveldb` |

## 账号保护（防封号护栏）

每路 provider 有独立的 `UpstreamGuard`，在一次逻辑请求的生命周期内只占一个槽位（重试不放大流量）：

| 机制 | 默认 | 环境变量 |
|---|---|---|
| 最小请求间隔 | 1200 ms | `DLC_MIN_INTERVAL_MS` |
| 每分钟请求上限 | 20 | `DLC_MAX_RPM` |
| 每小时请求上限 | 600 | `DLC_MAX_RPH` |
| 最大并发 | 2 | `DLC_MAX_CONCURRENCY` |
| 每小时估算 token 上限 | 2,000,000 | `DLC_MAX_TOKENS_PER_HOUR` |
| 429/5xx 与网络错误重试 | 2 次，指数退避 + 抖动，尊重 `Retry-After` | `DLC_MAX_RETRIES` / `DLC_RETRY_BASE_MS` / `DLC_RETRY_MAX_MS` |
| 连续失败熔断 | 5 次失败后打开 60 秒，半开探测恢复 | `DLC_CIRCUIT_FAILURE_THRESHOLD` / `DLC_CIRCUIT_COOLDOWN_MS` |

请求规范化：网关只发送各 provider 固定的 header 集合（不接受下游注入任意头），Trae 的设备标识从本机 `telemetry` 派生并在进程生命周期内保持稳定，刷新 token 永远不会出现在对话请求头里。设置卡片的「代理来源」标签页实时展示近一小时请求数、拦截数与熔断状态。

> 护栏的目标是保持正常、人机可比的请求节奏，降低触发限流与风控的概率；本项目不伪造设备指纹、不轮换身份、不做多账号池，也不能保证平台永不限制账号。

## 安全边界

| 边界 | 机制 |
|---|---|
| 网络暴露面 | 三路网关均仅绑定 `127.0.0.1` |
| 客户端鉴权 | 每进程每网关随机密钥，`timingSafeEqual` 比较 |
| DNS 重绑定 | `Host` 必须为 loopback |
| 跨站简单请求 | 携带 `Origin` 时须为 loopback；请求体须为 `application/json` |
| Token 保管 | 各平台 session token 仅在网关内按需从磁盘读取，DSH 不持有；内存刷新结果不回写桌面应用文件 |
| 错误脱敏 | 错误响应过滤长 token 形字符串，不向浏览器返回凭据材料 |

威胁模型：防御本机其他进程与浏览器中运行的网页；**不**防御以同一用户身份运行的代码——其可读取插件所读的同样文件。

## 已知限制

- 依赖 Loomy 的客户端接口（非官方开放 API），Loomy 更新后插件可能需要随之调整。
- 模型清单与倍率取自 Loomy 的接口；接口不可达时回落到 Loomy 生成的配置文件，两者都不可用时才使用内置快照。
- 积分读自 Loomy 的本地缓存，Loomy 未公开积分接口；缓存不存在时卡片不显示积分，而非显示 0。
- 模型清单在启动时读取，Loomy 侧增删模型后需重启 DSH 才会同步。
- Windows 下若登录态路径未被探测到，需通过 `LOOMY_AUTH_FILE` 手动指定。
- WorkBuddy 与 Trae 的 token 刷新仅保存在内存，不回写桌面应用文件；access token 过期且刷新失败时需在对应桌面应用中重新登录。
- Trae CN / SOLO CN 的 `storage.json` 使用本地 `tc` 加密格式，插件只读解码本人本机凭据；若格式随客户端升级变化，可用 `TRAE_TOKEN` 手动提供凭据。
- Trae 上游的 SSE 事件格式按公开参考项目（`/api/ide/v1/chat`）转换；上游端点或事件改动后可能需要调整 `src/providers/trae/`。

## 故障排查

| 现象 | 原因 |
|---|---|
| 「插件配置」下始终无卡片 | 宿主端未注册命名空间，见 [docs/internals.md](docs/internals.md#浏览器端) 第 4 项 |
| 插件列表有条目但无卡片 | 同上——「插件」tab 反映已安装条目，非已提供命名空间 |
| 启动时报 `Cannot read properties of undefined (reading 'authFile')` | 缺少运行时 `Config` 导出，见 [docs/internals.md](docs/internals.md#cordis-config-schema) |
| Loomy 已登录，卡片显示未登录 | 登录态路径未探测到，设置 `LOOMY_AUTH_FILE` |
| 每次对话请求均 `502` | 网关读不到有效 session，多为登录态路径问题 |
| 模型列表陈旧 | 重启 DSH 或触发一次配置变更 |
| 积分为空 | Loomy 尚未缓存积分摘要，或 `LOOMY_LOCAL_STORAGE_DIR` 配置有误 |
| 某来源显示「未登录」 | 对应桌面 App 未登录或登录态路径未探测到；用 `WORKBUDDY_AUTH_FILE` / `TRAE_AUTH_FILE` 指定，或设置对应 TOKEN 环境变量 |
| 请求返回 `429` 或 `503` | 护栏拦截（配额/熔断）；放慢调用节奏或调高 `DLC_*` 上限，等待 `Retry-After` 后再试 |

## 深入文档

架构、网关、浏览器卡片的实现约束与踩坑记录见 [docs/internals.md](docs/internals.md)（英文版 [docs/internals.en.md](docs/internals.en.md)）。

## 许可

[MIT](LICENSE)

## 免责声明

- 本项目**仅供个人学习和研究使用**，仅驱动使用者本人的 Loomy / WorkBuddy / Trae 账号在本机调用，请勿用于商业用途或超出个人合理使用的场景。
- 使用者须遵守各平台服务条款；因使用本项目产生的一切后果（包括但不限于账号被限制、额度被清空、服务中断）由使用者自行承担。
- 作者不对因使用或滥用本项目导致的任何直接或间接损失负责。
- 本项目与 Loomy、讯飞（iFlytek）、WorkBuddy、腾讯、Trae、字节跳动、DeepSeek 均无关联，未获其授权或认可；文中名称仅用于描述兼容关系，商标权利归各自所有者。

## 致谢

DSH provider 架构参考 [dsh-workbuddy-connect](https://github.com/corrinehu/dsh-workbuddy-connect) / [dsh-workbuddy-bridge](https://github.com/chunleiding/dsh-workbuddy-bridge)（MIT）；WorkBuddy 上游协议参考 [workbuddy2api](https://github.com/Sliverkiss/workbuddy2api)（MIT）；Trae 上游协议参考 [trae-api](https://github.com/A-23187/trae-api) 与 [trae-local-api](https://github.com/qtfy2021/trae-local-api)（MIT）。
