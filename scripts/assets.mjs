import { copyFile, mkdir } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { basename } from 'node:path'

const requireImage = createRequire(new URL('../packages/image/package.json', import.meta.url))
const files = [
  'resize/lib/resize/pkg/squoosh_resize_bg.wasm',
  'png/codec/pkg/squoosh_png_bg.wasm',
  'jpeg/codec/enc/mozjpeg_enc.wasm',
  'jpeg/codec/dec/mozjpeg_dec.wasm',
  'webp/codec/enc/webp_enc_simd.wasm',
  'webp/codec/enc/webp_enc.wasm',
  'webp/codec/dec/webp_dec.wasm',
]

for (const dir of ['packages/image/dist/wasm', 'dist/browser/wasm']) {
  const target = new URL('../' + dir + '/', import.meta.url)
  await mkdir(target, { recursive: true })
  for (const file of files) {
    await copyFile(requireImage.resolve('@jsquash/' + file), new URL(basename(file), target))
  }
}
