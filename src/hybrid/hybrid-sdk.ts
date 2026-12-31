/** Deterministic schema-to-SDK renderer for Codex hybrid `run_code` execution. */
import type { ToolSchema } from '@deepseek-ai/dsh-llm'
import type { PtcProgramFormat } from '@deepseek-ai/dsh-ptc-runtime'
import { assertSupportedJsonSchema } from '@deepseek-ai/dsh-tools'
import type { JsonSchemaNode, JsonSchemaScalar } from '@deepseek-ai/dsh-tools'

/** Hybrid SDK projection: model-facing schema plus validated canonical output schema. */
export interface HybridToolSdkSchema extends Readonly<ToolSchema> {
  readonly output: JsonSchemaNode
}

const IDENTIFIER = /^[A-Za-z_$][A-Za-z0-9_$]*$/

function renderKey(name: string): string {
  return IDENTIFIER.test(name) ? name : JSON.stringify(name)
}

function pad(indent: number): string {
  return '  '.repeat(indent)
}

const READ_DEFAULT_LIMIT_PATTERN = /\bDefaults to (\d+)\b/i
const ALREADY_HAS_UPPER_BOUND = /<=|≤|at most|less than or equal|hard max/i

function propertyConstraintHint(node: JsonSchemaNode, toolName?: string, propName?: string): string | undefined {
  if (toolName === 'read' && propName === 'limit') {
    const desc = typeof node.description === 'string' ? node.description : ''
    if (!ALREADY_HAS_UPPER_BOUND.test(desc)) {
      const match = READ_DEFAULT_LIMIT_PATTERN.exec(desc)
      if (match?.[1] !== undefined) return `Hard max: <= ${match[1]} (paginate with offset)`
    }
  }
  return undefined
}

function docLines(description: unknown, indent: number, hint?: string): string[] {
  const base = typeof description === 'string' ? description.replace(/\s+/gu, ' ').trim() : ''
  const combined = base && hint
    ? `${base.endsWith('.') ? base : `${base}.`} ${hint}.`
    : base || (hint ? `${hint}.` : '')
  if (combined.length === 0) return []
  return [`${pad(indent)}/** ${combined.replaceAll('*/', String.raw`*\/`)} */`]
}

function renderScalar(node: JsonSchemaNode, type: string): string {
  const broad = type === 'integer' ? 'number' : type
  if (Object.hasOwn(node, 'const')) return JSON.stringify(node.const as JsonSchemaScalar)
  if (Object.hasOwn(node, 'enum')) {
    return (node.enum as JsonSchemaScalar[]).map(value => JSON.stringify(value)).join(' | ')
  }
  return broad
}

function containsUnion(text: string): boolean {
  return text.includes(' | ')
}

interface RenderOptions {
  compact?: boolean
  aliases?: ReadonlyMap<JsonSchemaNode, string>
}

function renderObjectNode(node: JsonSchemaNode, indent: number, toolName: string | undefined, options: RenderOptions): string {
  const { compact } = options
  const properties = node.properties ?? {}
  const required = new Set(node.required ?? [])
  const keys = Object.keys(properties).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
  if (compact && toolName === 'write') keys.sort((a, b) => Number(b === 'file_path') - Number(a === 'file_path'))
  const lines: string[] = []
  for (const key of keys) {
    const child = properties[key]
    if (child === undefined) continue
    if (!compact) lines.push(...docLines(child.description, indent + 1, propertyConstraintHint(child, toolName, key)))
    const optional = required.has(key) ? '' : '?'
    const value = renderNode(child, indent + 1, undefined, options)
    lines.push(compact ? `${renderKey(key)}${optional}:${value}` : `${pad(indent + 1)}${renderKey(key)}${optional}: ${value};`)
  }
  if (compact && node.additionalProperties !== false && indent > 0) lines.push('[k:string]:JsonValue')
  if (compact) return `{${lines.join(',')}}`
  if (node.additionalProperties !== false) {
    lines.push(`${pad(indent + 1)}[key: string]: JsonValue;`)
  }
  if (lines.length === 0) return '{}'
  return `{\n${lines.join('\n')}\n${pad(indent)}}`
}

function renderNode(node: JsonSchemaNode, indent: number, toolName: string | undefined, options: RenderOptions): string {
  const alias = options.aliases?.get(node)
  if (alias) return alias
  if (Array.isArray(node.oneOf) && node.oneOf.length > 0) {
    return node.oneOf.map(branch => renderNode(branch, indent, undefined, options)).join(' | ')
  }
  switch (node.type) {
    case undefined:
      return 'JsonValue'
    case 'object':
      return renderObjectNode(node, indent, toolName, options)
    case 'array': {
      const itemText = node.items === undefined ? 'JsonValue' : renderNode(node.items, indent, undefined, options)
      return containsUnion(itemText) ? `(${itemText})[]` : `${itemText}[]`
    }
    case 'string':
    case 'number':
    case 'integer':
    case 'boolean':
    case 'null':
      return renderScalar(node, node.type)
    default:
      return 'unknown'
  }
}

/** Render one supported JSON Schema node to TypeScript, degrading invalid schemas safely. */
export function jsonSchemaToTs(schema: unknown, indent = 0, toolName?: string, options: RenderOptions = {}): string {
  try {
    assertSupportedJsonSchema(schema)
    return renderNode(schema, indent, toolName, options)
  } catch {
    return 'unknown'
  }
}

function renderPythonAnnotation(node: JsonSchemaNode): string {
  if (Array.isArray(node.oneOf) && node.oneOf.length > 0) {
    return node.oneOf.map(renderPythonAnnotation).join(' | ')
  }
  switch (node.type) {
    case 'object':
      return 'dict[str, Any]'
    case 'array':
      return node.items === undefined ? 'list[Any]' : `list[${renderPythonAnnotation(node.items)}]`
    case 'string':
      return 'str'
    case 'integer':
      return 'int'
    case 'number':
      return 'float'
    case 'boolean':
      return 'bool'
    case 'null':
      return 'None'
    default:
      return 'Any'
  }
}

function safePyIdentifier(name: string): string {
  return /^[A-Za-z_][A-Za-z0-9_]*$/u.test(name) ? name : `tool_${name.replace(/[^A-Za-z0-9_]+/gu, '_')}`
}

function renderPythonSdk(sorted: readonly HybridToolSdkSchema[], programFormat: PtcProgramFormat, sdkOnly: boolean): string {
  const methods = sorted.map((schema) => {
    let returnType = 'Any'
    try {
      assertSupportedJsonSchema(schema.output)
      returnType = renderPythonAnnotation(schema.output)
    } catch {
      returnType = 'Any'
    }
    const doc = schema.description.replace(/\s+/gu, ' ').trim().replaceAll('"""', '\\"\\"\\"')
    return [
      `    async def ${safePyIdentifier(schema.name)}(self, args: dict[str, Any]) -> ${returnType}:`,
      ...(doc ? [`        """${doc}"""`] : []),
      '        ...',
    ].join('\n')
  })
  const outputRule = programFormat === 'function-body'
    ? 'Print results cleanly with `print(...)` or `return`.'
    : 'Emit only concise summaries for the conversation.'
  return [
    sdkOnly ? '## PTC SDK (`run_code`)' : '## Hybrid SDK bindings (`run_code`)',
    '',
    'Invoke the SDK tools below only inside `run_code` via `await tools.<name>(args)`.'
      + (sdkOnly ? '' : ' Direct wire tools must still be called directly, not through `tools`.'),
    `Batch independent read/search calls with \`asyncio.gather\`. ${outputRule}`,
    '',
    '```python',
    'from typing import Any',
    '',
    'class ToolCallError(Exception):',
    '    toolName: str',
    '',
    'class _ToolsSdk:',
    ...methods,
    '',
    'tools: _ToolsSdk',
    '```',
  ].join('\n')
}

const STOCK_SHELL_SDK_KEYS = new Set([
  'command', 'description', 'justification', 'run_in_background', 'sandbox_permissions', 'timeoutMs', 'workdir',
])

// Only shorten recognized DSH signatures. Extra parameters (especially
// permission controls) or unfamiliar descriptions keep the original docs.
function compactHint(schema: HybridToolSdkSchema): string | undefined {
  const props = (schema.parameters as JsonSchemaNode)?.properties
  if (!props) return undefined
  const keys = Object.keys(props).sort()
  const signature = `${schema.name}(${keys.join(',')})`
  const hint = (prefix: string, summary: string) => schema.description.startsWith(prefix) ? summary : undefined
  if (
    (schema.name === 'bash' || schema.name === 'pwsh')
    && Object.hasOwn(props, 'command')
    && keys.every(key => STOCK_SHELL_SDK_KEYS.has(key))
  ) {
    const hasSandbox = Object.hasOwn(props, 'sandbox_permissions') || Object.hasOwn(props, 'justification')
    if (hasSandbox && (props.sandbox_permissions?.type !== 'string' || props.justification?.type !== 'string')) {
      return undefined
    }
    const bgNote = Object.hasOwn(props, 'run_in_background') ? ' Background wakes on finish.' : ''
    const sandboxNote = hasSandbox ? ' Escalate sandbox_permissions + justification only after [sandbox: ...] denial.' : ''
    if (schema.name === 'bash') {
      return hint(
        'Execute a bash command (`bash -c`)',
        `Fresh \`bash -c\`; use \`workdir\` (not \`cd\`), tail-truncated.${bgNote}${sandboxNote}`,
      )
    }
    const constrained = schema.description.includes('ConstrainedLanguage') ? ' Read-only uses ConstrainedLanguage; no named pipes in confined modes.' : ''
    return hint(
      'Execute a PowerShell command (`pwsh -Command`)',
      `Fresh \`pwsh -Command\`; use \`workdir\` (not \`cd\`), tail-truncated.${constrained}${bgNote}${sandboxNote}`,
    )
  }
  switch (signature) {
    case 'activate_tools(names)':
      return hint('Activate deferred tools by name for the next step.', 'Activate 1–32 exact names for the next step.')
    case 'ask_user_question(questions)':
      return hint('Ask the user a concise question when you need confirmation',
        'Ask for needed choices or missing information. Put recommended option first. Empty selected and no custom = skipped; continue without asking again, never infer permission.')
    case 'present(files)':
      return hint('Declare existing files as final deliverables for the user.',
        'Show 1–4 existing deliverables after this turn (not copied). Prefer inline answers when sufficient; link files for earlier review.')
    case 'skill(name)':
      return hint('Load the full instructions for a skill.', 'Load by exact name before acting on a named or clearly matching skill.')
    case 'update_plan(explanation,plan)':
      return hint('Updates the task plan.', 'Update the plan; at most one in_progress step.')
    case 'web_search(queries)':
      return hint('Search the web for current information.', 'Search 1–10 queries, merged results.')
    case 'apply_patch(input)':
      return hint(
        'Edits files using Codex patch syntax',
        'Codex patch (`*** Begin Patch` ... `*** End Patch`); repeat leading `+`/`-`/space.',
      )
    case 'read(file_path,limit,offset)': {
      const description = props.limit?.description ?? ''
      const cap = READ_DEFAULT_LIMIT_PATTERN.exec(description)?.[1]
      if (!cap || ALREADY_HAS_UPPER_BOUND.test(description)) return undefined
      return hint('Read a UTF-8 text file', `UTF-8, 1-based offset. limit <= ${cap}.`)
    }
    case 'glob(path,pattern)':
      return hint('Find files, not directories', 'Files, including hidden/ignored. Basename matches at any depth.')
    case 'grep(include,path,pattern)':
      return hint('Search file contents with a ripgrep', 'ripgrep regex: /foo\\(/.source or String.raw`...`; include: one positive glob.')
    case 'write(content,file_path)':
      return hint('Create or fully replace a UTF-8 text file', 'Full UTF-8 file. Pass file_path before content.')
    case 'write(content,file_path,justification,sandbox_permissions)':
      if (props.justification?.type !== 'string' || props.sandbox_permissions?.type !== 'string') return undefined
      return hint(
        'Create or fully replace a UTF-8 text file',
        'Full UTF-8 file. Pass file_path before content. Set sandbox_permissions (narrowest wider mode) + one-sentence justification (user language) only to retry a denied call; asks approval.',
      )
    case 'subagent(description,model,name,prompt,provider,reasoning_effort)':
      return hint(
        'Delegate a self-contained task to a subagent',
        'Start isolated subagent (no shared context); returns name, auto-notifies on finish (use send_message to steer/continue). prompt: self-contained task. description: 3-5 words (user language). name: optional unique [a-z0-9-] starting with letter, <=32 chars (lead reserved). provider from list_subagent_models; model needs provider; reasoning_effort needs both.',
      )
    case 'subagent(description,name,prompt)':
      return hint(
        'Delegate a self-contained task to a subagent',
        'Start isolated subagent (no shared context); returns name, auto-notifies on finish (use send_message to steer/continue). prompt: self-contained task. description: 3-5 words (user language). name: optional unique [a-z0-9-] starting with letter, <=32 chars (lead reserved).',
      )
    case 'subagent_fork(description,name,prompt)':
      return hint(
        'Delegate a task to a subagent that inherits this conversation',
        'Start subagent seeded with completed turns (not current turn); returns name, auto-notifies on finish (use send_message to steer/continue). prompt: new task building on history. description: 3-5 words (user language). name: optional unique [a-z0-9-] starting with letter, <=32 chars (lead reserved).',
      )
    case 'codex_subagent(cwd,description,name,prompt)':
      return hint(
        'Delegate a self-contained task to an isolated subagent powered by the configured Codex subscription model',
        'Start isolated Codex-subscription (openai-codex) subagent (no shared context); returns name, auto-notifies on finish (steer/continue via send_message). prompt: self-contained. description: 3-5 words (user language). name: optional unique [a-z0-9-] starting with letter, <=32 chars (lead reserved). cwd: optional dir.',
      )
    case 'job_list()':
      return hint('List your background jobs', 'Running and finished jobs.')
    case 'job_output(job_id,timeout_ms,wait)':
      return hint('Read a background job', 'Stream output since last read or final result. wait defaults false; timeout_ms only applies when waiting, is capped, and never stops the job.')
    case 'job_kill(job_id,reason)':
      return hint('Request cancellation of a running background job', 'Request cancellation; reason is logged and forwarded.')
    case 'web_fetch(url)':
      return hint('Fetch the content of a specific HTTP(S) URL', 'HTTP(S) text.')
    case 'list_agents()':
      return hint('List your entire subagent tree', 'Agent tree including self. Names are root-relative paths. inactive does not imply completion. corrupt/unsupported/unavailable hide descendants, not the ability to message that agent. Direct children notify on finish; no polling.')
    case 'send_message(agent,message)':
      return hint('Send a message to an agent', 'Deliver to another agent next step, or start a turn if idle.')
    case 'interrupt_agent(agent)':
      return hint('Ask a subagent to stop', 'Request a descendant stop without waiting. Local agents can resume; external stops are permanent. Its children keep running.')
    case 'list_subagent_models(model,provider)':
      return hint('Inspect the routes available', '{} lists providers; provider lists models; both list reasoning efforts. Omit empty fields.')
    case 'wait_agent(timeout_ms)': {
      const bounds = /from (\d+) through (\d+)\. Defaults to (\d+)/.exec(props.timeout_ms?.description ?? '')
      if (!bounds) return undefined
      return hint('Wait for input at your next step', `Wait for input (${bounds[1]}–${bounds[2]} ms, default ${bounds[3]}). Pending input returns immediately (timedOut:false); input arrives after run_code.`)
    }
  }
  return undefined
}

// Some steps expose only a subset of the job tools. Alias only identical
// output shapes used more than once, never a hard-coded version of Job.
function sharedJobType(sorted: readonly HybridToolSdkSchema[]) {
  const groups = new Map<string, JsonSchemaNode[]>()
  for (const { name, output } of sorted) {
    const node = name === 'job_list' ? output?.items
      : name === 'job_kill' || name === 'job_output' ? output?.properties?.job : undefined
    if (node?.type !== 'object') continue
    const type = jsonSchemaToTs(node, 1, undefined, { compact: true })
    if (type === 'unknown') continue
    const group = groups.get(type)
    if (group) group.push(node)
    else groups.set(type, [node])
  }
  for (const [type, nodes] of groups) {
    if (nodes.length > 1) return { type, aliases: new Map(nodes.map(node => [node, 'Job'])) }
  }
}

const JSON_TYPE = 'type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue }'

function renderCompactSdk(sorted: readonly HybridToolSdkSchema[], format: PtcProgramFormat, sdkOnly: boolean): string {
  const job = sharedJobType(sorted)
  const options = { compact: true, ...(job && { aliases: job.aliases }) }
  const methods = sorted.map(schema => {
    const hint = compactHint(schema)
    const args = jsonSchemaToTs(schema.parameters, hint === undefined ? 1 : 0, schema.name, { compact: hint !== undefined })
    const result = jsonSchemaToTs(schema.output, 0, undefined, options)
    return [
      ...docLines(hint ?? schema.description, 1),
      `  ${renderKey(schema.name)}(args: ${args}): Promise<${result}>;`,
    ].join('\n')
  })
  const declarations = [
    ...(job ? [`type Job = ${job.type}`] : []),
    'declare const tools: {', ...methods, '}',
  ].join('\n')
  return [
    sdkOnly ? '## PTC SDK (`run_code`)' : '## Hybrid SDK (`run_code`)',
    'Call inside `run_code` via `await tools.<name>(args)` (`{}` if empty). Batch reads with `Promise.all`. Failures throw ToolCallError (toolName, message).',
    format === 'function-body'
      ? 'Return or log only needed output.'
      : 'Emit via `inspect(...values)` (`inspect(await tools.x(...))` prints formatted text).',
    '```ts',
    ...(declarations.includes('JsonValue') ? [JSON_TYPE] : []),
    declarations,
    '```',
  ].join('\n')
}

/** Render deterministic SDK declarations for hybrid `run_code` bindings. */
export function renderHybridToolsSdk(
  schemas: readonly HybridToolSdkSchema[],
  language: 'typescript' | 'python' = 'typescript',
  programFormat: PtcProgramFormat = 'function-body',
  compact = false,
  sdkOnly = false,
): string {
  if (schemas.length === 0) {
    if (sdkOnly) return 'No SDK tools are active in this step.'
    return [
      '## Hybrid SDK bindings (`run_code`)',
      '',
      'No SDK tools are currently active in this step. Direct tools remain callable directly without `run_code`. If you need a deferred tool, call `activate_tools` first and invoke it on the next step.',
    ].join('\n')
  }
  const sorted = [...schemas].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
  if (language === 'python') return renderPythonSdk(sorted, programFormat, sdkOnly)
  if (compact) return renderCompactSdk(sorted, programFormat, sdkOnly)

  const programDescription = programFormat === 'function-body'
    ? 'the body of an async TypeScript function (erasable syntax only; top-level `await` and `return` work)'
    : 'the TypeScript program to execute'
  const outputInstruction = programFormat === 'function-body'
    ? 'Emit curated output with `return` and/or `console.log(...)`.'
    : 'Only printed/emitted program output enters the conversation.'

  const argsMembers: string[] = []
  const outputMembers: string[] = []
  for (const schema of sorted) {
    argsMembers.push(...docLines(schema.description, 1))
    argsMembers.push(`${pad(1)}${renderKey(schema.name)}: ${jsonSchemaToTs(schema.parameters, 1, schema.name)};`)
    outputMembers.push(`${pad(1)}${renderKey(schema.name)}: ${jsonSchemaToTs(schema.output, 1)};`)
  }

  const declaration = [
    `interface ToolArgsMap {\n${argsMembers.join('\n')}\n}`,
    `interface ToolOutputMap {\n${outputMembers.join('\n')}\n}`,
    'type ToolName = keyof ToolOutputMap',
    ['declare class ToolCallError extends Error {', '  readonly name: "ToolCallError";', '  readonly toolName: ToolName;', '}'].join('\n'),
    ['declare const tools: {', '  [K in ToolName]: (args: ToolArgsMap[K]) => Promise<ToolOutputMap[K]>;', '}'].join('\n'),
  ].join('\n\n')

  return [
    sdkOnly ? '## PTC SDK (`run_code`)' : '## Hybrid SDK bindings (`run_code`)',
    '',
    `\`run_code\` executes ${programDescription}.`
      + (sdkOnly ? '' : ' Direct wire tools are NOT available on `tools` unless explicitly configured — call those directly.')
      + ' Call every SDK tool below only inside `run_code`:',
    '',
    '- Call tools as `await tools.name(args)` (quoted for exotic names: `tools["my-tool"](args)`). Each resolves to its typed canonical JSON value; arguments must be lossless JSON.',
    '- A failed tool call rejects with `ToolCallError` (carrying `.toolName` and `.message`); handle errors with `try/catch`.',
    '- Batch independent read/search calls concurrently with `Promise.all`; sequence dependent steps with `await`.',
    `- ${outputInstruction} Image-bearing subtool results are attached automatically after the run; extract only what you need from text/JSON results.`,
    '',
    '```ts',
    JSON_TYPE,
    '',
    declaration,
    '```',
  ].join('\n')
}
