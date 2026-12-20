# RFC #3 按边裁切透明像素

2026-12-18 · [Issue #3](https://github.com/wojzj57/photoshop-pipeline/issues/3) · 独立设计审查无阻塞项，尚未实施

**决策**　在 `image` 的 `trim` 步骤中指定要收紧的边。要按原稿坐标放回目标，调用方选择 `with: document`，只裁右边和下边。渲染器仍返回完整画框，编辑器在编码前裁 RGBA，调用方直接使用产物的字节和宽高。

## 调用方式

下面的 YAML 与链式调用使用同一项编辑。示例中的 `frame` 是目标在完整文档画框内的非预乘 RGBA8。

```yaml
id: artwork
outputs:
  - id: title
    name: 标题
    with: document
    onEmpty: error
    edit:
      - trim: { right: true, bottom: true }
    file: title.png
```

```ts
const png = await image(frame).trim({ right: true, bottom: true }).png()
```

- `trim()`、`trim(true)` 和 `trim: true` 都收紧四边。省略整个编辑步骤时不裁边。
- 对象只允许 `left`、`top`、`right`、`bottom`。至少一边为字面量 `true`，省略的边保留原边界，顺序无关。四边都选等价于 `true`。不提供反向的「保留」参数。
- `editSchema` 接受原有 `{ trim: true }` 和新的严格对象形式。`ImagePipeline.trim` 的参数取自 `Extract<Edit, { trim: unknown }>['trim']`，默认值为 `true`。链式方法只追加一步，和 `.edit({ trim: … })`、`applyEdits`、公共编辑、规格编辑及预设共用校验和执行逻辑。
- 保持 YAML 版本 1。旧配置和无参调用行为不变。读取 `Edit` 的 TypeScript 调用方若假设 `edit.trim` 恒为 `true`，需先收窄类型。使用新配置前需升级解析和执行所用的 `image`，旧解析器会拒绝对象。

## 现状与取舍

本工作区以本地 `main` 的 `364b128` 为基线。约定见[离线 Pipeline](../offline-pipeline.md)和[渲染接口](../psd-renderer.md)。以下为该版本的源码依据。

| 位置 | 已有行为与复用点 |
| --- | --- |
| [image 模式](../../packages/image/src/schema.ts#L50)和[链式入口](../../packages/image/src/index.ts#L34) | 仅有 `trim: true` 和无参 `trim()`。`raw()` 对 Raster 直接编辑，只有字节输入需要先解码。 |
| [像素操作](../../packages/image/src/operations.ts#L50) | 已独立求非零 Alpha 的四个极值，全透明时克隆，其他情况用 `crop` 逐行复制。只需让选边影响裁切矩形。 |
| [core 模式](../../packages/core/src/schema.ts#L51)和[文件规划](../../packages/runtime/src/outputs.ts#L54) | 引入同一个 `image/schema`。预设原位展开，只有 `split` 改变计划份数。 |
| [运行入口](../../packages/runtime/src/index.ts#L175)和[exportTarget](../../packages/runtime/src/index.ts#L66) | 已校验画框、处理空图，按公共步骤和分支编辑后逐张编码，从每张最终 Raster 取宽高。 |

只读对照外部 `anemone` 工作区。其 `psd/src/workflow-export.ts` 第 34–50 行的 `finishPng` 先解码 PNG，原点模式扫描 Alpha，有缩减时从 (0,0) 裁切再编码，全透明则报错。`psd/workflows/goldspin/pipeline.yaml` 第 5–13 行中，标题取文档画框，其他项取标记画框。迁移时仅为需要的项声明裁边。示例的 `onEmpty: error` 保留对渲染空图的拒绝策略。若业务还要求检查编辑后的透明度，须单独评估，不能用 `onEmpty` 替代。

选择与 `crop` 同名的边字段，`true` 表示按内容求界，避免引入业务专用的原点模式。固定 `crop` 需要预知像素边界。让渲染器提前裁切会破坏画框校验，也无法让多个规格共享同一帧。继续处理成品 PNG 会重复编解码，并使元数据需要再次处理。

## 像素规则

以**当前这一步**的输入宽高 W、H 为准，坐标从左上角 (0,0) 开始。按行扫描一次，只看第四通道 `A != 0`。Alpha 为 1 的发光像素计入，Alpha 为 0 时忽略 RGB。全透明时直接返回同尺寸、同字节的独立副本。非空时分别求 xmin、ymin、xmax、ymax，按下表确定半开矩形。

| 边界 | 选中 | 未选中 |
| --- | --- | --- |
| L 左 | xmin | 0 |
| T 上 | ymin | 0 |
| R 右，排除 | xmax + 1 | W |
| B 下，排除 | ymax + 1 | H |

复制 `[L,R) × [T,B)`，宽高为 `R−L`、`B−T`。源像素 (x,y) 落在 (x−L,y−T)，保留区域的四通道逐字节不变，包括透明像素的 RGB。不得修改源缓冲或让结果与源共享可写像素。扫描耗时与输入面积成正比，无需 Alpha 掩码或中间 PNG。

**例**　10×8 画框中仅 (2,2)、(6,1)、(3,5) 三点可见，Alpha 依次为 255、1、128。最右点和最下点不同，(6,5) 本身透明。仅收右下得到 **7×6**，三点坐标不变。四边收紧得到 **5×5**，原 (2,2) 移到 (0,1)。取最后一个可见点的 x 会误删发光像素。

## 从计划到产物

1. [规划器](../../packages/core/src/plan.ts#L242)用 `with` 确定 `PlannedTarget.area`。文档画框是当前文档的 (0,0,W,H)，进入 `inside` 后指内层文档。标记、矩形和默认 `bounds` 的原点均相对于各自画框。仅裁右下保留的是输入左上角，无法补回画框外的像素或撤销先前的平移、缩放。
2. `validate` 不取像素，`run` 先预检画框和文件名。`planFiles` 不预测裁后尺寸。每个进入渲染的计划目标只请求一次。[RenderRequest](../../packages/runtime/src/renderer.ts#L5) 仍只含 `inside/layer/source/area/prepare`。渲染器负责隔离目标，返回画框内的可见效果和透明补边。runtime 先校验 RGBA8 与请求等宽高，再处理空图。
3. 依声明顺序执行公共 `edit` 一次。各 `variants[].edit` 独立从公共结果开始。想同时导出全图和裁图，就把 `trim` 只放在裁图分支。预设在引用处执行。先铺不透明背景会使裁边无效，先裁再铺只覆盖裁后区域。缩放后裁切按缩放产生的 Alpha 重新判断。
4. 先裁再 `split` 按新尺寸分片，先 `split` 再裁则逐片求界。[每次分片](../../packages/image/src/operations.ts#L141)按父片现有顺序依次处理，在每个父片内从左到右、从上到下排列。每个规格的 `{part}` 从 1 开始连续编号。编辑产生的透明图或空片保留，不再次触发 `onEmpty`。链式多图继续用 `raw()` 分别取图，单文件编码方法仍拒绝多图。
5. 每个最终 Raster 交给 [encodeImage](../../packages/image/src/codecs.ts#L136) 一次。PNG、JPEG、WebP 共用裁边规则，JPEG 铺白底仍发生在编码时。成功后使用 `Artifact.width/height/data`，不回写 `result.targets[].area`，不新增偏移或尺寸字段。

### 空图与错误

[结构已知为空](../../packages/core/src/plan.ts#L355)且没有准备动作或仅有 `hide` 时，规划阶段可提前处理 `skip/error`，不生成该目标。否则以渲染帧为准。下表假定无其他错误。

| 情况 | 行为 |
| --- | --- |
| 默认或 `skip` | `EMPTY_LAYER` 警告，跳过整个目标及所有规格，继续其余目标。 |
| `error` | `EMPTY_LAYER` 错误，整次 `rejected`，产物为空。 |
| `export` | 仍需有效画框，允许全透明帧进入编辑。单独 `trim` 保持原尺寸，后续编辑仍生效。无可用边界时需显式给出可用画框。 |
| 非法编辑 | 拒绝 `false`、`null`、空对象、含 `false` 的边、未知键、非布尔值和同一步混写多个操作。YAML 或对象在 `parsePipeline` / `createPipeline` 解析时抛错。单独使用 image 时在 `applyEdits` 或链式求值时拒绝 Promise，禁止静默回退到四边。 |
| 无效或过大的计划画框、缺渲染能力 | `unsupported / UNSUPPORTED`。不以事后裁切规避[尺寸限制](../../packages/image/src/raster.ts#L7)。文件名冲突仍在渲染前 `rejected / OUTPUT_NAME`。 |
| 返回帧尺寸或数据错误，裁后无法完成下一步，或编码失败 | `failed / EXPORT_FAILED`，带输出和图层标识。任一目标或规格失败，整次返回空产物，即使先前分支已编码。 |

## 宿主迁移和相邻任务

- 本分支的 [ag-psd 入口](../../packages/ag-psd/src/index.ts#L277) 是 `photoCraftRenderer(psd, engine: PsdRenderer)`，依赖 `ag-psd-renderer`。2026-12-18 只读核对主工作区 `D:/Port/photoshop-pipeline`，其 `packages/ag-psd/src/index.ts` 已改为 `psdRenderer(psd, engine: PsdEngine)`，根与包的 `package.json` 已移除该引擎依赖，`scripts/build.mjs` 仍让适配器与 `pipeline.mjs` 共享模块。此为并行迁移。两边都由适配器将引擎的 raw 像素定位到请求画框。#3 只依赖公共 `Renderer`，不改引擎、依赖或构建入口，不恢复旧绑定。
- [#4](https://github.com/wojzj57/photoshop-pipeline/issues/4) 负责物理分辨率与 pHYs，[#5](https://github.com/wojzj57/photoshop-pipeline/issues/5) 负责颜色转换证据、策略与颜色声明。两者在各自产物编码时使用最终 Raster。裁边不重采样、不改变保留像素的颜色，也不据宽高变化推断缩放、分辨率或颜色状态。相关上下文由相邻任务传递，#3 不读写 PNG 块或修改编码参数。
- SDK 不推断活动、画布尺寸、图层名或 UE 策略，不新增渲染特效、Alpha 阈值、宿主检测或交付后处理。

## 验收矩阵

以下均为后续验证计划。以 10×8 示例为共同样本，给三点不同 RGB，另给 (1,0) 和 (9,7) 非零 RGB、零 Alpha。按手工指定的源矩形逐行比对 RGBA，独立于被测裁边算法。

| 场景 | 预期与证据 |
| --- | --- |
| 入口和兼容 | 链式、直接编辑、YAML 公共步骤、预设和规格均得相同 7×6。旧两种入口及显式四边均得 5×5。不裁为 10×8。非法配置覆盖以上错误表，解析失败时无渲染。 |
| 任意选边 | 枚举 15 个非空子集，以 L=2、T=1、R=7、B=6 替换相应原边。左、上、右、下单选分别为 8×8、10×7、7×8、10×6。核对全部像素及源未变。 |
| 极值与空图 | 右下裁保留 (6,1) 的 Alpha 1 和 (1,0) 的透明 RGB。只在 (0,0) 可见得 1×1，只在 (9,7) 可见得 10×8。全透明时两种裁法都返回独立的 10×8 副本。 |
| 计划与渲染 | 对越出图层边界但在文档内的模拟发光像素做断言。请求和返回计划保持 (0,0,10,8)，产物及 PNG 解码尺寸为 7×6。换成非零原点画框验证局部坐标。渲染器直接返回 7×6 必须失败。 |
| 空图策略 | 结构空图与渲染才确定的空图分别覆盖三种策略，核对调用数、诊断、状态及产物。非空帧经 `opacity: 0` 再裁，即使 `onEmpty: error` 也保留透明产物。 |
| 顺序与分片 | 先铺不透明背景再裁得 10×8，反序得 7×6。右下裁后分两列得 3×6、4×6，先分两列再右下裁得 4×6、2×2。右下裁后分八列应失败。 |
| 连续分片 | 原图在公共步骤分两列，规格内再分两行，最后逐片裁右下。`{part}` 1–4 依次为左上 3×3、左下 4×2、右上 2×2、右下 5×4。末片全透明，保留尺寸和编号。 |
| 多规格 | 一次渲染分别产出原图、右下裁、四边裁。再将右下裁移到公共预设，分支原样和右侧补 1 像素分别得 7×6、8×6。检查命名、顺序、分支隔离及后支失败清空前支。 |
| Node 与浏览器 Worker | 在 [跨端验证入口](../../scripts/test-browser.mjs#L37) 用同一内存渲染器跑链式和 YAML 导出，比较独立期望、原始 RGBA、产物宽高、名称和 PNG 解码像素。Worker 走实际浏览器包。JPEG、WebP 只核对几何与格式。 |

### 如何证明没有二次编解码

1. 在 Node 和 Worker 的测试构建中分别包装 [PNG 编码器和解码器](../../packages/image/src/codecs.ts#L2)，记录真实调用，透传初始化。使用 Raster 输入和内存渲染器，排除 `image(bytes)` 或嵌入源图的输入解码。生产 API 不加计数开关。
2. 只统计一次链式 `.png()` 或 `run` 开始到返回的区间。单张右下裁必须零解码、一次编码，编码输入已为 7×6。成功导出 N 张 PNG 必须零解码、N 次编码，每次输入尺寸与对应产物一致。
3. 保存导出区间的计数快照。随后用**同一受测模块**的 `decodeImage` 回读一张产物，断言解码次数恰好增加 1、编码次数不变，并核对像素。若解码计数不变，说明计数器未覆盖实际调用，该次零解码结论无效。

## 后续实施

1. 在 `packages/image/src/schema.ts`、`index.ts`、`operations.ts` 扩展类型、链式参数和矩形选择。复用扫描与 `crop`，保留严格校验和全透明分支。
2. 在 image 操作、core 解析与规划、runtime 导出用例中落实矩阵。沿用现有预检、空图和编码流程，避免在 runtime 再实现一套裁边。
3. 补齐跨端与编码计数验证，更新离线编辑说明。按实施时的仓库测试规则验证。调用方随后可对所需输出改用声明式裁边，直接消费产物。

独立审查的两项建议已纳入连续分片用例和解码计数正对照。没有待决定的 SDK 接口问题。实际编解码次数留待实施验证，真实宿主能否完整返回画框内越出图层边界的发光像素，需由渲染器单独验收。
