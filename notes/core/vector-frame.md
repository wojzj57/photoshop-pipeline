# RFC · 用形状图层的矢量矩形确定导出画框

[Issue #2](https://github.com/wojzj57/photoshop-pipeline/issues/2) · 设计提案 · 基线为本地 `364b128` · 尚未实施

同一标记的路径从 (176, 478) 到 (234, 536)，矩形为 58 × 58。若描边使保存像素从 (175, 477) 延伸到 (235, 537)，取像素边界会让画框四边各多一像素，内容在输出中也会向右、向下各移一像素。建议仅在显式指定 `with.vectorRect` 时，按当前文档的矢量几何生成整数画框。无法确认时在规划阶段报错。

## 使用方式与范围

```yaml
id: icon-export
outputs:
  - id: icon
    path: 素材/图标
    with:
      vectorRect: { path: 辅助/标记/图标框 }
    file: icon.png
```

在 `Output.with` 的联合类型中增加严格对象 `{ vectorRect: Selector }`。内层直接复用标记选择器，允许 `{ name: '框_{name}' }` 等现有写法。外层只能有这一个键。空选择器、与 `x/y/width/height` 混写、未知字段等在解析时按现有规则拒绝。字符串 `with: vectorRect` 仍查找这个名字的普通标记。

- 省略、`bounds`、`document`、`smartObjectCanvas`、显式矩形和原有字符串或对象标记均保持原义。即使标记是形状，旧写法仍取图层边界。配置版本仍为 1，旧 SDK 不能解析新对象。
- 目标和标记在同一 `inside` 作用域。解析器不跨文档查找，不要求标记可见。标记可藏在多级隐藏组内。选择器的显隐断言仍生效。
- 调用方在导出前读取 `validate(psd)` 返回的 `targets[].area`，按需核对尺寸及所属文档的画布范围，决定是否调用 `run`。活动名、标记组名、期望尺寸、UE 规则和越界禁令都留给调用方。本次不增加质检 DSL、通用路径裁切、旋转采样或新的宿主能力。

## 现状与取舍

| 证据 | 对设计的影响 |
| --- | --- |
| [schema.ts](../../packages/core/src/schema.ts#L56) 和 [plan.ts](../../packages/core/src/plan.ts#L242) | 现有 `with` 接受字符串、选择器或矩形。`resolveArea` 插值并定位标记后直接取 `marker.bounds`。新增分支只替换这一步取框逻辑。 |
| [document.ts](../../packages/core/src/document.ts#L146) 和 [现有规划用例](../../packages/core/test/plan.test.mjs#L18) | 索引保留原始 `Layer` 和定位引用。边界来自图层四边或组的子层并集。全局修改 `bounds` 会连带影响目标、普通标记、组和渲染定位。 |
| [离线流程](../offline-pipeline.md)、[渲染接口](../psd-renderer.md)、[runtime](../../packages/runtime/src/index.ts#L95) | `validate` 和 `run` 共用 `planPipeline`。把解析放在宿主会让无渲染器质检得不到画框。 |
| 只读参考 `pubgm-atlas-pipeline` 的 `anemone` 工作区，`psd/src/slice-markers.ts:38–72`、`tests/psd/slice-markers.test.mjs:15–66` | 借鉴路径验证、原始框交叉核对及隐藏标记的 PSD 往返样例。组遍历、名称和尺寸规则、强制画布内检查由业务层保留。 |

按描边宽度缩小像素框无法推断描边位置、效果外扩或保存留白。只取锚点极值或只看原始框又会误收曲线、旋转和过期数据。因此用路径确认形状，再核对所有可用的原始几何。选择器外包一层使取框意图只存在于 `with`，无需给规则、目标或准备动作增加字段。

## 规划与跨任务接口

1. [#1](https://github.com/wojzj57/photoshop-pipeline/issues/1) 负责定位、范围、有效可见性、唯一性和候选诊断。新旧标记共用同一处 `{name}` 字面插值和选择器调用，按 `each` 展开后的实际目标分别解析。保留匹配结果的 `IndexedLayer` 与展示路径，沿用当前文档和 `inside` 引用。#2 不遍历图层树、不复制索引，也不预设 #1 的新字段名。
2. 仅新模式检查目标与标记的身份。在同一文档内，若目标的 `ref.indices` 是标记序列的前缀（含相等），则拒绝。这样即使标记隐藏或 `prepare` 改变显隐，也不会随目标组被合成。可将标记放在目标子树外的任意嵌套组。只检查当前目标与该次选中的标记，不自动隐藏图层或改写调用方动作。
3. core 内部纯函数 `resolveVectorRect(marker: IndexedLayer, canvas: Pick<Psd, 'width' | 'height'>)` 只读已定位图层，返回 `{ area: Rect }` 或 `{ code, message }`。规划器补齐定位信息。成功后计划保留 `marker.ref`，`layer` 仍指向目标，`source` 为 `layer`。不新增公共函数或渲染请求字段。
4. [renderRequest](../../packages/runtime/src/renderer.ts#L21) 仍只复制 `inside/layer/source/area/prepare`。标记不会作为内容或额外动作传入。宿主隔离目标，按原坐标渲染。[placeRaster](../../packages/runtime/src/rasters.ts#L24) 用像素所在窗口与画框求交，文档点 (u, v) 落到 (u − x, v − y)，无交集部分补透明。不把交集移到原点，不缩放到画框。

**并行迁移边界**　本分支的 [适配器](../../packages/ag-psd/src/index.ts)、[包依赖](../../packages/ag-psd/package.json)及[构建入口](../../scripts/build.mjs) 使用 `photoCraftRenderer(psd, engine)` 和 `ag-psd-renderer`。只读对照主工作区 `D:/Port/photoshop-pipeline` 同名文件及根 `package.json`，那里已改为 `psdRenderer(psd, engine: PsdEngine)`，移除了该引擎依赖并缩减浏览器共享导出。两者都用 `crop: 'bounds'`、`format: 'raw'` 和已知窗口定位。#2 只依赖上述公共请求约定。合入时按届时入口注入引擎验证，不恢复旧依赖、导出或打包逻辑。

## 如何认定矩形

按下列顺序检查，任何一步失败都不读取像素边界补救。所有坐标均为所属文档内未缩放的像素坐标。

1. **形状与路径。** 限定为索引类型 `shape` 且有 `vectorFill` 的形状层，允许关闭填充显示。单有描边信息或像素层附带矢量蒙版不足以确认形状。要求 `vectorMask` 启用、未反相、未从全画布填充开始，恰有一个闭合子路径（`open: false`），`operation` 省略或为 `combine`。拒绝开口、多路径、相减、相交、排除等。描边、效果、像素蒙版、图层边界、图像数据及透明度均不参与几何计算。
2. **四条直边。** 取四个结点，每个 `points` 恰有六个有限数，依次为入控制点、锚点、出控制点。两控制点均须与本锚点重合。四个不同锚点按原顺序含闭合边，横竖交替，每条边仅一个坐标变化。相同轴值直接比较，同一坐标经同一轴编码仍相等。任意起点和绕向均可。拒绝斜边、曲线、圆角、重复点、自交及退化路径。通过后才取四边极值。
3. **原始几何。** `vectorOrigination` 缺省时只用合格路径。存在时要求 `keyDescriptorList` 恰有一项、未标记 `keyShapeInvalidated`，`keyOriginType` 省略或为矩形 `1`。拒绝线段、多边形信息、非零圆角和非单位变换。若给出 `transform`，仅接受 `[1,0,0,1,0,0]`，避免猜测局部坐标或二次变换。即使最终轴对齐，也不支持仍携带旋转、缩放或平移矩阵的描述。已烘焙为轴对齐路径且无冲突信息的按当前几何判断。
4. **原始四边。** `keyOriginShapeBoundingBox` 若有，四边须完整、有限、单位均为 `Pixels` 且左右、上下严格递增。`keyOriginBoxCorners` 若有，应恰为四个有限文档点，构成同一轴对齐矩形的四角，按角集合核对。两者都有时必须完全一致。二者都缺省且描述符其余信息合法时按路径处理。字段残缺、单位未知、描述失效或与路径冲突均拒绝。原始框不能代替缺失的路径。

### 整数与定点量化

[Adobe 路径格式](https://www.adobe.com/devnet-apps/photoshop/fileformatashtml/)规定路径点按各轴归一化，以 8.24 定点保存。[锁定版本](../../packages/core/package.json) `ag-psd@34.2.6` 的 [路径读写](https://github.com/Agamnentzar/ag-psd/blob/78f9bf6379f85463d0ff0ef8533ae86ba077b205/src/additionalInfo.ts#L312-L329) 已把读出的点还原为像素，[原始描述](https://github.com/Agamnentzar/ag-psd/blob/78f9bf6379f85463d0ff0ef8533ae86ba077b205/src/additionalInfo.ts#L547-L597) 独立读取。不可再次乘画布尺寸。

- 横轴取当前文档宽，纵轴取高，记作 `D`。令 `q = D / 2^24`，比较路径边 `v` 与候选边 `e` 时，接受精确相等，或要求 `v = k × q`，其中 `k` 必须是以下两种方式之一能产生的有符号 32 位整数。第一种是 [ag-psd 写入](https://github.com/Agamnentzar/ag-psd/blob/78f9bf6379f85463d0ff0ef8533ae86ba077b205/src/psdWriter.ts#L52-L85)的向零截断 `k = trunc(e / q)`。第二种兼容就近舍入，要求 `abs(k − e / q) ≤ 0.5`。逐个比较候选编码还原的像素值，不放宽为相差一步以内。
- 有原始边时以它为 `e`。路径不符报 `VECTOR_FRAME_ORIGIN`。相符后仍要求**原始边本身**是安全整数，原始小数报 `VECTOR_FRAME_FRACTIONAL`。仅路径时，精确整数直接使用。对小数要求 `q < 0.5`，再以最近整数为 `e` 做同一检查，不符报 `VECTOR_FRAME_FRACTIONAL`。真实亚像素与整数若写成同一编码且缺少更精确数据，两者无法区分，按该整数处理。
- 例如 `D = 600`，`175.99997520446777` 可由 176 截断得到。`234 / q = 6543114.24`，两种方式都只会产生 6543114。相邻的 6543115 解码为 `234.00002717971802`，即使离 234 不到一步也要拒绝。
- 四边逐一通过后，以左、上为原点，右、下为开区间端点，宽高由整数边相减。四边和宽高均须为安全整数，宽高严格为正。允许负原点、部分或完全越出画布，不裁到画布。当前 runtime 的[尺寸限制](../../packages/image/src/raster.ts#L7)仍独立生效，单边最多 32768，面积最多一亿像素。

## 错误与兼容

标记定位沿用选择器诊断。`required: false` 仅在允许缺失且确实未找到时跳过该项，已找到但几何不合格仍报错。保留现有 [空目标短路](../../packages/core/src/plan.ts#L355)，规划已因 `onEmpty` 跳过的目标不求框，`export` 仍要求有效画框。新模式按下表给出首个失败原因。

| code | 触发条件 |
| --- | --- |
| `VECTOR_FRAME_OVERLAP` | 标记与目标相同或在其子树内 |
| `VECTOR_FRAME_MISSING` | 形状层缺少矢量蒙版或没有路径 |
| `VECTOR_FRAME_SHAPE` | 图层不满足形状条件、蒙版状态不支持、路径或结点无效、几何退化 |
| `VECTOR_FRAME_ORIGIN` | 原始描述有误、变换不支持、原始几何之间或与路径冲突 |
| `VECTOR_FRAME_FRACTIONAL` | 原始边含小数或路径边无法还原为整数 |
| `VECTOR_FRAME_RANGE` | 量化步长无法唯一判定整数、坐标或尺寸超出安全整数范围 |

每项使用现有 `Diagnostic`，填 `severity: error`、`outputId`、标记的 `layerId`（索引字符串 ID）与 `path`。消息注明失败字段、边或结点、实际值和预期条件，附 `inside` 各级与标记的面板序号以区分重名或重复 ID。失败项不生成 target，绝不改取图层边界、目标边界或画布。按 [runtime 的状态规则](../../packages/runtime/src/index.ts#L141)，单独这些错误返回 `rejected`，若还存在 `UNSUPPORTED`（如其他画框超限）仍为 `unsupported`。整批不渲染、无产物。

## 验收矩阵（后续实施）

以下为期望结果，尚未执行。主样例用同一份 PSD 字节做三种取框对照。可序列化的变体分别写入再读回。写入器会改变或丢弃的异常字段直接构造在内存 `Layer` 上，分开记录证据。

| 场景 | 可核对的结果 |
| --- | --- |
| PSD 往返 | 沿用 [fixture](../../packages/ag-psd/test/fixture.mjs) 的 `writePsdUint8Array → readPsd`。600 × 600 文档中建立示例路径，标记和父组均隐藏，写入形状填充、描边、原始框、四个角点和 (175, 477) 起的 60 × 60 有色 `imageData`。读回先断言显隐、路径量化、描边、原始框、角点及保存四边，确保写入真实像素且没有被裁掉。 |
| 同一标记三种取框 | 普通标记得 (175, 477, 60, 60)，矢量标记与显式矩形均得 (176, 478, 58, 58)。两种标记引用相同，三者目标相同。去掉原始描述再写读，矢量结果不变。改变描边、效果或去掉保存像素也不改变矢量框。 |
| 无宿主质检 | 跳过图层、合成和缩略图像素读回，`planPipeline` 与不传 renderer 的 `validate` 返回相同画框。保留原始通道再读同一字节供 `run` 使用。 |
| 偏移和隔离 | 目标从 (180, 481) 起，写 2 × 3 异色像素。捕获请求并解码无编辑 PNG，矢量框与显式矩形逐像素一致，目标左上像素落在 (4, 3)，普通标记为 (5, 4)。余处透明。将目标外的标记及其父组改为可见仍无标记颜色。目标自身或组内标记报 `VECTOR_FRAME_OVERLAP`，无渲染调用。 |
| 查找与兼容 | 覆盖 `each` 插值、隐藏重名、可选缺失、已找到却无效、嵌入文档内外同名且画布尺寸不同。定位与 #1 一致，按内层尺寸量化，保留实例链。旧 `with`、空图和准备动作回归不变，非法混写解析失败。 |
| 定点反例往返 | 600 像素轴上把右边改为 234.00003，并对整个矩形做一份负坐标镜像，读回两条对应边的编码分别为 6543115 和 −6543115。保留整数原始边 ±234 时报 `VECTOR_FRAME_ORIGIN`，去掉原始描述时报 `VECTOR_FRAME_FRACTIONAL`。另测原始边有真实小数但路径编码与整数相同，仍报 `VECTOR_FRAME_FRACTIONAL`。 |
| 其他精度与形状 | 非正方形文档逐轴核对正负坐标、绕向和起点。覆盖截断与就近舍入、整框平移 0.5、单边偏移 0.25。开口、旋转、非重合控制点、重复点、复合或禁用蒙版、像素层加蒙版、缺路径但有原始框、失效或多项描述、错误单位、变换、框与四角冲突等可保存变体读回后逐例断言完整诊断。混入有效输出也不得渲染。 |
| 内存异常 | 直接传入非有限路径数值、仅三个原始角点、残缺字段和不在编码格点上的 `176.00001`，分别核对对应错误。路径 `NaN` 写为 Int32 会变成 0，写入器也会[略过不足四个的角点](https://github.com/Agamnentzar/ag-psd/blob/78f9bf6379f85463d0ff0ef8533ae86ba077b205/src/additionalInfo.ts#L634-L635)，不能用往返结果证明这些分支。 |
| 越界与限制 | 贴边、负坐标、部分越界保留原框，交集按原位置放置。完全无交集按 `onEmpty` 跳过、报错或输出全透明。调用方可另行拒绝越界。超运行时尺寸限制在渲染前返回 `unsupported`。 |

## 后续实施

1. 对齐 #1 的标记选择器与定位结果，在 core 补充新旧 YAML 解析和规划对照用例，再实现内部几何函数及诊断。避免更改全局图层类型和边界。
2. 补充 PSD 字节往返、无渲染器质检和批量失败用例。按合入时的适配器入口注入可控引擎，核对请求、窗口和 PNG 像素，在 Node 与浏览器已有验证流程中回归。
3. 更新离线规则示例。保持调用期间源文档不变，修改后重新规划并绑定渲染器。现有 `watchDocument` 不逐点检查路径，本次不扩展为全量几何快照。

**开放问题**　尚无样本能确定带非单位变换的原始框和角点是否已经转换到当前文档坐标。首版拒绝此类描述。若实际素材需要支持，再用带可核对路径和变换的 PSD 明确坐标关系后扩展。
