# RFC · 将原稿物理分辨率保留到 PNG

供 [#4](https://github.com/wojzj57/photoshop-pipeline/issues/4) 的 SDK 开发与验收使用。本文是设计提案，现状依据见第 2 节，验收项均待实施。

## 1. 导出行为

建议给每项输出增加可选布尔值 `preservePngResolution`，默认关闭。开启后，`core` 在规划时读取提供像素的文档，`runtime` 把两轴密度交给 `image`。编码器把密度写进 PNG 的 `pHYs` 块，保持本次编辑所得的像素宽高和 RGBA。

```yaml
id: artwork
outputs:
  - id: cover
    name: Cover
    preservePngResolution: true
    variants:
      - file: cover.png
      - file: preview.png
        edit: [{ resize: { scale: 0.5 } }]
      - file: preview.webp
```

若原稿为 300 PPI，两份 PNG 都写入每米 11811 像素。预览图的像素宽高减半时，按此密度计算的物理宽高也减半。WebP 不受影响。单文件用同级 `file` 代替 `variants` 即可。

本项只处理新编码的 PNG。颜色转换、证据和色彩声明归 [#5](https://github.com/wojzj57/photoshop-pipeline/issues/5)。不增加固定打印尺寸、替代密度、原文件元数据透传、JPEG 或 WebP 元数据、业务命名和交付规则。

## 2. 现状与来源证据

以下相对路径以 2026-12-18 核对的本地提交 `364b128754a8` 为准。流程参见[离线规则](../offline-pipeline.md)和[渲染接口](../psd-renderer.md)。

| 位置 | 可复核的行为 | 对设计的约束 |
| --- | --- | --- |
| [core 规则](../../packages/core/src/schema.ts)、[索引](../../packages/core/src/document.ts)、[规划](../../packages/core/src/plan.ts) | 严格校验输出及规格。文件模板已有固定扩展名。`enter` 进入内层文档，`resolveArea` 能区分 `contents.psd` 与仅有尺寸的嵌入图像 | 生成 `PlannedTarget` 时可直接选取来源，无需再次解析 |
| [渲染请求](../../packages/runtime/src/renderer.ts)、[文件计划](../../packages/runtime/src/outputs.ts)、[运行时](../../packages/runtime/src/index.ts) | 请求按字段复制，渲染返回 RGBA8。每个目标渲染一次，`exportTarget` 顺序执行公共编辑、规格编辑和逐文件编码 | 来源留在计划中，不随像素复制 |
| [image 编解码器](../../packages/image/src/codecs.ts)、[公开入口](../../packages/image/src/index.ts) | `encodeImage(input, format, quality = 90)` 的 PNG 分支直接返回 jSquash 编码结果。`Raster` 无文档信息 | 沿用像素编解码器，增量处理块 |
| [当前适配器](../../packages/ag-psd/src/index.ts)、[依赖](../../packages/ag-psd/package.json)、[构建](../../scripts/build.mjs) | `photoCraftRenderer` 依赖 `ag-psd-renderer`，引擎取 `raw`，浏览器适配器与主入口共享模块 | 不要求宿主回传 PNG 或分辨率 |

同日只读对照主工作区 `D:/Port/photoshop-pipeline` 的 `packages/ag-psd/src/index.ts`、包级和根级 `package.json`、`scripts/build.mjs`。并行迁移使用 `psdRenderer(psd, engine: PsdEngine)`，由应用注入返回原始像素的引擎，移除绑定的引擎依赖并缩减浏览器共享读取器导出。该变化尚未体现在上述基线。本提案兼容两条路径，不改宿主类型、依赖和构建入口。

### 2.1 PSD 的显示单位

[Adobe 文件规范](https://www.adobe.com/devnet-apps/photoshop/fileformatashtml/)将资源 1005 定义为 `ResolutionInfo`。[Photoshop SDK 第 149 页](https://ptacts.uspto.gov/ptacts/public-informations/petitions/1523296/download-documents?artifactId=FbXKj_3k5c6DXoE0sbuxhsfh1qymlAtKeaSFoC2mNC3y-G9nCsBsiwo#page=149)规定水平和垂直数值恒以每英寸像素数（PPI）存储。每轴的单位标志只控制显示。宽高单位另管物理长度的显示。

[锁定版本](../../packages/core/package.json) `ag-psd@34.2.6` 的[资源读取器](https://github.com/Agamnentzar/ag-psd/blob/78f9bf6379f85463d0ff0ef8533ae86ba077b205/src/imageResources.ts#L400-L429)原样读出两轴 [16.16 定点数](https://github.com/Agamnentzar/ag-psd/blob/78f9bf6379f85463d0ff0ef8533ae86ba077b205/src/psdReader.ts#L132-L135)，独立映射显示标志，未知标志可被读成 `PPI`。因此 PSD 中数值 300 即使标为 `PPCM` 也按 300 PPI 传出。真正以每厘米像素数（PPCM）计量的独立输入见第 4 节。

只读参考 `pubgm-atlas-pipeline/anemone` 的 `psd/src/delivery/png.ts` 和 `tests/psd/png.test.mjs`。可借鉴独立拆块、CRC 和 IDAT 对照。其业务实现按显示标志换算、接受到 `0xffffffff`，并在颜色转换前提下重写颜色块。通用 SDK 分别遵循上述 PSD 语义、第 4 节 PNG 上限和第 5 节颜色边界。

## 3. 规划与规格

> **选择按输出保留密度。** 一个开关覆盖该目标的所有 PNG 和切片。按规格再加开关可以减少重复配置，但要引入继承与覆盖规则。需要两种策略时先拆成两个输出，代价是可能多渲染一次。关闭开关即可沿用原行为。

仅 `outputs[]` 接受该字段。省略或 `false` 时不读取分辨率，不产生相关诊断。非布尔值、写在 `variants[]` 或根级均按现有严格模式在解析时抛错。旧版解析器不识别新字段，升级 SDK 后再启用。只有 `true` 且 `file` 或任一规格以 `.png` 结尾时才需要来源，扩展名忽略大小写。

在 `planPipeline` 中，沿用现有选择、嵌入限制、结构空图跳过和 `resolveArea` 画框解析。仅在取得目标和画框后按下表选择 `Psd`，读取 `imageResources?.resolutionInfo`。不取标记图层、置入变换、宿主临时文档或父文档的替代值。

| 渲染来源 | 读取位置 |
| --- | --- |
| `layer`，含组、`each` 子项和智能对象置入后的外观 | `scope.document.psd`。无 `inside` 时是根文档，有多级 `inside` 时是最后进入的文档 |
| `smartObjectCanvas`，目标内嵌 PSD 或 PSB | 从上述作用域再进入目标的 `layer.contents.psd`，包含仅有合成画布的文档 |
| `smartObjectCanvas`，内嵌 PNG 或 JPEG | 索引只提供字节和尺寸，按无来源处理，不另读图像元数据 |
| `inside` 选中智能对象但内部文档不可用，或无法取得要求的原始画布 | 保留 `UNSUPPORTED`，不追加分辨率诊断 |

`inside` 可选选择器未命中时仍跳过。必选缺失、重名、类型不符沿用各自的选择错误。选择成功却命中非智能对象时仍报 `INVALID_INSIDE`。这些路径均未形成目标，无需查分辨率。

取 `horizontalResolution` 为 X、`verticalResolution` 为 Y，单位均置为 `PPI`。`horizontalResolutionUnit`、`verticalResolutionUnit`、`widthUnit`、`heightUnit` 不参与数值校验或换算。仅把有效的两轴值复制到 `PlannedTarget.sourceResolution?: PixelResolution`（见第 4 节）。计划不持有资源对象。沿用运行期间文档不变的约定，`watchDocument` 未监视分辨率，异步阶段不再回读，下一次规划读取新值。

| 条件 | 规划及运行结果 |
| --- | --- |
| 缺少文档来源或资源为 `undefined`，包括调用方读取时过滤了资源 | 每目标一次 `warning / PNG_RESOLUTION_MISSING`，不传密度，继续导出。不给任一轴补 72 或 96 |
| 资源存在但为 `null`、少一轴、任一值无效或无法表示 | 每目标一次 `error / PNG_RESOLUTION_INVALID`，指出原因及受影响的轴。保留目标和画框，省略 `sourceResolution`。单独此错时 `validate` 和 `run` 均为 `rejected`，零渲染、空产物 |

保留目标使 `runtime` 仍能对所有画框执行 [validRenderArea](../../packages/runtime/src/rasters.ts)。按现有规则汇总诊断，含 `UNSUPPORTED` 时优先返回 `unsupported`。直接使用 `planPipeline` 的调用方也必须先检查错误，不能把缺少 `sourceResolution` 当作继续导出的许可。

诊断包含 `outputId`、`layerId`，以 `inside` 各级和目标的 `LayerRef.indices` 标明位置，区分不同文档的同 ID 图层。规划后才判定为透明的目标保留规划诊断，导出仍遵循 `onEmpty`。仅做质检时无需编码、加载 WASM 或提供渲染器。

> **选择在规划时固定来源。** 渲染器最接近取像素过程，但让每个宿主自行识别嵌入路径会重复索引逻辑，也会遗漏只返回 `Raster` 的实现。计划多保存一对数值即可兼容自定义渲染器。若来源不可用，按上表处理。

`exportTarget` 仅对实际 PNG 文件传入该目标的密度。缩放（含非等比）、裁切、补边、切片和翻转都保持密度。按缩放比例调整密度可维持打印尺寸，但会偏离原稿数值。旋转改变轴方向，按展开预设后的 `job.common` 与当前分支 `edits` 合计，每逢 90° 或 270° 交换 X、Y，180° 不变。各分支从原始值独立计算，同分支所有切片复用结果，不修改目标或兄弟分支。

## 4. 共享编码入口与换算

保留前三个参数及原有质量校验。与 #5 并行草案 `notes/ag-psd/icc-evidence.md` 对齐，共用一个可选的 PNG 第四参。以下是拟议的公开类型与签名，`Raster`、`ImageFormat` 沿用现有定义。

```ts
type Density = { readonly value: number; readonly unit: 'PPI' | 'PPCM' }
type PixelResolution = { readonly x: Density; readonly y: Density }
interface PngEncodeOptions {
  readonly resolution?: PixelResolution
  // color 字段由 #5 接入时添加
  readonly color?: 'srgb' | 'unmarked'
}
declare function encodeImage(
  input: Raster, format: ImageFormat, quality?: number, png?: PngEncodeOptions
): Promise<Uint8Array>
```

独立调用可传 `encodeImage(raster, 'png', undefined, { resolution })`。密度对应最终输出轴，编码器不感知编辑历史或 PSD。旧的数字质量参数、`image(...).png()` 和 `decodeImage` 保持原样。未传 PNG 选项或选项为空时保留原编码路径。独立调用对非 PNG 显式传入第四参对象时拒绝并报告 `TypeError`。

在 `image` 内提供一个无 WASM 依赖的纯函数 `pixelsPerMetre(resolution: PixelResolution)`，返回整数对 `{ x, y }`。经现有 `@photoshop-pipeline/image/schema` 子入口供规划预检使用，类型同时从包主入口导出。编码器对直接输入复用同一函数，在异步编码前完成校验和取值。

| 每轴输入 | 理想值（像素/米） | 回读 | 单次量化的最大绝对误差 |
| --- | --- | --- | --- |
| PPI | `value × 5000 / 127`，即除以 0.0254 | `ppm × 0.0254` | 0.0127 PPI |
| PPCM | `value × 100` | `ppm / 100` | 0.005 PPCM |

两轴独立，允许混合单位。输入必须是有限正数，单位严格匹配。用 JavaScript `number` 按表中运算顺序计算一次，最后 `Math.round`，正半数向上。相对舍入前结果每轴误差至多 0.5 像素/米。表中界限不含 PSD 已有的定点量化，浮点回读断言可另加 `10⁻⁶` 像素/米的计算容差。写入的整数必须精确匹配。

[PNG 四字节整数](https://www.w3.org/TR/png-3/#3PNGfourByteUnSignedInteger)上限为 `2³¹ − 1`。本策略要求舍入结果为 `1..2147483647` 的安全整数。禁止截断、钳制、取平均或复制另一轴。显式提供的分辨率缺项、为 `null`、单位未知、值非法或舍入越界时，独立编码以 `RangeError` 拒绝。规划时映射到第 3 节的无效诊断。

## 5. PNG 块与颜色边界

> **选择在 jSquash 编码后统一写块。** 继续复用现有 WASM 和压缩结果。更换编码器可能省去一次输出复制，但会扩大跨端像素回归范围。保留无选项的快速路径，有请求时只扫描一次并组装一次，不开放任意 PNG 改写接口。

1. 只处理本次编码得到的字节视图，尊重 `byteOffset` 和 `byteLength`。用 `Uint8Array` 和 `DataView`，不依赖 Node、Canvas 或宿主。检查签名、块长度上限和边界、各块 CRC、首个且唯一的 13 字节 IHDR、至少一个且连续的 IDAT、末尾唯一的空 IEND。结构错误中止，不修复损坏的输入。
2. 有密度时写一个 [pHYs](https://www.w3.org/TR/png-3/#11pHYs)。数据长 9 字节，依次为大端 X、Y 各 4 字节和单位字节 `1`（米）。长度字段不计块头和 CRC。[CRC-32](https://www.w3.org/TR/png-3/#5CRC-algorithm)覆盖类型和数据，大端保存。已有单个合法 pHYs 时替换，重复、长度错误、非法单位、越界或位于 IDAT 后则拒绝。旧块的单位 `0` 只表示比例，不能用作物理来源。
3. 遵守 [PNG 块顺序](https://www.w3.org/TR/png-3/#5ChunkOrdering)。规范要求 pHYs 在首个 IDAT 之前。本入口把新增块统一放在 IHDR 后、PLTE 和 IDAT 前，同时新增时先颜色后 pHYs。未请求密度时保留已有合法 pHYs。基线编码须验证不自带 pHYs，关闭或缺失时新产物应无此块。仅新增 pHYs 净增 21 字节，替换等长块不增大文件。
4. `runtime` 为每个 PNG 合并一次选项。`resolution` 只拥有 pHYs，#5 的 `color` 只接收该任务允许写入的声明。没有颜色请求时，原有 `iCCP`、`sRGB`、`gAMA`、`cHRM` 以及其他块按原序逐字节保留。不得由分辨率、RGBA 或缺少 ICC 推断 sRGB。#5 自行决定颜色冲突和拒绝交付，失败不能降级成只写密度。两项均不得改动 IHDR、IDAT 或重新压缩像素。

编码或写块失败时，独立调用拒绝 Promise。流水线沿用 `failed / EXPORT_FAILED`，附输出和图层定位，丢弃此前产物。#5 的策略诊断继续归其自身处理。

## 6. 验收矩阵

以下为预期结果。公开路径用 Node 包入口和浏览器 `pipeline.mjs` 执行。坏块、预置颜色和已有 pHYs 无法从 RGBA 指定，单独用固定 PNG 样本直接验证内部写块函数。由 [浏览器检查脚本](../../scripts/test-browser.mjs) 将同一内部模块及依赖打成仅供测试的内存 ESM，随样本提供给 Worker，不改正式构建或公开导出。

两端按用例捕获异常并返回错误类别，成功时回传实际字节。Node 测试侧独立读取大端字段和计算 CRC，禁止复用生产写块、换算、CRC 或 [core 的 pngSize](../../packages/core/src/headers.ts)。以常量给出预期值。像素对照用禁用颜色变换且保留透明 RGB 的解码路径，逐字节比较非预乘 RGBA8，避开 Canvas 绘制和屏幕取色。

| 场景 | 输入与操作 | 必须观察到的结果 |
| --- | --- | --- |
| 典型原稿 | 72、300、水平 72 垂直 144 PPI | 分别为 `(2835,2835)`、`(11811,11811)`、`(2835,5669)`，各轴回读在第 4 节误差内 |
| 来源语义 | 用预先核对过资源 1005 原始字节的 PSD，X、Y 数值都是 300，显示标志分别为 1 和 2，经锁定读取器进入流水线 | 两轴都为 11811。固定样本独立于库的写入器，防止读写同错 |
| 通用单位 | 独立传 30、60 PPCM，再传 X 为 72 PPI、Y 为 30 PPCM | `(3000,6000)` 与 `(2835,3000)`，没有轴交换或二次换算 |
| 数值边界 | 1.125、0.004、21474836.47、21474836.48 PPCM，另测零、负、非有限、字符串、缺轴及未知单位 | 依次得到 113、拒绝、2147483647、拒绝。其余按第 3、4 节区分来源无效和直接调用错误 |
| 兼容和失败 | 旧 YAML、显式关闭、纯非 PNG、非法字段、缺资源、无效值、编码器失败 | 关闭和纯非 PNG 跳过来源检查。分别验证解析异常、警告次数、预检零渲染、后续规格失败清空全批产物 |
| 双重错误 | 已选目标同时有 32769 × 1 画框和零水平分辨率 | `validate` 和 `run` 同时报告 `UNSUPPORTED` 与 `PNG_RESOLUTION_INVALID`，状态 `unsupported`，无渲染或产物 |
| 进入内层失败 | `inside` 依次覆盖可选缺失、必选缺失、选中普通图层、智能对象内容不可用 | 分别跳过、`LAYER_NOT_FOUND`、`INVALID_INSIDE`、`UNSUPPORTED`，均无分辨率诊断 |
| 来源隔离 | 根 72、内层 300、再内层 72 × 144。分别选置入外观、`inside`、原始画布、内层缺资源、嵌入位图及不可进入的内容 | 按第 3 节逐一取值，无外层回退。独立目标和后续运行不串值 |
| 编辑与规格 | 72 × 144 PPI 目标公共缩放、旋转 90°、切片。PNG 分支分别不转或经预设再转 90°，混排 JPEG、WebP | 只渲染一次。两支每片依次为 `(5669,2835)` 和 `(2835,5669)`。非 PNG 与关闭时一致 |
| 块合法性 | 独立遍历签名到文件末尾，含多段 IDAT、已有 pHYs、截断、坏 CRC、重复和错位块 | 正例核对每块边界、CRC、顺序、pHYs 数量、长度、两整数与单位，文件无尾随字节。内部写块器拒绝异常样本 |
| 像素与颜色 | 同一编辑结果开关对照，含半透明、全透明带 RGB、偏移视图。分别用无颜色块、合法 ICC、合法 sRGB、gAMA 与 cHRM 样本 | 去掉 pHYs 后其余字节完全相同。解码宽高和每个 RGBA 字节与编辑结果相同，输入未变。无凭据时不新增 sRGB |
| 与 #5 联合 | 仅颜色、仅密度、二者同时、严格颜色策略失败 | 每种获准声明只出现一次。组合结果去掉 pHYs 后与仅颜色结果一致，严格失败无产物。块断言不证明颜色转换正确 |
| 跨端 | 用相同 PSD、YAML、确定性渲染器、编码器版本和内部样本在 Node 与真实浏览器模块 Worker 执行正反例 | 按用例对比状态、诊断码或异常类别。按文件名核对 PNG 字节、独立解析结果、尺寸和解码 RGBA。两端还须分别符合各行预期 |

## 7. 实施顺序与开放问题

1. 与 #5 确认第 4 节签名。先在 `packages/image` 落地无宿主依赖的换算、共享写块入口及独立解析用例，沿用 [codecs 测试](../../packages/image/test/codecs.test.mjs) 的像素对照。
2. 在 `packages/core` 接入开关和来源选择，补选择、嵌入、单位标志与错误用例。在 `packages/runtime` 按实际格式和已展开编辑组装选项，覆盖预检、规格隔离和整批失败。
3. 扩展[跨端检查](../../scripts/test-browser.mjs)，回传字节并跑第 6 节。#5 接入前用独立构造的合法颜色样本检查保留行为，接入后单独验收联合路径。

目前没有阻塞单项开发的接口问题。联合验收前，#4 和 #5 维护者需核对最终 `color` 类型与先后接入顺序。先接入的一方提供唯一的选项类型和写块函数，后接入的一方扩展它们。颜色证据和拒绝策略以 #5 的设计为准。
