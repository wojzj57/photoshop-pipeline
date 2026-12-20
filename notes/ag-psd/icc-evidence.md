# RFC · 如何确认一次渲染已从源 ICC 转到 sRGB

2026-12-18 · [Issue #5](https://github.com/wojzj57/photoshop-pipeline/issues/5) · 提案，尚未实施或实测

**每次渲染只对本次返回的像素作证。** 引擎报告实际做了什么，runtime 按调用方策略决定能否交付，image 只写获准的 PNG 声明。另用已知色值验证引擎是否说对了。即使 PNG 有合法的 `sRGB` 块，也无法由此判断引擎是否改过 RGB。

## 现状与边界

- 本工作区基线 `364b128`。[渲染接口](../../packages/runtime/src/renderer.ts)只要求返回与画框等大的非预乘 RGBA8。[运行时](../../packages/runtime/src/index.ts)预检后每目标渲染一次，再处理空图、公共编辑、规格、切片和编码。失败时清空全部产物。[定位](../../packages/runtime/src/rasters.ts)和[编辑](../../packages/image/src/operations.ts)可能新建 Raster，[编码](../../packages/image/src/codecs.ts)只接收像素、格式和质量，额外挂在像素上的字段没有传递保证。
- 本分支的 [photoCraftRenderer](../../packages/ag-psd/src/index.ts) 通过 [包内依赖](../../packages/ag-psd/package.json)请求 `crop: 'bounds', format: 'raw'`。本地归档的 `dist/core.d.ts` 没有颜色回执。主工作区同期的同名源码已改为应用注入 `psdRenderer(psd, engine: PsdEngine)`，包清单移除了具体引擎，[构建脚本](../../scripts/build.mjs)的共享导出也在调整。下文按迁移后的接口描述接入，合入时核对最新定义，不恢复 SDK 依赖、宿主错误类或旧浏览器导出。
- 只读参考 anemone 的 `psd/src/delivery/color.ts` 对带 ICC 的文档请求 PNG，检查标签再解码。`png.ts` 和 `tests/psd/png.test.mjs` 可借鉴冲突块、CRC、pHYs 和 IDAT 检查。其中模拟引擎可以原样返回半透明 RGB，`docs/psd-api-4.md` 记录的跨端原稿也没有 ICC。这两类结果均不能验收转换。

目标限定为确认输出 sRGB、诊断和交付。Pipeline 不解析 ICC 曲线、不执行颜色转换、不靠宿主名称或版本猜能力。其它目标色域、嵌回源 ICC、改变混合算法、JPEG/WebP 写色彩元数据，以及活动、尺寸和 UE 规则都在范围外。

## 最小契约

在 [现有 render 方法](../psd-renderer.md)上增加可选字段。以下是拟议的类型增量和调用示例，保留 `render` 的同步或异步形式，不增加第二次取图或 YAML 开关。

```ts
type ColorEvidence =
  | { state: 'converted' | 'already-srgb', output: 'srgb' }
  | { state: 'untagged', basis: 'source-bytes' | 'host-document' }
  | { state: 'unknown' | 'failed', reason: string, engineCode?: string }

type RenderedRaster = Raster & { readonly colorEvidence?: ColorEvidence }
// RenderRequest 和 EngineRenderOptions 增加 color?: { target: 'srgb' }
// EngineRaster 同样可携带 colorEvidence，Renderer.render 返回 RenderedRaster 或其 Promise

type ColorPolicy = { mode: 'strict' | 'report', untagged?: 'assume-srgb' }
type ColorRecord = {
  targetIndex: number
  evidence: ColorEvidence
  decision: 'srgb' | 'assumed-srgb' | 'unmarked' | 'blocked' | 'skipped'
}

const result = await pipeline.run(psd, {
  renderer,
  color: { mode: 'strict', untagged: 'assume-srgb' },
})
```

- `RunOptions.color?: ColorPolicy` 省略时沿用原调用、编码和结果形状，不请求颜色、不推断 sRGB。启用时仅把目标色域随隔离请求下发，`psdRenderer` 原样传入 `EngineRenderOptions.color`，策略留在 runtime。非法策略在渲染前以 `rejected / INVALID_COLOR_POLICY` 拒绝。纯 `validate` 不调用渲染器，也不给出颜色结论。
- 启用时 `Result.colors?: ColorRecord[]` 按执行顺序保留已取得颜色结果的目标，含被拒、跳过和此前成功的目标。用从零开始的 `targetIndex` 查 `result.targets`，每份 `Artifact.targetIndex?` 指向同一目标。预检失败或无目标时记录为空，未执行的目标没有记录。decision 表示颜色准入，最终是否生成文件看 `status` 与 `artifacts`。
- 使用 Raster 的可选扩展，旧实现可继续只返回像素，直接调用者仍能读 `width/height/data`。独立包装成 `{ raster, ... }` 会改变现有读取方式。分离的全局回调或“上一次转换结果”容易串目标。强制改走 PNG 再解码会增加开销，仍缺少转换证据。

### 谁可以作证

引擎或掌握本次宿主操作结果的适配器负责绑定同一文档版本、实际参与的内容、准备动作和这批像素。接受引擎随像素给出的结构化结果，或适配器从同次宿主操作的完成回执及实际输出空间映射出的等价结果。请求参数、发现 ICC、配置名、无警告、PNG 标签、事后赋予配置都不能单独作证。runtime 验证结构与已知源信息的一致性，无法识别宿主虚报，故双端色值验证是独立的验收条件。

**像素和回执必须一起交付。** 开启颜色时，`PsdEngine.render` 和 `Renderer.render` 的生产方在同步返回或兑现 Promise **之前**，须交给下游一份本次调用独占且稳定的 RGBA 和回执。交出后不得改写、复用或分离其缓冲区，也不得复用可变回执。已有独占结果可直接移交。若依赖共享工作区、池或 WASM 内存，绑定宿主的一方必须在允许下一次调用、释放锁或扩容前复制有效视图和回执。等下游 `await` 恢复才复制已经太迟。无法保证时按缺少必要能力抛 `UnsupportedRenderError`，不可交付可能串用的像素。

| 状态 | 必须满足的条件 |
| --- | --- |
| `converted` | 引擎识别实际源 ICC，成功执行到 sRGB 的转换，确认返回的是该结果。 |
| `already-srgb` | 可靠识别源本来就是 sRGB，确认整个输出仍为 sRGB，无需转换。仅识别 RGB 模式或匹配名称不够。 |
| `untagged` | 已核实源 RGB 确实没有配置，返回值保持该未标记空间，没有隐式套用工作空间。必须说明核实依据 `basis`。 |
| `unknown` | 证据缺失、能力不足、来源不明或覆盖不完整。旧渲染器只有像素时统一记为 `unknown / missing-evidence`。 |
| `failed` | 明确遇到无效配置或转换失败。没有像素时走下文的异常路径，无需伪造空画框。 |

## 源文档和证据范围

[规划器](../../packages/core/src/plan.ts)在已有索引上随目标记录源提示 `PlannedTarget.colorSource?: 'icc' | 'absent' | 'unknown' | 'invalid'`。只在启用颜色时采集，给 `planPipeline` 增加可选的第三参 `{ colorSource: true }`。不用二次展开文件，不向渲染请求复制 ICC 字节。按 [ag-psd 34.2.6 的资源定义](https://unpkg.com/ag-psd@34.2.6/src/imageResources.ts)，`imageResources.iccProfile` 非空为 `icc`，字段缺失为 `absent`，仅表示在当前 Psd 中未见。空字节、类型错误或与 `iccUntaggedProfile: true` 并存按 `invalid` 拒绝。无法读取来源记 `unknown`。缺失字段不能把无证据的像素提升为 `untagged`。

只有两种依据可报告 `untagged`。应用绑定的引擎或适配器已完整检查同版本原始文件的颜色资源，确认未标记（`source-bytes`），或在赋予工作空间、隔离和转换之前查询同版本宿主原文档，明确得到未标记结果（`host-document`）。两者都要确认这条渲染路径保留未标记 RGB。仅有公版 Psd 或临时 `options.document` 且缺字段，读取时跳过资源、丢失配置或宿主已自动赋予默认空间，都必须报 `unknown`。调用方可在创建引擎时绑定这些来源，Pipeline 无需再读文件。

| 请求 | 取证范围 |
| --- | --- |
| 普通层、组、置入后的外观 | 沿 `inside` 到当前文档，使用该文档配置。标记层只给画框。临时文档、显隐准备、序列化和缓存复用都要保留实际颜色语义。 |
| `smartObjectCanvas` | 再进入目标自身的内嵌 PSD/PSB，含只读合成图的平面文档。只认内层来源，即使外层配置不同。 |
| 内嵌 PNG/JPEG 原画布 | 当前 `indexed.image → decodeImage` 绕过引擎，源提示和结果均为 `unknown`。不能借用外层证据或假定无 ICC。首版严格拒绝，后续由能核实图片配置与输出的实现接管。 |

引擎对准备后实际合成的全部可见贡献负责。参与来源全部有配置且已确认输出 sRGB 时，有一次实际转换就报 `converted`，全部原本是 sRGB 才报 `already-srgb`。全部确认为未标记且保留原空间才报 `untagged`。带配置与未标记混合、仅有外层结论或覆盖不足均报 `unknown`，明确失败优先。调用方的假设只适用于整个未标记目标。不扫描无关隐藏层作否决。沿用[索引](../../packages/core/src/document.ts)的资源限制和外链禁入规则。

沿用文档在绑定和执行期间不可变的前提。现有 `watchDocument` 不核对 ICC 字节，适配器需保证实际使用绑定版本的配置，发现版本变化抛带 `code: 'DOCUMENT_CHANGED'` 的错误，不得复用另一目标、旧缓存或外层的结论。

## 交付判定与错误

按 `planFiles` 顺序处理。适配器在 `renderWindow` 调用 `placeRaster` 前取出证据，直返和裁切补边两条路径都带回同一份证据。runtime 立即校验并复制证据，只保留契约字段。下表适用于启用颜色的所有目标，包含仅导出 JPEG/WebP 的目标。

| 本次结果 | strict | report | 诊断 |
| --- | --- | --- | --- |
| `converted` 或 `already-srgb`，输出为 sRGB | srgb | srgb | 记录具体状态 |
| `untagged` 且显式选择 `assume-srgb` | assumed-srgb | assumed-srgb | `COLOR_ASSUMED_SRGB`，info |
| `untagged`，未选择假设 | blocked，rejected | unmarked，warning | `COLOR_UNTAGGED` |
| `unknown`，包括带 ICC 却只拿到像素 | blocked，rejected | unmarked，warning | `COLOR_UNCONFIRMED` |
| `failed` 或已知源无效 | blocked，failed | blocked，failed | `COLOR_CONVERSION_FAILED` 或 `COLOR_INVALID_PROFILE` |
| 非法结构、目标空间错误、已知 ICC 却称未标记 | blocked，failed | blocked，failed | `COLOR_INVALID_EVIDENCE` |

1. 轮到该目标时先查源提示，`invalid` 直接记 failed 并终止，不渲染。引擎失败或矛盾回执也不能用空图覆盖。缺省或 `undefined` 视作证据缺失，其余按联合类型校验，原因须非空，矛盾字段或畸形回执记为 `failed`。若无法确认配置从原稿完整传到引擎，适配器返回 `unknown`，不能将临时文档当成未标记原稿。提示为 `absent` 或 `unknown` 时仅有独立核实实际源的宿主才能作证。
2. 对正常返回值沿用尺寸、RGBA 和 `onEmpty` 检查。规划期跳过的不渲染。渲染后全透明时，`skip` 记 skipped 并警告，`error` 记 blocked 并拒绝，沿用 `EMPTY_LAYER`。两者均不交付。选择 `export` 时完整执行表中策略，包含隐藏或 `EMPTY_RENDER` 合成的透明画框，它们没有转换证据。不得因看不见颜色而宣称转换成功。
3. 对要交付的目标在公共编辑前判定。严格拒绝不编码该目标。报告模式的 unmarked 允许输出未声明像素，调用方承担颜色不确定性。阻断诊断均为 error，附 `outputId`、`layerId`、`path`（如 `targets[2]`）和简短原因，按索引可回查 `inside/layer/source/index/colorSource`。保留引擎错误码，不附 ICC 原文、像素或宿主路径。每目标一次，编码失败另附文件名。
4. 首次阻断即停止，返回 `artifacts: []`。所有提前返回路径，包括最终文档检查，都保留已取得的记录和已有诊断。只缺颜色能力但有稳定像素走 `unknown`。

**无像素异常。** 适配器把引擎明确的颜色失败映射为 `{ code: 'COLOR_CONVERSION_FAILED', message, engineCode? }`，透传文档版本错误。runtime 只在 `render` 抛错或 Promise 拒绝时先收集同次诊断，再按结构化 `code` 分流，早于现有通用 catch。不要匹配错误文案或引用 SDK 异常类。

| 情形 | 结果和当前目标记录 |
| --- | --- |
| `COLOR_CONVERSION_FAILED` | failed，同码诊断，追加 `failed / blocked`，用脱敏 message 作 reason，保留可用的 engineCode。返回含 failed 的像素也同样处理并丢弃像素。 |
| `DOCUMENT_CHANGED` | failed，同码诊断，不补颜色记录。 |
| 无渲染器或 `UnsupportedRenderError` | unsupported，`UNSUPPORTED`，不补颜色记录。 |
| 其它渲染异常或无效像素 | failed，`EXPORT_FAILED`，不补颜色记录。编辑或编码失败也用此码，保留已经做出的颜色决定。 |

## 编辑与 PNG 共用入口

runtime 把决定与目标并行保存，显式传入 `exportTarget`。同一目标的公共编辑、各 variant 和 split 产物继承该决定，下一目标重新取证。位置、裁切、补透明、翻转、旋转不改变色域。resize、opacity、background 沿用现有数值算法，已确认或假设 sRGB 时背景色按 sRGB 解释，未声明的输入编辑后仍未声明。禁止重复转换。若将来操作改变色域或引入未核实的另一来源，须在编码前重新判定，无法确认则按 unknown 处理。

ICC 转换只作用于非预乘 RGB，Alpha 保持原值。引擎内部若预乘需在交还前恢复直通 Alpha。A=0 时不得除零，补边为透明黑，源隐藏 RGB 不作为转换通过的依据。缩放、合成和透明度编辑可能改变 Alpha，按编辑后像素验收，另查透明边缘有无串色。

与 [#4](https://github.com/wojzj57/photoshop-pipeline/issues/4) 共用 `image.encodeImage` 的 PNG 分支和一次块处理。建议保留第三参质量，第四参为可选 PNG 参数，例如 `encodeImage(image, 'png', quality, { resolution, color: 'srgb' })`。分辨率参数名和结构以 #4 合并时的统一签名为准。#4 决定来源、缩放与 pHYs，#5 只提供 `color?: 'srgb' | 'unmarked'`。image 不读 Psd、不决定策略。非 PNG 不传这些参数，也不承诺写标签。

| 传入的 color | 对新编码 PNG 的处理 |
| --- | --- |
| `'srgb'`，仅来自 srgb 或 assumed-srgb | 去掉旧的 `sRGB/iCCP/gAMA/cHRM/cICP/mDCV/cLLI`，只写一个 `sRGB`，数据为单字节 0（感知显示意图，独立于引擎转换意图）。 |
| `'unmarked'` | 清除上述声明，不写颜色块，不回填原 ICC。 |
| 未传 | 不主动改颜色块，单独启用 #4 不能推断或写入 sRGB。 |

只处理编码器新生成的 PNG，不修改输入。校验签名、长度边界、CRC、首个且唯一的 IHDR、连续 IDAT 和末尾 IEND。结构错误终止交付。新增块统一放在 IHDR 后、PLTE/IDAT 前，重算新增块 CRC。颜色处理不删改 pHYs，分辨率处理不覆盖颜色决定。其余块和 IDAT 字节保持原样。顺序、颜色块优先级和意图见 [PNG 规范 §5.6](https://www.w3.org/TR/png-3/#5ChunkOrdering) 和 [§11.3.2](https://www.w3.org/TR/png-3/#11sRGB)。

与 [#6](https://github.com/wojzj57/photoshop-pipeline/issues/6) 共用同一次 render 和目标定位。文字缓存、字体匹配和错误归 #6，保留其诊断，不能从缓存命中或无文字警告推出颜色结论。双方扩展字段并存，适配器裁切时不得丢失另一方的结果。

**同次颜色转换失败且文字阻断。** 适配器在裁切、空图处理或抛错前，先收齐这次调用的两类证据。返回的 `EngineRaster` 分别检查 `colorEvidence` 和 `text`。无像素时，`TEXT_BLOCKED` 可附 `colorEvidence: { state: 'failed', reason, engineCode? }`，文字仍按 #6 的阻断报告校验。`COLOR_CONVERSION_FAILED` 可附 `text`，按 #6 的完整返回报告校验，颜色错误按上文转为 failed 证据。只掌握部分文字阻断项时用前一种形式。没有另一类证据时不凭异常码推断另一类失败。

两项均阻断时，适配器只抛一次 `RenderDiagnosticError('failed', 文字诊断)`，在该错误上附可选字段 `colorEvidence` 传递上述 failed 证据。runtime 识别此错误后先保留 #6 全部诊断和文字定位、补齐目标信息，再按颜色失败规则生成一次 `COLOR_CONVERSION_FAILED` 和一条当前目标的 `failed / blocked` 记录。颜色失败优先于文字的 unsupported，文字诊断码不变。最终 `status: 'failed'`、`artifacts: []`，不追加通用错误，不重渲染、不编码该目标、不继续后续目标。

## 验收矩阵

以下均为待实施的验收条件。分别报告契约、真实色值、PNG 结构三项结果，任何一项通过都不能替代另一项。

### A. 状态和交付

用同步、异步的自定义 Renderer 和注入的 PsdEngine 验证，不需要真实颜色引擎。

| 输入或故障 | 通过条件 |
| --- | --- |
| 旧 RGBA 实现、未开启策略、仅质检、预检拒绝 | 老调用不新增请求字段或声明。质检与预检拒绝均零渲染。开启后只有 RGBA 为 unknown，严格拒绝，报告模式仅警告且无标记。 |
| 五种状态、非法返回、错误目标空间、抛错、无 ICC 两种选择 | 逐行断言上表的状态、决定、诊断和产物。`untagged` 漏 basis 或与已知 ICC 矛盾都报 `COLOR_INVALID_EVIDENCE`。 |
| 同样缺少 iccProfile 的两份 Psd，均选 strict + assume-srgb | 核实原稿确实未标记且渲染时未套用工作空间，才允许 assumed-srgb。带 ICC 的原稿在读取时丢了配置，只有临时文档可查，必须 unknown 并拒绝。外层 sRGB 与未标记内层共同参与重绘也必须 unknown，隐藏不参与的内层不影响外层。 |
| 两次 run 并发共享宿主，等尺寸直接返回 | A 返回 converted 后、消费方 await 恢复前，B 用同一 WASM 工作区写入不同 RGB 并报 unknown。覆盖同步与异步引擎。A 的字节和回执均独立，B 严格拒绝。故意借出复用视图的反例必须在像素比较时失败。 |
| 根与内层配置互换、同 ID 不同实例、平面 PSD、PSB、直解图片、隐藏目标 | 检查实际 owner、定位、回执及空图三种策略。准备动作或临时文档丢失 ICC 时不得降级为 untagged。 |
| 一次渲染后裁切补边、公共编辑、两种规格和切片 | 成功时核对产物与索引，首目标仅渲染一次，所有分支同源，后续不继承前次结论。 |
| 第二目标分别抛颜色失败、版本变化、普通异常 | 三种都清空全部产物，第三项未执行。颜色失败有两条记录，第二条为 failed / blocked。后两种只保留首项，分别报 `DOCUMENT_CHANGED`、`EXPORT_FAILED`。同次若有 #6 诊断须并存且定位不变。 |
| 第二目标同时转换失败、重绘字体无法核验 | 分别用返回双证据、抛 `TEXT_BLOCKED` 附颜色失败、抛 `COLOR_CONVERSION_FAILED` 附完整文字报告覆盖。每例该目标只渲染一次，`TEXT_FONT_UNVERIFIED`（保留 `text.inside/layer/requested`）与 `COLOR_CONVERSION_FAILED` 各一次，首项记录不变，第二项仅一条 failed / blocked，最终 failed、零产物，第二项未编码、第三项未渲染。 |
| 颜色开关与 #4 有无分辨率交叉，混合 PNG/JPEG/WebP | 独立解析 PNG 检查块数量、顺序、意图、CRC、冲突清除和 pHYs 保留。比较元数据处理前后的 IDAT 与解码 RGBA。截断或坏 CRC 失败。其它格式不写 PNG 块。 |

### B. 真实颜色与双端

固定一份 RGB8 无效果、无混合干扰的色块 PSD，保持像素相同，只替换配置。准备三份非 sRGB 矩阵 ICC。前两份使用与 sRGB 相同的原色和白点，分别采用线性和 1.8 次幂传递曲线。第三份用 [Display P3](https://www.w3.org/TR/css-color-4/#predefined-display-p3)，保持 sRGB 传递曲线，改变原色。先独立核实原稿资源字节和采样坐标，再冻结文件、配置 SHA-256、源 RGBA、目标 sRGB 配置、转换意图（相对色度，关闭黑点补偿）、独立参考工具版本和期望表。不得用待验引擎生成期望或看过结果再调阈值。

三份均取 RGB `[0,64,128]`、`[32,96,192]` 和 `[192,112,80]`，各含 A=255、128、0。下表前两行列出前两个色块按[线性 RGB 到 sRGB 传递函数](https://www.w3.org/TR/css-color-4/#color-conversion-code)推导的理想近似值。执行前须用独立色彩管理工具对实际 ICC 冻结 8 位参考值，保证前两份配置对同一可见色块至少一个通道差 >2。每端每份同时断言 `converted` 和色值。A>0 每通道绝对误差 ≤1，Alpha 完全一致，A=0 只核 Alpha 及邻接可见边缘。

| 样本 | 预期与判据 |
| --- | --- |
| 线性 ICC | 理想 RGB 约为 `[0,137,188]`、`[99,165,225]`。 |
| 1.8 次幂 ICC | 先取归一化通道值的 1.8 次幂再编码为 sRGB，约为 `[0,81,146]`、`[43,115,203]`。对所有非 sRGB 稿件都套同一条线性转换的实现必须失败。 |
| Display P3 ICC | 将 `[192,112,80]` 与标准 sRGB 稿同位置对照，独立参考须在目标色域内且至少一个通道差 >2。只处理传递曲线、忽略原色矩阵的实现必须失败。 |
| 同像素 sRGB、无 ICC、损坏或转换报错 | 已是 sRGB 时无需转换，A>0 保持原值。未标记时只允许显式假设获得声明，状态仍为 untagged。损坏或失败时无交付，禁止悄悄回退。 |
| 有区别的内外层配置、组、原画布和 `inside` | 分别按真实参与来源核对色块。裁切或补边后核对偏移、透明边。对 resize、背景和透明度另设编辑后期望。独立无色管解码 PNG，逐字节等于送编码器的 RGBA，避免查看器二次转换。 |
| 负对照 | 只贴 sRGB 标签、缺回执时严格拒绝。另用伪造成功回执却照抄原 RGB 的替身，状态检查可能通过，色值比较必须失败。只测无 ICC 或只比两端相等不能通过。 |

同一批样本分别跑 **Node + 原生引擎** 和 **浏览器 Worker + 真 WASM**。Node WASM 与浏览器页面可作补充。每端独立对照期望，分开记录引擎原始 RGBA、画框和编辑后 RGBA、最终 PNG 回读、颜色状态及诊断。两端的状态和 Alpha 应一致，未编辑可见色块 RGB 端间差也须 ≤1。记录引擎源码版本、二进制摘要、运行环境、最大通道差和首个差异坐标。缺一端、缺可信回执或缺有效色值基准均明确标为未完成，不能用模拟通过代替。

## 实施顺序和外部依赖

1. 在宿主注入迁移后的接口上落地可选字段、规划来源、逐目标记录和错误映射。先用替身完成 A 的策略及兼容检查。
2. 适配器贯穿直接、临时、内嵌和补边路径。与 #6 合并渲染扩展，与 #4 统一编码参数和块读写。验证编辑分支、独立解析及失败清空。
3. 冻结颜色样本和参考表，接入支持回执的两端引擎，完成 B 后才能声称该引擎的转换已验证。

**引擎侧单列。** 引擎需在隔离和序列化时保留实际配置，识别等价 sRGB 与无配置，正确处理混合来源、非预乘 Alpha 和转换错误，在原生及 WASM 上随同一次 raw 渲染给出可信状态和失败原因。内嵌图片原画布若要通过严格模式，还需有颜色能力的解码或渲染路径。上述能力由宿主提供，Pipeline 不捆绑引擎或自行补算。

**待对齐。** #4 共享 PNG 参数的最终命名，以及首个提供上述回执的原生和 WASM 构建与样本配置授权。前者不改变颜色判定，后者决定真实色值何时可验收。
