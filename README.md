# @shuind/dsh-codex-harness

- **省 token**：工具按需延迟加载 + 混合模式批量读写。
- **预设随便改**：内置 Codex 混合模式与 Freehand 极简模式（零系统提示词 + 极简单壳 `pwsh`/`bash`），任意预设都能逐个启用 / 延迟 / 替换 / 隐藏工具，也能查看全部系统提示词与运行时上下文并逐段编辑或静音。
- **品尝脱离网页牢笼的 Pro**：官 key 接支持 Pro 的 GPT-5.6–6.2 模型开 `Pro`；搭配 [Codex Connect](https://github.com/shuind/dsh-codex-connect) 让子代理和搜索走订阅（省 API）
- 订阅搜索、生图和子代理（`codex_subagent`）能分享给所有模型(deepseek等)用。
- **快捷控制**：输入框调上下文大小、开 Fast，`/compact` 选远程压缩或模型摘要。

适配 DeepSeek Harness `0.2.2-rc.1`–`0.2.2-rc.5`。

## Codex 混合模式

用 `inspect` 一次阅读多个文件区间、检索代码并展开上下文；复杂筛选交给 `run_code`。局部修改直接用 `apply_patch`，新建或整份重写用 SDK 的 `tools.write`，默认不启用 `edit`。命令走 DSH 原生 `pwsh` / `bash`，后台任务完成后自动唤醒。见[调用示例](docs/preset-library.md#codex-混合模式)。

## Freehand 极简模式

源自微软亚洲研究院等机构论文 [*Freehand: The Bitter Lesson Comes to Agent Harnesses*](https://arxiv.org/abs/2612.02442)（[microsoft/FreeHand](https://github.com/microsoft/FreeHand)）：去掉预设系统提示词与冗余工具，只给前沿模型一个极简 Shell（Windows `pwsh` / Linux & macOS `bash`），由模型自主决策。

本插件内置 `Freehand 极简模式` 预设（保留 DSH 原生沙箱与审批），使用 `gpt-6.2-sol`（`xhigh`）实测，**对比 Codex CLI 无损**，推荐搭配前沿强模型使用。

![Freehand 论文基准对比](assets/freehand-paper-benchmarks.png)

裸请求仅 ~200 tok（若达数千 tok，可能为中转站注入提示词防止反代风控）

![Freehand 极简模式实测 183 tok](assets/freehand-token-usage.png)

> 注：随着模型 RSI 的迭代，前沿模型能力逐渐溢出，harness 的约束只会限制模型的能力，而非带来正向收益。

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
- 更新日志：[CHANGELOG.md](CHANGELOG.md)
- 构建与发包：[RELEASE.md](RELEASE.md)

## License

MIT
