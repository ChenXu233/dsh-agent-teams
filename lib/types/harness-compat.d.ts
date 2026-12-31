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
import type { Context } from '@deepseek-ai/cordis';
import type { Agent, AgentOptions } from '@deepseek-ai/dsh-agent';
import type { ContentBlock, MessageId, MessageSource } from '@deepseek-ai/dsh-llm';
import type { Session, SessionEvent, SessionId } from '@deepseek-ai/dsh-session';
import { type MemberToolFilter } from './tool-policies.ts';
type Setup = (childCtx: Context, child: Agent) => () => void;
/** Creation contract of the unified activation manager. */
export interface MemberStartSpec {
    provider: string;
    label: string;
    request: {
        parent: Agent;
        prompt: ContentBlock[];
        agentOptions?: AgentOptions;
        persona?: string;
        toolFilter?: MemberToolFilter;
    };
    signal: AbortSignal;
}
export declare function startMember(runtime: Context['subagents'], spec: MemberStartSpec): Promise<{
    childId: SessionId;
}>;
/** Guard the one creation API the plugin delegates through. */
export declare function guardSubagentCreation(ctx: Context, check: (parent: Agent) => void): void;
declare module '@deepseek-ai/dsh-llm/types' {
    interface MessageSourceMap {
        'agent-teams': {
            readonly kind: 'agent-teams';
        };
    }
}
/** Source kinds this plugin mints; the running host's vocabulary merge admits them. */
export type AgentTeamsSource = {
    readonly kind: 'agent-teams';
} | {
    readonly kind: 'agent-teams-command';
    readonly goal?: string;
    readonly profile?: string;
};
/** Source for one AgentTeams-authored message. */
export declare function agentTeamsSource(modern: AgentTeamsSource): MessageSource;
/**
 * Run the listener for every Agent created after this call and for every Agent
 * already in the registry. 0.3 dispatches `agent/created` through the new
 * Agent's scope, so the listener is global: the plugin context is a sibling of
 * that Agent, not one of its ancestors.
 */
export declare function onAgentReady(ctx: Context, listener: (agent: Agent) => void): () => void;
/** Read child-owned history, excluding any descriptor inherited from a parent. */
export declare function sessionOwnEvents(session: Session): readonly SessionEvent[];
/** Turn whose committed stream ended on the output-token limit, when one did. */
export declare function outputLimitTurn(event: SessionEvent): number | undefined;
/** Install before the first request, including cold resume, with HMR cleanup. */
export declare function installContinuableMemberSetup(ctx: Context, setup: Setup): void;
/** Queue a distinct host-authored turn; never substitute model-message steer. */
export declare function queueMemberPrompt(runtime: Context['subagents'], parent: Agent, childId: SessionId, content: ContentBlock[], signal: AbortSignal): Promise<MessageId>;
/** Coordination joins the nearest step, including waking an idle/cold child. */
export declare function steerMemberPrompt(runtime: Context['subagents'], parent: Agent, childId: SessionId, content: ContentBlock[], signal: AbortSignal): Promise<MessageId>;
/**
 * Guard the resumable delivery path, preserving the native service receiver.
 * The manager addresses a child id, not a parent Agent, so the retirement
 * check receives only the target.
 */
export declare function guardSubagentDelivery(ctx: Context, isRetired: (targetId: SessionId) => Promise<boolean>): void;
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
export declare function memberToolFilter(maxDepth: number | undefined): MemberToolFilter;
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
export declare function startMemberWithLenientFilter<T>(start: (filter: MemberToolFilter) => Promise<T>, filter: MemberToolFilter, relaxableDeny?: readonly string[]): Promise<T>;
/** Targeted recursive cancellation through the activation manager registry. */
export declare function drainMemberChildren(runtime: Context['subagents'], parent: Agent, ids: readonly SessionId[]): Promise<void>;
export {};
