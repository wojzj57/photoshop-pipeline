# 离线 Pipeline 设计与规则

一份 YAML 描述一条流程，允许只有质检、只有导出或同时包含两者。输入由宿主提供，规则里无需指定 Photoshop 版本、进程、文件路径或服务地址。[完整示例](../examples/ui/pipeline.yaml)可以通过 `pnpm demo` 运行。

## 运行方式

```text
YAML → parsePipeline ─┐
                      ├→ planPipeline → 检查结果和目标区域
ag-psd.Psd ──────────┘                    │
                            validate + 可选业务质检
                                             │
                        run → 文件名预检 → render → 公共编辑
                                                        ├→ 规格 A → 编码
                                                        └→ 规格 B → 编码
```

| 入口 | 何时使用 | 依赖 |
| --- | --- | --- |
| `planPipeline(pipeline, psd)` | 查看声明式检查结果及每项导出的图层、区域、准备动作 | 已解析的规则与公版 `ag-psd.Psd` |
| `pipeline.validate(psd, options?)` | 独立做结构质检，含输出选择和可选业务质检 | 配置了 `script` 时需注册脚本 |
| `planFiles(pipeline, targets, variables?)` | 已有最终变量时预览文件名与切片数量，命名冲突时抛错 | 调用方提供变量 |
| `pipeline.run(psd, options?)` | 完整执行，先做质检和命名预检，再逐个目标取像素 | 有导出目标时需在 `options.renderer` 提供渲染实例 |

用 `createPipeline(yaml, { scripts })` 创建实例。`options` 可提供 `variables` 和 `documentName`，导出时再提供 `renderer`。质检阶段可以缺少导出命名参数，不会执行 `variables` 钩子或请求像素。结构上已知的空图可以提前处理，实际透明度要在渲染后才能判定。`run` 自带质检，无需先调 `validate`。

## 文档与选择器

```yaml
id: ui-check
version: 1
rules:
  canvas: { width: 1920, height: 1080 }
  layers:
    - { path: 导出/按钮/Btn_R, type: group, visible: true, unique: true }
    - { name: Logo, type: smartObject, required: false, locked: false }
    - inside: { name: 卡片 }
      path: 标题/标题Icon
      empty: false
```

- `id` 用英文字母、数字、下划线、点和连字符。输出的 `id` 在同一条流程内唯一。`name` 可作为流程的中文显示名。
- `name` 在当前文档内递归精确匹配图层名。`path` 从当前文档根开始，按 `/` 逐级匹配。两者选一。图层名本身含 `/` 时可用 `name`。
- `type` 可以是 `group`、`smartObject`、`image`、`shape`、`text`、`unknown`，也可传类型数组。先按位置匹配，再按类型判断。存在同名图层但类型全错时报告错误。
- `required` 默认为 `true`。设为 `false` 时，缺失可以跳过，存在时仍需满足其他断言。`unique` 默认为 `true`，设为 `false` 时只选图层面板深度优先顺序中的首个匹配项。
- `visible`、`locked`、`empty` 省略时不检查。`visible` 指图层自己的开关。要求检查的状态未提供时返回 `unsupported`。
- `within` 给出单个组定位条件，只查该组的严格后代；`excludeSubtrees` 是定位条件数组，排除各根自身及全部后代。二者均从当前文档根解析，包含隐藏项且必须存在、唯一；`within` 还要求是组。定位条件只允许 `name` 或 `path` 二选一，可附 `ref: { indices, id? }` 精确约束序号与唯一原始 ID；`ref` 失效时报 `SCOPE_REF_MISMATCH`，不会按名称或 ID 回退。范围按数字逐级序号比较，重复或重叠的排除幂等。
- `effectiveVisibleOnly` 默认关闭。设为 `true` 后仅保留自身及当前文档内所有父组开关都打开的项；祖先位于限定组上方时也计入。位置、边界 `ref`、类型、有效显隐、唯一性、状态断言按顺序处理，前一阶段失败不再尝试后续候选。全隐藏报 `LAYER_HIDDEN`，诊断候选附 `hiddenBy` 指出首个关闭开关；歧义只列进入判重的有效项。旧 `visible` 断言仍只看自身，一开一关且未启用新开关时仍报歧义。透明度和实际像素不参与选择。
- 三个新字段适用于 `rules.layers[]`、`outputs[]`、每步 `inside`、对象式 `with` 和 `prepare[].show/hide`。边界错误不受 `required: false` 或 `unique: false` 豁免。目标和标记各做一次独立选择，共享原始文档索引，不改写文档；标记只给画框，取框失败不会重新选择标记。
- 选择诊断可带 `selection`：`at` 是配置位置（如 `outputs[0].with.within`），`inside` 是出错时已进入的实例引用数组，`candidates` 为完整分段路径、图层引用和可选的 `hiddenBy`，均不含原始节点或像素。进入失败时 `at` 指向失败步骤，`inside` 只含此前成功进入的实例。
- `inside` 显式进入智能对象，支持单个选择器或按顺序进入多级的选择器数组。每进入一级，`path`、`name`、`with` 和 `prepare` 都相对于新的文档解析，外层过滤与开关不传入内层；若要求外层实例有效可见，须在该步显式设置 `effectiveVisibleOnly`。普通查找不会自动跨入智能对象。

## 导出内容和区域

```yaml
id: ui-export
outputs:
  - id: button
    name: Btn_R
    type: group
    with: { name: 标记_Btn_R, visible: false }
    file: "buttons/{name}.png"

  - id: card
    type: smartObject
    path: 导出/卡片
    with: smartObjectCanvas
    file: card.png

  - id: titles
    inside: [{ path: 导出/卡片 }, { name: 内页 }]
    name: 标题
    type: group
    each: { mode: leaves, visibleOnly: true, match: "Icon_*" }
    with: { path: "标记/标记_{name}" }
    file: "titles/{index}_{name}.png"
```

`with` 统一定义画框。标记只提供坐标和尺寸，实际内容始终来自选中的目标。

| `with` 的值 | 画框 |
| --- | --- |
| 省略或 `bounds` | 目标图层的边界 |
| `document` | 当前所在文档的完整画布 |
| `smartObjectCanvas` | 目标智能对象内部的原始画布，需要提供其内部尺寸和对应像素 |
| `{ x: -10, y: 0, width: 512, height: 256 }` | 当前文档中的指定矩形，可超出目标 |
| `标记_Btn_R`、`{ name: 标记_Btn_R }`、`{ path: 导出/标记_Btn_R }` | 以标记图层的边界为准。字符串含 `/` 时按路径处理，关键字同名图层用对象形式 |
| `{ vectorRect: { name: 标记_Btn_R } }` | 以形状标记的矢量矩形为整数画框，不取描边扩出的像素边界 |

对象式标记选择器与 `prepare[].show/hide` 一样从目标所在文档独立选择，不继承目标的范围、类型、开关、`required` 或 `unique`；也接受 `within`、`excludeSubtrees` 和 `effectiveVisibleOnly`。默认包含隐藏项且要求唯一。取框沿用标记 `bounds`；排除子树只影响候选，不会从渲染的素材组中删除子层。

`vectorRect` 外层只能有这一个键，内层仍是完整的选择器，可写 `{ name: 框_{name} }` 或路径并带上述范围字段。只有这一分支按形状层已启用的矢量蒙版路径（四条直边、控制点与锚点重合、闭合且无布尔运算）和可选的原始矩形/四角描述取框；填充、描边、效果、像素蒙版、图层边界和保存像素都不参与。路径点按 8.24 定点归一化到所属文档宽高，仅接受可由整数边经截断或就近舍入写入的编码；原始边与路径冲突、含小数或无法唯一判定时拒绝。详见[矢量画框设计](core/vector-frame.md)。标记不得等于目标或位于目标子树内，否则报 `VECTOR_FRAME_OVERLAP`，避免标记随目标一起合成。几何与定位诊断使用 `VECTOR_FRAME_*` 系列错误码，失败项不生成 target，不回退到图层边界；`UNSUPPORTED` 仍决定整批状态。请求仍只传 `inside/layer/source/area/prepare` 五字段。

批量导出时，`with` 的标记名和路径可用 `{name}` 引用当前子项，对象只在顶层 `name/path` 字面替换。若标记选择器设置 `required: false` 且标记缺失，跳过该项。标记没有成功选中就不调用取框，也不会回退到其他区域；标记歧义或断言错误仍报诊断。

### 保留原稿物理分辨率

输出的 `preservePngResolution: true` 让该目标新编码的 PNG 写入原稿密度对应的 `pHYs` 块，默认关闭，且只接受布尔值、只写在 `outputs[]`。规划时按渲染来源读取所在 `Psd` 的 `imageResources.resolutionInfo`，两轴数值恒按 PPI 处理，显示单位标志不参与换算；`inside` 和 `smartObjectCanvas` 取对应的内层文档，不会回退到外层。资源或文档缺失时每目标一次 `PNG_RESOLUTION_MISSING` 警告并照常导出；资源存在但缺少一轴、数值非法或不能表示为 PNG 整数时报告 `PNG_RESOLUTION_INVALID`，保留目标却不渲染或产出。错误与 `UNSUPPORTED` 同时出现时状态仍为 `unsupported`，仅做质检无需编码或渲染器。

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

缩放、裁切、补边、切片和翻转保持密度；公共编辑与规格编辑累计每遇 90° 或 270° 旋转交换两轴，各分支独立，同分支切片复用结果。WebP、JPEG 以及关闭开关的输出不受影响。`encodeImage(raster, 'png', quality?, { resolution })` 可独立传入 `PixelResolution`（每轴 `{ value, unit: 'PPI' | 'PPCM' }`），`@photoshop-pipeline/image/schema` 的 `pixelsPerMetre` 用于预检，显式无效密度以 `RangeError` 拒绝，非 PNG 传第四参以 `TypeError` 拒绝。已有颜色声明和 RGBA 字节按原序保留，不推断 sRGB；颜色策略归 #5。

### 从组中逐项导出

`each: {}` 默认选择直接子节点。`mode: descendants` 遍历组及后代，`mode: leaves` 只选非组节点。`type` 限定子项类型，`visibleOnly: true` 排除隐藏子节点及隐藏子组中的内容，仍保持从子层起判断的旧语义，不检查容器及其祖先。输出的 `excludeSubtrees` 会剪去枚举中的整支，`effectiveVisibleOnly` 同时约束容器和枚举项，`each.visibleOnly: false` 不撤销后者。遍历保留图层面板顺序，不对枚举结果判重。`each.exclude` 仍只按名称过滤枚举项。

`match` 或 `include` 任选一个，可再用 `exclude` 排除。`Icon_*` 这类通配符匹配整个名字，只把 `*` 当通配符。`'/^icon_[0-9]+$/i'` 使用 RE2 语法，可选 `i` 忽略大小写，最多 512 个字符。表达式不支持前后查找和反向引用，无法编译时会在解析 YAML 时拒绝。

### 空图

默认 `onEmpty: skip` 跳过并给出警告。`error` 阻止整次导出。`export` 保留空图，需要已知且有正面积的画框。图层没有边界时可指定 `with: document`、矩形或标记。PNG 和 WebP 可以保留透明区域，JPEG 会铺白底。

## 图片编辑与命名

```yaml
id: sizes
presets:
  square:
    - trim: true
    - resize: { width: 1024, height: 1024, fit: contain, position: { x: left, y: center } }
outputs:
  - id: art
    name: Art
    with: bounds
    edit:
      - crop: { left: "5%", right: "5%" }
    variants:
      - file: "{name}.webp"
        quality: 90
        edit: [{ preset: square }]
      - file: "tiles/{name}_{part}.png"
        edit:
          - split: { columns: 2, rows: 2 }
```

每项输出选择 `file` 或 `variants`。每个目标只请求一次渲染，按顺序执行公共 `edit`，各规格再独立处理。`presets` 只包含具体编辑操作。图片编辑不执行自定义脚本。

| 操作 | 含义 |
| --- | --- |
| `crop` | 使用 `x/y/width/height` 或需要裁掉的 `top/right/bottom/left`。数值为像素，百分比按当前轴换算，取整后不能越界 |
| `resize` | 可给单边、双边或 `scale` 比例。单边自动等比。双边通过 `fit` 选择缩放策略 |
| `canvas` | 指定画布宽高，保持内容尺寸。可透明补边或裁去超出的部分 |
| `trim` | `true` 按非零 alpha 的最小矩形收紧四边；也可用 `{ left: true, top: true, right: true, bottom: true }` 的任意非空真值组合只收紧指定边，省略的边保留当前边界。扫描只看 `A != 0`（Alpha 1 计入，透明像素的 RGB 原样保留），分别取四个极值决定半开裁切矩形；全透明图返回同尺寸的独立副本，不修改或共享源像素 |
| `padding` | 四边统一或分别补透明边，支持像素和百分比 |
| `rotate`、`flip` | 顺时针旋转 90、180、270 度，或按 `horizontal`、`vertical` 翻转 |
| `background`、`opacity` | 背景色使用带引号的 `"#RRGGBB"` 或 `"#RRGGBBAA"`。透明度为 0 到 1 的乘数 |
| `split` | 指定 `rows` 和或 `columns`，从左到右、从上到下切分。后续步骤分别处理每张图 |

`contain` 默认完整放入指定画布，`cover` 铺满后裁切，`stretch` 强制拉伸。`inside` 和 `outside` 分别按短比例、长比例等比缩放，直接保留缩放后的图像尺寸。允许放大和缩小。

`contain`、`cover` 和 `canvas` 的 `position` 可以只指定一个轴。`x` 支持 `left/center/right`，`y` 支持 `top/center/bottom`，未指定的轴居中。定位相对输出画布。若要让内容紧靠左边且原图已有透明边，先执行 `trim`。

裁边以当前这一步的输入宽高为准，只复制矩形内的 RGBA，不改变计划画框，也不改变保留像素的颜色。像素坐标按裁掉的左、上距离平移：四边裁切时原像素 `(2,2)` 变为 `(0,1)`；保留左、上边界时才保持原局部坐标。渲染器仍按完整画框返回一次像素，编辑在编码前对最终 Raster 生效，产物尺寸取裁后的宽高。

零解码只适用于 **Raster 输入 + 内存渲染器** 的编辑导出区间：裁边本身不增加编解码，但 `image(bytes).trim(...).png()` 会为字节输入执行一次输入解码，嵌入 PNG/JPEG 原画布也可能由宿主解码。编码仍是一次产物一次编码。要按原稿坐标放回目标时，用 `with: document` 并只裁右边和下边：

```yaml
id: artwork
outputs:
  - id: title
    name: 标题
    with: document
    edit:
      - trim: { right: true, bottom: true }
    file: title.png
```

链式 API 用 `image(frame).trim({ right: true, bottom: true }).png()`；`trim()`、`trim(true)`、`trim: true` 与显式四边等价。对象只接受四个边字段的字面量 `true`，至少选一边，顺序无关，不提供反向选边。旧配置、预设、规格编辑和 `applyEdits` 共用同一校验与执行逻辑，非法对象在解析或求值时拒绝，不回退到四边。先铺不透明背景再裁不会收紧边界；先裁再铺只覆盖裁后区域。裁后 `split` 按新尺寸分片，裁前 `split` 则逐片求界。空图策略判定的是渲染帧，编辑之后产生的透明图或空片不再触发 `onEmpty`。

文件扩展名决定编码格式，支持 `.png`、`.jpg`、`.jpeg`、`.webp`。JPEG 和 WebP 的 `quality` 为 0 到 100 的整数，默认 90。模板中的 `{id}` 是输出 ID，`{name}` 是实际目标名，`{index}` 是这一批中从 1 开始的序号，`{part}` 是当前规格从 1 开始的切片序号。模板用 `/` 分目录，变量值不能含路径分隔符。预检拒绝路径穿越、无效文件名、忽略大小写及 Unicode 规范化后重名、文件与目录冲突。

图片 SDK 也能单独运行。

```js
import { image } from '@photoshop-pipeline/image'

export async function thumbnail(bytes) {
  return image(bytes)
    .trim()
    .resize({ width: 1024, height: 1024, fit: 'contain', position: { x: 'left', y: 'center' } })
    .webp(90)
}
```

## 宿主接入边界

1. **文档** 由调用方提供公版 `ag-psd` 的 `Psd`。可参照[示例文档](../examples/ui/document.mjs)。规划按图层面板顺序生成定位引用，包含当前文档内逐级的同级序号，以及唯一时的原始 ID。智能对象通过 `inside` 从外到内定位，每一级使用自己的文档。运行期间保持文档版本一致，修改后重新规划。
2. **渲染** 用 `createRenderer({ render(request) { ... } })` 创建实例并传给 `pipeline.run(psd, { renderer })`。`request` 含目标引用、`inside`、`source`、`area` 和 `prepare`。`render` 返回恰好符合 `area` 的隔离像素，格式为 `{ width, height, data: Uint8ClampedArray }`，按行排列的非预乘 Alpha RGBA8。单边至多 32768，最多一亿像素。已有分层图片时可用 [placeRaster](../packages/runtime/src/rasters.ts) 计算与画框的交集和透明补边。`smartObjectCanvas` 应提供内部画布的完整像素。
3. **准备动作** 写在 `prepare` 数组中，可按序使用 `{ show: { name: 标题 } }`、`{ hide: { name: 水印 } }`、`{ merge: true }`、`{ convertToSmartObject: true }`。规划将选择器解析为图层引用，由具体实现执行。缺少能力时抛 `UnsupportedRenderError`。[PSD 引擎适配](../packages/ag-psd/README.md)支持显示和隐藏，合并与转智能对象返回 `unsupported`。
4. **脚本** 由 `script: ./rules.mjs` 引用。[业务钩子](../examples/ui/rules.mjs)可导出 `validate({ psd, variables, documentName })` 返回诊断数组，或 `variables({ psd, variables, documentName })` 返回字符串、有限数值组成的对象。两者都允许异步。传入的文档信息是只读副本。导出变量先合入调用参数，再由脚本同名结果覆盖，内置模板变量优先级最高。浏览器通过 `createPipeline(yaml, { scripts: { './rules.mjs': hooks } })` 显式注册。Node 从 `@photoshop-pipeline/runtime/node` 导入 `loadTrustedPipeline(path)`，仅允许目录内的 MJS 入口。脚本拥有运行进程的权限，必须信任脚本和其依赖。

## 失败处理与验证

YAML 语法、未知规则字段或无效输入结构会抛出解析异常。合法输入的执行结果用 `succeeded`、`rejected`、`unsupported`、`failed` 区分成功、规则或命名拒绝、缺少能力、实际执行失败。诊断包含机器可读的 `code`，适用时附输出、图层 ID、路径和 `selection` 定位信息。普通选择错误为 `rejected`，含 `UNSUPPORTED` 时为 `unsupported`。任何失败都返回空产物数组，调用方应在成功后再落盘。外部脚本或渲染器自己的副作用由调用方管理。

通过 `pnpm check` 验证规则、边界和跨端结果。适配层的定位与隐显规则由内置样例覆盖。`run` 可传 `color: { mode: 'strict' | 'report', untagged?: 'assume-srgb' }` 启用颜色准入：同一目标只请求一次渲染，按随像素返回的颜色状态决定是否写 `sRGB` 块并在 `result.colors` 留下逐目标记录；`TEXT_BLOCKED`、`COLOR_CONVERSION_FAILED` 或返回像素附带的失败回执与文字证据在同次调用内共同处理，失败时清空全部产物。联合正/负例见[最终集成回归](../packages/runtime/test/integration-1-6.test.mjs)。图层效果、智能对象变换、真实字体选字及 Photoshop 的像素一致性需要应用接入自有引擎后另行对照验收。
