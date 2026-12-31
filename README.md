# @shuind/dsh-codex-harness

- **省 token**：工具按需延迟加载 + 混合模式批量读写。
- **预设随便改**：内置 Codex 混合模式、极简 PTC 模式（只暴露 `run_code`）与 Freehand 极简模式（只暴露 `pwsh`/`bash`）。可按预设启用 / 延迟 / 替换 / 隐藏工具，也能查看系统提示词与运行时上下文并逐段编辑或静音。
- **品尝脱离网页牢笼的 Pro**：官 key 接支持 Pro 的 GPT-5.6–6.2 模型开 `Pro`；搭配 [Codex Connect](https://github.com/shuind/dsh-codex-connect) 让子代理和搜索走订阅（省 API）
- 订阅搜索、生图和子代理（`codex_subagent`）能分享给所有模型(deepseek等)用。
- **快捷控制**：输入框调上下文大小、开 Fast，`/compact` 选远程压缩或模型摘要。混合模式和极简 PTC 模式还可用 `/goal` 管理当前会话的长期目标。

本仓库的 `0.3.20` 支持 DeepSeek Harness `0.4.0-rc.1`–`0.4.0-rc.2`。仍在使用 DSH `0.3.0-rc.1`–`0.3.0-rc.5` 的用户请保留 `0.3.15`。

## Codex 混合模式

用 `inspect` 一次阅读多个文件区间、检索代码并展开上下文；`grep` 同时支持直调与 `run_code` 内 `tools.grep` 双模调用；复杂筛选交给 `run_code`（支持 DSH 的 `PtcImage` / `PtcInspectableValue`）。局部修改直接用 `apply_patch`，新建或整份重写用 SDK 的 `tools.write`，默认不启用 `edit`。命令走 DSH 原生 `pwsh` / `bash`，后台任务完成后自动唤醒；预设还提供交付展示（`present`）、Office 文档工具（`tool-document`）、时间上下文（`time-context`）与按需延迟加载的定时任务（`schedule_*`）。开启 DSH 原生 Computer Use 时，`cua_run_code` 作为直调工具默认走延迟加载（同时隐藏约 3,300 token 的 `computer-use:dsh-cua` 长提示词，调用 `activate_tools` 后同步激活并在压缩冷回收时自动卸载）。见[调用示例](docs/preset-library.md#codex-混合模式)。

## 极简 PTC 模式

新建会话时选择 **极简 PTC 模式**（`minimal-ptc`）。面向 DeepSeek 设计，不绑定模型。模型只看到一个工具 `run_code`，在里面通过 `await tools.<名称>(参数)` 读写文件、打补丁、执行命令或激活其他工具。没有 Shell 直调和 `grep` 双入口，也不加载默认 Codex 操作提示词。保留宿主 REPL、沙箱、审批、后台唤醒与压缩。见[调用示例](docs/preset-library.md#极简-ptc-模式)。

## Freehand 极简模式

源自微软亚洲研究院等机构论文 [*Freehand: The Bitter Lesson Comes to Agent Harnesses*](https://arxiv.org/abs/2612.02442)（[microsoft/FreeHand](https://github.com/microsoft/FreeHand)）：去掉预设系统提示词与冗余工具，只给前沿模型一个极简 Shell（Windows `pwsh` / Linux & macOS `bash`），由模型自主决策。开启 DSH Computer Use 时也默认屏蔽 `cua_run_code` 与 CUA 长提示词以维持 ~200 tok 裸开销（可在设置中按预设单独启用或延迟）。

本插件内置 `Freehand 极简模式` 预设（保留 DSH 原生沙箱与审批），使用 `gpt-6.2-sol`（`xhigh`）实测，**对比 Codex CLI 无损**，推荐搭配前沿强模型使用。

![Freehand 论文基准对比](assets/freehand-paper-benchmarks.png)

裸请求仅 ~200 tok（若达数千 tok，可能为中转站注入提示词防止反代风控）

![Freehand 极简模式实测 183 tok](assets/freehand-token-usage.png)

> 注：随着模型 RSI 的迭代，前沿模型能力逐渐溢出，harness 的约束只会限制模型的能力，而非带来正向收益。

## 实测记录

选用旧版十项全能 [AI-All-Round-Bench](https://github.com/Wendystar0628/AI-All-Round-Bench)（2026-12-12 榜单）中 `GPT-6.3-Astra` 得分最低的 No.04（单文件 C++ 性能优化），共测 22 轮；目前仅覆盖这一场景，完整数据与源码见 [shuind/harness-eval](https://github.com/shuind/harness-eval)（注：12 月 12 日下午的 Astra 跟晚上开始就不一样，跨时段对比需留意）。

- **Persona 影响比较大；推断来说，Persona 都是对模型的限制**（DeepSeek 去掉 Persona 后无论 `Freehand` 还是 `Hybrid 0.3.14` 都写出了 JIT，挂助手或激励人设反而容易跑偏）。
- **工具影响其实不大，好用、不拖后腿就行；`Freehand` 理论其实没有优势**（工具其实不占多少注意力，直接提供还是比模型自己搓方便）。
- **对比 `Codex CLI`，优势是无 Persona、更轻、有后台任务唤醒**（首步 `~2.4K–3.6K` vs `~13.4K` tok，省掉约 30% `write_stdin` 空轮询）。

## 界面预览

| 预设方案 | 全局设置 |
|---|---|
| ![预设方案](assets/codex-preset-tools.png) | ![全局设置](assets/codex-global-settings.png) |

| 说明 |
|---|
| ![说明页](assets/codex-guide.png) |

## 安装

- **插件市场 / npm**：在 **设置 → 插件市场** 搜索安装，或在 **插件 → 添加插件** 输入 `@shuind/dsh-codex-harness`，重启生效。
- **离线包**：在 [Releases](https://github.com/shuind/dsh-codex-harness/releases) 下载 `.tgz`，到 **插件 → 添加插件** 填本地路径安装并重启。

## 文档

- 工具策略与延迟回收：[docs/tool-policy.md](docs/tool-policy.md)
- 预设与提示词：[docs/preset-library.md](docs/preset-library.md)
- 实测记录与原始数据：[shuind/harness-eval](https://github.com/shuind/harness-eval)
- 更新日志：[CHANGELOG.md](CHANGELOG.md)
- 构建与发包：[RELEASE.md](RELEASE.md)

## License

MIT
