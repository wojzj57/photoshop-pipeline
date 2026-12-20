# runtime 模块架构

最后更新 2026-12-18

[createPipeline](../../../packages/runtime/src/index.ts) 从 YAML 或已解析的规则创建流水线。validate 调用 [core](../core/overview.md) 和可选的业务质检脚本，无需渲染器。run 还会计算变量并[预检文件名](../../../packages/runtime/src/outputs.ts)，所有画框和文件名通过检查后再请求像素。

## 渲染方法

[createRenderer](../../../packages/runtime/src/renderer.ts) 接收应用直接实现的 render 方法。请求只含智能对象路径、目标、内容来源、画框和准备动作。按目标隔离请求数据，校验返回值为与画框同尺寸的非预乘 RGBA8。运行时处理空图策略、多规格编辑与编码。失败时返回空产物列表。已有像素可通过 [placeRaster](../../../packages/runtime/src/rasters.ts) 定位和补透明。

具体实现可以使用 [PhotoCraft](../ag-psd/overview.md) 或应用自己的宿主。质检和导出规划不加载宿主 SDK。

## 脚本与文档

调用方注册业务钩子，可通过 [Node 入口](../../../packages/runtime/src/node.ts)加载可信的本地 MJS。脚本获得[只读元数据](../../../packages/runtime/src/script.ts)。调用方在执行期间保持源文档不变，[结构检查](../../../packages/core/src/document.ts)在异步阶段结束时检测图层定位和文档状态变化，不计算像素缓冲区哈希。行为覆盖见[运行时测试](../../../packages/runtime/test/runtime.test.mjs)。
