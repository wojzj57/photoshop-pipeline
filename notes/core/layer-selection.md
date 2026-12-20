# RFC #1　图层选择范围与有效可见性

2026-12-18 · 设计提案 · [Issue #1](https://github.com/wojzj57/photoshop-pipeline/issues/1) · 适用于 `@photoshop-pipeline/core`

**决定**　在现有选择器上增加 `within`、`excludeSubtrees` 和 `effectiveVisibleOnly`。先在当前文档内限定范围、类型和有效可见性，再对留下的候选判定唯一性，最后检查选中层的状态。目标和标记各执行一次独立选择，共享原始文档索引。

## 一份文档，两次选择

下面按面板从上到下列出各层。方括号内是从当前文档根开始的零基序号。未标注的开关均打开，示例中各叶层都有有效边界。

```text
[0]       版面
[0,0]       辅助                 关
[0,0,0]       定位
[0,0,0,0]       图标             形状标记，关
[0,1]       图标                 隐藏副本，关
[0,2]       备份                 关
[0,2,0]       旧版
[0,2,0,0]       图标             自身开
[0,3]       正式
[0,3,0]       图标               自身开
[1]       存档
[1,0]       辅助
[1,0,0]       图标
```

```yaml
id: icons
outputs:
  - id: icon
    name: 图标
    within: { name: 版面 }
    excludeSubtrees: [{ path: 版面/辅助 }]
    effectiveVisibleOnly: true
    with:
      name: "{name}"
      within: { path: 版面/辅助 }
    file: icon.png
```

目标查询在范围内得到三个素材。自身关闭的副本和祖父组关闭的旧版被筛掉，留下 `[0,3,0]`。标记查询把 `{name}` 展开为“图标”，在指定组的任意深度找到 `[0,0,0,0]`，包括开关关闭的项。计划的 `layer` 指向素材，`marker` 指向标记，普通 `with` 的 `area` 取标记边界。打开整个辅助分支也不影响素材选择。再放入一个同名隐藏标记，只会使标记查询歧义，该项没有计划目标。

仅做质检时可把同样的目标和标记选择器分别放入 `rules.layers`，标记用实际的 `name: 图标`。若要连同逐项插值与画框一起检查，直接对上述定义调用 `validate(psd)`，无需渲染器。

## 现状与范围

本工作区基线为本地 `main` 的 `364b128`。以本地源码为准。

| 证据 | 现有行为与约束 |
| --- | --- |
| [schema.ts](../../packages/core/src/schema.ts#L11-L69) · [plan.ts](../../packages/core/src/plan.ts#L85-L157) | 规则、输出、`inside`、对象标记和显隐动作复用选择器字段。现有 `select` 按位置和类型取候选，先判重，再用 `!layer.layer.hidden` 断言自身状态。因此一开一关仍会歧义，隐藏组中的子层仍可能通过 `visible: true`。 |
| [document.ts](../../packages/core/src/document.ts#L146-L214) · [规划索引](../../packages/core/src/plan.ts#L36-L56) | 按面板顺序深度优先遍历，保留原始对象。逐级序号定位，原始 ID 在该文档内有效且唯一时才进入 `LayerRef`。名称和分段路径已有索引。 |
| [批量选择](../../packages/core/src/plan.ts#L203-L236) · [画框](../../packages/core/src/plan.ts#L242-L284) | `each.visibleOnly` 从容器的子节点开始跳过隐藏分支，未检查容器及其祖先。标记经插值、选择后直接取边界。 |
| [规划入口](../../packages/core/src/plan.ts#L309-L389) · [runtime](../../packages/runtime/src/index.ts#L95-L147) | `validate` 和 `run` 都先调用 `planPipeline`。只需在 core 保留一套选择规则。 |

只读参照 Atlas 的 `anemone` 工作区。其 `psd/src/inspect-psd.ts:131–207` 先传播祖先开关，区分缺失、隐藏、歧义，随后单独查像素。`psd/workflows/goldspin/rules.ts:21–39` 在私有解析结果中先取标记，再改写画框和 `psd.children`。`tests/psd/inspect-psd.test.mjs:24–47,80–88,116–125` 覆盖隐藏副本、零透明度祖先和素材组包含标记等情况。这里借用场景，保留 Pipeline 的面板顺序和原始树。

**非目标**　不改变渲染、组边界并集、空图规则或脚本接口。选择不访问像素，不推断透明度、蒙版、效果或合成结果。活动名、图层命名规范、期望尺寸、UE 策略由应用决定。矢量几何归 [#2](https://github.com/wojzj57/photoshop-pipeline/issues/2)。

## 选择器契约

沿用版本 1 和现有入口。YAML 与对象配置共用严格模式，未知字段在解析时拒绝。三个可选字段适用于 `rules.layers[]`、`outputs[]`、每一步 `inside`、对象式 `with` 和 `prepare[].show/hide`。

| 字段 | 省略时 | 指定后 |
| --- | --- | --- |
| `within` | 当前文档全部图层 | 一个组定位条件。仅查其严格后代，递归任意层，不含组自身。 |
| `excludeSubtrees` | 无排除 | 非空定位条件数组。排除各根自身及全部后代。叶层只排除自己。 |
| `effectiveVisibleOnly` | `false`，包含隐藏项 | `true` 仅保留自身及当前文档内所有父组开关都打开的项。 |

**定位条件**只允许 `name`、`path` 二选一，可附 `ref` 作精确约束。名称递归精确匹配，路径始终从当前文档根逐段匹配，限定范围后仍写全路径。名称中有字面量 `/` 用 `name`。定位条件不递归嵌套选择器，不支持 `inside`、状态、插值、`required` 或 `unique`。

- 先在当前文档独立定位 `within`，再按声明顺序独立定位每个排除根。都包含隐藏项，强制存在且唯一。`within` 隐含 `type: group`，排除根允许任意类型。失败即停止本次选择，不放宽范围。目标的 `required: false` 或 `unique: false` 不影响边界。
- 例如两个同级“辅助”组同路径时，`{ path: 版面/辅助, ref: { indices: [0, 1] } }` 只取第二个。未给 `ref` 则报歧义。其结构沿用 `LayerRef`，`indices` 是非空的非负安全整数数组，可选 `id` 是非负安全整数。只在当前文档核对完整序号和给出的唯一 ID，并与名称或路径命中项取交集。不能单凭 ID 定位，也不在引用失效后回退到同名项。位置约束只适用于对应的文档版本，同名且无唯一 ID 的图层重排后需重新确认。
- 在同一文档实例内，若根的 `indices` 逐项等于候选序号的前缀，则候选属于该子树。`within` 还要求候选更深。排除取并集，重复或重叠幂等。与范围无交集的排除子树无影响，排除 `within` 本身或其祖先得到空集。显示路径、字符串前缀、原始 ID 和临时 `layerId` 都不参与祖先判断。

**文档切换**　沿用 [enter](../../packages/core/src/plan.ts#L159-L201)。每步先用自己的条件在所在文档中选智能对象，成功后把其引用追加到 `inside`，切到 `contents`，从新根解析后续条件和显隐。外层过滤与开关不传入内层。若要求外层实例也可见，在该步显式设置 `effectiveVisibleOnly`。普通递归不进入智能对象。两个实例即使[复用同一嵌入索引](../../packages/core/src/document.ts#L109-L115)，对外身份仍是本次根文档中的 `(inside 链, 本层 ref)`。裸 `ref` 没有来源信息，只表示当前文档内的位置约束，不能跨文档传递已解析的边界。

## 匹配顺序与错误

沿用一次规划内的 `WeakMap<IndexedDocument, LayerIndex>`。在 `indexFor` 现有的父先子后遍历中，按深度维护路径与首个关闭开关的引用。根初值为开，子层的有效可见性为 `父级有效可见 && !当前层.hidden`。未设置 `hidden` 视为开。始终从文档根计算，包含 `within` 组和更高的祖先。保留隐藏项及原始序号，查询只过滤命中列表，不改写索引或 PSD。

边界与普通选择共用位置查找、类型过滤和唯一性判断。以下按顺序处理，失败不再尝试下一候选。

| 步骤 | 条件与行为 | 诊断所列候选 |
| --- | --- | --- |
| 1. 位置 | 按 `name` 或分段 `path` 取命中项。边界从当前文档根解析，普通选择套用已解析的包含与排除。没有命中为 `LAYER_NOT_FOUND`。 | 空数组，消息指出实际查询名或路径 |
| 2. 身份 | 仅对附带 `ref` 的边界，在有位置命中时核对。越界、ID 不符或位置与名称不符为 `SCOPE_REF_MISMATCH`。 | 该名称或路径的命中项 |
| 3. 类型 | 沿用单类型或类型数组。有位置命中却无允许类型为 `TYPE_MISMATCH`。 | 类型筛选前的范围内命中项 |
| 4. 开关 | 仅在 `effectiveVisibleOnly: true` 时过滤。类型匹配项全部被隐藏为 `LAYER_HIDDEN`。 | 所有被隐藏的类型匹配项及各自首个关闭开关 |
| 5. 唯一性 | `unique` 默认 `true`，多项为 `AMBIGUOUS_LAYER`。显式 `false` 取筛选后面板深度优先首项。 | 仅列进入唯一性判断的项，按面板顺序 |
| 6. 断言 | 仅检查选中项。`visible` 仍只看自身，`locked`、`empty` 不变。保留 `VISIBLE_MISMATCH`、`LOCKED_MISMATCH`、`EMPTY_MISMATCH` 和状态不可知时的 `UNSUPPORTED`。 | 选中项 |

例如，仅写 `visible: true` 遇到一开一关仍报歧义。若同时写 `effectiveVisibleOnly: true` 和 `visible: false`，先筛选，若选到一项则报 `VISIBLE_MISMATCH`。不会改选隐藏副本。类型正确的隐藏项与类型错误的可见项并存时，结果为 `LAYER_HIDDEN`。

**可选项**　`required: false` 只豁免该选择器自身在范围内缺失。规则跳过本条，输出或 `inside` 跳过依赖项，标记跳过当前导出项且不回退画框，准备动作只跳过该动作。边界错误、类型错误、全隐藏、歧义及断言失败仍报错。

**可定位诊断**　保留 `Diagnostic` 现有字段，为上述选择错误加可选的 `selection`。其中 `at` 为配置位置，如 `outputs[0].with.within` 或 `rules.layers[1].inside[0].excludeSubtrees[1]`，`inside` 为出错时已进入的实例引用数组，`candidates` 为上表中的候选数组。每项含完整分段 `path: string[]` 与 `ref: LayerRef`，全隐藏时另含 `hiddenBy: LayerRef`。路径相同仍能靠序号区分，消息中展示可读路径和序号。示例旧版图标的路径为 `["版面","备份","旧版","图标"]`，`hiddenBy.indices` 为 `[0,2]`。不携带原始节点或像素。

**进入失败**　`inside` 显式指定的类型不符时，仍在类型筛选阶段报告 `TYPE_MISMATCH`。选择成功后，若该层不是智能对象则报 `INVALID_INSIDE`，若智能对象内容不可进入则报 `UNSUPPORTED`。后两者的 `selection.at` 指向失败步骤，`inside` 只含此前成功进入的实例，`candidates` 仅列本步选中的层。失败步骤不追加到实例链。

单个选择失败只阻止依赖它的计划项，保留其他独立项及诊断。runtime 沿用现有汇总，普通选择错误为 `rejected`，含 `UNSUPPORTED` 时为 `unsupported`。预检有错误时不请求像素，产物为空。

## 批量、准备动作与 #2

- **批量**　先按输出选择器唯一确定容器，再用 `each` 枚举。新设的输出排除根也剪去枚举中的整支，输出启用有效可见性时容器和枚举项都要满足它。`each.visibleOnly: false` 不撤销这个要求。旧配置仅设置 `each.visibleOnly: true` 时保留从子层起跳过隐藏分支的行为。`each.exclude` 仍仅按名称过滤枚举项。保留模式、顺序、空列表无错误和原有编号规则，不对枚举结果判重。
- **独立查询**　`prepare.show/hide` 及每个 `with` 均从目标所在文档独立选择，不继承目标的范围、类型、开关、`required` 或 `unique`。规划只读准备前的状态，动作按声明顺序交给渲染器。保留结构已知空图的提前处理及运行时 `onEmpty`。

### 标记选择与取框的交接

在 [resolveArea](../../packages/core/src/plan.ts#L268-L283) 内分开“选标记”和“由标记取框”。保留原有关键字和显式矩形。其余字符串先展开再按是否含 `/` 区分路径和名称，对象只在顶层 `name/path` 字面替换 `{name}`。

1. **#1 选一次**。默认包含隐藏项且独立要求唯一。没有成功选中就不调用取框。成功后交付当前 `Scope`、目标 `IndexedLayer` 和标记 `Located`。取框可直接使用 `scope.document.psd`、`scope.inside`、`target.ref`、`match.layer.layer`、`match.layer.ref` 和路径。保留 `PlannedTarget.marker`、`layer`、`inside`、`area`，无须新增公共查询服务。
2. **普通画框**沿用标记 `bounds`。排除子树只影响候选，无法从[渲染的素材组](../../packages/ag-psd/src/index.ts#L109-L124)中删除子层。保持既有组导出行为。
3. **#2 显式矢量画框**在检查标记像素边界之前分流。为保证标记不参与合成，交由 #2 在取框前复用 #1 的身份比较。若在同一实例内目标等于标记，或目标组是标记的祖先，拒绝该项并指出两者路径。即使标记原先隐藏，也可能被 `prepare.show` 打开。此约束仅针对显式矢量分支。不得按几何可用性二次筛选、重查同名层或静默回退。

### 宿主迁移

本分支 [ag-psd 入口](../../packages/ag-psd/src/index.ts#L277) 是 `photoCraftRenderer(psd, engine: PsdRenderer)`，包清单与根清单引用本地 `ag-psd-renderer`。只读对照主工作区 `D:/Port/photoshop-pipeline` 时，其 `packages/ag-psd/src/index.ts` 已改用 `psdRenderer(psd, engine: PsdEngine)`，两份清单已移除该依赖，`scripts/build.mjs` 缩小了共享读取器导出。该迁移独立进行。两边均由适配器沿 `inside` 和 `layer` 定位。#1 不改适配器、构建或依赖，保持 [RenderRequest](../../packages/runtime/src/renderer.ts#L4-L10) 的五个字段，质检无需引擎。

## 备选与取舍

| 备选 | 取舍 |
| --- | --- |
| 把 `visible` 提前到判重前，或默认只看可见层 | 会改变旧断言、隐藏标记和准备动作。新增显式开关能保留未迁移配置。 |
| 按祖先名或拼接路径排除 | 同名组、同名兄弟、字面量 `/` 和相近前缀会误选。先唯一定位边界，再比较数字序列。 |
| 为目标复制并过滤树，标记另查原树 | 重排面板序号，可能改变重复 ID 判定和组边界。共用原索引只增加每层的显隐信息与命中项的范围比较。 |

## 验收矩阵

下列均为待实施的验证，基准文档见首例。每行变体独立应用。

| 场景 | 预期 |
| --- | --- |
| 原例，另将辅助组和标记都打开 | 两种状态均选中同一对引用。标记只给框，原对象、子数组、顺序、ID 和开关均不变。 |
| 删除版面中的三个素材，保留标记和存档 | `LAYER_NOT_FOUND`，候选为空。可选目标静默跳过。 |
| 关闭正式组，或限定在旧版组内启用有效筛选 | `LAYER_HIDDEN`，分别列出三项或一项。定位到自身或关闭的祖先，即使该祖先在限定组上方。 |
| 打开备份组 | `AMBIGUOUS_LAYER` 只列旧版和正式。设 `unique: false` 取旧版 `[0,2,0,0]`，跳过面板更靠前的隐藏副本。 |
| 只按路径选旧版图标且 `visible: true`，另测同名一开一关 | 前者自身断言通过，后者未启用新开关时仍然歧义。选中后断言失败不改选。 |
| 同路径兄弟组、重复或缺失原始 ID、名称含 `/`、序号 1 与 10 | 歧义列出不同序号。加准确 `ref` 只限定一支，错误 ID 报引用不符。名称与分段路径有别，排除不误伤相似序号。 |
| 嵌套排除、排除自身、越界或非组的 `within` | 整支消失，重叠排除不重复计数。边界缺失、引用失效、类型错误分别可定位，即使目标可选也失败。 |
| 外层和嵌入层同名同 ID，两实例共享内容，多步 `inside` | 不隐式跨文档。只在指定步骤筛外层开关，内层重算范围。两份计划及诊断保留不同实例链。内容不可用仍报 `UNSUPPORTED`。 |
| 分别进入两个共享内层文档的实例，第二步选普通层或不可读智能对象 | 分别报 `INVALID_INSIDE` 或 `UNSUPPORTED`。均指向第二步，已进入链仅含各自第一步，唯一候选为内层所选节点。 |
| 目标允许取首项，辅助组再添一个同名隐藏标记 | 默认标记仍歧义，列出两条标记路径。标记显式允许取首项才按其顺序选择。可选标记缺失跳过，断言错误不跳过。 |
| `each` 容器祖先关闭，另测排除其子树、插值标记及 `prepare.show` | 旧 `each.visibleOnly` 保持原义，新开关能拒绝隐藏容器。排除分支不产生批量项，独立的标记和动作仍能命中其中的层，动作不反向影响选择。 |
| 可选 `prepare.show` 启用有效筛选，后接另一动作 | 缺失只跳过本动作，后续动作保留。存在但全隐藏报 `LAYER_HIDDEN`，该输出不产生计划项。 |
| #2 联合验收，矢量标记等于目标、位于目标组内或被组内动作打开 | 规划在取框前拒绝重叠，质检和运行诊断一致，零渲染。普通标记边界分支不新增此限制。 |
| 自身或祖先透明度为零、全透明像素、结构空层 | 开关全开仍通过可见性筛选，仍参与判重。`empty` 断言或 `onEmpty` 各在原阶段处理。 |
| 非法字段、双重位置、空排除列表、非法序号、递归定位条件 | YAML 和对象解析均拒绝。原有字符串标记、矩形、`bounds`、`document`、`smartObjectCanvas` 保持原义。 |
| 同输入走规则、输出、`planPipeline`、`validate` 与 `run` | 相同查询的选择结果和诊断一致，配置位置按实际入口记录。质检无需宿主，失败零渲染、零产物。批量回归沿用[索引读取次数约束](../../packages/core/test/plan.test.mjs#L256-L290)。 |

## 后续实施顺序

1. 在 `packages/core/src/schema.ts` 补严格定位条件、共享字段与可选诊断结构。先固定旧选择器、非法输入和首例的预期。
2. 在 `packages/core/src/plan.ts` 扩充私有索引，复用 `document.ts` 的引用校验。统一处理边界、候选、断言和实例诊断，接入规则、输出、进入步骤、批量、标记和准备动作。
3. 分离已选标记与取框，把该接口交给 #2。按矩阵覆盖 core 和 runtime，加入公版 ag-psd 读写样例及共享嵌入实例，核对只读性和无宿主质检。再同步离线规则文档。

**开放问题**　#1 无阻塞决策。#2 决定显式矢量取框的配置形式、几何支持范围及失败诊断。若以后需要在渲染组时自动剔除内部标记，需单独定义合成行为。
