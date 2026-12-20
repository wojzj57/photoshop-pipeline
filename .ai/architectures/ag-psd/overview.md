# PSD 引擎适配

最后更新 2026-12-18

[psdRenderer](../../../packages/ag-psd/src/index.ts) 把调用方注入的 [PsdEngine](../../../packages/ag-psd/README.md#引擎接口) 与当前文档绑定，提供 [runtime](../runtime/overview.md) 规定的渲染方法；包内不创建引擎、不依赖宿主 SDK，引擎与 reader 初始化由应用启动代码负责。

实现沿 inside 路径在 [core 文档索引](../core/overview.md)内定位目标，用临时文档隔离并筛选准入资源，智能对象原始画布读取内嵌内容；引擎输出原始 RGBA 后保留像素原点，调用 runtime 的定位函数完成固定画框。浏览器的[构建入口](../../../scripts/build.mjs)让适配模块与主入口共享读取器、编解码器和错误类型。

契约见[接入说明](../../../packages/ag-psd/README.md)。独立测试入口：[适配测试](../../../packages/ag-psd/test/render.test.mjs)、[Node 接入回归](../../../packages/ag-psd/test/canvas-init.test.mjs)、[浏览器测试](../../../packages/ag-psd/test/browser.mjs) 与[矢量画框共享场景](../../../packages/ag-psd/test/vector-frame-cross-platform.mjs)；余者见[验证说明](../../../packages/ag-psd/README.md#验证)。
