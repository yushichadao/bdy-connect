---
name: bdy-connect
version: 0.2.7
display_name: WorkBuddy 连接设置面板
description: 直接运行 dsh-connect-workbuddy 原版 client.js 的设置面板（不是重画 UI），与原版共享同一份配置与状态，脱离 DSH 也能运行。动作类功能（账号检测/实时积分/签到/刷新倍率/模型测试）直接调 WorkBuddy 官方 API；背景主题由本面板自己的设计系统提供，与 DSH 主题设置解耦。另提供两条接入路线：CLI 路线（真实 CLI + MCP，重启 WorkBuddy Code 后生效，无需 DSH）与自建本地 OpenAI 接口（无需 DSH，面板自身在 4179 提供 /v1/chat/completions）。用户提到 bdy-connect、WorkBuddy 连接、连接设置面板、dsh-connect-workbuddy 设置、CLI 路线、暴露接口接入 WorkBuddy、配置 WorkBuddy 模型/账号池时使用。
agent_created: true
---

# WorkBuddy 连接 · bdy-connect

本面板**直接运行原版 `dsh-connect-workbuddy` 的 `client.js`**（`app/dsh-client.js` 是原版 `upstream/lib/client.js` 的逐字节副本），不是照着原版重画。原版的 5 个 tab（账号/模型/能力/诊断/SDK）、约 532 个功能点、全部中文文案与说明，都原样呈现且可交互。外层只提供它所需的运行时与宿主 API，全部 DSH 独立。

## 何时使用

- 用户说「打开连接设置面板」「配置 WorkBuddy 模型连接」「设置账号池」「bdy-connect」。
- 用户要改原版的模型启用/图片/思考档、账号池成员与排序、签到/兑换/生图/生视频、CLI 桥接参数——原版有什么这里就有什么。

## 重要边界

- 运行的是**原版 client.js**，不是仿制品。`app/dsh-client.js` == `upstream/lib/client.js`。
- 配置写回原版读取的同一文件 `~/.dsh/profiles/*/cordis.patch.yml`，写前备份到 `~/.dsh/backups/`，只改 `dsh-connect-workbuddy` 的 config 子树。**与 DSH 共用同一文件**：DSH 之后启动读的是同一份配置。找不到配置时 `ensurePatchFile()` 会**自行创建**一份 DSH 兼容的 patch（默认 config 用原版 schema 默认值，`lastCatalog` 留空由原版 refresh 填充），面板可独立运行；凭据不用写进配置——原版 `WorkBuddyCredentialStore` 默认扫描桌面 app 的 auth 目录（Windows: `AppData/Local/CodeBuddyExtension/Data/Public/auth`）并写入 `~/.dsh/workbuddy-vault/<region>`，无 DSH 也能拿到真实账号。配置来源（self-created/ok）由 `/api/all` 返回但 UI 不展示——外壳不设顶栏保存/chip，完全按原版。保存只有原版卡片自己的「放弃修改 / 保存」（走 `/__save`），原版卡片有多个区块各有自己的保存按钮（账号池、模型设置），这是原版结构不是重复。`health()` 只读不创建，避免与 `readSettings()` 在 `/api/all` 并行时竞态建文件。
- 令牌只在 `lib/workbuddy-api.mjs` 内部用于向 WorkBuddy 官方域名发请求；不显示、不写日志、不外传。
- **并发写竞态（DSH 设置页与面板同时打开）**：配置与 DSH 共用同一份 `cordis.patch.yml`，两边都是 read-modify-write。`writeSettings()` 现在用 `<file>.lock` 的 `wx` 排他锁（照搬原版 `withFileLock` fallback）包住整个读-改-写，**锁内重读磁盘**并把传入 config 深合并到磁盘当前值；所有写回点都只传**改动字段的 patch**（`__save`/`outlet-model` 直传 patch，原版 persist 用 `diffPatch(lastPersisted, cfg)` 算增量），不再用旧快照整块覆盖。否则 DSH 设置页写的字段（典型 `cliBridge` 子树）会被面板这边抹掉——曾实际发生。数组整体替换；原子写用同目录临时文件 `wx` + `rename`。`PUT /api/settings` 也走 diff（强制整块替换用 `?replace=1`）。
- 只绑定 `127.0.0.1`。Windows，Node≥18，React 已本地 vendor，无需 npm install。
- 桌面端专用：不做手机版适配（无媒体查询、无抽屉侧栏），原版 client.js 保持逐字节原样。
- 外壳图标一律用 SVG mask / CSS 绘制（侧栏图标、下拉箭头、chevron），不用 Unicode 字符图标（`▤⌨⇄⌃⌄›` 等）——全局设计规范禁止 emoji/字符图案。注意：原版 `dsh-client.js` 内部的 Unicode 图标（如 ✓⚙ 由原版 CSS/SVG 渲染）属原版内容，不改动。

## 标准流程

```bash
node "$SKILL_DIR/bin/cli.mjs" open
```

输出里的 `http://127.0.0.1:4179/` 就是面板地址。查看状态 `status`、停止 `stop`、前台 `serve`。Windows 可双击 `打开面板.bat` / `停止面板.bat`。

## 持久运行（开机自启，免手动打开）

服务以 `127.0.0.1:4179` 常驻，CB 的 `WorkbuddyConnector` 出口依赖它活着。已配置登录自启（仿 DSH/Ollama 常驻方式，不写注册表、无需管理员）：

- `bin/start-hidden.vbs`：隐藏窗口启动器，**统一走 `cli.mjs open`**（不是直接跑 `server.mjs`）——这样状态文件 `.bdy-connect-server.json` 会被正确写入、`stop/status` 能管理该进程、日志追加到 `server.log`、且与手动启动共用幂等检测，避免双进程冲突。路径相对脚本自身推导（`WScript.ScriptFullName` → 上一级为项目根），node 从项目内置/环境变量/`PATH` 查找，不含作者机器路径。找 node 用 `Scripting.FileSystemObject.FileExists`（`WScript.Shell.FileExists` 不存在）。
- `bin/setup-autostart.vbs`：在「启动」文件夹创建指向 `bin/start-hidden.vbs` 的快捷方式 `bdy-connect.lnk`（`shell.SpecialFolders("Startup")`），**不要复制 `.vbs` 到启动文件夹**——复制会使相对路径失效。改了 `bin/start-hidden.vbs` 后快捷方式自动指向新文件，无需重装。
- `cli.mjs open` 幂等：已在跑且端口能 ping 通就不重复启动。判定必须 `alive(pid) && ping(port)` 双条件——只看 pid 会被陈旧状态坑（进程早死但 pid 被复用/还在），误报"已在运行"导致端口空窗、CB 拿到 `ECONNREFUSED 502`。`cli.mjs stop` 发 SIGTERM 后**轮询等端口真正释放再返回**，否则紧接的 start 会抢端口失败（`server.mjs` 启动即 `process.exit(1)`），旧的在退、新的已死——这就是"老掉线"的根因。
- 想取消自启：删除启动文件夹里的 `bdy-connect.lnk`。想临时停服：`node "$SKILL_DIR/bin/cli.mjs" stop`。

## 架构（怎么在原版基础上改）

**两层都是原版代码在跑**：

1. **宿主侧**：`lib/virtual-host.mjs` 搭一个 DSH 空桩（虚拟 ctx：llm/settings/webServer/tools/web/commands/sessionProjections/effect/inject），`server.mjs` 启动时 `bootOriginal(upstream, liveConfig, persist)` 直接 import 并 apply **原版 `upstream/lib/index.js`**。原版自己注册 17 个 `/plugins/dsh-connect-workbuddy/*` 路由，全部状态/账号池/签到/探测/模型/保存逻辑都是原版代码。server 收到这些路径时把真实 `req/res` 转交原版 handler（`entry.handler(req,res)`）；`upstream/node_modules` 是集成到项目本地的原版依赖（从 DSH app.asar 提取，含全部传递依赖）。`liveConfig` 是 `cordis.patch.yml` 的配置子树，原版持有同一引用，写回由 `settings.update`→`persist` 落盘。**关键：`ctx.get('settings')` 必须返回虚拟 settings 服务，且该服务要实现 `describe()`（返回 `[{ns:'workbuddy', value: liveConfig}]`）与 `mutate(ns, ops)`（应用 `{op:'set',path:[field],value}` 并回调 onUpdate 落盘）——原版 `__save` 路由第一件事就是 `ctx.get('settings')`，缺 describe 会直接 503「settings service unavailable to this fiber」，导致所有卡片写入（最典型：国际版供应商开关、账号池目标模型、各开关）静默失败且复选框卡在 disabled。之前虚拟 scope 只有 `update/get/configure/set/whileServed`，缺 describe/mutate 且 ctx.get 不返回 settings，已补齐。** 原版 `__save` 自己做了按 region 的字段合并（`{...current, [region]: {...prior,...slot}}`），所以走它最稳；不要绕过它用 `config[field]=value` 覆盖整个 regions（会丢掉另一个区）。**上游缺陷的运行期适配**：`patchVaultDemotion()` 在 `bootOriginal` 里给原版 `WorkBuddyCredentialStore.prototype.syncVault` 打一层运行期补丁——原版网关 401 的 `edgeRejectedFiles` 降级对 vault-only 账号会直接让账号从 `accounts()` 消失（面板误报「本机已不再登录」，进而把 `memberAccountIds` 保存成只剩 1 个），补丁只在 `syncVault` 期间临时移出 vault 目录内的降级项，保留「有替代凭据优先替代」的顺序。**账号池积分安全线**：原版 `creditsSnapshot` 仅由面板轮询 `/usage` 刷新、10 分钟过期（无头模式会失效，安全线形同关闭并退化为按令牌到期时间总选同一个号）；`server.mjs` 通过 `__BDY_POOL_REFRESH_HOOK` 在对话请求时每 20s 后台刷新一次快照（空闲超 5 分钟后的首请求同步等一次），`upstream/lib/index.js` 中 `rankPool` 同时按 `probeForTargetModel` 忽略来自其它模型的 `rate-limited/model-busy` 探测（免费模型 6004 不应在新出口模型上排除账号）。
2. **客户端侧**：下面这套是让原版 client 在独立浏览器跑起来的外壳契约：

- `app/runtime.js`：`__ModuleLoader__` + React 模块映射（React 18 UMD 在 `app/vendor/`）；`react/jsx-runtime` 用 `React.createElement` 实现 shim；`ctx` 提供 `slots`（inject/register）、`locale`（register 展平 `{zh,en}`、bind 返回 `t()`）、`get`、`effect`；`configForms` 提供 `settingsScope`（`getSnapshot`/`set`/`subscribe`，写操作由原版 `writeField` 走 `__save` 落盘）；渲染 slot 里的原版 `WorkBuddyCard`。
- `app/index.html`：加载 React + `runtime.js` + `routes.js`，挂载原版卡片；顶栏只有标题，无保存按钮（按原版）。
- `app/routes.js`：WorkBuddy Code 特有的「接入路线」页（CLI / OpenAI 接口）。
- **会话入口**（「会话入口」导航页）：原版 client 注册了 11 个 slot，外壳声明并渲染其中可独立工作的：`conversation.input.right`（积分读数「WB CN · 600」+ 点击弹出账号积分面板，原版 `ComposerCredits` 组件）、`conversation.composer.dock`（stats 读数，需 `creditPosition=stats`）。外壳通过 `useProjection` 注入当前 provider（`{next:{provider}}`），区域切换按钮改变读数。模型选择器是**可交互**的：`runtime.js` 的 `PickerUI` 用 `regions.<region>.lastCatalog` 建下拉（21 个真实模型+倍率+促销标签），点选后更新 `currentModel`，同步积分读数（`useProjection`）；默认选中 `pool.targetModelId` 或目录首个。**点选同时 `POST /api/outlet-model` 写回 `regions.cn.pool.targetModelId`——这里选的模型就是 CB 的唯一出口**（见「接入路线」），国内区才写（国际区无出口）。模型触发按钮**和下拉菜单的每一行**都直接渲染**原版 `WorkBuddyModelLabel`** 组件（传 `provider/model/badge` props，`placement` 分别 `'trigger'`/`'menu'`），因此显示原版的拥堵状态图标（读 `busyLevels`）、促销徽标（限时免费/夜间折扣/订阅优先）、新模型标记——这些都是原版组件+原版 `/usage` 数据，与 DSH 原版下拉逐项一致。拥堵状态由原版 `applySelection` 内的 `restampBusyLevels` 异步请求上游 `/v2/chat/busy` 得到（真实账号凭据），**boot 后需多等约 2.5 秒**填充 catalog，否则全 idle（`virtual-host.mjs` 的 `bootOriginal` 已加此等待）。负载是实时的、不同时刻不同（可能全 idle 或出现 normal/busy），这是上游真实状态不是 bug。原版 `statusNow` 没有 in-flight 合并：下拉 21 个 label 冷缓存时并发 21 个 `/usage`（每个 ~0.6s 真实探针），图标会按响应先后**逐个出现**。`server.mjs` 的 `cachedUsage` 对 `GET /usage` 用 fake-res 收集原版 handler 输出做 **2 秒短时缓存 + 在途 Promise 合并**，21 个并发共享一次计算、同帧返回（不改原版逐字节副本）。`unknown` 级别的 3 个模型（快速/均衡/极致）原版不渲染图标，是正常的不是加载失败。下拉菜单还带：搜索框（按名称/id 过滤）、`WorkBuddy` 分组标题、当前选中项的 CSS 打勾。推理等级也是可点下拉：按所选模型的 `reasoning.supportedEfforts` 列出档位（如快速模型 low/medium/high/xhigh/max），点选生效，按模型记住当前档位。**两个菜单互斥**（`PickerUI` 用单一 `openMenu` 状态 `'model'|'effort'|null`），点一个自动关另一个，一次只展开一个，避免遮挡——不要用两个独立 boolean state，会竞态。下拉菜单不被裁剪：`composer-input` 用 `overflow:visible`、菜单 `z-index` 高于工具栏。积分弹窗的「设置」按钮走 `onOpenSettings()`——原版要求它返回 **truthy**，否则显示红字「这台宿主没有通往插件页面的入口」；外壳在 `callInject` 里**无条件**覆盖 `props.onOpenSettings`（原版 inject 自带的 `openSettingsSection` 返回 undefined 会误判失败），让它切到设置视图并返回 `true`。会话选择器的「智能体团队协作」菜单是 DSH 宿主 UI，非插件内容。设置页侧栏（账号与余额/通用设置/模型/Agent预设/WorkBuddy）也是 DSH 外壳，非插件。
- `lib/host-routes.mjs`：原版 client 约定的 `/plugins/dsh-connect-workbuddy/*` 宿主路由。

## 主题 / 背景解耦

原版 client 的 CSS 用 `--dsw-alias-*` 取色，原本依赖 DSH 注入主题或内嵌的深色 fallback（#181818/#202126），还有 `prefers-color-scheme` 兜底——即与 DSH 主题设置耦合。`app/style.css` 的 `:root` 显式提供整套 `--dsw-alias-*` 亮色映射（bg-base #fff、bg-layer #f8f9fb/#f4f5f7、label/border/brand/state 各色），让原版卡片由本面板自己的设计系统取色，与 DSH 主题设置解耦。

**阴影例外**：本项目（整个 bdy-connect）明令排除在全局「去除阴影」规则之外。原版 client 内嵌的 `box-shadow`、`inset 3px 0 0` 等一律保留原样，不要加全局 `box-shadow: none`。

## 原版宿主路由（原版 client 直接 fetch）

- `GET /usage?region=cn[&fast=1]`：原版状态文档（status/enabled/accounts/models/enabledModelIds/pool/credits/contextBudgets/...），由配置 + 共享状态 + WorkBuddy API 组装。
  - `turnCredits`（顶部「本区已计价 N 轮 / X 积分」）：DSH 进程内累计、不落盘；DSH 在跑时从其匿名 usage 路由读真值（135.65/730），无 DSH 时为 0。见 `dshTurnCredits()`。
  - `pool.accounts[]` 每行要带 `probe`（`{outcome,atMs,message,modelId,source}`，来自 `.workbuddy-pool.cn.json` 的 probes → 显示「✓可用·credit 0·测试于」）、`checkedInToday`（来自 `.workbuddy-auto-checkin.cn.json` 的 doneAccountIds → ⚡）、`credits`（真实余额）。这三项缺了原版卡片就显示「未测试/—」，与真机截图不符。见 `readPoolProbes()`。
  - `pool.targetModelSource`/`staleTargetModelId`/`catalog` 必须给：按原版 `resolveTargetModel` 解析——saved `targetModelId` 在 catalog→`preferred`、不在→`stale`（显示「已下架」）、无→`free`/`none`。缺 `targetModelSource` 时原版默认按 stale 处理，下拉只剩「已下架」且测试被禁用。
- `GET /account-credits`、`/device-sdk`、`/media-models`、`/models/multipliers`。
- `POST /probe`、`/tps`、`/checkin`、`/models/refresh`、`/accounts/refresh`、`/device-profile`、`/oauth`、`/transfer`、`/cli-live`。
- `POST /pool?action=...`：账号池批量动作全部**真接 WorkBuddy API**（不是空壳）——`checkin`（逐个签到，幂等已签到跳过）、`growth-redeem`（成长福利兑换）、`growth-activity`（点亮，发最小 chat）、`test`（同模型逐账号探测）、`remove`（删凭据需原版 DSH）。返回 `{action, rows:[{accountId,accountName,status,credit?,message?}]}`，原版据此写活动日志。
- `POST /benefit/claim?account=&kind=compensation|gift`：单账号福利领取。
- `POST /device-sdk?action=enable|disable`：设备档位写入（需 DSH 宿主，返回不可用说明）。

**关键**：`usage.pool.effectiveMemberAccountIds` 必须提供（= memberAccountIds ∩ 已登录），否则原版「签到/兑换/点亮/测试勾选的账号」四个按钮全禁用。
- `POST /__save`：原版所有设置写入的唯一入口。body `{field, value}`，真正写回 `cordis.patch.yml` 并回读，返回 `{value: <已落盘>}`。

## 动作类功能（真正脱离 DSH）

`lib/workbuddy-api.mjs` 内部读 `~/.dsh/workbuddy-vault/<region>/*.json` 的 accessToken，仅向 WorkBuddy 官方域名（CN `copilot.tencent.com`/`www.codebuddy.cn`，Global `www.workbuddy.ai`）发请求。DSH 不需要在运行。

- 积分：原版 `fetchCredits` 同款 `POST /v2/billing/meter/get-user-resource` + `ProductCode: p_tcaca` 请求体，从 `data.Response.Data.Accounts[]` 合计剩余，企业版走 `get-enterprise-user-usage`。UI 显示用原版 `Math.floor + en-US 千分位`（527.61 → 527）。
- 签到状态/签到、模型目录 `GET /v3/config`（实测 69 个）、模型探测（流式 chat `stream:true`）、账号列表。

## 脱离 DSH / 无 DSH 也能运行

- 配置读写、账号切换（自动/手动）、模型目录、诊断——全走本地文件与 WorkBuddy API，DSH 不开也能用。
- 无配置/无凭据时：`/api/all` 返回 `source=missing`，动作接口返回空/`ok:false`，页面正常渲染不崩。
- **本地 OpenAI 接口（CB 的 WorkbuddyConnector）也脱离 DSH**：桥由本服务自己提供（`lib/openai-bridge.mjs`，`http://127.0.0.1:<port>/v1`，默认 4179），直接把请求转成 WorkBuddy 官方 `/v2/chat/completions`，凭据从 `~/.dsh/workbuddy-vault` 读。DSH 关掉不影响。`models.json` 出口 URL 写的是本桥地址（4179），不是旧 DSH 桥 8890。
- **CLI 路线不依赖 DSH**：`codebuddy_ask` 工具由 `bin/mcp.mjs`（MCP server）提供，真正 spawn 本机 CLI，重启 WorkBuddy Code 后生效；无 DSH 也能用。仅原版斜杠指令 `/codebuddy` 仍在 DSH 内可用（本方案只搬工具）。两条路线都不要求 DSH 常开。

## 两条接入路线

1. **CLI 路线（真实 CLI + MCP，不依赖 DSH）**：`bin/mcp.mjs` 是 `codebuddy_ask` 的 MCP stdio server，**忠实复刻原版 `upstream/lib/index.js` 的 cli-bridge 逻辑**——参数校验（permission_mode/effort/message）、工作目录阶梯（显式绝对 / 配置 workingDir / allow_unattended 临时目录 / 拒绝）、`cliBridge.allowedDirs` 边界、原版 TurnGate 限流、vault 凭据按 regionOrder 故障转移（**唯一刻意偏离原版**：原版 `looksLikeAuthFailure` 只认 401，本方案扩展为 401 + 429/频率限制也换号——429 是账号级限流，本机多账号换号可绕过；仍只看 errors/subtype 不纳入回复文本，全部命中则返回最后一个账号错误）、spawn 真实 CLI（`node <bin/codebuddy> -p --input-format stream-json --output-format stream-json --verbose --max-turns N --permission-mode ...`）、stream-json 帧驱动（control_request 一律拒绝、ExitPlanMode 用 interrupt、assistant 文本/tool_use 计数、result 帧结算）、输出截断与 render 文案。外层只把「宿主 tools 服务」换成 MCP `tools/call`。注册在 `~/.codebuddy/mcp.json`（server 名 `codebuddy-ask`），**重启 WorkBuddy Code 后工具生效**。CLI 已 `npm install -g @tencent-ai/codebuddy-code`（v2.191.3），`cliBridge.enabled=true`、`binary` 指向包内 `bin/codebuddy` JS 入口（不是 `.cmd`）。`/api/routes` 的 `cli.cliInstalled` / `cli.mcpRegistered` 探测安装与注册；接入路线页三态显示（就绪 / 未注册 / 未装给安装+放弃指引）。不是假桥——真正 spawn 你装的 CLI。原版 `/codebuddy` 斜杠指令仍只在 DSH 内可用（本方案只搬 `codebuddy_ask` 工具）。
2. **本地 OpenAI 接口（自建、无需 DSH）**：桥由本服务自身提供——`lib/openai-bridge.mjs` 在 `http://127.0.0.1:<port>/v1`（默认 4179）暴露 `GET /v1/models`、`POST /v1/chat/completions`、`GET /healthz`。它把 CB 请求转成 WorkBuddy 官方 `/v2/chat/completions`（凭据从 vault 读，按 `pool.memberAccountIds` 顺序对 429/403 做账号故障转移），SSE 透传；WorkBuddy 上游只支持 `stream:true`，CB 发 `stream:false` 时桥内聚合成非流式响应。**不再依赖 DSH 的 `@local/skydive-bridge`（8890）**；DSH 关掉照样可用。流式的 tool-call 做了防御性归一化：`function.name` 每个 tool index 只透传一次，后续 delta 只带 arguments——从根上杜绝 `BashBashBash...` 重复工具名错误（这是 DSH 桥 `ctx.llm.stream()` 转译层的 bug，上游原始 SSE 本身合规；本方案直接对上游，不改任何原版文件）。
   **对外只留一个出口**：「会话入口」里选中的模型即出口，`POST /api/outlet-model {modelId}` 写回 `regions.cn.pool.targetModelId`（与原版账号池目标模型同一份状态，picker 点选即持久化）；「接入路线」页点按钮用 `outletModel()` 把这一个模型写进 `~/.codebuddy/models.json`（写前备份、只替换桥写入的条目——自建桥 4179 或旧 DSH 桥 8890，用户在 CB 自己的模型不动）。**CB 侧对外只有一个 API：写进 models.json 的 `name` 和 `id` 都固定为「WorkbuddyConnector」——名字与 id 必须相同，否则 CB 的 settings-center 会显示成 `WorkbuddyConnector:<id>`（如 `:hy4flash-free`）。桥实际用的出口模型由连接器配置（targetModelId）决定、不受 CB 传来的 `model` 影响，所以把 id 改成固定名不影响路由。** 用哪个真实模型由连接器在「会话入口」选定，这是插件内部的事，不在 CB 侧或面板上暴露。收藏链接 `http://127.0.0.1:4179/?v=single-outlet` 会直接打开接入路线页。目标模型未设时取目录首个（`/api/routes` 的 `openai.outlet.source` 标明 target/fallback/default）。桥回显给 CB 的 `model` 保持 CB 请求值（剥掉 `custom-local:` 前缀），避免客户端困惑。

## 保存与回滚

- 原版卡片内的保存走 `__save` 直接落盘并回读确认；外壳不设顶栏保存，避免与原版草稿/保存机制冲突。
- 每次写前备份到 `~/.dsh/backups/dsh-connect-workbuddy-<profile>-<时间戳>.yml`；回滚把备份复制回 `cordis.patch.yml`。

## 故障处理

- 页面空白：看浏览器 console。常见是 `__save` 返回结构不对或 usage 缺字段。
- 配置源异常：面板只读、禁止写回；检查 `cordis.patch.yml` 结构。
- 服务连不上：`node "$SKILL_DIR/bin/cli.mjs" status`；换端口 `BDY_CONNECT_PORT=4180 node "$SKILL_DIR/bin/cli.mjs" open`。

## 文件

- `app/dsh-client.js`：原版 client.js 逐字节副本（不要手改；要改改运行时或重拷）。
- `app/runtime.js`：模块加载 + React/ctx/slots/locale/settingsScope 桥接 + 渲染原版卡片。
- `app/vendor/react*.js`：本地 React 18 UMD。
- `app/index.html` / `app/routes.js` / `app/style.css`：外壳 + 主题 token。
- `lib/host-routes.mjs`：原版宿主 API 契约实现。
- `lib/openai-bridge.mjs`：自建 OpenAI 兼容桥（`/v1/*`，无需 DSH；流式 tool-call name 去重 + 非流式聚合）。
- `bin/mcp.mjs`：`codebuddy_ask` 的 MCP stdio server（忠实复刻原版 cli-bridge 逻辑，真正 spawn 本机 CodeBuddy CLI，注册到 `~/.codebuddy/mcp.json`）。
- `lib/workbuddy-api.mjs`：DSH 独立的 WorkBuddy API 客户端（令牌内部使用；`chatStream()` 供自建桥做账号故障转移）。
- `lib/config.mjs` / `lib/yaml.mjs` / `lib/state.mjs`：配置精准读写、状态只读。
- `server.mjs`：本机 HTTP 服务，`/api/*`、`/api/actions/*`、`/plugins/dsh-connect-workbuddy/*`。
- `upstream/`：原版完整源码（原样保留，版权归原作者 LaoDing，MIT）。
