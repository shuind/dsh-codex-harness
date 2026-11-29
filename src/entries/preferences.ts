/** Profile-backed live preferences on DSH 0.2; legacy hosts keep settings.yaml. */
import { Service, type Context } from '@deepseek-ai/cordis'
import type z from '@deepseek-ai/schemastery'
import { CODEX_SETTINGS_ENTRY, CODEX_SETTINGS_SCHEMA, type CodexSettings } from '../contracts/settings.ts'

export const Config: z<CodexSettings, CodexSettings, 'volatile-defined'> = CODEX_SETTINGS_SCHEMA.default(CODEX_SETTINGS_ENTRY).volatile()

export default class CodexPreferences extends Service {
  static Config = Config
  private readonly listeners = new Set<() => void>()

  constructor(ctx: Context, private readonly value: ReturnType<typeof Config>) {
    super(ctx, 'codexPreferences')
    ;(ctx as unknown as { on?: (event: string, listener: () => void) => void }).on?.('loader/volatile-update', () => {
      for (const listener of [...this.listeners]) listener()
    })
  }

  current(): CodexSettings {
    return this.value.get() ?? CODEX_SETTINGS_ENTRY
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }
}
