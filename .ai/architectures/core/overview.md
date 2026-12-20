# core 模块架构

最后更新 2026-12-18

[解析入口](../../../packages/core/src/index.ts)和[规则模式](../../../packages/core/src/schema.ts)将 YAML 校验为流水线定义。结构质检和导出规划都使用同一个 [planPipeline](../../../packages/core/src/plan.ts)，输入是规则和调用方持有的公版 ag-psd 文档。

## 图层与嵌入文档

[文档索引](../../../packages/core/src/document.ts)按面板顺序遍历原始图层，保留对象引用。规划器根据当前文档的名称和分段路径查找目标。组没有有效边界时使用子层边界并集，包含隐藏子层。输出计划保留[图层引用](../../CONTEXT.md)和画框，供 [runtime](../runtime/overview.md) 生成请求。

智能对象的每个 inside 步骤切换到对应的内层文档。嵌入 PSD 和 PSB 可进入内部图层，PNG 和 JPEG 只提供原始画布。索引先检查[文件头](../../../packages/core/src/headers.ts)，限制深度、内存与展开图层数，同一份嵌入数据可复用解析结果。外链、无法解析的内容和重复的资源 ID 不用于进入内层文档。

[索引测试](../../../packages/core/test/document.test.mjs)和[规划测试](../../../packages/core/test/plan.test.mjs)覆盖顺序、重名、重复 ID、嵌入限制与画框规则。
