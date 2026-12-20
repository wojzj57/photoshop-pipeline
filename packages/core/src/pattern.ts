import { RE2JS } from 're2js'

// Layer filters run on arbitrary names, including in a browser's main thread.
export function compilePattern(pattern: string): (value: string) => boolean {
  if (pattern.length > 512) throw new Error('Layer pattern exceeds 512 characters')
  if (!pattern.startsWith('/')) {
    if (!pattern.includes('*')) return (value) => value === pattern
    const glob = RE2JS.compile(
      pattern
        .split(/\*+/)
        .map((s) => RE2JS.quote(s))
        .join('.*'),
      RE2JS.DOTALL,
    )
    return (value) => glob.matches(value)
  }
  const end = pattern.lastIndexOf('/')
  const flags = pattern.slice(end + 1)
  if (end < 1 || (flags !== '' && flags !== 'i')) throw new Error('Expected /pattern/ or /pattern/i')
  const regex = RE2JS.compile(pattern.slice(1, end), flags === 'i' ? RE2JS.CASE_INSENSITIVE : 0)
  return (value) => regex.test(value)
}
