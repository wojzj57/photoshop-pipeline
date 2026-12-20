# photoshop-pipeline

用一份 YAML 定义一个 PSD 质检与切图流程。传入公版 `ag-psd` 的 `Psd`，即可检查文档、定位目标和计算导出区域。应用实现 Pipeline 规定的渲染方法后，可在 Node.js 或浏览器中生成 PNG、JPEG、WebP。

可以用内存渲染器运行示例；渲染方法由应用实现，Pipeline 不绑定具体宿主。[PSD 引擎适配](packages/ag-psd/README.md)帮助接入 PhotoCraft、Photoshop UXP 等自有引擎。

## 跑一次切图

使用 Node.js 22 或更高版本和 pnpm 11，在仓库根目录执行以下命令。

```sh
pnpm install --frozen-lockfile
pnpm demo
```

[示例 YAML](examples/ui/pipeline.yaml) 配合[示例文档](examples/ui/document.mjs)和[业务脚本](examples/ui/rules.mjs)，由[示例程序](examples/run.mjs)生成模拟图层像素，输出到 `dist/demo/`。可以先改 `position.y` 为 `top`，重跑并比较大图的垂直位置。

| 输出 | 尺寸 | 分别验证的规则 |
| --- | --- | --- |
| `春日/Btn_R.png` | 120 × 60 | 用隐藏标记确定范围，只画按钮 |
| `春日/Btn_R_large.webp` | 1024 × 1024 | 复用同一次渲染，等比缩放并靠左、垂直居中 |
| `icons/Icon_Sun.png` 和 `icons/Icon_Moon.png` | 64 × 64 | 逐项导出组内图层，按插值匹配形状标记并按矢量几何取框 |
| `title/标题Icon.png` | 160 × 80 | 进入智能对象，在内部文档中按路径查找目标 |

## 最小规则

```yaml
id: right-button
rules:
  canvas: { width: 1920, height: 1080 }
outputs:
  - id: button
    name: Btn_R
    type: group
    with: { name: 标记_Btn_R }
    file: "buttons/{name}.png"
```

`name` 选中内容，`with` 确定画框。上面的按钮大小为 80 × 40，左上角在标记内偏移 10 × 10。输出保留这个偏移和四周透明区域。完整语法、默认值和接入约定见[离线 Pipeline 设计与规则](notes/offline-pipeline.md)。

形状标记的描边会让保存像素比矢量矩形各多一像素。要按形状几何取整数画框，显式写 `with: { vectorRect: { name: 标记_Btn_R } }`：内层仍是普通选择器，外层只允许这一个键。省略时旧写法一律取标记图层边界。几何、定点量化和拒绝诊断见[矢量画框设计](notes/core/vector-frame.md)。

## 使用 SDK

先执行 `pnpm build`。在工作区内可从以下包分别引入功能。

| 包 | 用途 |
| --- | --- |
| [`@photoshop-pipeline/core`](packages/core/src/index.ts) | 解析 YAML，检查公版 ag-psd 文档并生成导出计划 |
| [`@photoshop-pipeline/image`](packages/image/src/index.ts) | 独立图片编辑 SDK，使用 jSquash 和 WASM |
| [`@photoshop-pipeline/runtime`](packages/runtime/src/index.ts) | 执行质检、文件名预检、渲染、图片处理与编码 |
| [`@photoshop-pipeline/ag-psd`](packages/ag-psd/README.md) | 将应用提供的 PSD 引擎适配为 Pipeline 的渲染方法 |

```js
import { readPsd } from 'ag-psd'
import { createPipeline, createRenderer } from '@photoshop-pipeline/runtime'

// renderRequest 由应用实现，返回与 request.area 等宽高的 RGBA 像素。
export async function exportButtons(yamlText, bytes, renderRequest) {
  const psd = readPsd(bytes, { useRawData: true, skipCompositeImageData: true, skipThumbnail: true })
  const renderer = createRenderer({
    render: (request) => renderRequest(psd, request),
  })
  return createPipeline(yamlText).run(psd, { renderer })
}
```

只需质检时，调用 `await createPipeline(yamlText).validate(psd)`，无需创建渲染器。结果提供 `status`、`diagnostics`、`targets` 和 `artifacts`。运行成功的每个产物都包含相对文件名、图片尺寸、媒体类型和二进制数据，由调用方决定如何保存。完整的渲染方法约定见[渲染接口设计](notes/psd-renderer.md)。

输出可加 `preservePngResolution: true`，把原稿 PPI 写入新编码 PNG 的 `pHYs` 块；旋转按编辑累计交换两轴，非 PNG 和关闭时不受影响。来源、预检与失败诊断见[保留原稿物理分辨率](notes/offline-pipeline.md#保留原稿物理分辨率)。独立编码可传 `encodeImage(raster, 'png', quality, { resolution })`。

浏览器可通过 HTTP 静态托管整个 `dist/browser/`，从 `pipeline.mjs` 导入上面的 API。保留同级 `wasm/` 目录，或在第一次处理图片前调用 `configureImageCodecs({ wasmBaseUrl })` 指定资源位置。Worker 的使用方式见[浏览器测试](scripts/test-browser.mjs)。

需要接入自有 PSD 引擎时，浏览器另行加载同目录的 `ag-psd.mjs`，Node 应用从 `@photoshop-pipeline/ag-psd` 导入 `psdRenderer`。引擎由应用提供，接口见[PSD 引擎适配](packages/ag-psd/README.md)。

脚本需要显式注册。Node 专用的 `loadTrustedPipeline` 会执行本地 MJS，仅用于可信目录。网页中应由应用预先注册允许使用的脚本。

## 检查

```sh
pnpm test
pnpm exec playwright install chromium
pnpm check
```

`pnpm test` 构建并运行 Node.js 测试。已安装 Playwright 对应的 Chromium 时可跳过安装命令。`pnpm check` 还会比较 Node.js、Chromium 页面和 Web Worker 的解码像素与 PNG 编解码次数、#6 受控文字证据契约的诊断与产物，并运行离线示例。测试专用的包装构建会记录真实 jSquash PNG 调用，验证一次链式导出零解码、一次编码，N 张产物零解码、N 次编码，并以同一受测模块的 `decodeImage` 作解码计数正对照；生产 API 不含计数开关。
