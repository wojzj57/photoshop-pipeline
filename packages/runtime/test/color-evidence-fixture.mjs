// #5 controlled-engine fixture: no real host, no real colour engine.
export const frame = (width = 2, height = 1, fill = [17, 31, 47, 255]) => ({
  width,
  height,
  data: new Uint8ClampedArray(Array.from({ length: width * height }, () => fill).flat()),
})

export const transparent = (width = 2, height = 1) => frame(width, height, [0, 0, 0, 0])

export const doc = (extra = {}) => ({
  width: 4,
  height: 3,
  imageResources: {},
  children: [
    { id: 1, name: 'A', left: 0, top: 0, right: 2, bottom: 1, imageData: frame() },
    { id: 2, name: 'B', left: 0, top: 1, right: 2, bottom: 2, imageData: frame() },
  ],
  ...extra,
})

export const policy = (mode = 'strict', untagged) => ({
  mode,
  ...(untagged ? { untagged } : {}),
})

export const evidence = {
  converted: { state: 'converted', output: 'srgb' },
  already: { state: 'already-srgb', output: 'srgb' },
  untagged: { state: 'untagged', basis: 'source-bytes' },
  unknown: { state: 'unknown', reason: 'missing-evidence' },
  failed: { state: 'failed', reason: 'conversion error', engineCode: 'ICC_X' },
}

export const codes = (result) => result.diagnostics.map((d) => [d.code, d.severity])
