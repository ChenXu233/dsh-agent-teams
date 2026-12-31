/**
 * The audited Harness 0.3 subagent boundary.
 *
 * 0.3 owns member creation through `startActivation` (the manager seeds the
 * key, applies the pending route and composes the Agent from the preset),
 * delivers prompts through `manager.deliverPrompt(childId, content, options)`,
 * and admits `connection` requests through `admit()`. It no longer ships
 * `startContinuable`, the queue/steer symbol protocol, `registerContinuableSetup`,
 * `tools.view`, or the pre-v3 `plugin` message wrapper; this file keeps the
 * exact 0.3 shapes in one place so the rest of the plugin reads like ordinary
 * code.
 */
import type { Context } from '@deepseek-ai/cordis'
import type { Agent, AgentOptions } from '@deepseek-ai/dsh-agent'
import type { ContentBlock, MessageId, MessageSource } from '@deepseek-ai/dsh-llm'
import type { Session, SessionEvent, SessionId } from '@deepseek-ai/dsh-session'
import { SubagentError } from '@deepseek-ai/dsh-subagent'
import { BUILTIN_DENY_TOOLS, resolveMemberToolFilter, type MemberToolFilter } from './tool-policies.ts'

type Setup = (childCtx: Context, child: Agent) => () => void
type Send = (sender: Agent, targetId: SessionId, content: ContentBlock[], options: { signal: AbortSignal }) => Promise<MessageId>
/** 0.3 manager delivery: one prompt addressed by child id, without a sender Agent. */
type ManagedDeliver = (childId: SessionId, content: ContentBlock[], options: {
  source: MessageSource
  signal: AbortSignal
  delivery: 'queue' | 'steer'
}) => Promise<MessageId>
interface ManagedBoundary {
  deliverPrompt?: ManagedDeliver
}
interface RuntimeBoundary {
  sendMessage?: Send
  manager?: ManagedBoundary
}

/** Creation contract of the unified activation manager. */
export interface MemberStartSpec {
  provider: string
  label: string
  request: {
    parent: Agent
    prompt: ContentBlock[]
    agentOptions?: AgentOptions
    persona?: string
    toolFilter?: MemberToolFilter
  }
  signal: AbortSignal
}
/** 0.3 managed activation takes a flat request; persona and tools come from the preset. */
interface ActivationRequest extends Omit<MemberStartSpec['request'], 'persona' | 'toolFilter'> {
  provider: string
  label: string
  signal: AbortSignal
  delivery: 'parent'
}
interface CreationBoundary {
  startActivation?: (spec: ActivationRequest) => Promise<{
    childId: SessionId
    result: Promise<unknown>
  }>
}

export async function startMember(runtime: Context['subagents'], spec: MemberStartSpec): Promise<{ childId: SessionId }> {
  const host = runtime as unknown as CreationBoundary
  if (typeof host.startActivation !== 'function') return unsupported('missing managed activation API')
  // The managed activation spec is flat: parent, prompt, and agentOptions are
  // top-level fields, while persona and tools come from the agent preset.
  const { persona: _persona, toolFilter: _filter, ...request } = spec.request
  const activation = await host.startActivation.call(runtime, {
    provider: spec.provider,
    label: spec.label,
    ...request,
    signal: spec.signal,
    delivery: 'parent',
  })
  // Preserve native settlement as the missing-report/error fallback on fresh and
  // resumed activations. mailbox.ts deduplicates successful reports.
  void activation.result.catch(() => undefined)
  return activation
}

/** Guard the one creation API the plugin delegates through. */
export function guardSubagentCreation(ctx: Context, check: (parent: Agent) => void): void {
  const runtime = ctx.subagents as unknown as CreationBoundary
  ctx.effect(() => {
    const original = runtime.startActivation
    if (typeof original !== 'function') return () => undefined
    const descriptor = Object.getOwnPropertyDescriptor(runtime, 'startActivation')
    const guarded = async (spec: ActivationRequest): Promise<unknown> => {
      check(spec.parent)
      return Reflect.apply(original, ctx.subagents, [spec])
    }
    Object.defineProperty(runtime, 'startActivation', { value: guarded, writable: true, configurable: true })
    return () => {
      if (Object.getOwnPropertyDescriptor(runtime, 'startActivation')?.value !== guarded) return
      if (descriptor === undefined) Reflect.deleteProperty(runtime, 'startActivation')
      else Object.defineProperty(runtime, 'startActivation', descriptor)
    }
  }, 'agent-teams: member delegation budget')
}

function unsupported(detail: string): never {
  throw new Error(`agent-teams: unsupported Harness subagent contract (${detail}); use an explicitly tested Harness version and a coherent dependency installation`)
}

// 0.4 merged the source maps into the /types entry; declaring against the
// root entry alongside it can make TypeScript silently drop one group.
declare module '@deepseek-ai/dsh-llm/types' {
  interface MessageSourceMap {
    'agent-teams': { readonly kind: 'agent-teams' }
  }
}

/** Source kinds this plugin mints; the running host's vocabulary merge admits them. */
export type AgentTeamsSource =
  | { readonly kind: 'agent-teams' }
  | { readonly kind: 'agent-teams-command'; readonly goal?: string; readonly profile?: string }

/** Source for one AgentTeams-authored message. */
export function agentTeamsSource(modern: AgentTeamsSource): MessageSource {
  return modern
}

/**
 * Run the listener for every Agent created after this call and for every Agent
 * already in the registry. 0.3 dispatches `agent/created` through the new
 * Agent's scope, so the listener is global: the plugin context is a sibling of
 * that Agent, not one of its ancestors.
 */
export function onAgentReady(ctx: Context, listener: (agent: Agent) => void): () => void {
  return ctx.on('agent/created', payload => {
    listener(payload.agent)
    return undefined
  }, { global: true })
}

/** Read child-owned history, excluding any descriptor inherited from a parent. */
export function sessionOwnEvents(session: Session): readonly SessionEvent[] {
  return session.ownEvents()
}

/** Turn whose committed stream ended on the output-token limit, when one did. */
export function outputLimitTurn(event: SessionEvent): number | undefined {
  if (event.type === 'assistant/message' && event.data.stream?.some(item =>
    item.type === 'chunk' && item.chunk.type === 'finish' && item.chunk.reason.kind === 'max-tokens')) {
    return event.data.turn
  }
}

/** Install before the first request, including cold resume, with HMR cleanup. */
export function installContinuableMemberSetup(ctx: Context, setup: Setup): void {
  const installed = new WeakSet<Agent>()
  const active = new Set<() => void>()
  ctx.effect(() => {
    const attach = (agent: Agent): void => {
      if (installed.has(agent)) return
      // Deliberately synchronous: awaiting here loses the first-request race.
      let teardown: () => void
      try {
        teardown = setup(agent.ctx, agent)
      } catch (error: unknown) {
        // agent/created is serial and vetoable: a member whose saved contract
        // cannot be restored must not start on a default route.
        throw new Error(`agent-teams: member initialization failed: ${String(error)}`, { cause: error })
      }
      installed.add(agent)
      let disposed = false
      const dispose = (): void => {
        if (disposed) return
        disposed = true
        active.delete(dispose)
        installed.delete(agent)
        teardown()
      }
      active.add(dispose)
      // Listeners contributed to agent.ctx already follow its lifetime. Also
      // release our bookkeeping and remove them if this plugin is reloaded.
      try {
        agent.ctx.effect(() => dispose, 'agent-teams: child compatibility setup')
      } catch (error) {
        dispose()
        throw error
      }
    }
    const stop = onAgentReady(ctx, attach)
    const cleanup = (): void => {
      stop()
      for (const dispose of [...active]) dispose()
    }
    try {
      // Reloads keep Agents alive but dispose the previous plugin's setup.
      // Subscribe first, then hydrate the live registry; attach is idempotent.
      for (const agent of ctx.agents.list()) attach(agent)
    } catch (error) {
      cleanup()
      throw error
    }
    return cleanup
  }, 'agent-teams: member lifecycle compatibility')
}

/**
 * Delivery through the activation manager: it resolves the target's subagent
 * tree root, resumes a cold member, and honours the queue/steer destination.
 * The receiver stays the manager so its own locks and admission checks keep
 * working.
 */
function managedDelivery(runtime: Context['subagents']): { manager: ManagedBoundary; deliver: ManagedDeliver } | undefined {
  const manager = (runtime as unknown as RuntimeBoundary).manager
  const deliver = manager?.deliverPrompt
  return typeof deliver === 'function' ? { manager: manager!, deliver } : undefined
}

/** Queue a distinct host-authored turn; never substitute model-message steer. */
export async function queueMemberPrompt(
  runtime: Context['subagents'], parent: Agent, childId: SessionId,
  content: ContentBlock[], signal: AbortSignal,
): Promise<MessageId> {
  const managed = managedDelivery(runtime)
  if (managed === undefined) return unsupported('missing host prompt delivery')
  return managed.deliver.call(managed.manager, childId, content, {
    source: agentTeamsSource({ kind: 'agent-teams' }), signal, delivery: 'queue',
  })
}

/** Coordination joins the nearest step, including waking an idle/cold child. */
export async function steerMemberPrompt(
  runtime: Context['subagents'], parent: Agent, childId: SessionId,
  content: ContentBlock[], signal: AbortSignal,
): Promise<MessageId> {
  const managed = managedDelivery(runtime)
  if (managed === undefined) return unsupported('missing host prompt delivery')
  return managed.deliver.call(managed.manager, childId, content, {
    source: agentTeamsSource({ kind: 'agent-teams' }), signal, delivery: 'steer',
  })
}

/**
 * Guard the resumable delivery path, preserving the native service receiver.
 * The manager addresses a child id, not a parent Agent, so the retirement
 * check receives only the target.
 */
export function guardSubagentDelivery(
  ctx: Context, isRetired: (targetId: SessionId) => Promise<boolean>,
): void {
  const runtime = ctx.subagents
  const managed = managedDelivery(runtime)
  if (managed === undefined) return unsupported('cannot install complete retired-member guard')
  ctx.effect(() => {
    const descriptor = Object.getOwnPropertyDescriptor(managed.manager, 'deliverPrompt')
    let active = true
    const guardedManaged: ManagedDeliver = async (childId, content, options) => {
      if (active && await isRetired(childId)) {
        throw new SubagentError(`AgentTeams member "${childId}" was retired and cannot be resumed`, 'NOT_RESUMABLE')
      }
      return managed.deliver.call(managed.manager, childId, content, options)
    }
    managed.manager.deliverPrompt = guardedManaged
    // Cordis wraps method reads in fresh Proxies. Compare the actual own
    // descriptor to restore only our contribution, including prototype methods.
    return () => {
      active = false
      if (Object.getOwnPropertyDescriptor(managed.manager, 'deliverPrompt')?.value !== guardedManaged) return
      if (descriptor === undefined) Reflect.deleteProperty(managed.manager, 'deliverPrompt')
      else Object.defineProperty(managed.manager, 'deliverPrompt', descriptor)
    }
  }, 'agent-teams: retired member guard')
}

/**
 * Member `toolFilter` for one spawn. Captain-only names are registered by
 * this plugin itself and always resolvable; the depth-related entries name
 * HOST tools and are only known under some compositions, so they must be
 * resolved against the running host's registry: the delegation tool name is
 * host configuration (dsh-tool-subagent `toolName`, default `subagent`,
 * renamed per composition, e.g. `subagent_fork` in web-style profiles), and
 * forwarding a name the host dropped aborts every member spawn (#163, #164).
 * Depth enforcement itself does not depend on these names —
 * installMemberDelegationGuard bounds descendant creation by parent chain.
 *
 * This is the filter of a member without a configured tool policy; a
 * selected policy resolves through `resolveMemberToolFilter` instead (#59).
 */
export function memberToolFilter(maxDepth: number | undefined): MemberToolFilter {
  return resolveMemberToolFilter(undefined, { maxDepth })
}

/**
 * The host's `tools.restrict()` rejection wording: 0.3 names the offenders as
 * "unknown inherited tool". The quoted names are the only part this parser
 * trusts.
 */
const UNKNOWN_TOOL_REPORT = /unknown inherited tool/

/**
 * Names a `tools.restrict()` rejection reported as unknown, or an empty list
 * for every other failure. Only that report may relax a filter (#164, #166).
 */
function unknownToolNames(error: unknown): string[] {
  const message = error instanceof Error ? error.message : String(error)
  if (!UNKNOWN_TOOL_REPORT.test(message)) return []
  return [...message.matchAll(/"([^"]+)"/g)].map(match => match[1] as string)
}

/**
 * Start one member, dropping only the built-in filter names the host reports
 * as unknown and retrying.
 *
 * A rejected filter leaves the member without a session for the lifetime of
 * the team, so the start must survive the cases registry resolution cannot
 * see — a name that is known but not restrictable, a composition that mounted
 * differently than expected. The host names the offenders in its rejection,
 * so the relaxable ones are removed and the start retried.
 *
 * Only `relaxableDeny` names may be dropped, and only from `deny`. The default
 * is exactly the built-in captain-only and depth entries (#163/#164); a name an
 * owner-declared tool policy contributed is never removed, because silently
 * spawning a member with a different filter than the owner declared is contract
 * drift, not recovery. Dropping a denied name the host does not register
 * changes nothing; dropping an allowed name would loosen the policy, so `allow`
 * is never relaxed and the four required coordination tools can never be
 * removed.
 * @param start - performs one start attempt for the given `toolFilter`.
 * @param filter - the filter to attempt first.
 * @param relaxableDeny - built-in deny names the retry may drop.
 * @returns the started member.
 */
export async function startMemberWithLenientFilter<T>(
  start: (filter: MemberToolFilter) => Promise<T>,
  filter: MemberToolFilter,
  relaxableDeny: readonly string[] = BUILTIN_DENY_TOOLS,
): Promise<T> {
  const current: MemberToolFilter = {
    ...filter.allow === undefined ? {} : { allow: [...filter.allow] },
    deny: [...filter.deny],
  }
  for (;;) {
    try {
      return await start(current)
    } catch (error: unknown) {
      const unknown = unknownToolNames(error)
      if (unknown.length === 0) throw error
      const droppable = unknown.filter(name => relaxableDeny.includes(name) && current.deny.includes(name))
      if (droppable.length === 0) throw error
      current.deny = current.deny.filter(name => !droppable.includes(name))
    }
  }
}

/** Targeted recursive cancellation through the activation manager registry. */
export async function drainMemberChildren(runtime: Context['subagents'], parent: Agent, ids: readonly SessionId[]): Promise<void> {
  const host = runtime as unknown as {
    interrupt?: (targetSessionId: SessionId, authority: { kind: 'ancestor'; agent: Agent }) => void
  }
  // Dispose the exact activations and their descendants through the manager
  // registry, which is the same lifecycle step a targeted drain performs.
  const manager = (runtime as unknown as {
    manager?: {
      resident?: Map<SessionId, { childId?: SessionId; ancestors?: readonly SessionId[] }>
      dispose?: (activation: unknown) => Promise<void>
    }
  }).manager
  if (manager?.resident instanceof Map && typeof manager.dispose === 'function') {
    const selected = [...manager.resident.values()].filter(activation => {
      const childId = activation.childId
      if (childId !== undefined && ids.includes(childId)) return true
      return (activation.ancestors ?? []).some(ancestor => ids.includes(ancestor))
    })
    for (const activation of selected) await manager.dispose(activation)
    return
  }
  // Last resort: stop the exact turns. The retired-member deny-list above still
  // blocks any later delivery, so a removed member must not be resumed.
  if (typeof host.interrupt !== 'function') return unsupported('missing targeted child drain')
  for (const id of ids) host.interrupt.call(runtime, id, { kind: 'ancestor', agent: parent })
}
