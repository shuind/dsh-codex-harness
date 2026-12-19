# @shuind/dsh-codex-harness

- **省 token**：工具按需延迟加载 + 混合模式批量读写。
- **预设随便改**：内置 Codex 混合模式与 Freehand 极简模式（零系统提示词 + 极简单壳 `pwsh`/`bash`），任意预设都能逐个启用 / 延迟 / 替换 / 隐藏工具，也能查看全部系统提示词与运行时上下文并逐段编辑或静音。
- **品尝脱离网页牢笼的 Pro**：官 key 接支持 Pro 的 GPT-5.6–6.2 模型开 `Pro`；搭配 [Codex Connect](https://github.com/shuind/dsh-codex-connect) 让子代理和搜索走订阅（省 API）
- 订阅搜索、生图和子代理（`codex_subagent`）能分享给所有模型(deepseek等)用。
- **快捷控制**：输入框调上下文大小、开 Fast，`/compact` 选远程压缩或模型摘要。

适配 DeepSeek Harness `0.3.0-rc.1`–`0.3.0-rc.4`。

## Codex 混合模式

用 `inspect` 一次阅读多个文件区间、检索代码并展开上下文；复杂筛选交给 `run_code`（支持 DSH `0.3.0` `PtcImage` / `PtcInspectableValue`）。局部修改直接用 `apply_patch`，新建或整份重写用 SDK 的 `tools.write`，默认不启用 `edit`。命令走 DSH 原生 `pwsh` / `bash`，后台任务完成后自动唤醒；同步补齐 DSH `0.3.0` 官方预设的交付展示（`present`）、Office 文档工具（`tool-document`）、时间上下文（`time-context`）与按需延迟加载的定时任务（`schedule_*`）。开启 DSH 原生 Computer Use 时，`cua_run_code` 作为直调工具默认走延迟加载（同时隐藏约 3,300 token 的 `computer-use:dsh-cua` 长提示词，调用 `activate_tools` 后同步激活并在压缩冷回收时自动卸载）。见[调用示例](docs/preset-library.md#codex-混合模式)。

## Freehand 极简模式

源自微软亚洲研究院等机构论文 [*Freehand: The Bitter Lesson Comes to Agent Harnesses*](https://arxiv.org/abs/2612.02442)（[microsoft/FreeHand](https://github.com/microsoft/FreeHand)）：去掉预设系统提示词与冗余工具，只给前沿模型一个极简 Shell（Windows `pwsh` / Linux & macOS `bash`），由模型自主决策。开启 DSH Computer Use 时也默认屏蔽 `cua_run_code` 与 CUA 长提示词以维持 ~200 tok 裸开销（可在设置中按预设单独启用或延迟）。

本插件内置 `Freehand 极简模式` 预设（保留 DSH 原生沙箱与审批），使用 `gpt-6.2-sol`（`xhigh`）实测，**对比 Codex CLI 无损**，推荐搭配前沿强模型使用。

![Freehand 论文基准对比](assets/freehand-paper-benchmarks.png)

裸请求仅 ~200 tok（若达数千 tok，可能为中转站注入提示词防止反代风控）

![Freehand 极简模式实测 183 tok](assets/freehand-token-usage.png)

> 注：随着模型 RSI 的迭代，前沿模型能力逐渐溢出，harness 的约束只会限制模型的能力，而非带来正向收益。

## 模式选择与实测观察

在 [AI-All-Round-Bench](https://github.com/Wendystar0628/AI-All-Round-Bench) No.04《数字电路仿真器加速》（选此题是因为原榜多数客观题已被前沿模型打穿，它是当时少数仍留有约 30 分上限、纯 CPU 且 100% 程序客观判分的 60 分钟长程赛题）上，对 `GPT-6.3-Astra`（11 轮）与 `DeepSeek-V4.1-Flash-1214`（6 轮）做了多 Harness 对照，几点个人观察如下（完整图表、脱敏数据与提交源码见 [shuind/harness-eval](https://github.com/shuind/harness-eval)）：

- **`GPT-6.3-Astra` 很适应 Hybrid，但单题成绩增益有限**：在 `Codex 混合模式` 下，Astra 主动高频使用 `run_code`（53.9%，含 1,691 次嵌套 SDK 调用）与 `inspect`（9.2%），`bash` 仅占 34.8%；对比 `Codex CLI` 因缺少后台任务唤醒而将约 30% 步数耗在空轮询上且更早用光 5h 额度，Hybrid 明显提高了有效迭代吞吐（均值 261 步 vs Codex 有效 ~150 步）。不过拉到 99% 锁频同场看，三方 8 轮均值差距不大（`Hybrid 77.8` / `Codex CLI 74.9` / `Freehand 74.1`），远小于单次路线选择的方差（13–14 分）。
- **`DeepSeek-V4.1-Flash-1214` 明显偏向 `bash`**：即便在 Standard / Hybrid / Claude Code 中开放完整多工具，其 `bash` 调用占比仍达 **97.7%（417/427）**，专用写/改/搜工具为 0。对这类偏 `bash` 的模型，零系统提示词 + 单 `bash` 的 `Freehand` 更契合（两轮均写出 AVX2 JIT，同炉 H2H `39.5` / 二轮官测 `41.5`）。
- **日常开发（`work`）与极限刷分（`performance`）诉求不同**：单文件性能题天然偏 shell、受单次算法灵感影响大，不应直接等同于多文件工程体验。实际使用建议按模型习惯和任务场景切换：
  - **多工具能力强的模型（如 `GPT-6.3-Astra`）**：日常多文件 `work` 优先 `Codex 混合模式`（批量读、局部 patch、后台唤醒更顺手）；长会话省 5h 额度或偏单脚本探索时可切 `Freehand`。
  - **强 `bash` 偏好的模型（如 `DeepSeek-V4.1-Flash-1214`）**：单文件或命令行导向任务直接用 `Freehand` 更省 token、干扰更少。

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
