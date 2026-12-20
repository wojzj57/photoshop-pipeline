# photoshop-pipeline 项目文档

最后更新 2026-12-18

本目录保存有仓库资料支持的长期项目知识。

## 导航

- [领域语言](CONTEXT.md)
- [决策索引](decisions/README.md)
- [core 架构](architectures/core/overview.md)
- [image 架构](architectures/image/overview.md)
- [runtime 架构](architectures/runtime/overview.md)
- [PhotoCraft 渲染实现](architectures/ag-psd/overview.md)
- `knowledge/` 用于记录源码无法直接说明的运行约束，当前没有这类文档。

## 模块

模块清单来自工作区各包，目录名在架构、决策与知识文档中保持一致。

| 模块 | 包 |
| --- | --- |
| `core` | [`@photoshop-pipeline/core`](../packages/core/package.json) |
| `image` | [`@photoshop-pipeline/image`](../packages/image/package.json) |
| `runtime` | [`@photoshop-pipeline/runtime`](../packages/runtime/package.json) |
| `ag-psd` | [`@photoshop-pipeline/ag-psd`](../packages/ag-psd/package.json) |

## 证据来源

- [工作区配置](../pnpm-workspace.yaml) 确认包目录。
- 各包的 `package.json`、`src/` 与 `test/` 提供模块边界和行为证据。
