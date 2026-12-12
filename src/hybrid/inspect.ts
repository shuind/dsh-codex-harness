/** Read-only batch inspection using the same admitted read/grep bindings as run_code. */
import { defineTool } from '@deepseek-ai/dsh-tools'
import { toolErrorMessage } from '@deepseek-ai/dsh-tools/pipeline'
import { fallbackHits, fitWindow, label, searchPage, type Match, type Page, type Range, type Window } from './inspect-output.ts'
import { createHybridDispatch, type HybridDispatchHost } from './subcall-scheduler.ts'

const MAX_RANGES = 16
const MAX_LINES = 2_000
const DEFAULT_CHARS = 16_000
const MAX_CHARS = 40_000
const INSPECT_TIMEOUT_MS = 60_000

type FilePlan = { path: string; spans: Range[]; hits: Match[] }
type Dispatch = ReturnType<typeof createHybridDispatch>

// ripgrep can return `./src/a.ts` or Windows separators for the same request.
// Do not resolve '..' or case-fold paths: those may point at different files.
function fileKey(path: string): string {
  const key = process.platform === 'win32' ? path.replaceAll('\\', '/') : path
  return key.replace(/^(?:\.\/)+(?=[^/])/, '')
}

function rangesFor(lines = '1-200'): Range[] {
  if (lines.length > 512) throw new Error('inspect: too many ranges')
  return lines.split(',').map(token => {
    const match = /^(\d+)(?:\s*-\s*(\d+))?$/.exec(token.trim())
    const start = Number(match?.[1])
    const end = Number(match?.[2] ?? start)
    if (!Number.isSafeInteger(end) || !(start >= 1 && start <= end) || end - start >= MAX_LINES) {
      throw new Error(`inspect: invalid range ${JSON.stringify(token)}; use 1-based lines, at most ${MAX_LINES} per range`)
    }
    return { start, end }
  })
}

function mergeRanges(ranges: Range[]): Range[] {
  const merged: Range[] = []
  for (const { start, end } of ranges.sort((a, b) => a.start - b.start)) {
    const last = merged.at(-1)
    if (last === undefined || start > last.end + 1) merged.push({ start, end })
    else last.end = Math.max(last.end, end)
  }
  return merged.flatMap(({ start, end }) => {
    const pages: Range[] = []
    for (let i = start; i <= end; i += MAX_LINES) pages.push({ start: i, end: Math.min(end, i + MAX_LINES - 1) })
    return pages
  })
}

function planPages(files: Map<string, FilePlan>, context: number): Page[] {
  const pages: Page[] = []
  for (const { path, hits, spans } of files.values()) {
    const windows = hits.map(hit => ({
      start: Math.max(hit.minLine ?? 1, hit.lineNumber - context),
      end: Math.min(hit.maxLine ?? Infinity, hit.lineNumber + context),
    }))
    for (const range of mergeRanges([...spans, ...windows])) {
      const requested = spans.filter(span => span.start <= range.end && span.end >= range.start)
        .sort((a, b) => a.start - b.start)
      const marks = hits.filter(hit => hit.lineNumber >= range.start && hit.lineNumber <= range.end)
      pages.push({ ...range, path, hits: marks, requested, text: fallbackHits(marks) })
    }
  }
  return pages
}

async function readPage(dispatch: Dispatch, page: Page, budget: number): Promise<Window> {
  const { read } = dispatch.functions
  if (!read) throw new Error('read is not active')
  // Even empty numbered rows cost at least three characters. Grep already
  // supplied all mandatory matches, even if the read stops before one.
  const limit = Math.min(page.end - page.start + 1, Math.ceil(budget / 3))
  const result = await read({ file_path: page.path, offset: page.start, limit }) as Window
  if (!Array.isArray(result.lines) || !Number.isSafeInteger(result.totalLines)
    || result.lines.some(line => !Number.isSafeInteger(line?.number) || typeof line.text !== 'string')) {
    throw new Error('expected numbered read lines')
  }
  return result
}

// Give each file a turn before its second window. Only one bounded wave is
// submitted at a time, so exhaustion/cancellation stops further admission.
async function fillPages(dispatch: Dispatch, pages: Page[], notes: string[], maxChars: number, context: number, searched: boolean) {
  const pending = new Map<string, Page[]>()
  let remaining = maxChars - notes.join('\n').length
  for (const page of pages) {
    if (page.text) remaining -= page.text.length + 1
    if (!context && !page.requested.length) continue
    const queue = pending.get(page.path)
    if (queue) queue.push(page)
    else pending.set(page.path, [page])
  }
  const clipped = new Map<Page, Window>()
  let succeeded = searched
  const failures: string[] = []
  const unstarted = () => [...pending.values()].flat().filter(page => page.requested.length)
  while (pending.size) {
    dispatch.signal.throwIfAborted()
    // Reserve room to identify work that could not start. Search-only pages
    // already have their matching lines and do not require a continuation.
    const waiting = [...pending.values()].flat()
    const reserve = waiting.length > 1 && waiting.some(page => page.requested.length) ? 64 : 0
    const available = remaining - reserve
    const widest = Math.max(...[...pending.keys()].map(path => label(path).length))
    const minShare = Math.max(128, 2 * widest + 72)
    if (available < 48 + widest) break
    const slots = Math.min(pending.size, Math.max(1, Math.floor(available / minShare)))
    const share = Math.floor(available / slots)
    const wave: Page[] = []
    for (const [path, queue] of [...pending]) {
      const page = queue.shift()!
      pending.delete(path)
      if (queue.length) pending.set(path, queue)
      wave.push(page)
      if (wave.length >= Math.min(4, slots)) break
    }
    const results = await Promise.allSettled(wave.map(page => readPage(dispatch, page, share)))
    dispatch.signal.throwIfAborted()
    for (const [i, result] of results.entries()) {
      const page = wave[i]!
      if (result.status === 'rejected') {
        const error = `${label(page.path)}:${page.start}: ${toolErrorMessage(result.reason)}`.slice(0, Math.min(share - 1, 300)).toWellFormed()
        failures.push(error)
        remaining -= error.length + 1
        continue
      }
      const before = page.text.length
      const fitted = fitWindow(page, result.value, before + share - 1)
      page.text = fitted.text
      remaining -= page.text.length - before + (before ? 0 : 1)
      if (fitted.clipped) clipped.set(page, result.value)
      succeeded = true
    }
  }
  if (!succeeded) throw new Error([...notes, ...failures].join('\n').slice(0, maxChars).toWellFormed())
  const skipped = unstarted()
  let pendingHint = ''
  if (skipped.length) {
    const first = skipped[0]!
    const suffix = skipped.length > 1 ? ` (+${skipped.length - 1} ranges)` : ''
    const start = Math.max(first.start, first.requested[0]!.start)
    const column = first.requested[0]?.column
    const cursor = `… continue ${label(first.path)}:${start}${column ? ` column=${column}` : ''}${suffix}`
    pendingHint = cursor.length < remaining ? cursor : '… unread file ranges; retry files separately'
    remaining -= pendingHint.length + 1
  }
  // Redistribute unused space from short files without issuing another read.
  for (const [page, result] of clipped) {
    if (remaining < 16) break
    const { text } = fitWindow(page, result, page.text.length + remaining)
    remaining -= text.length - page.text.length
    page.text = text
  }
  return [...notes, ...failures, ...pages.map(page => page.text), pendingHint].filter(Boolean).join('\n')
}

export function createInspectTool(host: HybridDispatchHost) {
  return defineTool({
    timeoutMs: INSPECT_TIMEOUT_MS,
    name: 'inspect',
    description: 'Batch read file ranges and/or search with surrounding lines. Overlaps merge. Returns numbered excerpts; > marks matches.',
    parameters: {
      files: {
        type: 'array',
        items: {
          type: 'object', additionalProperties: false,
          properties: {
            path: { type: 'string', required: true },
            column: { type: 'integer', description: 'Resume first line at returned column' },
            lines: { type: 'string', description: '1-based, e.g. 3,10-40,60-90. Default 1-200. Max 16 ranges total, 2000 lines each.' },
          },
        },
      },
      search: {
        type: 'object', additionalProperties: false,
        properties: {
          pattern: { type: 'string', required: true, description: 'ripgrep regex' },
          path: { type: 'string' },
          include: { type: 'string', description: 'One glob' },
          context: { type: 'integer', description: 'Lines each side, 0-40 (default 3)' },
          offset: { type: 'integer', description: 'Matches to skip' },
          column: { type: 'integer', description: 'Resume within first match at returned column' },
          limit: { type: 'integer', description: '1-16 (default 8)' },
        },
      },
      maxChars: { type: 'integer', description: '512-40000, default 16000' },
    },
    output: {
      schema: { type: 'string' },
      render: (_args, text) => [{ type: 'text', text }],
    },
    async execute({ files = [], search, maxChars = DEFAULT_CHARS }, exec) {
      if (!files.length && !search) throw new Error('inspect: provide files or search')
      if (maxChars < 512 || maxChars > MAX_CHARS) throw new Error('inspect: maxChars must be 512-40000')
      const plans = new Map<string, FilePlan>()
      const plan = (path: string) => {
        const key = fileKey(path)
        let file = plans.get(key)
        if (!file) {
          file = { path, spans: [], hits: [] }
          plans.set(key, file)
        }
        return file
      }
      let count = 0
      for (const file of files) {
        if (!file.path.trim()) throw new Error('inspect: path must not be empty')
        const spans = rangesFor(file.lines)
        if (file.column !== undefined) {
          if (!Number.isSafeInteger(file.column) || file.column < 0) throw new Error('inspect: invalid column')
          spans[0]!.column = file.column
        }
        count += spans.length
        if (count > MAX_RANGES) throw new Error(`inspect: at most ${MAX_RANGES} file ranges`)
        plan(file.path).spans.push(...spans)
      }
      const dispatch = createHybridDispatch(host, exec, exec.signal, search ? ['read', 'grep'] : ['read'])
      dispatch.setBudget(INSPECT_TIMEOUT_MS)
      const { read, grep } = dispatch.functions
      const notes: string[] = []
      let searched = false
      let expansion = 0
      try {
        if (search) {
          const { context = 3, offset = 0, column = 0, limit = 8, ...query } = search
          if (!query.pattern.length || context < 0 || context > 40 || offset < 0 || !Number.isSafeInteger(offset)
            || column < 0 || !Number.isSafeInteger(column) || limit < 1 || limit > 16) {
            throw new Error('inspect: expected a pattern, context 0-40, offset/column >= 0 and limit 1-16')
          }
          try {
            if (!grep) throw new Error('grep is not active')
            const { matches } = await grep(query) as { matches: Match[] }
            if (!Array.isArray(matches) || matches.some(hit => typeof hit?.path !== 'string' || typeof hit.line !== 'string'
              || !Number.isSafeInteger(hit.lineNumber) || hit.lineNumber < 1 || hit.lineNumber > Number.MAX_SAFE_INTEGER - context)) {
              throw new Error('expected numbered grep matches')
            }
            const notice = context && !read ? 'read is not active; showing matching lines only' : ''
            const reserve = files.length ? Math.min(256, Math.floor(maxChars / 4)) : 0
            const page = searchPage(matches, offset, limit, column, maxChars - reserve - notice.length - 1)
            notes.push(page.summary)
            if (page.hits.length && notice) notes.push(notice)
            searched = true
            expansion = read && !page.partial && !column ? context : 0
            for (const hit of page.hits) plan(hit.path).hits.push(hit)
          } catch (error) {
            notes.push(`grep: ${toolErrorMessage(error)}`.slice(0, 240).toWellFormed())
          }
        }
        dispatch.signal.throwIfAborted()
        return await fillPages(dispatch, planPages(plans, expansion), notes, maxChars, expansion, searched)
      } finally {
        await dispatch.close()
      }
    },
  })
}
