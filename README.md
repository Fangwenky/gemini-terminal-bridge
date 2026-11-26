# Gemini Terminal Bridge

让 **Gemini 桌面端（任务模式）** 在 **macOS 与 Windows** 上通过 MCP 稳定使用本机完整终端环境（基于 [Desktop Commander](https://github.com/wonderwhy-er/DesktopCommanderMCP)），无需关闭 Gemini 默认沙盒，也不需要额外的系统辅助功能或屏幕录制权限。

## 解决什么问题

直接在 Gemini 任务模式里挂载本地终端 MCP（如 Desktop Commander）时，会受到 Gemini 任务沙盒的限制：

1. **无法使用 SSH / Git 凭据**：沙盒禁止读取 `~/.ssh/known_hosts`（Windows 为 `%USERPROFILE%\.ssh\known_hosts`）和私钥，导致 `git push`、`ssh`、`gh` 失败。
2. **无法写入工具安装目录**：macOS 下 `brew install` / `npm install -g` 写入 `/opt/homebrew` 返回 `Operation not permitted`；Windows 下全局包安装、环境写入同样受限。
3. **长任务断连即中断**：安装或构建耗时较长时，一旦 Gemini 重启或断开 MCP 连接，沙盒内的子进程会一并丢失。

## 架构原理

Gemini 任务模式虽然限制了本地文件与系统权限，但允许沙盒内的 MCP 进程访问 `127.0.0.1`。本项目把服务拆成两半：

```mermaid
flowchart LR
  G["Gemini 桌面端<br/>（任务模式 · 默认沙盒）"] -->|stdio MCP| P["proxy/proxy.mjs<br/>零依赖转发器"]
  P -->|"HTTP 127.0.0.1 + Bearer Token"| H["src/host.mjs<br/>Streamable HTTP 服务（沙盒外）"]
  A["后台托盘/菜单栏应用 >_<br/>macOS: Gemini Terminal Bridge.app<br/>Windows: GeminiTerminalBridge.exe"] -->|启动并守护| H
  H -->|常驻 stdio 子进程| DC["Desktop Commander MCP<br/>加载真实用户 Shell 环境"]
```

- **沙盒内 (`proxy/proxy.mjs`)**：零第三方依赖的 stdio MCP 转发器（同时支持 macOS 与 Windows），不定义任何工具，仅把 JSON-RPC 原样转发给本机服务。
- **沙盒外 (`src/host.mjs` + `src/bridge.mjs`)**：由菜单栏/系统托盘应用常驻守护。启动时加载用户真实环境（macOS 加载登录 Shell 环境，Windows 从注册表刷新 Machine + User 环境变量），再常驻运行一个 Desktop Commander 子进程。
- **断连不中断**：通过 `start_process` 启动的命令托管在沙盒外的常驻子进程里，Gemini 断开或重连后仍可通过 `read_process_output` 继续查看输出。

---

## 安装与部署

### macOS

#### 环境要求

- macOS 14+
- Node.js 20+（推荐 Homebrew 安装：`/opt/homebrew/bin/node`）
- Xcode Command Line Tools（用于编译菜单栏应用 `swiftc`，如未安装运行 `xcode-select --install`）

#### 一键构建并安装

```bash
git clone https://github.com/Fangwenky/gemini-terminal-bridge.git
cd gemini-terminal-bridge
npm install
./scripts/install.sh
```

安装完成后：

1. 编译并安装 `~/Applications/Gemini Terminal Bridge.app`，菜单栏出现 **`>_`** 图标。
2. 复制转发器到 `~/.local/share/gemini-mcp/terminal-bridge/proxy.mjs`。
3. 推荐点击菜单栏 **`>_`** → 勾选「**登录时启动**」。

> 仅提供终端能力，**不需要**授予 macOS「辅助功能」或「屏幕录制」权限。

---

### Windows

#### 环境要求

- Windows 10 / 11
- Node.js 20+（确保 `node.exe` 在 `PATH` 中）
- 无需安装 Visual Studio 或 .NET SDK（安装脚本直接使用 Windows 内置的 .NET Framework `csc.exe` 编译原生无窗口托盘程序）

#### 一键构建并安装（PowerShell）

```powershell
git clone https://github.com/Fangwenky/gemini-terminal-bridge.git
cd gemini-terminal-bridge
npm install
powershell -ExecutionPolicy Bypass -File scripts/install.ps1
```

安装完成后：

1. 编译并安装系统托盘程序到 `%LOCALAPPDATA%\gemini-mcp\terminal-bridge\GeminiTerminalBridge.exe`，右下角系统托盘出现 **`>_`** 图标（无黑框控制台窗口）。
2. 生成开始菜单快捷方式 `Gemini Terminal Bridge`，并复制转发器到 `%LOCALAPPDATA%\gemini-mcp\terminal-bridge\proxy.mjs`。
3. 推荐右键点击托盘 **`>_`** → 勾选「**登录时启动**」（写入当前用户注册表 `HKCU\...\Run`，无需管理员权限）。

如需卸载：

```powershell
npm run uninstall:win
```

---

### 菜单栏 / 系统托盘 (`>_`) 功能

macOS 菜单栏与 Windows 系统托盘提供一致的功能：

- 查看后台服务状态（`● 服务运行中` / `○ 服务未运行`）
- **登录时启动**：开机自动在后台启动，无需手动打开
- **重启服务**：修改环境变量或配置后重启 `host.mjs`
- **编辑命令白/黑名单 (Desktop Commander)**：打开 `~/.claude-server-commander/config.json`
- **查看日志**：
  - macOS：`~/Library/Logs/GeminiTerminalBridge.log`
  - Windows：`%LOCALAPPDATA%\gemini-mcp\terminal-bridge\host.log`

---

## Gemini 桌面端 MCP 配置规则

在 Gemini 桌面端 → **任务模式** → **设置自定义的关联应用** → 选择 **本地 MCP**，按以下规则填写：

| 字段 | macOS 填写内容 | Windows 填写内容 |
|---|---|---|
| **选择设置方法** | `本地 MCP` | `本地 MCP` |
| **服务器名称** | `terminal` | `terminal` |
| **说明** | `在沙盒外运行本机完整终端（Desktop Commander）` | `在沙盒外运行本机完整终端（Desktop Commander）` |
| **命令** | `/opt/homebrew/bin/node /Users/<用户名>/.local/share/gemini-mcp/terminal-bridge/proxy.mjs` | `"C:\Program Files\nodejs\node.exe" C:\Users\<用户名>\AppData\Local\gemini-mcp\terminal-bridge\proxy.mjs` |
| **沙盒设置** | `默认` | `默认` |

### 配置要点与注意事项

1. **命令栏必须使用完整绝对路径**：安装脚本结束时会直接打印适配你当前机器的完整命令行，直接复制粘贴即可。
2. **Windows 路径含空格说明**：如果 `node.exe` 位于 `C:\Program Files\nodejs\node.exe` 且 Gemini 客户端不识别带引号的路径，可把 `C:\Program Files\nodejs\node.exe` 替换为短路径 `C:\Progra~1\nodejs\node.exe`。
3. **不要把 Node 路径填进「服务器名称」**：Node 路径和 `proxy.mjs` 路径必须一起填在「命令」栏，中间留一个空格。
4. **沙盒保持「默认」**：真正执行命令的是沙盒外的托盘/菜单栏宿主进程，`proxy.mjs` 只需要本地回环网络和读取 `endpoint.json`，默认沙盒即可正常工作。
5. **移除旧配置避免冲突**：如果之前在 Gemini 里关联过受沙盒限制的旧 `Desktop Commander` 条目，建议删掉，避免模型误调用。
6. **Gemini 会缓存工具列表**：修改服务端内部逻辑无需重新关联；若升级 Desktop Commander 新增了工具，需在 Gemini 中删除该 MCP 后重新关联一次。
7. **使用前提**：在 Gemini 中调用 `terminal` 前，需确保 **`>_`** 后台程序处于运行状态（勾选「登录时启动」即可省心）。

---

## 验证安装

安装完成后，在终端运行端到端验证脚本（macOS 与 Windows 通用，走的是和 Gemini 完全相同的 `proxy.mjs` 链路）：

```bash
npm run smoke
```

脚本会依次检查：

- MCP 工具列表是否正常返回（25 个 Desktop Commander 工具）
- `HOME`/`USERPROFILE`、`PATH`（含 `git` / `node` / `brew` / `gh`）是否与本机一致
- macOS 下 `/opt/homebrew` 是否可写
- `~/.ssh/known_hosts` 是否可读、`gh auth status` 是否已登录
- 模拟 MCP 连接断开再重连，确认后台长任务进程继续存活且输出完整

---

## 安全说明

1. **本机隔离与鉴权**：`host.mjs` 仅监听 `127.0.0.1` 随机端口，每次启动生成 64 位随机 hex Bearer Token，写入 `endpoint.json`（macOS 权限 `0600`），并拒绝携带 `Origin` 请求头的浏览器跨域请求。
2. **Gemini 逐次确认**：Gemini 任务模式在调用非只读工具前仍会弹窗要求点击「允许」，请在批准前核对即将执行的命令。
3. **命令黑名单**：由于沙盒外命令拥有与你本人终端相同的权限，建议在 `~/.claude-server-commander/config.json`（可通过 `>_` → 编辑命令白/黑名单打开）中配置 `blockedCommands`，例如：

```json
{
  "blockedCommands": ["sudo", "rm -rf /", "format", "diskpart", "shutdown", "reboot"]
}
```

---

## 环境变量与排查

### 可选环境变量

| 变量 | 默认值 | 说明 |
|---|---|---|
| `GTB_PORT` | `0`（随机端口） | 指定 `host.mjs` 监听端口 |
| `GTB_TOKEN` | 随机 64 位 hex | 自定义鉴权 Token |
| `GTB_ENDPOINT_DIR` | macOS: `~/.local/share/gemini-mcp/terminal-bridge`<br/>Windows: `%LOCALAPPDATA%\gemini-mcp\terminal-bridge` | `endpoint.json` 所在目录 |
| `GTB_ENDPOINT` | `$GTB_ENDPOINT_DIR/endpoint.json` | 供 `proxy.mjs` 读取的端点文件路径 |
| `GTB_COMMANDER_PATH` | `node_modules/@wonderwhy-er/desktop-commander/dist/index.js` | 自定义 Desktop Commander 入口路径 |
| `GTB_NODE` | 自动探测 `node` / `node.exe` | 安装脚本写入应用配置的 Node 路径 |

### 常见问题

- **提示 `Gemini Terminal Bridge host unavailable`**：后台 `>_` 应用未运行。macOS 从 `~/Applications/Gemini Terminal Bridge.app` 启动；Windows 从开始菜单启动 `Gemini Terminal Bridge`，或点击托盘 `>_` →「重启服务」。
- **新增了 PATH 或环境变量未生效**：`host.mjs` 在启动时加载一次环境变量，修改 `~/.zshrc` 或 Windows 系统环境变量后，点击 `>_` →「重启服务」即可刷新。
- **查看运行日志**：
  - macOS：`tail -n 50 ~/Library/Logs/GeminiTerminalBridge.log`
  - Windows：`Get-Content "$env:LOCALAPPDATA\gemini-mcp\terminal-bridge\host.log" -Tail 50`

## License

[MIT](LICENSE)
