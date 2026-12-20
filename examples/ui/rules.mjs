// Business hooks receive a read-only document and caller-supplied filename.
export function validate({ documentName }) {
  if (documentName?.startsWith('活动_')) return []
  return [{ code: 'DOCUMENT_NAME', severity: 'error', message: '文档名需要以“活动_”开头' }]
}

export function variables({ documentName }) {
  return { theme: documentName.replace(/^活动_/, '').replace(/\.psd$/i, '') }
}
