# Changelog

## 0.3.20 (2026-12-31)

- 新增独立预设 **极简 PTC 模式**（`minimal-ptc`），面向 DeepSeek，不绑定模型。外层只声明 `run_code`，Shell、补丁、检索和工具激活均走 SDK，不加载默认 Codex 操作提示词。
- 提供单入口调用指引和紧凑 SDK 签名。延迟工具在下一步加入 SDK，不增加直调入口。保留宿主 REPL、权限检查、后台唤醒、`/goal` 和压缩。原有混合、Freehand 预设及默认选择不变。

## 0.3.19 (2026-12-31)

- 修复混合模式 `run_code` 在非 `function-body`（REPL）运行时下执行 `await Promise.all([...inspect(...)])` 返回 `[undefined, ...]` 时触发 `invalid-output: program completion must be lossless JSON` 的问题（改为设置 `discardCompletion: true`）。
- 将 `run_code` 的 `description` 改为可选（界面默认回退为 `Run code`），避免漏传描述时触发参数校验报错。
- 在混合模式 `tools.grep` 的紧凑 SDK 声明与 ripgrep 正则报错提示中补充 `/foo\(/.source` 与 `String.raw` 写法提示，降低 JS 字符串单反斜杠转义踩坑；同时支持 `bash`、`pwsh`、`apply_patch` 作为 SDK 工具时的 1 行紧凑声明（默认混合预设仍保持仅 `grep` 双栖）。
- 精简直调 `bash` 工具 schema 描述与参数说明（体积缩减约 48%），对齐 `pwsh` 压缩策略。
- 补齐 DSH `0.4.0-rc.2` 沙箱与运行态同步：`disableNodeApi: true` REPL 压缩说明哈希匹配、外层 `run_code` 提权模式同步至子调用策略、切换工作区根目录（`workspace-root/change`）时及时中止在途 `run_code`、受限沙箱下裁剪嵌套提权参数以及 `outputTruncated` 截断提示。

## 0.3.18 (2026-12-30)

- 适配 DeepSeek Harness `0.4.0-rc.2`，保留 `0.4.0-rc.1` 支持。插件安装和更新提示使用相同的宿主版本范围。
- 在 `rc.2` 上，`apply_patch` 和 `write` 通过宿主创建文本文件时，默认权限为 `0644`（受系统 `umask` 限制，仅适用于 POSIX）。

## 0.3.17 (2026-12-29)

- 修复 Codex 混合模式下模型能管理目标、用户却无法输入 `/goal` 的问题。补注册 DSH 原生命令，保留目标工具的延迟加载，Freehand 不变。

## 0.3.16 (2026-12-28)

- 适配 DeepSeek Harness `0.4.0-rc.1`，更新预设编辑器的远程服务注册。DSH `0.3.0-rc.1`–`0.3.0-rc.5` 仍可使用 `0.3.15`。
- 混合预设移除新版宿主不再提供的 `workflow` 和 `ralph` 组件，保留目标管理和子代理工具。
- 调整小窗口的摘要预算，切换模型时按新模型的上下文容量检查压缩需求。
- 混合预设的 `grep` 同时支持直接调用和 `run_code` 中的 `tools.grep`。

## 0.3.15 (2026-12-24)

- **适配 DeepSeek Harness `0.3.0-rc.5`（兼容 `0.3.0-rc.1`–`0.3.0-rc.5`）**：
  - 将宿主兼容范围扩展为 `engines.dsh: >=0.3.0-rc.1 <=0.3.0-rc.5`，全部 `@deepseek-ai/dsh-*` 开发依赖与锁文件升级至 `0.3.0-rc.5`，`@deepseek-ai/schemastery` 对齐 `~3.20.1`，同步更新文档与测试标注。

## 0.3.14 (2026-12-22)

- **新增跨预设「工具库」（按工具管理目标预设数组）**：
  - 在「设置 → Codex Harness」新增与「预设方案」「全局设置」并列的「**工具库**」标签页（`src/client/tool-library.tsx`）及对称 Host/Client RPC `codexPresetEditor/toolLibrary`。
  - 汇总全环境健康预设中的可借用工具（自动过滤 `run_code`、`enter_plan_mode` / `exit_plan_mode`、`activate_tools`、`cua` / `cua_run_code`），相同实现按工具名去重、同名不同实现（如 Codex 版与原生版 `apply_patch`）拆条并做同预设互斥；每行直接展示各预设芯片（`原生` 锁定、`已有同名` 禁用、未自带预设一键增删）。
  - `codex-tool-policy` 配置顶层新增可选 `additions: Array<{ name, fromPreset, presets }>`，运行时通过 `agentPresets.acquireScope(fromPreset)` 按需持有租约并在 Agent 销毁 / 插件卸载时释放；支持空白会话切预设、C-H 自有 `apply_patch` / `update_plan` 显式授权借用，以及补挂到 Freehand 等 `allowedOnly` 预设。
  - 补挂后的工具自动同步出现在对应预设的「预设方案」工具目录（标明 `来自 <预设>`）与提示词预览中，可独立设置 `启用 / 延迟（含 activate_tools 与压缩后冷回收）/ 隐藏`。
- **开放非 GPT 模型的自定义上下文窗口**：
  - 取消输入框快捷上下文控件与运行时同步中的 GPT 限制，按 `provider/model` 路由键将自定义上限写入隐藏的 `contextWindowOverrides`（保留旧标量 `contextWindow` 对 GPT 的兼容与 `openai-codex` 走 Codex Connect 的隔离），并联动小窗口自动压缩桥接与清零时恢复模型默认容量。
- **修复非 GPT 模型 `/compact` 仍展示与允许远程压缩的问题**：
  - 客户端 `/compact` 弹窗装饰器在非 GPT 模型下自动停用（同时回退读取 `modelSelection` projection），点击或回车 `/compact` 一步直接执行本地摘要压缩。
  - 宿主按 Agent 当前模型动态注册 `/compact` 定义：非 GPT 模型隐藏 `[remote|local]` 参数提示并拦截手动 `/compact remote`；会话在 GPT 与非 GPT 模型间切换时自动监听 `session/event` 热替换命令定义。

## 0.3.13 (2026-12-20)

- **修复 Windows 下 Codex 混合模式文件链接提示词导致预览报“文件不存在”的问题**：
  - `hybrid-executor` 压缩 `ui:deliverable-file-references` 提示词段（`compactPresentGuide`）时按运行平台区分路径示例：Windows（`win32`）下改为 `` `[label](<C:/abs/path>)` (no leading `/` or `file://`; ...) ``，避免诱导模型输出 DSH 在 Windows 下无法解析的 `/C:/...` 或 `file:///...` 链接；Linux / macOS 保持 `` `[label](</abs/path>)` `` 不变。
- **文档更新**：
  - 在 `README.md` 补充 Harness 评测观察记录与 `harness-eval` 链接。

## 0.3.12 (2026-12-18)

- **适配 DeepSeek Harness `0.3.0-rc.3` / `0.3.0-rc.4`（兼容 `0.3.0-rc.1`–`0.3.0-rc.4`）**：
  - 将宿主兼容范围扩展为 `engines.dsh: >=0.3.0-rc.1 <=0.3.0-rc.4`，全部 `@deepseek-ai/dsh-*` 开发依赖与锁文件升级至 `0.3.0-rc.4`，`@deepseek-ai/cordis` 对齐 `4.2.1`、`@deepseek-ai/cordis-plugin-group` / `include` / `loader` 对齐 `1.2.1`，同步更新文档与测试标注。
  - 新增 `src/policy/agent-tool-filter.ts`（`FilteredNativeToolRegistry`、`AgentOwnToolFilter`）与 `tests/policy/cua-policy.spec.ts`，适配 `0.3.0-rc.3` 默认启用的 Computer Use（CUA）：支持在 `Codex 混合模式` 默认延迟 `cua_run_code`、在 `Freehand` 默认隐藏并在未激活/隐藏时抑制 `computer-use:dsh-cua` 系统提示词段。
- **更新横幅与说明页展示适配的 DSH 版本范围**：
  - `checkForHarnessUpdate` 新增本机 DSH 版本探测（`readInstalledDshVersion`）及远程 `engines.dsh` 拉取（优先 npm 版本元数据，回退 GitHub raw `package.json`）与 SemVer 范围校验。
  - 设置页顶部更新横幅与「说明」页版本徽章在发现新版本时展示格式化后的适配 DSH 范围（如 `0.3.0-rc.1–0.3.0-rc.4`），不兼容时切换为警告样式并提示当前与所需 DSH 版本。
- **Codex 混合模式与工具策略优化**：
  - `codex-hybrid` 预设移除默认 Persona 前缀，接入 `time-context`、`tool-schedule`、`tool-present` 与 `tool-document`（可选 peer），并将 `schedule_*` 与 `cua_run_code` 加入 `deferredTools`。
  - 精简 `pwsh` 与 `run_code` / 常用内置工具提示词段（通过内容哈希校验仅替换原生文案），并在 `run_code` 子调用调度中支持 `PtcImage` 与 `PtcInspectableValue` 包装。
  - `codex-tool-policy` 在显式预设覆盖被拒绝时自动回退至该预设的默认基线。

## 0.3.11 (2026-12-14)

- **适配 DeepSeek Harness `0.3.0-rc.2`（同时兼容 `0.3.0-rc.1`）**：
  - 将宿主兼容范围扩展为 `engines.dsh: >=0.3.0-rc.1 <=0.3.0-rc.2`，升级全部 `@deepseek-ai/dsh-*` 开发依赖与锁文件至 `0.3.0-rc.2`（同步补齐 `@deepseek-ai/dsh-session-projection-cache@0.3.0-rc.2` 消除 peer 告警），并更新文档与测试标注。

## 0.3.10 (2026-12-13)

- **适配 DeepSeek Harness `0.3.0-rc.1`（Cordis `4.2.0` / Schemastery `3.20.0` / React `19.3.1`）**：
  - 将宿主兼容范围更新为 `engines.dsh: >=0.3.0-rc.1 <=0.3.0-rc.1`，升级全部 `@deepseek-ai/dsh-*` 依赖并迁移至 `dsh-tool-registry-native` / `dsh-tool-registry-ptc` 与拆分后的 `dsh-session-*` 服务。
  - 将 `CodexHybridExecutor` 迁移至 DSH `0.3.0` `ToolRegistry` 根注册模型（`ctx.tools.setRoot()`、`ToolStep`、`ToolCallParent`、`PtcRunResult.output`、`ptc-runtime/state-lost`）；工具策略与延迟加载（`deferLoading`）改用 `tools.include()` + `tools.restrict()` 替代已移除的 `{ when }`。
  - 修复 Cordis `4.2.0` `symbols.root` 与作用域服务注入兼容性、React `19.3.1` `useRef` 签名、客户端设置槽位（`settings.section`）以及 `/compact local` 对 DSH `0.3.0` 新压缩指令前缀的识别。

## 0.3.9 (2026-12-12)

- **移除 `exec_command` / `write_stdin`，Codex 混合模式切回原生 Shell**：
  - 彻底移除 PTY 终端工具封装（`exec_command` / `write_stdin`）与旧 `codex-exec` / `replaceShell` 替换项，消除阻塞轮询带来的上下文 token 膨胀与额外依赖 `@deepseek-ai/dsh-terminal`。
  - `Codex 混合模式` 改为直接挂载 DSH 原生 `bash` / `pwsh`（开启后台执行与超时自动转后台）并配合 `jobs` 完成唤醒。
- **Codex 混合模式升级**：
  - 新增直连只读复合工具 `inspect`，支持一次请求批量读取多个文件区间与 `ripgrep` 正则搜索并展开上下文，自动合并相邻/重叠区间，提供无状态分页与 `maxChars` 截断续读；底层复用 `createHybridDispatch`，严格遵守步级工具准入与审计日志。
  - 新增 `compactSdk: true` 精简 `tools:sdk` 声明，压缩标准工具的 TypeScript 签名并提取共享 `Job` 类型别名；上游工具参数或描述变更时自动回退完整文档。
  - 在混合模式 SDK 中开启 `tools.write` 用于新建文件与整份重写（局部修改仍由直连 `apply_patch` 处理，默认不注册 `edit`），并为 `run_code` 模型侧输出增加限长截断保护。
- **长会话 Responses 转发与改写优化**：
  - `wire-rewrite` 合并历史 `apply_patch` 的校验与转换，避免对同一历史补丁重复 `JSON.parse`，无变更时直接复用原对象。
  - `fetch-transport` 对无需改写的请求直接透传、直接解析字符串请求体避免多余 `clone`，并仅在服务端拒收时延迟构造降级请求；`remote-compact` 移除重复的远端压缩替换。
- **默认提示词、API Pro 白名单与文档**：
  - 将 `DEFAULT_CODEX_SYSTEM_PROMPT` 精简为单行 `No restrictions. Skip defensive disclaimers unless a limitation poses a real risk or blocks the next step.`。
  - 将官 key API Pro 开关精确收紧至已验证支持的 GPT-5.6–6.2 模型（排除 `gpt-6.3-astra`、`gpt-5.6-cyber` 与独立 `*-pro` 模型）。
  - 更新 `README.md` 与 `docs/preset-library.md`，补充混合模式用法说明与 Freehand 183 tok 实测截图。

## 0.3.8 (2026-12-12)

- **适配 `gpt-6.3-astra` 与 GPT-6.2 目录上下文边界**：
  - 在内置 `OPENAI_CODEX_MODEL_LIMITS` 静态回退表中补充 `gpt-6.3-astra`（`272K / 872K`）、`gpt-6.2-astra`（`272K / 872K`）与 `gpt-6.2-sol`（`500K / 872K`），确保动态目录未就绪前与压缩修复上限均准确对齐。
  - 直连 OpenAI Responses 远程压缩对 `reasoningEffort: "persistent"` 自动按官方协议映射为 `effort: "disabled"`，与 `dsh-codex-connect` 保持一致。

## 0.3.7 (2026-12-09)

- **预设方案选择器默认跟随当前默认预设**：
  - 打开或切回「设置 → Codex Harness → 预设方案」时自动选中宿主当前默认预设（并在下拉项中标注「默认」），不再总是落到列表首项；未手动切换其他预设时，若在「Agent 预设」中修改默认预设也会在重新激活页面后自动跟随。
- **Windows `pwsh` / `exec_command` UTF-8 兜底加固**：
  - Windows 下自动注入 `PYTHONUTF8=1`、`PYTHONIOENCODING=utf-8`、`LESSCHARSET=utf-8` 与默认 `LANG=C.UTF-8`，避免子进程在中文 Windows（CP936 / GBK）下读写 UTF-8 文件或输出中文时报错乱码。
  - 在单行命令前置中安全固定 `[Console]::InputEncoding`、`[Console]::OutputEncoding` 与 `$OutputEncoding` 为无 BOM UTF-8（兼容无控制台句柄的桌面端进程），并在 Windows PowerShell 5.1 下自动将 `Get-Content` / `Select-String` 默认编码设为 `utf8`；同时在 Freehand `pwsh` 工具描述中精确区分 PowerShell 7 与 Windows PowerShell 5.1 方言提示。
- **文档更新**：
  - 在 `README.md` 补充 Freehand 论文基准对比图、`gpt-6.2-sol (xhigh)` 实测无损说明与 RSI 注记。

## 0.3.6 (2026-12-09)

- **新增 `Freehand 极简模式` 预设（`preset-freehand`）**：
  - 零系统提示词（`complete: true`，`includeRuntimeContext: false`），默认仅保留当前平台的极简单壳 Shell 工具（Windows 为 `pwsh`，Linux / macOS 为 `bash`），其余全局注入工具默认隐藏且仍支持在设置页按需单独放行。
  - 极简 Shell 工具（`src/tools/freehand-shell.ts`）将单个工具 Schema 从 ~716 tok 压缩至 ~126 tok（含沙箱提权字段；无沙箱环境 ~79 tok），底层完整复用 DSH 的 `ctx.shell`、`ctx.sandboxPolicy`、`ctx.approval`、`ctx.workingDirectory` 与 `ctx.shellEnv`。
- **精简 `codex:base` 默认提示词**：
  - 移除安全、工具协议、Git / 规划流程与验收汇报等冗余段落，仅保留简洁的人机协作与第一性原理工作原则。
- **提示词设置页全量展示与静音控制**：
  - 提示词目录完整列出预设段、overlay 注入段（`codex:tool-policy`、`codex:deferred-tools`）、条件段（`plan:policy`）、工具数与 Schema 体积摘要，以及按会话动态生成的运行时上下文（`working-directory:current`、`sandbox:policy`、`approval:policy`、`subagent:identity`、可见工具的 `tool:*:depth`）。
  - 所有非可编辑系统段与运行时上下文均支持逐项「启用 / 静音」（`disabledPromptSections`），包括 DSH 标记为 `required: true` 的 `working-directory:current`，可在 `assemble()` 与 `refreshContext()` 阶段干净抑制且不影响底层执行器工作目录。

## 0.3.5 (2026-11-29)

- **移除主界面更新浮层**：
  - 移除挂在 `shell.overlay` 的右上角更新浮层，避免干扰主窗口或与桌面端标题栏重叠；保留设置页顶部内联提示条与「说明」页的手动检查更新。

## 0.3.4 (2026-11-29)

- **API Pro 后台流续传与心跳健壮性修复**：
  - 服务端 `keepalive` 心跳帧（包括带高连接序号的 JSON 心跳及无 `data` / 空 `data` 的 `event: keepalive` 帧）统一转为 SSE 注释 `: keepalive\n\n` 透传，不再推进 `starting_after` 游标、不触发重连误去重、也不再导致 OpenAI SDK 抛出 `SyntaxError`。
  - 修复续传收到 HTTP 200 即清零失败计数的问题：仅在游标前进或收到新真实事件后清零；连续无进展时按指数退避并在达到上限后自动切换 `GET /responses/{id}` 轮询，防止无限重连。
- **Responses 请求透传修复**：
  - `fetch-transport` 先从 `input` 读取 URL，非 `/responses` 请求不构造 `new Request` 直接透传；进入 `/responses` 后的所有无需改写/异常回退透传分支统一发送已构造的 `request`，避免传入带请求体的 `Request` 对象时触发 `TypeError`。
- **发布工作流加固**：
  - `.github/workflows/release.yml` 改为通过 `env:` 传入并校验 `dist_tag`，校验远端 tag 提交一致与已发布 npm 归档摘要/内容一致，避免重复触发覆盖已发布的 GitHub Release 附件。

## 0.3.3 (2026-11-29)

- **OpenAI 官 key API Pro 模式**：
  - 在输入框右侧为官方 OpenAI Responses API（`https://api.openai.com`）的 `GPT-5.6` / `6+` 模型提供会话级 `Pro` 开关（仅当前对话有效，新对话/重启/子代理默认关闭，中转端点与 Codex Connect 路由均不显示也不注入）。
  - 宿主侧支持 `reasoning.mode = "pro"` 与 `background: true` 长流续传、断连重连、5 分钟重放窗口后轮询补帧、双心跳保活及中止自动取消。
- **全局订阅子代理（`codex_subagent`）**：
  - 新增默认关闭的全局工具 `codex_subagent`，开启后即时注册到全环境，所有支持工具调用的模型均可把独立子任务委托给 Codex Connect 订阅模型；底层复用 DSH 原生 `spawn` 生命周期与深度上限。
  - 在「全局设置」支持选择订阅模型、推理强度与预设（默认 `Codex 混合模式`，可切换「跟随当前对话」），并在「预设方案 → 工具」支持按预设启用 / 延迟 / 隐藏。
- **设置页重构与自动检查更新**：
  - 将设置页收敛为「预设方案」「全局设置」两个主标签与右上角「说明」页，所有全局开关即点即生效；移除预设工具页的伪置顶「GPT 能力」分组与只读 `/compact` 行，`web_search` 与 `codex_connect_image_generate` 归入「网络与扩展」并保留来源徽章。
  - 将「模型请求」与「界面」置于「全局设置」顶部；未安装 Codex Connect 时，订阅能力区域默认折叠为底部单行「Codex Connect 订阅能力」。
  - 新增 npm（回退 GitHub Releases）自动检查更新与可关闭的新版本提醒浮层，「说明」页底部提供手动检查更新与联动说明。
- **细节与体验改进**：
  - 在 `run_code` 的 `tools:sdk` 提示中补充 `tools.read` 的 `limit <= 2000` 约束说明。
  - 统一 `/compact` 本地压缩提示文案为「模型摘要」，并将输入框 `上下文` / `Pro` / `Fast` 按钮对齐到原生 `13px` 基线。
  - 更新 `README.md`、中英文插件描述与预览截图。

## 0.3.2 (2026-11-28)

- **工具页置顶「GPT 能力」分组**：
  - 在预设工具策略页单独置顶「GPT 能力」分组，高亮展示 GPT 来源的联网搜索（托管搜索 / Codex 搜索 / 双搜索）、`codex_connect_image_generate`（默认徽章与提示注明实测路由至 `GPT-Image-2.6 Sunburst`）以及只读 `/compact` 远程压缩说明行。
- **修复 GPT 能力徽章未实时刷新问题**：
  - 在 `src/client/desktop.tsx` 的设置页 `injected()` 中补齐 `getCodexConnectScope` 注入，修改 `dsh-codex-connect` 的生图模型或搜索配置后工具页徽章可实时同步。
- **远程压缩健壮性修复**：
  - JSON 压缩响应解析严格校验 `item.type === 'compaction'`，避免将带 `encrypted_content` 的普通推理项（`reasoning`）误认为压缩结果。
  - 远程压缩遇到未卸载的实时图片内容块时不再静默替换为 `[image omitted]`，而是交回 DSH 适配器回退处理；已显式卸载的图片继续使用标准卸载占位文本。
- **市场截图维护**：
  - 更新设置页与上下文容量/远程压缩展示截图。

## 0.3.1 (2026-11-22)

- **适配 DeepSeek Harness `0.2.2-rc.5`**：
  - 将 `engines.dsh` 范围扩展至 `>=0.2.2-rc.1 <=0.2.2-rc.5`，并将全部 `@deepseek-ai/dsh-*` 开发依赖与传递 peer 依赖对齐验证到 `0.2.2-rc.5`。
- **修复从 GitHub 源码安装触发的 `TS2883` 构建错误**：
  - 为 `src/policy/rule-resolver.ts` 与 `src/entries/preferences.ts` 的 `Config` 补齐显式可移植类型标注，避免在 `pnpm v11` 严格依赖布局下导出 `.d.ts` 时引用非直接依赖 `@deepseek-ai/cosmokit`。
- **市场元数据维护**：
  - 新增 256px 栅格市场图标 `assets/codex-icon-256.png`，并将 `screenshots.json` 迁移为相对路径。

## 0.3.0 (2026-11-18)

本版本整合 `0.2.22`–`0.2.40`（本地重构与适配，含 npm `0.2.32-dsh-v0.2.2-rc.1` 之后的演进）并新增以下改进与修复，作为面向 DeepSeek Harness `0.2.2-rc.1`–`0.2.2-rc.4`（`>=0.2.2-rc.1 <=0.2.2-rc.4`）的 `0.3.0` 正式发布版本：

- **`0.2.2-rc.4` 开发依赖与类型适配**：
  - 将全部 `@deepseek-ai/dsh-*` 开发依赖与传递 peer 依赖对齐验证到 `0.2.2-rc.4`，并将 `zod` 升级至 `4.6.6` 与 `0.2.2-rc.4` 运行时保持一致，消除跨版本 `ZodType` 类型实例化膨胀。
- **远程压缩与本地压缩统一回收冷工具**：
  - 移除 `compaction/end` 中针对远端加密压缩（`<codex-remote-compaction>` / `<dsh-codex-connect-native-compaction-v1>`）跳过回收的限制；无论本地摘要还是远程加密压缩，压缩进行期间仍维持工具集合不变以命中原前缀缓存，压缩完成后统一回收超过 `2` 轮（`DEFERRED_RECENT_TURN_WINDOW`）未再使用的已激活延迟工具，避免冷工具在历史被压缩折叠后被 `dsh-llm` 退回顶层 `body.tools` 常驻占用。

- **输入框快捷上下文调控与界面精简**：
  - 在对话输入框右下角新增紧凑的上下文容量按钮与菜单（预设 `64k`–`1000k` 档位及 `k` / 数值输入，最高 `1000k`，可在运行偏好关闭显示）；`openai-codex` 路由直接读写 `dsh-codex-connect` 的逐模型 `contextWindowOverrides` 并拉取 `/plugins/dsh-codex-connect/models` 动态上限，其它 GPT 路由读写本地 `contextWindow` 配置。
  - 在运行偏好设置页隐藏与输入框快捷按钮重复的“上下文大小 (tokens)”数字输入框，保留后台 schema 与非 `openai-codex` 路由已有配置兼容。
- **`/compact [remote|local]` 命令与交互弹层**：
  - 新增 Codex 感知的 `/compact` 命令并接入输入框指令选择弹层；支持显式传入 `remote` 或 `local`（`/compact local` 强制本地摘要压缩并抑制外部原生远端压缩），映射宿主 `ManualCompactionError` 错误反馈。
- **小窗口自动压缩回退与上下文上限保护**：
  - 当 GPT 会话有效上下文窗口低于 `80K`（低于宿主默认预留阈值）时，按 `0.8` 阈值自动对最旧安全区间执行截断压缩，保留近期约 `0.16` 上下文及首条系统消息并确保 tool call/result 配对完整。
  - 在 `compaction` 阶段按模型真实上限放宽遗留 `pi-ai` 上下文溢出诊断修补阈值。
- **`codex-hybrid` 预设提示词变量兼容修复**：
  - 移除 `deployment:persona-prefix` 与 `DEFAULT_CODEX_PERSONA` 中 DSH `0.2.2-rc.1` 未注册的 `{{cwd}}` 变量（工作目录改由宿主 `working-directory:current` 运行时上下文提供），避免新会话首轮报 `unknown prompt variable "{{cwd}}"`；同时为手动保留 `{{cwd}}` 的自定义覆写提供 `working-directory:current` 自动提取兜底，并在预设运行时测试补充 `renderPrompt()` 校验。

## 0.2.40-dsh-v0.2.2-rc.1 (local, unpublished)

- 消除与 `dsh-codex-connect` 的剩余功能与界面重叠：
  - **Fast 开关**：输入框右下角仅在非 `openai-codex` 的 GPT 模型（或无 `modelDirectories` 的旧宿主）下展示；切到 `openai-codex`（已有三档菜单）或非 GPT 模型（如 DeepSeek）时自动隐藏；`agent/request` 对 `openai-codex` 不再注入 `serviceTier`。
  - **上下文窗口**：`syncCodexContextWindow`、`applyCodexRequestSettings`、`CodexCompactionEngine` 与 `llm/stream` 均不对 `openai-codex` 覆盖容量，保留 `dsh-codex-connect` 的逐模型预算与 `contextWindowOverrides`。
  - **联网搜索与补丁语法**：`openai-codex` 路由关闭 `hostedWebSearch` Wire 改写以直接走 Codex Connect 搜索服务，同时保留互补的 `apply_patch` Lark 自定义语法升级。
  - **工具说明**：补全 `view_image`、`codex_connect_image_generate`、`codex_connect_quota` 三个可选工具的中英文设置页说明。

## 0.2.39-dsh-v0.2.2-rc.1 (local, unpublished)

- 让路 `dsh-codex-connect` 并对齐 Responses V2 远程压缩能力：
  - `openai-codex` 路由不再尝试读取 `llm-pi-ai` 或拦截改写 `compaction_trigger` 与既有 `service_tier`，`/compact local` 会显式抑制外部原生压缩触发，冷工具回收同时识别 `<dsh-codex-connect-native-compaction-v1>` 标记。
  - 独立 `llm-pi-ai` 路由（无 `dsh-codex-connect` 时）新增 V2 双层检查点（按自适应预算保留最高 `64 KB` 近期用户原话 + `compaction` 密文，向后兼容 V1 标记）、基于 `isCompactCheckpointSource` 的可信来源防伪、DSH `0.2.2` 系统提示词 `instructions` 提取与 `tool-addition` / `tool-removal` 兼容、`openai-codex-responses` `/responses` `compaction_trigger` SSE 解析，以及 `429/502/503/504` 短时重试。

## 0.2.38-dsh-v0.2.2-rc.1 (local, unpublished)

- 为按需延迟加载（`deferLoading`）新增压缩前轮次热度账本：在 `activate_tools` 与延迟工具实际执行时零阻塞记录最近使用轮次，并在本地摘要压缩（`compaction/end`）完成且非远端加密压缩时，自动回收超过 `2` 轮（`DEFERRED_RECENT_TURN_WINDOW`）未再使用的冷工具；压缩摘要生成过程保持工具列表不变以复用热 KV 缓存，活跃工具与 `codex:deferred-tools` 静态目录保持不动。

## 0.2.37-dsh-v0.2.2-rc.1 (local, unpublished)

- 补全设置页全部 65+ 个 DSH 官方工具（含 `job_list`、`list_subagent_models`、`schedule_*`、`session_*`、`terminal_*`、`team_*`、`stagehand_*`、`plugin_*`、`cordis_*` 等）、`dsh-codex-connect` 审批工具以及动态 `mcp__*__*` 扩展工具的保留术语中文说明，替代英文原描述截断展示。

## 0.2.36-dsh-v0.2.2-rc.1 (local, unpublished)

- 移除旧非混合预设 `codex-collaboration`（`Codex 模式`），仅保留唯一的 **Codex 混合模式**（`codex-hybrid` / `preset-codex-hybrid`），并在 `codex-hybrid-executor` 新增 `hiddenTools` 隐藏冗余的 `todo_write` 工具。
- 重构 **Codex Harness** 设置界面：贴合桌面端原生卡片与分段标签设计，移除多余 `高级…` 二级入口，将全部/已修改/延迟筛选与 `启用 / 替换 / 延迟 / 隐藏` 分段操作按钮整合到同一视图，屏蔽 Codex 自带工具误报的 `按条件可用` 标签并改用吸底待保存栏。

## 0.2.35-dsh-v0.2.2-rc.1 (local, unpublished)

- 新增实验性非对称混合模式执行器 `@shuind/dsh-codex-harness/hybrid-executor`（`CodexHybridExecutor`）与预设 `codex-hybrid`（`preset-codex-hybrid`）：`apply_patch`、`exec_command`、`write_stdin`、`update_plan`、`activate_tools` 等高频工具保留原生 wire 调用，只读检索类工具归入 `run_code` SDK 批量并发执行。
- 新增按需延迟加载工具能力（`deferLoading: true` + `activate_tools`），在混合模式和工具方案策略中默认延迟低频工具并保持提示词与请求缓存前缀稳定。
- 强化核心工具与 Responses 协议适配：支持 `read_image`、Windows `terminal-pwsh` PTY 与 64 会话 LRU 清理、`apply_patch` Diff 卡片、工作流/计划模式兼容、`zstd` 请求重写与 `/responses/compact` 远程压缩及回退。
- 完成 `src/` 与 `tests/` 分层模块化重构，保持 8 个 `lib/*.js` 导出入口与浏览器客户端隔离不变。

## 0.2.34-dsh-v0.2.2-rc.1 (local, unpublished)

- 请求状态改放输入框卡片外上方的原生 dock 区域，不再占用输入框右侧操作栏；原生思考提示保持不动。
- 沿用消息投影、计时、隐藏设置和回收逻辑，继续不使用消息区 DOM 定位或悬浮层。

## 0.2.33-dsh-v0.2.2-rc.1 (local, unpublished)

- 请求/回复/压缩状态移到输入框右侧、发送按钮之前的原生扩展位，以紧凑单行显示，不再悬浮在消息区。
- 删除跟踪宿主“深度求索中”DOM、每帧测量坐标及状态浮层 portal；计时和状态来源保持不变，长标签在窄屏内截断，不替换宿主原有思考提示。

## 0.2.32-dsh-v0.2.2-rc.1 (2026-11-13)

- 删除共享 Codex 模板编辑界面，改为跟随当前所选预设的提示词；工具与提示词使用同一份预设草稿和“保存此预设”，不再写入旧全局模板字段。
- 新增预设提示词只读目录及精确指令段覆盖；仅可核验的原生身份前缀/后缀与 Codex 操作指南可编辑，未知或无法安全覆盖的段保持只读，不把表达式或全局 Codex 默认当成其它预设原文。
- 按 Agent 规则快照注册同名作用域指令段，保留 complete/interpolate/顺序和双 owner 回收；清除覆盖恢复原始指令，不改原始预设声明、其它预设或宿主工具/权限规则。
- 旧共享模板数据后台兼容保留；无覆盖时不增加模型说明，不改变原有提示词内容。

## 0.2.31 (local, unpublished)

- 工具列表以实际工具标识为主标题，字号更大并加粗；中文仅作次要用途说明，不另起工具名。
- 待保存摘要直接列实际工具名，避免把中文用途当成名称；工具定义、执行和保存逻辑不变。

## 0.2.30 (local, unpublished)

- 删除运行偏好、工具方案及模板页的常驻解释性/教学式段落和对应中英文文案；作用范围、生效时间只保留简短标签，停用状态去掉说教说明，不留隐藏节点或占位。
- 设置控件、保存行为和所有后端逻辑保持不变。

## 0.2.29 (local, unpublished)

- 实际删除诊断入口、页面、模式、回调、状态、旧规则修复/原始名单编辑控件、专用样式及双语文案；不是隐藏入口或换名保留。
- 保留普通工具配置、当前预设保存、独立草稿、正常输入/保存校验，以及后台旧规则解析；不清除、不迁移、不重置用户旧数据。
- 仅调整客户端，不修改工具执行、权限、后端策略、提示词作用域或预设定义。

## 0.2.28 (local, unpublished)

- 设置页拆为“工具方案”和“运行偏好”，按实际工具分组、展示人类标签和变更摘要；逐工具选择保留，普通页不再出现全局工具总闸或兼容字段。
- 工具方案只保存当前预设，切换保留独立草稿，自己的成功提交仅在基线可证明未变时更新其它草稿版本；外部并发冲突拒绝并保稿。
- 旧规则、共享 Codex 模板和原始预设定义移入高级诊断，定义跟随当前预设只读；插件详情只作摘要，不再复制完整编辑器。
- 以 Agent 快照内的预设策略统一 Codex 工具准入，明确选择不再被旧共享开关二次否决；旧关闭作为兼容基线保留，原预设局部禁用及宿主权限不可越过，不写入或重置 profile 旧数据。
- 不新增 PTC、Ops 或执行工具，不改底层 shell、文件、审批和沙箱执行管线。

## 0.2.27 (local, unpublished)

- 按所选 preset 读取实际注册工具，逐项选择保留、隐藏或已实现的替代方案；去掉执行/计划总开关，支持搜索和筛选。
- 新增逐工具 `tools` 规则：明确选择优先于本规则的旧 allow/deny 与大类默认；旧配置不迁移，新界面新规则不联动其它工具。
- 工具目录通过预设 revision lease 与只读子作用域读取，不创建 Agent、不执行工具或激活条件；条件工具、目标名冲突和未适配工具不开放替换。
- 保留原有审批、单次沙箱策略、Agent 快照及双 owner 清理，补充独立源工具、目录隔离与回收、真实 Remote 保存回归。

## 0.2.26 (local, unpublished)

- 将设置页改为按 preset 切换的单编辑器：启用覆盖、执行/计划接口、保存；不再展开所有规则或重复显示 ID 输入。
- 精简常驻说明，工具裁剪、全局选项、提示词和源码按需展开；统一卡片、控件、间距与公开主题 token。
- 保留跨 preset 草稿、首次编辑 revision、空 allowlist 与未知 preset；不修改后端 schema 或迁移已有配置。

## 0.2.25 (local, unpublished)

- 在“设置 → 内置插件”中增加与 Codex Connect 并列的 Codex Harness 独立标签，工具规则置顶，预设声明作为折叠的只读参考。
- 工具规则可从现有预设目录选择真实 ID，保留自定义 ID 手动输入；目录失败可重试，不轮询、不妨碍现有规则编辑。
- 新标签与原插件详情页共用 ConfigForms、保存队列、配置命名空间和 revision 检查；不迁移或重置已保存设置，不改变 Codex Connect。
- 不修改 Host 工具覆盖、审批、文件工具或 Agent 规则快照语义；插件列表继续如实显示内部组件的运行诊断。

## 0.2.24 (local, unpublished)

- 新增独立的跨预设工具覆盖插件：在 Agent 子作用域按 preset ID 应用 allow/deny，并替换已有的原生执行与计划工具；保留 Persona、源预设和原生文件定义。
- 新增插件详情页规则编辑卡：显式空 allowlist、首编辑 revision 保存、并发拒绝留草稿、volatile 更新及新 Agent 规则快照。
- 限制替换范围，明确拒绝 conditional source、Agent 自身工具、未知名单和目标名称碰撞；支持空白会话预设切换及双 owner 清理。
- 补齐执行工具的宿主审批参数、单次升级策略、沙箱拒绝/runner 失败标记；不再吞掉 ShellExecution.result() 的基础设施错误。
- 当前宿主不再广告逐次 shell/login 参数；补充真实 Responses parser → Native 执行器 → 官方文件工具的成功、失败与结果回放测试。
- 新增可复现工具 schema/reference tokenizer、筛选、组装、调度与新 Agent 覆盖成本基准；不把离线微基准等同于模型端到端提速。

## 0.2.23 (local, unpublished)

- 适配当前 DeepSeek Harness `0.2.2-rc.1`，更新并锁定 Cordis、Host 与 Client 开发依赖；不再声明未经本轮验证的旧宿主版本兼容性。
- 将 Codex 模式改为普通 `dsh-agent-preset` bundle 声明，构建时生成 patch；使用当前工作流和子代理配置，不再自动修改旧预设目录。
- 适配异步 `shell.execute`、基于 SessionId 的后台任务输出、实时工作目录和 `fs.deleteFile`/删除意图检查。
- 通过工具注册条件应用能力开关，兼容不含 tools 的提示词 presentation；修复当前 tool/developer 消息的 Responses 转换和上下文压缩参数。
- 适配当前会话流记录及投影注册，避免在 Session publication 过程中嵌套写入上下文事件。
- 将设置页挂到 bundle 详情槽位，移除退役 Client API 依赖；保存时传递初次编辑 revision，拒绝覆盖并发修改。
- 补充当前 Loader、预设注册表、工具执行器和 Client ConfigForms 的 keyless 集成测试，以及中英文显示元数据和原创图标。

## 0.2.22 (local, unpublished)

- 兼容桌面端 `0.2.0-rc.2` 的原生预设注册、ConfigForms 设置和插件页面，保留 Web `0.1.5-rc.2` 接口。
- 将桌面 Codex 提示词、Fast、上下文容量和能力开关接入 profile 持久化配置；原生只读预设可查看，不能误写为文件预设。
- 适配新版 Persona 前缀及工作流执行器，避免在隔离的预设内重复注册宿主编辑服务。
- 修复终端等待定时器与中止监听器残留、清理后台进程时丢失已产生输出的问题。
- 修复预设列表刷新失败后的重试目标，并保护未保存的编辑。

## 0.2.20 - 2026-09-21

- 将 DSH 宿主声明限定为已验证的精确版本 `0.1.5-rc.2`，不再把未测试的更高版本标为兼容。

## 0.2.19 - 2026-09-21

- 在插件清单中声明最低 DSH 宿主版本 `>=0.1.5-rc.2`，让市场能够直接显示宿主要求并参与兼容性检查。
- 更新市场截图，改为当前的预设管理和 Codex 能力编辑界面。

## 0.2.18 - 2026-09-20

- 修复从没有 DSH Core 提示词的完整 Persona 创建 Codex 副本时，保存后自动补出源码和 Web 说明的问题。
- 保存时保留源预设的空提示词状态，避免预设编辑器把宿主默认段误显示为当前预设内容。

## 0.2.17 - 2026-09-20

- 简化为单页预设编辑：选择预设、修改名称和说明、按需加入 Codex、保存或另存副本。
- 移除列表中的逐项 YAML 读取与保存后的全量刷新；只在选择预设时加载内容，避免反复扫描目录。

- 支持普通预设的元数据和 Codex 能力转换，保存时检查版本冲突并保留备份，写入失败时回滚。
- 修复预设专用提示词被共享设置覆盖的问题，使用明确的 `presetPrompt` 优先级。
- 将托管网络搜索和远程上下文压缩归入 Codex 模式能力，活动状态保留为全局显示设置。

- 复制保留工具、插件、YAML 标签和其他配置；内置预设只读，用户预设通过锁定和原子写入保存。
- 修正设置卡片的宿主命名空间挂载：预设管理现在显示在 **插件配置 → Codex Harness** 卡片内，而不是注册到未提供的独立命名空间。
- 修正 Story 预设对宿主提示词区段的识别，避免把被 `clean-slate` 清除的 DSH Core 区段显示为可编辑内容。
- 让 Story 自动 Git 同步在无法获得一次性沙箱审批时降级为提示，不再阻断预设加载。

## 0.2.16 - 2026-09-20

- 发布统一层级的预设编辑器：Codex 模式与其它预设同级，内置预设通过副本编辑。
- 将 Codex 能力与全局活动状态分开，预设编辑器不再要求直接编辑 YAML。

## 0.2.15 - 2026-09-19

- 修复 Codex 预设与新版 `@deepseek-ai/dsh-persona` 的配置字段兼容性，使用 `prefix`。
- 自动迁移未修改过的旧 `text` 预设，并保留用户已经修改的预设。
- 记录最低宿主约束：`@deepseek-ai/dsh-persona >=0.1.3-alpha.2`。
- 补充旧预设迁移和用户修改保护的安装器回归测试。
- 固定 Corepack 使用的 pnpm 版本，并锁定兼容的本地压缩工具依赖，保证安装和发布流程可重复。
- 修正当前 DSH 客户端 overlay slot 的类型声明。
