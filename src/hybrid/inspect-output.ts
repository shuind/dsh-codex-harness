/** Stateless inspection pagination. Reserve search hits before allocating optional context. */
export type Range = { start: number; end: number; column?: number }
export type Match = { path: string; lineNumber: number; line: string; minLine?: number; maxLine?: number }
export type Line = { number: number; text: string }
export type Window = { lines: Line[]; totalLines: number }
export type Page = Range & {
  path: string
  requested: Range[]
  hits: Match[]
  text: string
}

// Cursors count UTF-16 code units, but never split an astral character.
function prefix(text: string, length: number): string {
  const end = Math.max(0, length)
  return text.slice(0, end > 0 && end < text.length && /[\uD800-\uDBFF]/.test(text[end - 1]!) ? end - 1 : end)
}

export function label(path: string): string {
  return path.length <= 144 ? path : `${prefix(path, 68)}…${path.slice(-72).toWellFormed()}`
}

function hitText(hit: Match): string {
  return `${label(hit.path)}:${hit.lineNumber}-${hit.lineNumber}\n>${hit.lineNumber}|${hit.line}`
}

export function searchPage(matches: Match[], offset: number, limit: number, column: number, budget: number) {
  // Separate rg invocations can visit files in different orders.
  const ordered = matches.toSorted((a, b) => a.path === b.path ? a.lineNumber - b.lineNumber : a.path < b.path ? -1 : 1)
  const summary = `${matches.length} ${matches.length === 1 ? 'match' : 'matches'}`
  const hits: Match[] = []
  let used = summary.length
  for (const match of ordered.slice(offset, offset + limit)) {
    const { path, lineNumber, line } = match
    const hit: Match = { path, lineNumber, line: hits.length ? line : line.slice(column) }
    const next = offset + hits.length + 1
    const footer = next < matches.length ? `; next offset=${next}` : ''
    const size = hitText(hit).length + 1
    if (used + size + footer.length > budget) {
      if (hits.length) break
      // Even a single matching line can exceed the whole page. Stay on that
      // match and advance within it, rather than silently dropping its tail.
      const cursor = `${summary}; next offset=${offset} column=`
      const preview = prefix(hit.line, budget - cursor.length - 16 - (size - hit.line.length))
      if (!preview) throw new Error('increase maxChars to show the matching line')
      return { summary: cursor + (column + preview.length), hits: [{ ...hit, line: preview }], partial: true }
    }
    used += size
    hits.push(hit)
  }
  const next = offset + hits.length
  // Split overlapping context at page boundaries. Explicit file ranges can
  // still request either side; automatic context will not repeat a neighbor.
  const previous = ordered[offset - 1]
  const following = ordered[next]
  const first = hits[0]
  const last = hits.at(-1)
  if (first && previous?.path === first.path) {
    const minLine = previous.lineNumber + Math.floor((first.lineNumber - previous.lineNumber) / 2) + 1
    first.minLine = minLine
  }
  if (last && following?.path === last.path) {
    const maxLine = last.lineNumber + Math.floor((following.lineNumber - last.lineNumber) / 2)
    last.maxLine = maxLine
  }
  return { summary: next < matches.length ? `${summary}; next offset=${next}` : summary, hits, partial: false }
}

export function fallbackHits(hits: Match[]): string {
  return hits.map(hitText).join('\n')
}

function resume(path: string, start: number, column = 0): string {
  return `… continue ${label(path)}:${start}${column ? ` column=${column}` : ''}`
}

/** A page always fits its reserved hit-only representation. Add file rows in
 * order, then nearby context. Only split a row if no whole file row fits. */
export function fitWindow(page: Page, window: Window, budget: number): { text: string; clipped: boolean } {
  const { totalLines, lines } = window
  const { hits, path, requested } = page
  const title = label(path)
  const marked = new Set(hits.map(hit => hit.lineNumber))
  const explicit: Line[] = []
  const context: Line[] = []
  for (const row of lines) {
    if (marked.has(row.number)) continue
    const range = requested.find(span => row.number >= span.start && row.number <= span.end)
    if (!range) context.push(row)
    else explicit.push(row.number === range.start && range.column ? { ...row, text: row.text.slice(range.column) } : row)
  }
  const lastRead = lines.at(-1)?.number ?? page.start - 1
  const incomplete = requested.find(span => span.start <= totalLines && Math.min(totalLines, span.end, page.end) > lastRead)
  const after = incomplete && Math.max(page.start, incomplete.start, lastRead + 1)
  const mandatory = hits.map(hit => ({ number: hit.lineNumber, text: hit.line }))
  const render = (rows: Line[], cursor?: string) => {
    const all = [...mandatory, ...rows].sort((a, b) => a.number - b.number)
    const first = all[0]?.number
    const output: string[] = []
    if (first !== undefined) {
      output.push(`${title}:${first}-${all.at(-1)!.number}/${totalLines}`)
      let prev = first - 1
      for (const row of all) {
        if (row.number > prev + 1) output.push('…')
        output.push(`${marked.has(row.number) ? '>' : ''}${row.number}|${row.text}`)
        prev = row.number
      }
    } else if (!totalLines) output.push(`${title}:empty/0`)
    if (cursor) output.push(cursor)
    return output.join('\n')
  }
  const full = render([...explicit, ...context], after ? resume(path, after) : undefined)
  if (full.length <= budget) return { text: full, clipped: false }

  const distance = (line: Line) => Math.min(...hits.map(hit => Math.abs(line.number - hit.lineNumber)))
  context.sort((a, b) => distance(a) - distance(b))
  const candidates = [...explicit, ...context]
  let best = ''
  let low = 0
  let high = candidates.length - 1
  while (low <= high) {
    const count = Math.floor((low + high) / 2)
    const next = explicit[count]?.number ?? after
    const column = requested.find(span => span.start === next)?.column ?? 0
    const text = render(candidates.slice(0, count), next ? resume(path, next, column) : undefined)
    if (text.length <= budget) {
      best = text
      low = count + 1
    } else high = count - 1
  }
  if (low <= 1 && explicit.length && !hits.length) {
    const first = explicit[0]!
    const column = requested.find(span => span.start === first.number)?.column ?? 0
    const base = `${title}:${first.number}-${first.number}/${totalLines}\n${first.number}|`
    const end = resume(path, first.number, column + first.text.length)
    const piece = prefix(first.text, budget - base.length - end.length - 1)
    if (piece) best = `${base}${piece}\n${resume(path, first.number, column + piece.length)}`
  }
  return { text: best || page.text, clipped: true }
}
