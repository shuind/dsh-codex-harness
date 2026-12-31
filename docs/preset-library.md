# 预设与提示词

适用于插件 `0.3.20` 和 DeepSeek Harness `0.4.0-rc.1`–`0.4.0-rc.2`。混合预设不加载宿主已移除的 `workflow` 与 `ralph`。

## 当前入口

打开 **设置 → Codex Harness**。页面分为“预设方案”、“全局设置”与右上角“说明”：前者管理当前选中预设的工具控制（启用 / 替换 / 延迟 / 隐藏）、提示词覆盖与只读原始 YAML；“全局设置”管理本环境共享的订阅能力全局注册、模型请求与界面显示开关（点完即生效）。插件详情仅提供摘要和设置路径，不再复制另一套完整表单。

## Codex 混合模式

在输入框用 `/goal 修复所有失败的单元测试并重新验证` 设置会话目标，输入 `/goal` 查看状态。用 `/goal pause` 暂停、`/goal resume` 恢复、`/goal edit <新目标>` 修改、`/goal clear` 清除。这些命令由 DSH 原生处理，无需先激活模型工具。

直接调用 `inspect` 可以同时查看指定区间和搜索结果，也可以只传 `files` 或 `search`：

```json
{
  "files": [{"path": "src/entries/index.ts", "lines": "1-20,50,80-95"}],
  "search": {"pattern": "createHybridDispatch", "path": "src", "include": "*.ts", "context": 3},
  "maxChars": 16000
}
```

- 行号从 1 开始，区间含首尾，不填时读取前 200 行。一次最多 16 个指定区间，每个最多 2,000 行。同一文件的相邻、重叠区间会合并。`>42|` 表示第 42 行匹配搜索。
- 搜索使用 ripgrep 正则。`context` 为 0–40，默认 3；`limit` 为 1–16，默认 8。`maxChars` 为 512–40,000，默认 16,000。先给匹配行留位置，再按文件分批读取，空间不足时减少上下文、停止调度后续区间。
- 搜索结果按路径和行号排序。保持查询不变，把 `next offset=3 column=420` 中的值传回 `search.offset` 和 `search.column`。文件读取出现 `continue a.ts:42 column=420` 时，下一次用 `{"files":[{"path":"a.ts","lines":"42-95","column":420}]}`。没给 `column` 就省略。续读位置按 UTF-16 计，不拆开表情等代理对。每次调用重新读取，不缓存快照；文件被修改后请重新查询。底层工具自己的行长与字节上限仍然有效。
- `inspect` 复用当前步骤允许的 `read` / `grep`，不额外授予访问权限。未启用 `read` 时只能检索匹配行，未启用 `grep` 时只能读取指定区间。部分失败保留其余结果。

已有文件的局部修改直接调用 `apply_patch`。`grep` 同时支持直调（避免 JS 字符串转义、可并行互不连坐）与 `run_code` 内 `tools.grep`（便于代码二次过滤）；复杂筛选和新建文件使用 `run_code`；以下为 TypeScript 函数体示例，覆盖已有文件前先读取，返回摘要即可：

```ts
const { path, operation } = await tools.write({ file_path: 'example.ts', content: 'export const answer = 42\n' })
return { path, operation }
```

混合模式将 `run_code` 展示给模型的日志和返回值合计限制在 16,000 字符（预设配置 `maxRunCodeOutputChars`；独立使用执行器默认 `0`，不限制）。超长文本保留首尾并标记截断，优先保留返回值和沙箱提示；不修改成功调用的原始结果。建议先在代码中做筛选、分页，尤其不要为取回截断的输出重复执行写操作。

后台任务结束由 DSH 自动唤醒会话。记录任务 ID，等待期间继续独立工作，不循环查询。收尾前在 `run_code` 中调用 `await tools.job_output({job_id})`；只有后续工作依赖该结果时才用 `wait: true`，等待超时不会终止任务。流式输出按增量读取，需要时在返回前提取关键内容。

`write` 沿用 DSH 原生文件工具的权限、写入检查和审批，默认不注册 `edit`。`inspect` 与精简 TypeScript SDK 声明由本预设的 `enableInspect`、`compactSdk` 开启；独立使用混合执行器时两项默认关闭。预设还包括 DSH 原生组件（`time-context`、`present`、`tool-document`、`tool-schedule`），并将 `cua_run_code` 与 `schedule_*` 纳入默认延迟集合。开启 DSH Computer Use 时，`cua_run_code` 直调可用且默认延迟（同步延迟 `computer-use:dsh-cua` 长提示词），而 Freehand 默认屏蔽 `cua_run_code` 并支持在预设方案中按需开启。

## 极简 PTC 模式

会话预设 `minimal-ptc` 适合希望所有工具都通过代码调用的模型。仅 `run_code` 可直接调用。原有的 `grep`、`apply_patch`、`bash`（Windows 上为 `pwsh`）等均进入 SDK。没有独立的 `inspect` 工具；在 TypeScript REPL 中，`inspect(...)` 是展示结果的函数。例如：

```ts
const hits = await tools.grep({ pattern: 'resolveProgramFormat', path: 'src' })
inspect(hits.matches.slice(0, 5))
```

`/goal` 仍可由用户直接输入。模型需要延迟工具时，在 `run_code` 内调用 `await tools.activate_tools({ names: ['get_goal'] })`，**下一个模型步骤**才可用 `inspect(await tools.get_goal({}))`。激活只增加 SDK 方法，不增加外层工具。使用函数体运行时时，用 `return` 返回结果；REPL 下不要使用顶层 `return`。

该模式关闭默认 Codex 操作提示词，保留项目指引、运行时上下文、压缩和权限检查。它与混合模式使用独立的预设配置，切换模型不会自动切换预设。

## 原始定义只读，提示词覆盖可编辑

当前 `agentPresets` 服务提供声明列表和 YAML 查看，不提供目录路径、复制或删除接口。因此，本插件不把原生预设伪装成可写源文件，也不为只读声明提供假保存或复制操作。

“提示词”子视图读取当前预设原有的指令段。可核验的原生身份前缀/后缀和 Codex 操作指南支持独立覆盖；无法确认来源、完整性或覆盖语义的其它段只读。不会把 YAML 标签或表达式当正文，更不会给非 Codex 预设填入一份共享 Codex 模板。

修改存到该预设的 `promptOverrides`，不写原始定义。每段“恢复原始”只移除对应覆盖；工具配置、其它指令段和其它预设不变。覆盖在新建或重载 Agent 时按快照加载，保留原有 complete、插值和位置语义，不替换工具声明或宿主运行约束。

旧共享模板数据保留后台兼容；没有独立覆盖的预设维持原来的指令，不自动迁移成每个预设一份，也没有共享模板编辑页面。需要改变插件组成时，仍使用 Harness 的 Creator/自定义 bundle。

工具选择与执行/计划替换同样无需修改预设声明，详见 [跨预设工具覆盖](tool-policy.md)。工具选择本身不改身份指令；提示词仅在用户明确编辑该预设对应段时覆盖。

## 本仓库的声明来源

- [原始组合](../presets/codex-hybrid/agent.cordis.yml) 保存 **Codex 混合模式** 预设的工具、延迟加载与提示词配置。
- [适配器](../src/presets/desktop-preset.ts) 转换旧工作流名称、子代理配置，并移除已退役的 `list-agents` 子路径；不会执行 YAML 中的 `!!js`。
- [极简 PTC 元数据](../presets/minimal-ptc/preset.yml) 与混合模式共用工具组合，适配器为它单独设置工具路由、延迟列表与提示词开关。
- [生成脚本](../scripts/build-preset.mjs) 在构建时产生 [bundle patch](../cordis.patch.yml)，声明行 `preset-codex-hybrid`、`preset-freehand`、`preset-minimal-ptc` 分别对应会话预设 `codex-hybrid`、`freehand`、`minimal-ptc`。

不要手动修改生成的 patch，也不要直接改安装目录或 profile。通过 bundle 覆盖声明时，`config` 是完整替换，必须保留所需的 `id`、名称、说明及完整 `plugins` 列表。服务提供者和消费者的隔离组应保持完整。

## 旧目录预设

历史版本曾使用 `$DSH_HOME/.agent-presets/<id>/` 中的 `preset.yml` 和 `agent.cordis.yml`。当前宿主不再读取这个目录，本插件也不会在启动时覆盖、迁移或删除它。

如需迁移自定义内容，先备份旧目录，再通过 Creator/自定义 bundle 将元数据和插件列表迁成普通预设声明，检查插件名称和 Config 是否符合当前宿主接口。不要仅把目录复制到新安装中；也不要用版本豁免加载旧插件。
