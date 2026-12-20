# image 模块架构

最后更新：2026-12-15

`image` 处理 RGBA 像素和 PNG、JPEG、WebP 编解码，供 `core` 的编辑步骤校验和 `runtime` 的导出执行使用。

## 边界与流程

编辑模式约束图像操作的输入，`applyEdits` 按顺序对像素执行编辑。拆分操作可使一次编辑产生多幅图像。`ImagePipeline` 提供相同编辑能力的链式入口。

编解码器和缩放功能加载对应的 WebAssembly 资源。调用方可在首次使用编解码器前配置资源位置，以适应不同运行环境。

## 证据

- [公开入口](../../../packages/image/src/index.ts)
- [编辑模式](../../../packages/image/src/schema.ts)
- [像素操作](../../../packages/image/src/operations.ts)
- [编解码器](../../../packages/image/src/codecs.ts)
