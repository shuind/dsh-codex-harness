/** Shared DSH 0.3.0+ SessionData + SessionStore helpers for unit and integration tests. */

import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { buildSessionHeader, checkSessionLog, SessionId } from '@deepseek-ai/dsh-session'
import type { Session, SessionHeaderMeta, SessionId as SessionIdType } from '@deepseek-ai/dsh-session'
import { ArraySessionData } from '@deepseek-ai/dsh-session-data'
import PersistedSessionDataService from '@deepseek-ai/dsh-session-data-persisted'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SessionStore, { Session as SessionClass } from '@deepseek-ai/dsh-session-store'

/** Publish test agents through the same two lifecycle steps as the host loop. */
export async function publishAgent(agent: Agent): Promise<void> {
  const agents = agent.ctx.get('agents')!
  const detach = agents.enter(agent)
  agent.ctx.effect(() => detach)
  try {
    await agents.announce(agent, 'startup')
  } catch (error) {
    detach()
    throw error
  }
}

let detachedHostPromise: Promise<Context> | undefined
let detachedHost: Context | undefined

async function ensureDetachedHost(): Promise<Context> {
  if (detachedHost !== undefined) return detachedHost
  detachedHostPromise ??= (async () => {
    const ctx = new Context()
    await ctx.plugin(PersistedSessionDataService)
    await ctx.plugin(SessionStore)
    detachedHost = ctx
    return ctx
  })()
  return detachedHostPromise
}

/** Pre-warm the shared detached-session host so synchronous detached creation works immediately. */
export async function initDetachedSessionHost(): Promise<Context> {
  return ensureDetachedHost()
}

/** Mount `sessionData`, `sessions`, and `sessionProjections` in DSH 0.3.0+ order. */
export async function mountSessionServices(ctx: Context): Promise<void> {
  await ctx.plugin(PersistedSessionDataService)
  await ctx.plugin(SessionStore)
  await ctx.plugin(SessionProjectionRegistry)
}

/** Create and publish a live Session owned by `ctx` (`sessionData` and `sessions` must be mounted). */
export async function createLiveSession(
  ctx: Context,
  id: SessionIdType | string,
  meta?: SessionHeaderMeta,
): Promise<Session> {
  const sessionId = typeof id === 'string' ? SessionId(id) : id
  const data = await ctx.sessionData.create(sessionId, meta)
  const session = ctx.sessions.prepare(data, { mode: 'create' })
  await data.flush()
  const leave = ctx.sessions.enter(session)
  ctx.sessions.announce(session)
  ctx.effect(() => () => { leave(); void data.close() })
  return session
}

/** Synchronously create a live Session on a `ctx` that has `sessionData` and `sessions` mounted. */
export function createLiveSessionSync(
  ctx: Context,
  id: SessionIdType | string,
  meta?: SessionHeaderMeta,
): Session {
  const sessionId = typeof id === 'string' ? SessionId(id) : id
  const header = buildSessionHeader(sessionId, meta)
  const data = new ArraySessionData(checkSessionLog(sessionId, header, [], undefined, 'snapshot'), ctx.sessionData)
  const session = ctx.sessions.prepare(data, { mode: 'create' })
  const leave = ctx.sessions.enter(session)
  ctx.sessions.announce(session)
  ctx.effect(() => () => { leave(); void data.close() })
  return session
}

/** Create a detached in-memory Session synchronously after `initDetachedSessionHost()`. */
export function createDetachedSessionSync(
  id: SessionIdType | string,
  meta?: SessionHeaderMeta,
): Session {
  if (detachedHost === undefined) {
    throw new Error('call initDetachedSessionHost() in beforeAll() before createDetachedSessionSync()')
  }
  const sessionId = typeof id === 'string' ? SessionId(id) : id
  const header = buildSessionHeader(sessionId, meta)
  const data = new ArraySessionData(checkSessionLog(sessionId, header, [], undefined, 'snapshot'), detachedHost.sessionData)
  return SessionClass.fromData(data, { mode: 'create' })
}

/** Create a detached in-memory Session bound to a live `sessionData` + `sessions` host. */
export async function createDetachedSession(
  id: SessionIdType | string,
  meta?: SessionHeaderMeta,
): Promise<Session> {
  const host = await ensureDetachedHost()
  const sessionId = typeof id === 'string' ? SessionId(id) : id
  const header = buildSessionHeader(sessionId, meta)
  const data = new ArraySessionData(checkSessionLog(sessionId, header, [], undefined, 'snapshot'), host.sessionData)
  return SessionClass.fromData(data, { mode: 'create' })
}
