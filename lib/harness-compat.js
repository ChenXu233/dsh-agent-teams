import { SubagentError } from '@deepseek-ai/dsh-subagent';
import { BUILTIN_DENY_TOOLS, resolveMemberToolFilter } from "./tool-policies.js";
export async function startMember(runtime, spec) {
    const host = runtime;
    if (typeof host.startActivation !== 'function')
        return unsupported('missing managed activation API');
    // The managed activation spec is flat: parent, prompt, and agentOptions are
    // top-level fields, while persona and tools come from the agent preset.
    const { persona: _persona, toolFilter: _filter, ...request } = spec.request;
    const activation = await host.startActivation.call(runtime, {
        provider: spec.provider,
        label: spec.label,
        ...request,
        signal: spec.signal,
        delivery: 'parent',
    });
    // Preserve native settlement as the missing-report/error fallback on fresh and
    // resumed activations. mailbox.ts deduplicates successful reports.
    void activation.result.catch(() => undefined);
    return activation;
}
/** Guard the one creation API the plugin delegates through. */
export function guardSubagentCreation(ctx, check) {
    const runtime = ctx.subagents;
    ctx.effect(() => {
        const original = runtime.startActivation;
        if (typeof original !== 'function')
            return () => undefined;
        const descriptor = Object.getOwnPropertyDescriptor(runtime, 'startActivation');
        const guarded = async (spec) => {
            check(spec.parent);
            return Reflect.apply(original, ctx.subagents, [spec]);
        };
        Object.defineProperty(runtime, 'startActivation', { value: guarded, writable: true, configurable: true });
        return () => {
            if (Object.getOwnPropertyDescriptor(runtime, 'startActivation')?.value !== guarded)
                return;
            if (descriptor === undefined)
                Reflect.deleteProperty(runtime, 'startActivation');
            else
                Object.defineProperty(runtime, 'startActivation', descriptor);
        };
    }, 'agent-teams: member delegation budget');
}
function unsupported(detail) {
    throw new Error(`agent-teams: unsupported Harness subagent contract (${detail}); use an explicitly tested Harness version and a coherent dependency installation`);
}
/** Source for one AgentTeams-authored message. */
export function agentTeamsSource(modern) {
    return modern;
}
/**
 * Run the listener for every Agent created after this call and for every Agent
 * already in the registry. 0.3 dispatches `agent/created` through the new
 * Agent's scope, so the listener is global: the plugin context is a sibling of
 * that Agent, not one of its ancestors.
 */
export function onAgentReady(ctx, listener) {
    return ctx.on('agent/created', payload => {
        listener(payload.agent);
        return undefined;
    }, { global: true });
}
/** Read child-owned history, excluding any descriptor inherited from a parent. */
export function sessionOwnEvents(session) {
    return session.ownEvents();
}
/** Turn whose committed stream ended on the output-token limit, when one did. */
export function outputLimitTurn(event) {
    if (event.type === 'assistant/message' && event.data.stream?.some(item => item.type === 'chunk' && item.chunk.type === 'finish' && item.chunk.reason.kind === 'max-tokens')) {
        return event.data.turn;
    }
}
/** Install before the first request, including cold resume, with HMR cleanup. */
export function installContinuableMemberSetup(ctx, setup) {
    const installed = new WeakSet();
    const active = new Set();
    ctx.effect(() => {
        const attach = (agent) => {
            if (installed.has(agent))
                return;
            // Deliberately synchronous: awaiting here loses the first-request race.
            let teardown;
            try {
                teardown = setup(agent.ctx, agent);
            }
            catch (error) {
                // agent/created is serial and vetoable: a member whose saved contract
                // cannot be restored must not start on a default route.
                throw new Error(`agent-teams: member initialization failed: ${String(error)}`, { cause: error });
            }
            installed.add(agent);
            let disposed = false;
            const dispose = () => {
                if (disposed)
                    return;
                disposed = true;
                active.delete(dispose);
                installed.delete(agent);
                teardown();
            };
            active.add(dispose);
            // Listeners contributed to agent.ctx already follow its lifetime. Also
            // release our bookkeeping and remove them if this plugin is reloaded.
            try {
                agent.ctx.effect(() => dispose, 'agent-teams: child compatibility setup');
            }
            catch (error) {
                dispose();
                throw error;
            }
        };
        const stop = onAgentReady(ctx, attach);
        const cleanup = () => {
            stop();
            for (const dispose of [...active])
                dispose();
        };
        try {
            // Reloads keep Agents alive but dispose the previous plugin's setup.
            // Subscribe first, then hydrate the live registry; attach is idempotent.
            for (const agent of ctx.agents.list())
                attach(agent);
        }
        catch (error) {
            cleanup();
            throw error;
        }
        return cleanup;
    }, 'agent-teams: member lifecycle compatibility');
}
/**
 * Delivery through the activation manager: it resolves the target's subagent
 * tree root, resumes a cold member, and honours the queue/steer destination.
 * The receiver stays the manager so its own locks and admission checks keep
 * working.
 */
function managedDelivery(runtime) {
    const manager = runtime.manager;
    const deliver = manager?.deliverPrompt;
    return typeof deliver === 'function' ? { manager: manager, deliver } : undefined;
}
/** Queue a distinct host-authored turn; never substitute model-message steer. */
export async function queueMemberPrompt(runtime, parent, childId, content, signal) {
    const managed = managedDelivery(runtime);
    if (managed === undefined)
        return unsupported('missing host prompt delivery');
    return managed.deliver.call(managed.manager, childId, content, {
        source: agentTeamsSource({ kind: 'agent-teams' }), signal, delivery: 'queue',
    });
}
/** Coordination joins the nearest step, including waking an idle/cold child. */
export async function steerMemberPrompt(runtime, parent, childId, content, signal) {
    const managed = managedDelivery(runtime);
    if (managed === undefined)
        return unsupported('missing host prompt delivery');
    return managed.deliver.call(managed.manager, childId, content, {
        source: agentTeamsSource({ kind: 'agent-teams' }), signal, delivery: 'steer',
    });
}
/**
 * Guard the resumable delivery path, preserving the native service receiver.
 * The manager addresses a child id, not a parent Agent, so the retirement
 * check receives only the target.
 */
export function guardSubagentDelivery(ctx, isRetired) {
    const runtime = ctx.subagents;
    const managed = managedDelivery(runtime);
    if (managed === undefined)
        return unsupported('cannot install complete retired-member guard');
    ctx.effect(() => {
        const descriptor = Object.getOwnPropertyDescriptor(managed.manager, 'deliverPrompt');
        let active = true;
        const guardedManaged = async (childId, content, options) => {
            if (active && await isRetired(childId)) {
                throw new SubagentError(`AgentTeams member "${childId}" was retired and cannot be resumed`, 'NOT_RESUMABLE');
            }
            return managed.deliver.call(managed.manager, childId, content, options);
        };
        managed.manager.deliverPrompt = guardedManaged;
        // Cordis wraps method reads in fresh Proxies. Compare the actual own
        // descriptor to restore only our contribution, including prototype methods.
        return () => {
            active = false;
            if (Object.getOwnPropertyDescriptor(managed.manager, 'deliverPrompt')?.value !== guardedManaged)
                return;
            if (descriptor === undefined)
                Reflect.deleteProperty(managed.manager, 'deliverPrompt');
            else
                Object.defineProperty(managed.manager, 'deliverPrompt', descriptor);
        };
    }, 'agent-teams: retired member guard');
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
export function memberToolFilter(maxDepth) {
    return resolveMemberToolFilter(undefined, { maxDepth });
}
/**
 * The host's `tools.restrict()` rejection wording: 0.3 names the offenders as
 * "unknown inherited tool". The quoted names are the only part this parser
 * trusts.
 */
const UNKNOWN_TOOL_REPORT = /unknown inherited tool/;
/**
 * Names a `tools.restrict()` rejection reported as unknown, or an empty list
 * for every other failure. Only that report may relax a filter (#164, #166).
 */
function unknownToolNames(error) {
    const message = error instanceof Error ? error.message : String(error);
    if (!UNKNOWN_TOOL_REPORT.test(message))
        return [];
    return [...message.matchAll(/"([^"]+)"/g)].map(match => match[1]);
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
export async function startMemberWithLenientFilter(start, filter, relaxableDeny = BUILTIN_DENY_TOOLS) {
    const current = {
        ...filter.allow === undefined ? {} : { allow: [...filter.allow] },
        deny: [...filter.deny],
    };
    for (;;) {
        try {
            return await start(current);
        }
        catch (error) {
            const unknown = unknownToolNames(error);
            if (unknown.length === 0)
                throw error;
            const droppable = unknown.filter(name => relaxableDeny.includes(name) && current.deny.includes(name));
            if (droppable.length === 0)
                throw error;
            current.deny = current.deny.filter(name => !droppable.includes(name));
        }
    }
}
/** Targeted recursive cancellation through the activation manager registry. */
export async function drainMemberChildren(runtime, parent, ids) {
    const host = runtime;
    // Dispose the exact activations and their descendants through the manager
    // registry, which is the same lifecycle step a targeted drain performs.
    const manager = runtime.manager;
    if (manager?.resident instanceof Map && typeof manager.dispose === 'function') {
        const selected = [...manager.resident.values()].filter(activation => {
            const childId = activation.childId;
            if (childId !== undefined && ids.includes(childId))
                return true;
            return (activation.ancestors ?? []).some(ancestor => ids.includes(ancestor));
        });
        for (const activation of selected)
            await manager.dispose(activation);
        return;
    }
    // Last resort: stop the exact turns. The retired-member deny-list above still
    // blocks any later delivery, so a removed member must not be resumed.
    if (typeof host.interrupt !== 'function')
        return unsupported('missing targeted child drain');
    for (const id of ids)
        host.interrupt.call(runtime, id, { kind: 'ancestor', agent: parent });
}
