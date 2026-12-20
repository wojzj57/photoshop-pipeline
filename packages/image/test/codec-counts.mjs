// Test-only harness: build the real image/runtime modules with wrapped jSquash
// PNG encode/decode functions so codec calls inside a test build are countable.
// Production sources and the public browser bundle are untouched.
import { build } from 'esbuild'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, relative, resolve } from 'node:path'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname } from 'node:path'

const root = resolve(import.meta.dirname, '../../..')
const packageImage = resolve(root, 'packages/image')
const srcDir = resolve(packageImage, 'src')
const pngEncode = resolve(packageImage, 'node_modules/@jsquash/png/encode.js')
const pngDecode = resolve(packageImage, 'node_modules/@jsquash/png/decode.js')
const jpegEncode = resolve(packageImage, 'node_modules/@jsquash/jpeg/encode.js')
const imageSrc = resolve(srcDir, 'codecs.ts')
const requireImage = createRequire(resolve(packageImage, 'package.json'))

/**
 * Resolve the ESM entry of wasm-feature-detect from a WebP encoder's own
 * location. Shared by the counted build and its alternate-layout regression so
 * the test exercises the exact production parsing logic, not a copy of it.
 */
export function resolveFeatureDetectEsm(encoderPath = requireImage.resolve('@jsquash/webp/encode.js')) {
  const requireWebp = createRequire(encoderPath)
  const manifest = requireWebp.resolve('wasm-feature-detect/package.json')
  const pkg = JSON.parse(readFileSync(manifest, 'utf8'))
  const esm = pkg.exports?.['.']?.import?.default ?? pkg.exports?.['.']?.browser ?? pkg.module
  if (!esm) throw new Error('wasm-feature-detect has no ESM entry')
  return resolve(dirname(manifest), esm)
}

const featureDetectEsm = resolveFeatureDetectEsm()

const EMPTY_COUNTS = () => ({ encode: 0, decode: 0, jpegEncode: 0, inputs: [], outputs: [], encoded: [] })

const wrapper = (kind, specifier) => `
import * as original from ${JSON.stringify(specifier)}
export * from ${JSON.stringify(specifier)}
export default async function (...args) {
  let counts = globalThis.__pngCodecCounts
  if (!counts) counts = globalThis.__pngCodecCounts = { encode: 0, decode: 0, jpegEncode: 0, inputs: [], outputs: [], encoded: [] }
  counts.${kind}++
  const tag = ${JSON.stringify(kind === 'jpegEncode' ? 'jpeg' : kind === 'encode' ? 'png' : 'decode')}
  const value = await original.default(...args)
  counts.encoded.push(tag)
  if (${JSON.stringify(kind)} === 'encode') counts.inputs.push([args[0]?.width, args[0]?.height])
  else if (${JSON.stringify(kind)} === 'jpegEncode') counts.inputs.push([args[0]?.width, args[0]?.height])
  else counts.outputs.push([value.width, value.height])
  return value
}
`

/**
 * Build a test-only ESM bundle exporting the whole SDK with PNG codecs wrapped.
 * Every call owns a fresh temporary directory for its entry, shims and output;
 * nothing is written into src/, the repo root or dist/browser. Initialization is
 * inside the try so failures still clean up. `onLoad` virtual modules replace the
 * PNG and JPEG codec imports in a copy of the real codecs.ts source.
 *
 * With `fullChain`, the ag-psd adapter is added to the same single bundle graph,
 * so every diagnostic class keeps one identity while the codecs are counted.
 */
export async function buildCountedSdk(options = {}) {
  const dir = await mkdtemp(join(options.tempRoot ?? tmpdir(), 'pipeline-codec-counts-'))
  const outfile = resolve(dir, 'sdk.mjs')
  const entry = resolve(dir, 'entry.mjs')
  try {
    if (options.failDuringInit) throw new Error('Injected initialization failure')
    const encodeShim = resolve(dir, 'png-encode.mjs')
    const decodeShim = resolve(dir, 'png-decode.mjs')
    const jpegShim = resolve(dir, 'jpeg-encode.mjs')
    const codecsShim = resolve(dir, 'codecs.ts')
    const encodeSpecifier = pngEncode.replace(/\\/g, '/')
    const decodeSpecifier = pngDecode.replace(/\\/g, '/')
    const jpegSpecifier = jpegEncode.replace(/\\/g, '/')
    await writeFile(encodeShim, wrapper('encode', encodeSpecifier))
    await writeFile(decodeShim, wrapper('decode', decodeSpecifier))
    await writeFile(jpegShim, wrapper('jpegEncode', jpegSpecifier))
    const codecsSource = (await readFile(imageSrc, 'utf8'))
      .replace("'@jsquash/png/encode.js'", JSON.stringify('./png-encode.mjs'))
      .replace("'@jsquash/png/decode.js'", JSON.stringify('./png-decode.mjs'))
      .replace("'@jsquash/jpeg/encode.js'", JSON.stringify('./jpeg-encode.mjs'))
    await writeFile(codecsShim, codecsSource)
    await writeFile(
      entry,
      [
        resolve(srcDir, 'index.ts'),
        resolve(root, 'packages/core/src/index.ts'),
        resolve(root, 'packages/runtime/src/index.ts'),
        ...(options.fullChain ? [resolve(root, 'packages/ag-psd/src/index.ts')] : []),
      ]
        .map((file) => `export * from ${JSON.stringify(file.replace(/\\/g, '/'))}`)
        .join('\n') + `
export const emptyCounts = ${JSON.stringify(EMPTY_COUNTS())}
export function snapshot() {
  const c = globalThis.__pngCodecCounts ?? emptyCounts
  return { encode: c.encode, decode: c.decode, jpegEncode: c.jpegEncode, inputs: [...c.inputs], outputs: [...c.outputs], encoded: [...c.encoded] }
}
export function delta(before, after) {
  return {
    encode: after.encode - before.encode,
    decode: after.decode - before.decode,
    jpegEncode: after.jpegEncode - before.jpegEncode,
    inputs: after.inputs.slice(before.inputs.length),
    outputs: after.outputs.slice(before.outputs.length),
    encoded: after.encoded.slice(before.encoded.length),
  }
}
`,
    )
    // The shim copy of codecs.ts must resolve ./raster.js against the real src
    // directory, so serve it as a virtual module in the src namespace instead.
    await build({
      entryPoints: [entry],
      bundle: true,
      platform: options.platform ?? 'neutral',
      format: 'esm',
      target: 'es2022',
      outfile,
      absWorkingDir: root,
      plugins: [
        {
          name: 'count-png-codecs',
          setup(build) {
            build.onResolve({ filter: /^\.\/codecs\.js$/ }, () => ({ path: codecsShim }))
            if (options.fullChain) {
              // The ag-psd adapter joins the same bundle graph as the SDK, so
              // RenderDiagnosticError and friends have exactly one identity.
              build.onResolve({ filter: /^ag-psd$/ }, () => ({ path: requireImage.resolve('ag-psd') }))
              build.onResolve({ filter: /^@photoshop-pipeline\/runtime$/ }, () => ({
                path: resolve(root, 'packages/runtime/src/index.ts'),
              }))
            }
            build.onResolve({ filter: /^@photoshop-pipeline\/image\/schema$/ }, () => ({
              path: resolve(srcDir, 'schema.ts'),
            }))
            build.onResolve({ filter: /^@photoshop-pipeline\/image$/ }, () => ({
              path: resolve(srcDir, 'index.ts'),
            }))
            build.onResolve({ filter: /^@photoshop-pipeline\/core$/ }, () => ({
              path: resolve(root, 'packages/core/src/index.ts'),
            }))
            build.onResolve({ filter: /^\.\/(png-encode|png-decode|jpeg-encode)\.mjs$/ }, (args) => ({
              path: resolve(dir, args.path.slice(2)),
            }))
            // The #4 codecs.ts also imports the chunk writer and density helpers;
            // their .js specifiers must point at the real TS sources in src/.
            build.onResolve({ filter: /^\.\/(raster|png-chunks|resolution)\.js$/ }, (args) =>
              args.importer === codecsShim
                ? { path: resolve(srcDir, args.path.slice(2, -3) + '.ts') }
                : undefined,
            )
            // The shim lives outside the package, so bare @jsquash imports from
            // it resolve through the image package's own node_modules.
            build.onResolve({ filter: /^@jsquash\// }, (args) =>
              args.importer === codecsShim ? { path: requireImage.resolve(args.path) } : undefined,
            )
            build.onResolve({ filter: /^wasm-feature-detect$/ }, () => ({ path: featureDetectEsm }))
          },
        },
      ],
    })
    return {
      outfile,
      bytes: await readFile(outfile),
      async cleanup() {
        await rm(dir, { recursive: true, force: true })
      },
    }
  } catch (error) {
    await rm(dir, { recursive: true, force: true })
    throw error
  }
}

export function counts() {
  return globalThis.__pngCodecCounts ?? EMPTY_COUNTS()
}

export function snapshot() {
  const c = counts()
  return { encode: c.encode, decode: c.decode, jpegEncode: c.jpegEncode, inputs: [...c.inputs], outputs: [...c.outputs], encoded: [...c.encoded] }
}

export function delta(before, after) {
  return {
    encode: after.encode - before.encode,
    decode: after.decode - before.decode,
    jpegEncode: after.jpegEncode - before.jpegEncode,
    inputs: after.inputs.slice(before.inputs.length),
    outputs: after.outputs.slice(before.outputs.length),
    encoded: after.encoded.slice(before.encoded.length),
  }
}
