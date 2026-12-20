# Pipeline 渲染接口设计

2026-12-18 · 已实施。可查看[渲染接口](../packages/runtime/src/renderer.ts)、[离线 Pipeline 规则](offline-pipeline.md)和[可运行示例](../examples/run.mjs)。

## 模块职责

- 调用方打开、持有和释放文档。Pipeline 直接使用公版 `ag-psd` 的 `Psd` 和 `Layer`，删除自定义 `Snapshot`、快照转换和 Fork 依赖。
- 质检只支持公版 `ag-psd` 文档。应用仅做质检时，无需安装或初始化渲染器。质检入口及其类型声明都应能单独加载。
- Pipeline 定义 `createRenderer`、`Renderer` 和 `RenderRequest`。应用创建实例时直接实现方法。运行时只调用 `renderer.render(request)`，无需注册事件、声明宿主名称或设置全局默认实例。
- 应用选择渲染实现，持有 PhotoCraft 引擎、Photoshop UXP 会话或其他宿主。这些宿主的依赖、初始化参数和调用方式都留在实现内部。Pipeline 的公共渲染类型不引用任何宿主 SDK。

## 调用方如何使用

调用方通过 `createPipeline(yaml)` 创建 `pipeline`，并持有公版 `ag-psd` 读取的 `psd`。纯质检只调用 `await pipeline.validate(psd)`。导出时应用自行实现方法，或使用 [`@photoshop-pipeline/ag-psd`](../packages/ag-psd/README.md) 把自有 PSD 引擎适配为 `Renderer`。

```ts
import { createRenderer } from '@photoshop-pipeline/runtime'

const renderer = createRenderer({
  async render(request) {
    return renderFrame(request)
  },
})

const result = await pipeline.run(psd, { renderer })
```

上例的 `renderFrame` 由应用实现。接入自有 PSD 引擎时可使用适配层提供的 `psdRenderer`。

```ts
import { psdRenderer } from '@photoshop-pipeline/ag-psd'

const renderer = psdRenderer(psd, engine)
```

未来切换为 Photoshop 时，应用负责把 `session` 绑定到与质检输入一致的文档版本。

```ts
const renderer = createRenderer({
  async render(request) {
    return renderWithPhotoshop(session, request)
  },
})
```

`renderWithPhotoshop` 表示应用自己编写的实现，可以直接写在方法体内。Photoshop 示例只说明接入方式，尚未对接实机。

## Pipeline 规定的方法和类型

第一版只要求实现一个 `render` 方法。每次调用完成一个目标的隔离、准备和取像素。所有操作在同一次调用内结束，方便宿主在出错时清理临时文档或恢复状态。

```ts
import type { Rect } from '@photoshop-pipeline/core'
import type { Raster } from '@photoshop-pipeline/image'

export interface LayerRef {
  readonly indices: readonly number[]
  readonly id?: number
}

export type RenderAction =
  | { readonly show: LayerRef }
  | { readonly hide: LayerRef }
  | { readonly merge: true }
  | { readonly convertToSmartObject: true }

export interface RenderRequest {
  readonly inside: readonly LayerRef[]
  readonly layer: LayerRef
  readonly source: 'layer' | 'smartObjectCanvas'
  readonly area: Readonly<Rect>
  readonly prepare: readonly RenderAction[]
}

export interface Renderer {
  readonly render: (request: RenderRequest) => Raster | Promise<Raster>
}

export declare function createRenderer(implementation: Renderer): Renderer
```

- **定位。** `inside` 从外到内描述智能对象实例，空数组表示根文档。`layer` 与显隐动作均相对于当前文档。`indices` 是从文档根到目标逐级的同级序号，按图层面板从上到下，从零开始。原始 ID 在所属文档内有效且唯一时才提供 `id`。同名图层、不同文档中的同 ID 图层都能区分。请求只含当次引用，不复制文档、像素、YAML 或宿主句柄。
- **文档一致性。** 应用为当前文档创建实例，通过闭包持有源数据或会话。宿主实现负责核对文档版本与定位结果。运行期间保持原文档不变，编辑后重新创建文档绑定并规划。脚本和导出阶段结束时检查图层顺序、名称、显隐、边界等变化，发现变化时返回 `DOCUMENT_CHANGED` 和空产物列表。此检查不会逐字节比对源缓冲区，也无法判断外部会话状态。
- **画框。** `source: 'layer'` 只取目标自身或目标组，`area` 使用当前文档未缩放的像素坐标。`'smartObjectCanvas'` 取智能对象原始画布，原点为 (0,0)。`area` 有 `x`、`y`、`width`、`height`，已由 Pipeline 解析好标记、矩形或文档范围。
- **返回值。** 一次调用返回一幅与 `area` 等宽高的 RGBA8 图像，`data` 为 `Uint8ClampedArray`，按行排列，使用非预乘 Alpha。已有定位和尺寸的像素可复用 [placeRaster](../packages/runtime/src/rasters.ts) 裁切补透明。无内容时返回透明画框，空图策略由 Pipeline 执行。
- **失败。** 缺少必要能力时抛出 `UnsupportedRenderError`，禁止跳过准备动作。其他异常、错误尺寸或无效像素按 `failed` 处理。Pipeline 维持失败时返回空产物列表的行为。

`createRenderer` 提供方法的上下文类型推断，并在 JavaScript 调用时检查必需方法。运行时继续校验返回的图像。一个目标有多种规格时只调用一次。无导出目标或预检失败时不调用。连接、重试、临时文档与资源回收由应用和宿主实现管理。

## 质检与导出流程

`run` 自带质检。仅做结构质检可在读取时跳过像素。若同一份文档要交给 PSD 引擎渲染，从一开始就保留图层数据。需要进入智能对象时应保留嵌入文件数据。

1. **查找目标。** 每次运行以原始文档建立轻量索引，保留面板顺序、路径、组边界和缺失或重复 ID 的处理规则。`unique: false` 仍取首个匹配项。`inside` 进入嵌入文档后，使用该文档和其中的原始图层引用。
2. **预检。** `validate` 检查结构、选择器和区域。无法从结构判断的 `empty` 断言返回 `unsupported`。导出时先检查文件名和全部画框，再从计划提取渲染请求。
3. **渲染与编码。** 运行时调用 `renderer.render(request)`，检查图像尺寸和透明度，执行 `onEmpty`、公共编辑和多规格编码。宿主无需解析业务规则、文件名或输出格式。

## PSD 引擎适配

[`@photoshop-pipeline/ag-psd`](../packages/ag-psd/README.md) 不依赖任何宿主 SDK。包内定义 `PsdEngine`、`EngineRenderOptions` 和 `EngineRaster`，应用按需要实现 `engine.render(target, options)` 并传入 `psdRenderer(psd, engine)`。以下为适配层调用引擎渲染普通图层的一步。实现已从请求定位到所属文档 `psd`、原图层 `layer` 与有效边界。

```ts
import type { PsdEngine } from '@photoshop-pipeline/ag-psd'
import type { Raster } from '@photoshop-pipeline/image'

const engine: PsdEngine = {
  async render(target, options) {
    return renderWithHost(target, options)
  },
}
const pixels: Raster = await engine.render(layer, { document: psd, crop: 'bounds', format: 'raw' })
```

引擎的 `render(target, options?)` 接受 `Psd` 或 `Layer`。返回值含 `width`、`height` 和 `data`，没有文档坐标。实现需根据图层边界和请求画框定位像素，再交还 Pipeline。

| 引擎参数 | 适配层传给引擎的用法 |
| --- | --- |
| `document` | 传入目标所属的 `Psd`。进入嵌入文档后切换到内层文档。 |
| `crop` | 固定 `'bounds'`，按对象有效边界取像素；整份文档取完整画布。 |
| `format` | 固定 `'raw'`，返回直通 Alpha 的 RGBA8 数据，类型为 `Uint8ClampedArray`。 |

宿主引擎抛出的错误可带字符串 `code`：`EMPTY_RENDER` 视为空图；`INVALID_LAYER_BOUNDS`、`RENDER_LIMIT`、`RENDER_EXTENT_UNCERTAIN`、`UNSUPPORTED_GEOMETRY`、`CLI_NOT_FOUND`、`WASM_INIT_FAILED`、`FONT_REGISTRATION_FAILED`、`CANVAS_UNAVAILABLE` 映射为 `unsupported`；其余错误按 `failed` 处理。

宿主引擎（如 PhotoCraft、Photoshop UXP）的初始化、文字基线等行为由应用自己管理。质检不会创建引擎。

## 导出行为

| 场景 | 接入要求 |
| --- | --- |
| 标记、矩形、文档画框 | `with` 决定完整输出画框。对边界已知的普通图层，用 `crop: 'bounds'` 渲染，再调用 [placeRaster](../packages/runtime/src/rasters.ts) 传入像素、原边界与画框，保留偏移并补透明。矩形 `crop` 会丢失定位信息。 |
| 图层组 | 某些组的原始边界为零，直接使用 `'bounds'` 会报 `INVALID_LAYER_BOUNDS`。样例按子层边界并集补齐临时组边界，包含隐藏子层。外扩效果另行验证。 |
| `prepare.show` 和 `prepare.hide` | 先在所属文档解析所有操作，再按目标选取并依序应用。隐藏目标、它的子层或包含它的祖先组都会影响输出；目标或祖先最终隐藏时直接按空图处理。需要改显隐时只复制受影响的分支和所属容器，保持原文档不变。合并与转智能对象仍返回 `unsupported`。 |
| 空图 | 画框有效且确实无交集时，引擎返回带 `code: 'EMPTY_RENDER'` 的错误即视为空图，再交给 `onEmpty` 处理，按配置跳过、报错或导出透明画框。无效边界和其他渲染错误要单独报告。 |
| 智能对象 | `PlacedLayer` 渲染的是置入后的外观。`smartObjectCanvas` 需读取获准的内嵌 PSD 或 PSB，直接渲染内层 `Psd` 的完整画布。`inside` 在内层定位目标。保留嵌入深度、内存限制及文件筛选。 |
| MJS 业务脚本 | [示例脚本](../examples/ui/rules.mjs)接收只读 `psd` 元数据、`documentName` 和 `variables`。脚本不接收 Canvas 或像素缓冲区。 |

## 兼容性和验收

[runtime](../packages/runtime/src/index.ts) 仅传递渲染请求，宿主引擎接口不接受 `frame` 或 `visibility`，[PSD 引擎适配](../packages/ag-psd/src/index.ts)负责定位和显隐；应用按上文 `psdRenderer(psd, engine)` 注入自有引擎并自行初始化 reader，质检不创建引擎。这一分工的长期关系见 [.ai 架构说明](../.ai/architectures/ag-psd/overview.md)。

当前验收覆盖 Node、Chromium 页面与模块 Worker 三个环境：[适配测试](../packages/ag-psd/test/render.test.mjs)和 [Node 接入回归](../packages/ag-psd/test/canvas-init.test.mjs)（无图层 flat 样例所需的 [Node 初始化方式](../packages/ag-psd/README.md#nodejs)在此可运行，例如 `node --test packages/ag-psd/test/canvas-init.test.mjs`）用可控内存引擎检查定位、显隐、错误映射与 reader 初始化；[浏览器测试](../packages/ag-psd/test/browser.mjs) 由 [test-browser.mjs](../scripts/test-browser.mjs) 检查读取、`validate` 和 `unsupported` 状态；[矢量画框共享场景](../packages/ag-psd/test/vector-frame-cross-platform.mjs) 与 [Node 回归](../packages/ag-psd/test/vector-frame.test.mjs) 逐字节比较三幅画框的完整 RGBA 并做跨 Host 摘要对照。全量命令为 `pnpm test` 与 `pnpm test:browser`；[runtime 测试](../packages/runtime/test/runtime.test.mjs)另检查宿主切换、预检、脚本隔离与失败时清空产物。

真实宿主引擎的像素一致性、外扩效果、复杂智能对象变换、带颜色配置的半透明图片，以及 Photoshop 实机的文档版本不一致、图层定位与异常后恢复，都需应用按[接入说明](../packages/ag-psd/README.md)注入引擎后另行对照验收；上述三环境用例使用确定性内存引擎，不代表这些结果。
