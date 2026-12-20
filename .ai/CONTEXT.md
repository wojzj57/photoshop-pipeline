# photoshop-pipeline

最后更新 2026-12-18

photoshop-pipeline 根据流水线定义和 PSD 文档规划图层导出并生成图像产物。

## Language

**Pipeline（流水线定义）**:
描述文档检查与导出意图的配置。
_Avoid_: 运行实例、脚本

**Psd（文档）**
调用方通过公版 ag-psd 读取的文档，包含画布和图层树。

**LayerRef（图层引用）**
从当前文档根到目标的逐级面板序号。原始图层 ID 有效且唯一时才附带该 ID。

**Renderer（渲染器）**
应用提供的实现，按 Pipeline 的请求返回单个目标的像素。

**Output（导出定义）**:
流水线中描述目标图层及导出结果的单项意图。
_Avoid_: 导出产物、文件内容

**Artifact（图像产物）**:
运行后得到的已编码图像数据及其文件名与媒体类型。
_Avoid_: 导出定义、图层
