// Shared controlled-engine scenario for Node, the browser page and the module
// Worker. The `sdk` module is a tiny cross-end façade injected by each host.
// No real font or host engine is involved: reports are explicit contract values.
export function picture(width, height) {
  return { width, height, data: new Uint8ClampedArray(width * height * 4).fill(200) }
}

export function textDocument() {
  return {
    width: 100,
    height: 20,
    children: [
      {
        id: 10,
        name: 'Group',
        children: [
          {
            id: 11,
            name: 'Title',
            left: 0,
            top: 0,
            right: 20,
            bottom: 10,
            text: { text: 'Title', style: { font: { name: 'Face-A' } } },
            imageData: picture(20, 10),
          },
          {
            id: 12,
            name: 'Sub',
            left: 20,
            top: 0,
            right: 40,
            bottom: 10,
            hidden: true,
            text: { text: 'Sub', style: { font: { name: 'Face-B' } } },
            imageData: picture(20, 10),
          },
        ],
      },
    ],
  }
}

export async function runTextScenario({ psdRenderer, parsePipeline, createPipeline }) {
  const psd = textDocument()
  const cases = []
  const record = async (id, yaml, respond) => {
    let calls = 0
    const engine = {
      render(_target, options) {
        calls++
        return respond(options)
      },
    }
    const result = await createPipeline(parsePipeline(yaml)).run(psd, {
      renderer: psdRenderer(psd, engine),
    })
    cases.push({
      id,
      calls,
      status: result.status,
      codes: result.diagnostics.map((d) => [d.code, d.outputId, d.layerId, d.text?.layer?.indices ?? null]),
      artifacts: result.artifacts.map((a) => a.name),
      text: result.diagnostics.map((d) => d.text ? { inside: d.text.inside, layer: d.text.layer } : null),
    })
  }

  const yaml = 'id: t\noutputs: [{id: one, name: Group, with: document, file: g.png}]'
  await record('cached', yaml, (options) => ({
    ...picture(options.text.window.width, options.text.window.height),
    text: options.text.candidates.map((candidate) => ({ key: candidate.key, state: 'cached' })),
  }))
  await record('noReport', yaml, (options) => picture(options.text.window.width, options.text.window.height))
  await record('substituted', yaml, (options) => {
    throw Object.assign(new Error('blocked'), {
      code: 'TEXT_BLOCKED',
      text: [{ key: options.text.candidates[0].key, state: 'redrawn', complete: true,
        fonts: [{ state: 'substituted', requested: 'Face-A', actual: 'Face-C' }] }],
    })
  })
  return { cases }
}
