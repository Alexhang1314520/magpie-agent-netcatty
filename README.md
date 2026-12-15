# Magpie Agent: Netcatty

将 [Magpie](https://usemagpie.ai) 的所有模型、多账号故障切换、路由组与**思考程度（Reasoning Effort）**接入 [Netcatty](https://github.com/binaricat/Netcatty)（内置 Catty Agent），并支持免重启实时热切换与 Skills 资源库同步。

> Connect [Magpie](https://usemagpie.ai) models, routing groups, and **reasoning effort** to [Netcatty](https://github.com/binaricat/Netcatty) (Catty Agent) — with live hot-swapping (no restart needed) and Library Skills sync.

---

## 核心特性 / Features

- **模型与路由组选择**：在 Magpie 的 **Agents → Netcatty** 行或命令行中直接选择任意供应商模型或路由组（`provider/model`、`group/<id>`）。
- **思考程度（Effort）控制**：完整启用 Magpie 的 `effort` 字段，支持按模型能力调节思考强度（如 `low` / `medium` / `high` / `xhigh` / `max` / `default`），由 Magpie 网关按目标上游协议自动转换注入。
- **免重启实时热切换**：插件在 Magpie Bun 宿主中运行轻量级本地回环桥接（默认 `http://127.0.0.1:3428/v1`，仅本机可访问）。首次接入后，在 Magpie 中切换模型或思考程度**无需重启 Netcatty**，下一次对话实时生效。
- **零依赖自动同步与无损还原**：内置纯 JavaScript Chromium LocalStorage LevelDB 读写器（无原生二进制依赖、无 `postinstall` 脚本），在 Netcatty 未运行时自动检测文件锁并原子追加写入 `Magpie` Provider，同时备份原配置；在 Magpie 中断开 Netcatty 时自动精确还原。
- **Skills 资源库同步**：自动将 Magpie 资源库（Library → Skills）透明链接至本机 Netcatty 的 `Skills/` 目录（跨 macOS / Linux / Windows）。

---

## 安装 / Installation

### 方式一：通过 Magpie 链接一键打开详情安装

在浏览器中打开：

- npm：https://usemagpie.ai/p/magpie-agent-netcatty
- GitHub：https://usemagpie.ai/p/github/Alexhang1314520/magpie-agent-netcatty

### 方式二：在 Magpie 应用中安装

1. 打开 Magpie → **插件（Plugins）** → **发现（Discover）**，搜索 **Netcatty** 并安装；
2. 或点击 **添加插件**，输入 `magpie-agent-netcatty` 或：
   ```text
   github:Alexhang1314520/magpie-agent-netcatty
   ```

### 方式三：通过 Magpie CLI 安装

```bash
# 从 npm 安装（推荐）
magpie plugin add magpie-agent-netcatty

# 或直接从 GitHub 安装
magpie plugin add github:Alexhang1314520/magpie-agent-netcatty
```

---

## 使用指南 / Usage

### 1. 在 Magpie 中选择模型与思考程度

**图形界面（GUI）：**
打开 **Magpie → Agent → Netcatty**，直接选择模型（含路由组）与思考程度（Effort）。

**命令行（CLI）：**

```bash
# 查看当前 Netcatty 配置
magpie netcatty

# 查看可用模型列表
magpie models netcatty

# 选择模型或路由组
magpie netcatty openai/gpt-5.4
magpie netcatty group/coding

# 设置思考程度（Reasoning Effort）
magpie netcatty effort high
magpie netcatty effort medium
magpie netcatty effort default

# 断开 Magpie 并无损还原 Netcatty 原有 AI 配置
magpie netcatty disconnect
# 或
magpie netcatty default
```

### 2. 首次接入 Netcatty 说明

由于 Netcatty 是 Electron 应用，运行期间 Chromium 会锁定其 `Local Storage/leveldb` 数据库：

- **自动注入（推荐）**：在 Magpie 中为 Netcatty 选好模型后，如果 Netcatty 当前正在运行，**完全退出并重新打开一次 Netcatty**，插件会在 Netcatty 退出的瞬间自动写入 `Magpie` Provider 并设为 Catty Agent 默认供应商。
- **不停机手动接入**：如果不想重启 Netcatty，也可以在 Netcatty → **AI Settings → Providers** 中手动添加一个 `Custom (OpenAI)` Provider：
  - **Base URL**：`http://127.0.0.1:3428/v1`
  - **API Key**：`magpie-netcatty-bridge`
  - **Model**：`magpie`（或任意名称，桥接会自动路由至 Magpie 当前选中的模型）

完成首次接入后，以后在 Magpie 中任意切换模型、供应商、路由组或思考程度，**均实时热生效，不再需要重启 Netcatty**。

---

## 工作原理 / How It Works

1. **Agent 声明层（`agent.js`）**：运行在 Magpie 的 `moejs` 沙盒中，声明 `netcatty` Agent（启用 `effort: true` 与 `library.skills`），将网关地址、专属 `gateway.key`、当前模型及模型元数据写入跨平台状态文件 `~/.config/magpie-netcatty/agent.json`。
2. **Bun 运行时层（`runtime.mjs`）**：
   - **本地热切桥接（`lib/bridge-server.mjs`）**：仅监听 `127.0.0.1:3428`，将 Netcatty 的请求动态改写为 Magpie 当前选中的模型，使用 Magpie 为 `netcatty` 签发的专属 `gateway.key` 转发至 Magpie 网关（由 Magpie 网关统一统计 Netcatty 用量并注入所选的 `effort` 思考程度），并零缓冲透传 SSE 流式响应。
   - **LevelDB 安全同步器（`lib/leveldb.mjs`、`lib/netcatty-sync.mjs`）**：通过 `SingletonLock`、系统文件锁与进程检测多重确认 Netcatty 已退出后，仅通过标准 LevelDB WAL（`.log`）追加写入 `netcatty_ai_providers_v1`、`netcatty_ai_active_provider_v1`、`netcatty_ai_active_model_v1`、`netcatty_ai_agent_provider_map_v1`、`netcatty_ai_agent_model_v1`、`netcatty_ai_agent_thinking_map_v1` 与 `META:app://netcatty`，绝不触碰用户的 SSH 主机、密钥或 Vault 数据。

---

## 插件选项 / Options

可在 Magpie → **插件 → 已安装 → Netcatty → 选项** 中编辑，或通过 CLI 设置：

```bash
magpie plugin options magpie-agent-netcatty '{"bridgePort":3428,"followMagpieModel":true,"followMagpieEffort":true,"syncLevelDB":true}'
```

| 选项 | 类型 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `bridgePort` | `number` | `3428` | 本地 Loopback 桥接监听端口（`1024–65535`，仅绑定 `127.0.0.1`） |
| `followMagpieModel` | `boolean` | `true` | 为 `true` 时始终跟随 Magpie 选中的模型实现免重启热切；为 `false` 时允许在 Netcatty 聊天框中临时挑其他 Magpie 模型 |
| `followMagpieEffort` | `boolean` | `true` | 为 `true` 时由 Magpie 网关的 `effort` 统一接管思考程度，自动剥离客户端残留参数避免冲突 |
| `syncLevelDB` | `boolean` | `true` | 为 `true` 时在 Netcatty 未运行时自动同步 / 还原其 Chromium LocalStorage LevelDB |
| `directGateway` | `boolean` | `false` | 设为 `true` 时将 LevelDB 里的 Provider 直接指向 Magpie 网关地址（跳过本地热切桥接，切模型需重启 Netcatty） |

---

## 诊断与测试 / Diagnostics & Testing

查看本地桥接与 LevelDB 同步状态：

```bash
curl http://127.0.0.1:3428/health
```

在本地运行全部语法检查、单元测试与隔离沙箱端到端测试（不会触碰真实 Magpie 或 Netcatty 数据）：

```bash
npm run check
npm test
npm run test:smoke
```

---

## License

[MIT](./LICENSE)

Netcatty 名称及 [icon.svg](./icon.svg) 图标归 [binaricat/Netcatty](https://github.com/binaricat/Netcatty) 项目所有。
