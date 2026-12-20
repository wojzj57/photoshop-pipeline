# #5 ICC 颜色转换证据 · SDK 侧实现说明

2026-12-18 · 基于冻结共同基线 `BASE-134.ready.json`（HEAD `364b128`）。本文件记录本工作树的实现与离线验收范围，原始 RFC `notes/ag-psd/icc-evidence.md` 保持不变。

## 交付边界

- 完成 RFC 在 SDK 侧的全部设计：颜色策略、逐目标 `ColorRecord`、异常分流与隔离、源提示、空图/内嵌、多规格/切分、原子失败、适配器及请求/返回可选字段；完成验收矩阵 A 的受控引擎证明。
- 颜色侧只管 `color`、`colorEvidence`、`ColorRecord`、`COLOR_CONVERSION_FAILED`。#6 的 `RenderDiagnosticError(status, diagnostics)` 与 `text` 由 #6 负责人并行实现；适配器保留 `text` 扩展字段，不实现、不测试联合失败 3 条路径。
- 严格沿用 #4 的 `PngEncodeOptions.resolution` 第四参数与 `png-chunks` 单次处理，保留 #3 计数测试。
- 颜色逻辑集中在 `packages/runtime/src/color-evidence.ts`，对外提供 `failedEvidenceFrom`（可提取 failed 证据）与 `appendFailedRecord`（追加唯一失败记录）供最终集成复用。PNG 颜色块仍只由 `packages/image/src/png-chunks.ts` 的单次入口处理。
- B 真实原生/WASM 色值与双端验收留待外部：需要真实 ICC 样本、独立色彩管理工具冻结参考表以及带可信回执的原生/WASM 引擎。这里的受控引擎只证明契约与交付策略，不证明任何真实颜色转换。

## 契约落点

| 文件 | 作用 |
| --- | --- |
| `packages/runtime/src/color-evidence.ts` | 类型、策略校验、证据归一化、判定表、源提示、失败证据提取与唯一失败记录 |
| `packages/runtime/src/renderer.ts` | `RenderRequest.color?`、`RenderedRaster.colorEvidence?` |
| `packages/core/src/plan.ts` | `PlannedTarget.colorSource?`、`planPipeline(..., { colorSource: true })` |
| `packages/runtime/src/index.ts` | `RunOptions.color?`、`Result.colors?`、`Artifact.targetIndex?`、逐目标判定/诊断/失败清空、显式 `exportTarget` 决定传递 |
| `packages/image/src/resolution.ts` | `PngEncodeOptions.color?: 'srgb' \| 'unmarked'` |
| `packages/image/src/png-chunks.ts` | 单次扫描后清除 `sRGB/iCCP/gAMA/cHRM/cICP/mDCV/cLLI`，写 1 字节意图 0 的 `sRGB`，或与 pHYs 同次重写 |
| `packages/image/src/codecs.ts` | 第四参同时携带 resolution 与 color，非 PNG 仍拒绝 |
| `packages/ag-psd/src/index.ts` | `EngineRenderOptions.color?`、`EngineRaster.colorEvidence?/text?`、同次调用内复制像素与回执、透传结构化失败码 |

`untagged` 仅在 `source-bytes` / `host-document` 且策略显式 `assume-srgb` 时获得 sRGB 声明；`unknown` 在 strict 下拒绝、report 下输出未声明 PNG；已知 ICC 却报 `untagged`、非法结构、错误目标空间一律 `COLOR_INVALID_EVIDENCE`。非法源配置不渲染，直接 `failed`。所有提前返回都带已取得的颜色记录与诊断；失败时 `artifacts: []`。

## 验收矩阵 A 的离线覆盖

- `packages/image/test/color-chunks.test.mjs`：冲突块清除、意图字节、CRC/顺序、pHYs 保留、IDAT 与解码 RGBA 不变、截断/坏 CRC/重复块拒绝、第四参交叉。
- `packages/runtime/test/color-policy.test.mjs`：策略、证据归一化、判定表、源提示。
- `packages/runtime/test/color-pipeline.test.mjs`：旧调用兼容、纯质检/预检、非法策略、5 种状态、无 ICC 两种选择、空图三策略、多规格/切分、源无效与矛盾、第二目标颜色失败/版本变化/普通异常。
- `packages/ag-psd/test/color-adapter.test.mjs`：请求透传、直返/裁切补边保留回执、共享 WASM 工作区反例、空图不伪造、结构化失败回执、版本码、完整流水线。
- `scripts/color-acceptance.mjs` + `scripts/test-color-browser.mjs`：同一批独立固定样例在真实 Node、Chromium 页面和模块 Worker 上逐项一致；`pnpm check` 已包含该流程。

## 合并关注点

- `color-evidence.ts` 与 `color-acceptance.mjs`、`color-samples.mjs` 可独立提取；`png-chunks.ts` 的改动是 #4 单次入口的增量。
- 联合失败 3 条路径需在最终集成使用 `failedEvidenceFrom`、`appendFailedRecord` 与 #6 的 `RenderDiagnosticError` 实现并测试；本区只保证适配器不丢失另一方的扩展字段。
- 真实宿主、真实 ICC 色值、独立参考工具与外链样本均未执行，不作为 B 的验收结论。
