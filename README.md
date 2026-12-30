# WorkBuddy 连接 · bdy-connect

把本机已登录的多个 WorkBuddy 账号聚合成一个**多账号聚合池**，再变成一个本地 **OpenAI 兼容接口**（`http://127.0.0.1:4179/v1`）。任何支持自定义 OpenAI Base URL 的 AI 软件——桌面客户端、IDE 插件、CLI 脚本、SDK——都能直接接入；开启账号池并勾选成员后可自动换号，独立进程常驻、不依赖 DSH。

面板**直接运行原版 `dsh-connect-workbuddy` 的 `client.js`**（不是重画 UI），所有设置卡片、账号池、签到、模型探测都是原版代码；外层是通用 OpenAI 桥，并附带 WorkBuddy Code 与 MCP 两种可选的「一步到位」集成。

## 与上游的关系（fork）

本项目是上游 [`dsh-connect-workbuddy`](https://github.com/dingminhua/dsh-connect-workbuddy)（作者 dingminhua / LaoDing，MIT）的 fork，发布地址 [`yushichadao/bdy-connect`](https://github.com/yushichadao/bdy-connect)：

- `upstream/` 基于上游代码（原版 `client.js`、`lib/`、依赖与许可），**仅含少量最小适配钩子/修复**（`lib/index.js` 中带 `bdy-connect:` 注释的钩子，以及账号池积分安全线与按模型区分限流探测的修复）；`client.js` 保持逐字节原样。
- `app/dsh-client.js` == `upstream/lib/client.js`，运行时加载的就是这份原版客户端。
- 本项目的适配层（面板外壳、虚拟宿主、OpenAI 桥、MCP）都在 `app/`、`lib/`、`bin/`、`server.mjs`，与原版代码分离。
- 发布时请保留上游署名与 MIT 许可（`upstream/LICENSE`）；基于 fork 分支开发，改动只落在适配层。

## 环境

- Windows，Node.js ≥ 18（原版 client 与本地 vendor 的 React 已随项目提供，无需 `npm install`）。
- 本机已登录 WorkBuddy / CodeBuddy（凭据从桌面端 auth 目录扫描，写入 `~/.dsh/workbuddy-vault/<region>`）。

## 快速开始

```bash
node bin/cli.mjs open     # 启动面板并打开浏览器（默认 http://127.0.0.1:4179/）
node bin/cli.mjs status   # 查看运行状态
node bin/cli.mjs stop     # 停止
```

Windows 也可双击 `打开面板.bat` / `停止面板.bat`。

**开机自启（可选）**：双击 `bin/setup-autostart.vbs`，它会在「启动」文件夹创建指向 `bin/start-hidden.vbs` 的快捷方式（不要直接复制 `.vbs`，复制会破坏相对路径推导）。登录时静默后台启动，走 `cli.mjs open`，幂等且可被 `stop/status` 管理；删除「启动」文件夹中的 `bdy-connect.lnk` 即取消自启。

## 面板三页

- **原版设置**：原版 `dsh-connect-workbuddy` 的全部卡片（账号、模型、能力、诊断、SDK），写回与 DSH 共用的 `~/.dsh/profiles/*/cordis.patch.yml`。
- **会话入口**：原版注入输入框/状态栏的组件；在此点选的模型即为 CB 的唯一出口（`regions.cn.pool.targetModelId`）。
- **接入路线**：查看 CLI 与本地 OpenAI 接口的状态，并把单一出口写入 CB。

## 通用接入：任意 OpenAI 兼容客户端

（指任何支持 OpenAI 接口的软件，不是特指 OpenAI 自家软件。）

面板启动后在 `http://127.0.0.1:4179` 同时提供面板页面与 OpenAI 兼容端点，任何支持自定义 OpenAI Base URL 的客户端都可以直接连上来：

| 配置项 | 填写 |
| --- | --- |
| Base URL | `http://127.0.0.1:4179/v1` |
| API Key | 任意非空占位即可，本机桥不校验（只接受回环 Host） |
| Model | 从 `GET /v1/models` 选择；实际调用的模型以面板「会话入口」当前选定为准 |

- 覆盖 `GET /v1/models` 与 `POST /v1/chat/completions`：流式 SSE、非流式聚合、tool-call 均支持；embeddings、图像、音频等其它 OpenAI 接口不在桥内。
- 适用于任何支持自定义 OpenAI 接口的软件：桌面 AI 客户端（Chatbox、Cherry Studio、ChatWise、Open WebUI…）、IDE 与编程插件（Cline、Continue、Roo Code…）、CLI 与脚本（Aider、curl…）、SDK 与框架（openai-python、openai-node、LangChain…）。
- 多账号聚合池：换号规则与原版 `dsh-connect-workbuddy` 一致。只有 `regions.cn.pool.enabled === true` 且 `memberAccountIds` 显式勾选了成员时才换号；池关闭或成员为空时，请求只走当前登录账号（`accounts.cn`），不会自动把 vault 里的账号拉进池（原版 schema：`empty means the pool covers nothing`）。开启后按成员顺序使用本机 vault 里的凭据，429 / 403 / 401 或网络异常自动切到下一个。
- 模型是全局单值：所有客户端共用「会话入口」选定的同一个真实模型（请求体里的 `model` 仅原样回显，不参与选择）。
- 只绑定 `127.0.0.1`，`Host` 不是本机回环的请求直接拒绝。

## 内置接入：WorkBuddy Code 与 MCP（可选）

通用接口是主体；如果正在用 WorkBuddy Code 或 MCP 客户端，面板提供下面两种少填配置的内置接入。

### 路线 1 · WorkBuddy Code 单一出口（默认可用，无需 DSH）

面板自身在 `127.0.0.1:4179` 提供 OpenAI 兼容端点：

- `GET /healthz`、`GET /v1/models`、`POST /v1/chat/completions`

它把请求转成 WorkBuddy 官方 `/v2/chat/completions`，凭据从本机 vault 读取；开启账号池并勾选成员后，按成员顺序对 429/403/401 自动换号；流式 SSE 透传，非流式在桥内聚合。上游只支持流式，桥对 tool-call 的 `function.name` 做防御性归一化（每个 index 只发一次），避免工具名被拼成重复串。

**CB 侧只暴露一个出口**：`~/.codebuddy/models.json` 写入一条 `id = name = WorkbuddyConnector`、`url = http://127.0.0.1:4179/v1/chat/completions` 的记录（在「接入路线」页点按钮写入，写前备份）。真实模型由「会话入口」选定，CB 侧不参与、不显示。

> 模型是全局单值：所有 CB 会话共用「会话入口」选定的那个模型。本项目不支持按会话切换不同模型（CB 自定义模型端点不透传会话标识）。

### 路线 2 · MCP 工具 `codebuddy_ask`（真实 CLI + MCP，无需 DSH）

`bin/mcp.mjs` 是 `codebuddy_ask` 工具的 MCP stdio server，忠实复刻原版 `dsh-connect-workbuddy` 的 cli-bridge 逻辑：参数校验、工作目录边界、限流、凭据故障转移、stream-json 帧驱动、输出渲染。调用时真正 spawn 本机安装的 CodeBuddy CLI 跑一轮 agent，不是假桥。任何支持 MCP stdio 的客户端都可以注册它（WorkBuddy Code 是最常见的例子，命令 `node <项目目录>/bin/mcp.mjs`）。

- 安装 CLI：`npm install -g @tencent-ai/codebuddy-code`（安装地址 https://www.codebuddy.cn/cli/）
- 注册 MCP：`~/.codebuddy/mcp.json` 中加入 `codebuddy-ask` server，命令 `node <项目目录>/bin/mcp.mjs`
- 重启 WorkBuddy Code 后，工具 `codebuddy_ask` 生效。

配置在 `~/.dsh/profiles/desktop/cordis.patch.yml` 的 `cliBridge` 子树（可用面板原版卡片或 `POST /__save` 写入）。**唯一刻意偏离原版**：换号判定除 401 外，429/频率限制也换账号（本机多账号可绕过限流）；仍只看 `errors/subtype`、不纳入回复文本。

## 配置与数据

- 配置：`~/.dsh/profiles/<profile>/cordis.patch.yml`（与 DSH 共用；写前备份到 `~/.dsh/backups/`）。写回用跨进程文件锁 + 锁内重读 + 字段级合并，因此 DSH 设置页与本面板同时打开时，两边各自的改动不会互相覆盖。
- 凭据：`~/.dsh/workbuddy-vault/<region>/*.json`（仅向 WorkBuddy 官方域名发请求，不显示、不写日志、不外传）。
- CB 接入：`~/.codebuddy/models.json`（单一出口）、`~/.codebuddy/mcp.json`（codebuddy-ask）。
- 运行时状态：`server.log`、`.bdy-connect-server.json`（均已 gitignore）。

## 隐私与安全

- 只绑定 `127.0.0.1`，不对外暴露。
- 令牌只在 `lib/workbuddy-api.mjs` 内部用于官方 API 鉴权，不落盘、不进日志、不外传。
- 不上传任何配置或凭据到第三方。

## 许可

- 本项目适配层：跟随上游 MIT 许可。
- 上游 `dsh-connect-workbuddy`：Copyright (c) 2026 LaoDing，MIT（见 `upstream/LICENSE`）。
- 原版 client.js、lib、依赖均为上游代码，保留原样。
