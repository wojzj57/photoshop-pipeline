# 用自有 PSD 引擎渲染

[`@photoshop-pipeline/ag-psd`](src/index.ts) 提供 `psdRenderer(psd, engine)`，把应用提供的 PSD 引擎适配为 Pipeline 规定的 `Renderer`。引擎可以是 PhotoCraft、Photoshop UXP 或任何能按请求渲染 PSD 图层的实现。本包不依赖具体引擎，质检和规划直接读取公版 `ag-psd` 的 `Psd`，仅做质检时无需创建引擎。

## 引擎接口

适配层只调用引擎的 `render(target, options)`：

```ts
import type { PsdEngine } from '@photoshop-pipeline/ag-psd'

const engine: PsdEngine = {
  async render(target, { document, crop, format }) {
    // 渲染 document 中的 target 图层或文档画布，返回原始 RGBA 像素
    return renderWithYourEngine(target, document)
  },
}
```

- `target` 为 `Psd`（整份文档 / 智能对象画布）或 `Layer`（隔离后的单层或组）。
- `options` 为 `{ document, crop: 'bounds', format: 'raw' }`。调用 `run(psd, { color: { mode: 'strict' } })` 时另含 `color: { target: 'srgb' }`；仅在准备后目标有文字候选时另含可选 `text: { window, area, candidates }`。两者可随同一次 `render` 并存。`crop: 'bounds'` 表示按对象边界输出；`format: 'raw'` 表示返回 `{ width, height, data: Uint8ClampedArray }` 的非预乘 RGBA8。
- 开启颜色策略时，引擎须在这批像素上随同一次调用返回 `colorEvidence`（`converted` / `already-srgb` / `untagged` / `unknown` / `failed`），或抛带 `code: 'COLOR_CONVERSION_FAILED'` 的结构化错误；适配层在裁切和空图处理前消费颜色与文字两类证据。`failed` 回执与文字阻断可在同一次调用共存：保留每条可定位的 `TEXT_*` 诊断，再记一次 `COLOR_CONVERSION_FAILED` 与一条 `failed / blocked` 颜色记录，最终 `failed`、不编码该目标、不执行后续目标。不启用颜色时沿用旧引擎调用方式。
- 有文字候选时，引擎须在同一次调用返回 `text` 证据数组（或抛 `{ code: 'TEXT_BLOCKED', text }`），每个候选键恰好一条 `cached`、`skipped`、`redrawn` 或 `unknown` 结论。`window`/`area` 是返回像素所在文档的矩形和取景矩形；`candidates` 提供 `key`、原层 `source`、准备后 `input` 与隐式内嵌路径 `via`。证据缺失、缺键、非法字段、缓存来源不明、选字不完整或字体缺失/替换按 [文字契约](../notes/ag-psd/text-fonts.md) 变为 `TEXT_*` 诊断，不会补做第二次渲染。仅返回 RGBA 的旧引擎在无文字目标仍可用，有候选时变为 `unsupported`。真实缓存与逐字形选字证据由引擎负责。
- 引擎可以抛带字符串 `code` 的错误：`EMPTY_RENDER` 视为空图（有候选时同样需要完整 `text` 证据）；`INVALID_LAYER_BOUNDS`、`RENDER_LIMIT`、`RENDER_EXTENT_UNCERTAIN`、`UNSUPPORTED_GEOMETRY`、`CLI_NOT_FOUND`、`WASM_INIT_FAILED`、`FONT_REGISTRATION_FAILED`、`CANVAS_UNAVAILABLE` 映射为 `unsupported`；其余异常按 `failed` 处理。

## Node.js

在仓库根目录运行 `pnpm install --frozen-lockfile` 和 `pnpm build`。仅质检时可以跳过像素读取。

```js
import { readPsd } from 'ag-psd'
import { createPipeline } from '@photoshop-pipeline/runtime'

export async function validate(bytes, yaml) {
  const psd = readPsd(bytes, {
    skipLayerImageData: true,
    skipCompositeImageData: true,
    skipThumbnail: true,
  })
  return createPipeline(yaml).validate(psd)
}
```

导出时提供自有引擎。渲染输入保留图层原始通道，进入智能对象时保留内嵌文件数据。应用还须初始化公版 `ag-psd` 的 reader 工厂；否则 flat 内嵌文档的 `smartObjectCanvas` 在调用引擎前返回 `unsupported / Embedded PSD composite unavailable: Canvas not initialized`。

```js
import { readPsd, initializeCanvas } from 'ag-psd'
import { createPipeline } from '@photoshop-pipeline/runtime'
import { psdRenderer } from '@photoshop-pipeline/ag-psd'

// 由应用持有，在任何 readPsd 前执行一次。第一参数为必需参数；
// raw-only 路径拒绝 Canvas surface，只提供 ImageData 分配器给 useImageData 二次读取。
initializeCanvas(
  () => { throw new Error('Canvas surface not provided') },
  (width, height) => ({
    width,
    height,
    data: new Uint8ClampedArray(width * height * 4),
  }),
)

export async function exportPsd(bytes, yaml, engine) {
  const psd = readPsd(bytes, {
    useRawData: true,
    skipCompositeImageData: true,
    skipThumbnail: true,
  })
  return createPipeline(yaml).run(psd, { renderer: psdRenderer(psd, engine) })
}
```

`initializeCanvas` 来自 `ag-psd`，由应用启动代码调用，不是本包依赖。第一条参数按应用读取方式选择：raw + `useImageData` 二次读取只需第二个 `createImageData` 分配器（8 位 4 通道像素），第一个参数传明确抛错的 surface factory；需要 `canvas` 字段时才改用应用自行安装的 `createCanvas`（`import 'ag-psd/initialize-canvas.js'` 也会 `require('canvas')`）。消费者是否安装适配包不由本仓库假定，把 `canvas` 加回项目依赖或让适配层代调 `initializeCanvas` 都会恢复已移除的硬依赖。`engine` 同样由应用创建并持有，适配层只把 `RenderRequest` 转成引擎调用、定位画框和处理显隐。

[接入回归](test/canvas-init.test.mjs) 在独立 Node 进程以无依赖合规引擎跑 [fixture.mjs](test/fixture.mjs) 的无图层 flat 样例：未初始化时 `unsupported` 且引擎未被调用，初始化后核对 `smartObjectCanvas` 输出像素。

## 浏览器与 Worker

通过 HTTP 托管 `dist/browser/`，保留 `pipeline.mjs`、`ag-psd.mjs` 和同级 `wasm/`。由应用调用 `initializeCanvas`：Node 见上文，Worker 用 `OffscreenCanvas`。本包只转发该入口，不选择 Canvas 实现。

```js
import { createPipeline } from './pipeline.mjs'
import { readPsd, initializeCanvas, psdRenderer } from './ag-psd.mjs'

export async function exportPsd(bytes, yaml, engine) {
  initializeCanvas((width, height) => new OffscreenCanvas(width, height))
  const psd = readPsd(bytes, {
    useRawData: true,
    skipCompositeImageData: true,
    skipThumbnail: true,
  })
  return createPipeline(yaml).run(psd, { renderer: psdRenderer(psd, engine) })
}
```

页面也可以使用同一组模块，具体 Canvas 初始化由应用负责。适配入口和公版读取器共享同一份 `ag-psd` 实例。

## 行为与限制

- `with` 指定完整画框。适配层渲染目标后按原坐标裁切并补透明，保留标记画框内的偏移。`onEmpty` 由 Pipeline 处理。
- `prepare.show` 和 `prepare.hide` 只作用于当次输出的临时图层树。隐藏目标本身或包含目标的组时输出为空，原始文档保持不变。合并与转智能对象目前返回 `unsupported`。
- 渲染器绑定创建时的文档。文档修改后继续使用旧实例会失败，需要重新创建绑定。
- `inside` 可以进入获准的内嵌 PSD/PSB。`smartObjectCanvas` 使用内嵌文档的原始画布。内嵌 PNG/JPEG 可用于原始画布输出，无法进入内部图层。实现不主动读取外链路径。
- 内嵌文件最多递归 8 层，单个上限 64 MiB，累计 256 MiB，展开图层最多 10 万。这些限制不包含调用方读取最外层 PSD 的开销。
- 每个画框单边最多 32768 像素，总计最多一亿像素。具体引擎可能有更低的上限。图层效果、智能对象变换与 Photoshop 的像素一致性需接入真实引擎后逐类对照。

## 验证

运行 `pnpm check` 进行规则、图片处理、适配层和浏览器检查。`vector-frame.test.mjs` 与 `scripts/vector-frame-browser.mjs` 用可控引擎在 Node、Chromium 页面和模块 Worker 对照 `with.vectorRect` 的请求、画框与 PNG 像素；真实引擎的像素一致性由应用的验收用例覆盖。

[测试样本](test/fixture.mjs)覆盖组、显隐、隐藏标记、单层、半透明颜色、负坐标、内嵌 PSB 与仅含合成图的内嵌 PSD。[受控文字契约](test/text-contract.test.mjs)、[共享场景](test/text-scenario.mjs)和[三端判据](../../scripts/text-acceptance.mjs)覆盖候选范围、报告校验、诊断分流、窗口覆盖、逐实例嵌入准入、失败不交付及 Node/页面/模块 Worker 一致性；它们只验证离线契约，不代表真实字体选择。
