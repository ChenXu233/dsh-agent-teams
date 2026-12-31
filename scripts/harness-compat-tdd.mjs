/** Native service dispatch plus targeted compatibility lifecycle regressions.
 * Real full-CLI/composition validation is recorded separately by the host lab.
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { SubagentError, SubagentRuntime } from '@deepseek-ai/dsh-subagent'
import { startMember, startMemberWithLenientFilter, guardSubagentCreation, guardSubagentDelivery, installContinuableMemberSetup, memberToolFilter, onAgentReady, queueMemberPrompt, sessionOwnEvents, steerMemberPrompt, drainMemberChildren } from '../lib/harness-compat.js'
import { installMemberSelectionRuntime, installMemberDelegationGuard, spawnMember } from '../lib/members.js'
import { createTeamDir } from '../lib/state.js'
import { CAPTAIN_TOOL_NAMES } from '../lib/tool-names.js'

const signal = new AbortController().signal
const source = { kind: 'agent-teams' }
const content = [{ type: 'text', text: 'next distinct turn' }]

function scope(extra = {}) {
  const listeners = new Map()
  const globalListeners = new Map()
  const effects = []
  const ctx = {
    agents: { list: () => [] },
    ...extra, listeners, globalListeners,
    logger: { info() {}, warn() {} },
    on(name, fn, options) {
      const target = options?.global === true ? globalListeners : listeners
      const set = target.get(name) ?? new Set()
      target.set(name, set)
      set.add(fn)
      return () => set.delete(fn)
    },
    effect(setup) { const dispose = setup(); effects.push(dispose); return dispose },
    emit(name, payload) { for (const fn of [...listeners.get(name) ?? []]) fn(payload) },
    emitGlobal(name, payload) { for (const fn of [...globalListeners.get(name) ?? []]) fn(payload) },
    dispose() { for (const dispose of effects.splice(0).reverse()) dispose() },
  }
  return ctx
}

function managedRuntime() {
  return { manager: { async deliverPrompt() {} }, sendMessage() {} }
}

function child({ workspace = process.cwd(), effort, inherited = false } = {}) {
  const descriptor = { type: 'subagent/descriptor', data: {
    version: 3, mode: 'continuable', provider: 'spawn', label: 'agent-teams:team:worker',
    agentProvider: 'primary', agentModel: 'model',
  } }
  const agent = {
    id: 'member-id', status: 'idle', whenIdle: async () => {},
    cancel() {},
    followup() {},
    inject() {},
    inbox: { nextStep: [] },
    options: { provider: 'primary', model: 'model', reasoningEffort: effort },
    session: { header: { cwd: workspace, parentSession: 'captain' }, ownEvents: () => inherited ? [] : [descriptor] },
    // Harness 0.3 owns the step route on Agent.model.
    modelSelection: undefined,
    model: { select(value) { agent.modelSelection = value } },
  }
  // Member setups restrict tools and add the persona section on this scope.
  agent.ctx = scope({
    tools: { restrict: () => () => {} },
    systemPrompt: { section: () => () => {}, getSectionOrder: () => 0 },
  }) // Harness 0.1.5 no longer exposes Context.agent.
  return agent
}

async function selection(agent) {
  for (const assemble of agent.ctx.listeners.get('system-prompt/assemble') ?? []) {
    await assemble({}, {}, async () => ({ variables: {} }))
  }
  // 0.3 writes the route through Agent.model.select(); the request listener
  // chain only re-asserts it against blanket policies.
  return agent.modelSelection ?? requestSelection(agent)
}

async function requestSelection(agent) {
  let config = { provider: 'inherited', model: 'parent-model', reasoningEffort: 'low' }
  for (const request of agent.ctx.listeners.get('agent/request') ?? []) {
    const previous = config
    config = await request({ agent }, async () => previous)
  }
  return config
}

async function spawnFixture(overrides = {}) {
  let received
  const ctx = { subagents: {
    getProvider: () => ({ continuable: true }),
    startActivation: async function (spec) { assert.equal(this, ctx.subagents); received = spec; return { childId: 'child', result: Promise.resolve({}) } },
    ...overrides,
  } }
  return { ctx, received: () => received }
}

const spawnTeam = captain => ({ id: 'team', name: 'Team', captainSessionId: captain.id, members: [], tasks: [], createdAt: 1, taskSeq: 0 })
const spawnMemberDraft = () => ({ id: '', name: 'worker', role: 'engineer', joinedAt: 1, status: 'idle' })
const spawnSelection = { provider: 'chosen', model: 'model', reasoningEffort: 'high' }
const runSelections = { withPending: (_p, _l, _s, run) => run() }

/** A live member Agent whose registry row resolves through its own ctx. */
function memberAgent(workspace) {
  const agent = child({ workspace })
  agent.id = 'worker-session'
  return agent
}

await test('native SubagentRuntime exposes the 0.3 manager delivery and retirement guard', async t => {
  const host = new Context()
  host.provide('workingDirectory', {})
  host.provide('sessionProjections', { register: async () => ({ stateOf: () => ({}) }) })
  host.provide('agents', { get: () => undefined, list: () => [] })
  const fiber = host.plugin(SubagentRuntime)
  t.after(() => fiber.dispose())
  await fiber.await()
  const runtime = host.subagents
  assert.ok(runtime)
  assert.equal(typeof runtime.startActivation, 'function')
  const accepted = []
  const manager = {
    async deliverPrompt(id, body, options) {
      assert.equal(this, manager)
      accepted.push({ path: 'deliver', id, body, source: options.source, delivery: options.delivery })
      return 'accepted'
    },
  }
  // Replace only the downstream manager; the real service methods keep their receiver.
  runtime.manager = manager
  const captain = { id: 'captain', session: { header: {} } }
  const ctx = scope({ subagents: runtime })
  const beforeManager = Object.getOwnPropertyDescriptor(manager, 'deliverPrompt')
  guardSubagentDelivery(ctx, async id => id === 'retired')
  assert.equal(await queueMemberPrompt(runtime, captain, 'active', content, signal), 'accepted')
  assert.deepEqual(accepted[0], { path: 'deliver', id: 'active', body: content, source, delivery: 'queue' })
  await assert.rejects(queueMemberPrompt(runtime, captain, 'retired', content, signal), { code: 'NOT_RESUMABLE' })
  await assert.rejects(steerMemberPrompt(runtime, captain, 'retired', content, signal), { code: 'NOT_RESUMABLE' })
  ctx.dispose()
  assert.deepEqual(Object.getOwnPropertyDescriptor(manager, 'deliverPrompt'), beforeManager)
  // The native direct call keeps working; the retired check is the guard's own.
  assert.equal(await manager.deliverPrompt('retired', content, { source, signal, delivery: 'queue' }), 'accepted')
})

await test('modern queue and steer both carry the managed delivery, including nested HMR disposal', async () => {
  const calls = []
  const manager = {
    async deliverPrompt(...args) { assert.equal(this, manager); calls.push(args); return Promise.resolve('queued') },
  }
  const runtime = { manager, sendMessage() { assert.fail('public sendMessage is steer-only; team jobs use the manager') } }
  const captain = { id: 'captain' }
  const first = scope({ subagents: runtime })
  const second = scope({ subagents: runtime })
  guardSubagentDelivery(first, async id => id === 'retired-first')
  guardSubagentDelivery(second, async id => id === 'retired-second')
  await assert.rejects(queueMemberPrompt(runtime, captain, 'retired-first', content, signal), { code: 'NOT_RESUMABLE' })
  await assert.rejects(steerMemberPrompt(runtime, captain, 'retired-second', content, signal), { code: 'NOT_RESUMABLE' })
  first.dispose()
  assert.equal(await queueMemberPrompt(runtime, captain, 'retired-first', content, signal), 'queued')
  second.dispose()
  assert.equal(await steerMemberPrompt(runtime, captain, 'retired-second', content, signal), 'queued')
  assert.deepEqual(calls[0], ['retired-first', content, { source, signal, delivery: 'queue' }])
  assert.equal(calls.at(-1)[2].delivery, 'steer')
  assert.ok(calls.every(([, , options]) => options.delivery === 'queue' || options.delivery === 'steer'))
})

await test('missing managed delivery or ownEvents fails explicitly', async () => {
  const runtime = {}
  await assert.rejects(queueMemberPrompt(runtime, {}, 'child', content, signal), /missing host prompt delivery/)
  await assert.rejects(steerMemberPrompt(runtime, {}, 'child', content, signal), /missing host prompt delivery/)
  assert.throws(() => guardSubagentDelivery(scope({ subagents: runtime }), async () => false), /unsupported Harness/)
  assert.throws(() => sessionOwnEvents({ header: {} }), /ownEvents is not a function/,
    'the 0.3 boundary forwards to the native session API without a fallback shim')
})

await test('own history reads session.ownEvents and the inherited seed prefix stays excluded', () => {
  const own = { type: 'subagent/descriptor', data: { label: 'member' } }
  const session = { header: { seedLength: 1 }, ownEvents() { assert.equal(this, session); return [own] } }
  assert.deepEqual(sessionOwnEvents(session), [own],
    'ownEvents already excludes the parent-inherited descriptor prefix')
})

await test('onAgentReady subscribes globally and its disposer removes only that listener', () => {
  const ctx = scope()
  const seen = []
  const stop = onAgentReady(ctx, agent => seen.push(agent.id))
  const agent = child()
  ctx.emit('agent/created', { agent, source: 'startup' })
  assert.deepEqual(seen, [], 'a scoped dispatch must not reach the global listener')
  ctx.emitGlobal('agent/created', { agent, source: 'startup' })
  assert.deepEqual(seen, ['member-id'], 'the global agent/created listener observes the new Agent')
  stop()
  ctx.emitGlobal('agent/created', { agent, source: 'startup' })
  assert.deepEqual(seen, ['member-id'])
})

await test('synchronous 0.3 setup selects the first request, deduplicates events, and disposes for HMR', async () => {
  const ctx = scope({ subagents: managedRuntime() })
  const bridge = installMemberSelectionRuntime(ctx, '.agent-teams')
  const agent = child()
  await bridge.withPending('captain', 'agent-teams:team:worker', {
    provider: 'selected', model: 'selected-model', reasoningEffort: 'high',
  }, async () => {
    ctx.emitGlobal('agent/created', { agent, source: 'startup' })
    // One request listener: this plugin's prepended route guard that keeps a
    // pinned effort winning over a deployment-wide subagent effort policy.
    assert.equal(agent.ctx.listeners.get('agent/request').size, 1)
    ctx.emitGlobal('agent/created', { agent, source: 'startup' })
    assert.equal(agent.ctx.listeners.get('agent/request').size, 1, 'a duplicate setup must not leak handlers')
    assert.deepEqual(await selection(agent), { provider: 'selected', model: 'selected-model', reasoningEffort: 'high' })
  })
  ctx.dispose()
  assert.equal(agent.ctx.listeners.get('agent/request').size, 0)
  assert.equal(agent.ctx.listeners.get('agent/error').size, 0)
  assert.equal(agent.ctx.listeners.get('agent/pre-step').size, 0)
  agent.ctx.dispose()
})

await test('child disposal releases lifecycle contributions and permits a same-id resumed Agent', async () => {
  const ctx = scope({ subagents: managedRuntime() })
  let setups = 0
  let disposals = 0
  installContinuableMemberSetup(ctx, () => { setups++; return () => { disposals++ } })
  const first = child()
  ctx.emitGlobal('agent/created', { agent: first, source: 'startup' })
  first.ctx.dispose()
  assert.equal(disposals, 1)
  const second = child()
  ctx.emitGlobal('agent/created', { agent: second, source: 'startup' })
  assert.equal(setups, 2)
  ctx.dispose()
  assert.equal(disposals, 2)
  second.ctx.dispose()
  assert.equal(disposals, 2)
})

await test('setup exception vetoes creation synchronously instead of admitting a default-route request', () => {
  const ctx = scope({ subagents: managedRuntime() })
  installContinuableMemberSetup(ctx, () => { throw new Error('damaged durable model route') })
  // agent/created is serial and vetoable: the synchronous dispatch must throw.
  assert.throws(() => ctx.emitGlobal('agent/created', { agent: child(), source: 'startup' }),
    /member initialization failed.*damaged durable model route/)
  const plain = child()
  assert.throws(() => ctx.emitGlobal('agent/created', { agent: plain, source: 'startup' }), /member initialization failed/)
  assert.equal(plain.ctx.listeners.size, 0, 'a vetoed member must not keep plugin handlers')
  ctx.dispose()
})

await test('a member-label child without own team state installs admission only; inherited descriptors install nothing', async t => {
  const foreignWorkspace = await mkdtemp(join(tmpdir(), 'agent-teams-compat-foreign-'))
  t.after(() => rm(foreignWorkspace, { recursive: true, force: true }))
  const ctx = scope({ subagents: managedRuntime() })
  installMemberSelectionRuntime(ctx, '.agent-teams')
  const agent = child({ inherited: true })
  ctx.emitGlobal('agent/created', { agent, source: 'startup' })
  assert.equal(agent.ctx.listeners.size, 0, 'no descriptor, no member setup at all')
  const foreign = child({ workspace: foreignWorkspace })
  foreign.session.ownEvents = () => [{ type: 'subagent/descriptor', data: {
    version: 3, mode: 'continuable', provider: 'spawn', label: 'external-research-worker',
    agentProvider: 'primary', agentModel: 'model',
  } }]
  ctx.emitGlobal('agent/created', { agent: foreign, source: 'startup' })
  // Admission and residency are lifecycle-level, but selection and failure
  // hooks belong to agent-teams members only.
  assert.equal(foreign.ctx.listeners.get('agent/request'), undefined, 'no member route selection')
  assert.equal(foreign.ctx.listeners.get('agent/request-finish'), undefined, 'no member fallback hook')
  assert.equal(foreign.ctx.listeners.get('session/event'), undefined, 'no member output-limit hook')
  assert.equal(foreign.modelSelection, undefined)
  ctx.dispose()
  assert.equal(foreign.ctx.listeners.get('agent/request'), undefined)
})

for (const fallbackActive of [false, true]) {
  await test(`cold resume restores route and effort coherently (fallbackActive=${fallbackActive})`, async t => {
    const workspace = await mkdtemp(join(tmpdir(), 'agent-teams-compat-'))
    t.after(() => rm(workspace, { recursive: true, force: true }))
    await createTeamDir(join(workspace, '.agent-teams'), {
      id: 'team', name: 'Team', captainSessionId: 'captain', createdAt: 1, taskSeq: 0, tasks: [],
      members: [{ id: 'member-id', name: 'worker', status: 'idle', joinedAt: 1,
        provider: 'primary', model: 'model', reasoningEffort: 'high',
        runtimeSetup: { persona: 'restored persona', toolFilter: { deny: ['captain_only'] } },
        fallback: { provider: 'backup', model: 'backup-model' }, fallbackActive,
        ...(fallbackActive ? { activeProvider: 'backup', activeModel: 'backup-model' } : {}),
      }],
    })
    const ctx = scope({ subagents: managedRuntime() })
    t.after(() => ctx.dispose())
    installMemberSelectionRuntime(ctx, '.agent-teams')
    const agent = child({ workspace })
    ctx.emitGlobal('agent/created', { agent, source: 'startup' })
    assert.deepEqual(await selection(agent), fallbackActive
      ? { provider: 'backup', model: 'backup-model' }
      : { provider: 'primary', model: 'model', reasoningEffort: 'high' })
    if (fallbackActive) {
      let delegated = 0
      const handler = [...agent.ctx.listeners.get('agent/request-finish')][0]
      assert.equal(await handler({ agent, signal, attemptId: 'att', config: { provider: 'primary', model: 'model' }, reason: { kind: 'error', failure: { code: 'AUTH' } } }, async () => { delegated++ }), undefined)
      assert.equal(delegated, 1, 'an exhausted fallback delegates without failing the task')
    } else {
      const handler = [...agent.ctx.listeners.get('agent/request-finish')][0]
      // Modern recovery closes the prepared step instead of retrying it.
      assert.deepEqual(await handler({ agent, signal, attemptId: 'att', config: { provider: 'primary', model: 'model' }, reason: { kind: 'error', failure: { code: 'AUTH' } } }, async () => undefined), undefined)
      assert.deepEqual(agent.modelSelection, { provider: 'backup', model: 'backup-model' })
    }
  })
}

await test('spawn starts through the managed activation and keeps the persona and tool filter', async () => {
  const { ctx, received } = await spawnFixture()
  const captain = { id: 'captain' }
  const member = spawnMemberDraft()
  await spawnMember(ctx, { provider: 'spawn', maxDepth: 0 }, runSelections,
    spawnSelection, captain, spawnTeam(captain), member, '.agent-teams', signal)
  assert.equal(received().provider, 'spawn')
  assert.equal(received().delivery, 'parent')
  assert.equal(received().parent.id, 'captain')
  assert.deepEqual(received().agentOptions, { provider: 'chosen', model: 'model', reasoningEffort: 'high' })
  assert.ok(!('request' in received()))
  assert.ok(!('persona' in received()), 'persona and toolFilter stay in the pending setup, never in the managed request')
  assert.ok(!('toolFilter' in received()))
  assert.match(received().prompt[0].text, /joined the team/)
  assert.equal(member.id, 'child')
  assert.ok(member.runtimeSetup.toolFilter.deny.includes('agent_teams_create'))
  assert.ok(member.runtimeSetup.toolFilter.deny.includes('send_message'), 'default members have only one parent-report channel')
  assert.match(member.runtimeSetup.persona, /engineer/)
})

await test('a provider without the continuable declaration cannot host a member', async () => {
  const unsupported = { subagents: {
    getProvider: () => ({ capabilities: {} }),
    startActivation: async () => { throw new Error('must not start') },
  } }
  const captain = { id: 'captain' }
  await assert.rejects(
    spawnMember(unsupported, { provider: 'spawn', maxDepth: 0 }, runSelections,
      spawnSelection, captain, spawnTeam(captain), spawnMemberDraft(), '.agent-teams', signal),
    /does not support continuable members/,
  )
})

await test('depth deny entries resolve against the host tool registry (#163, #164)', async () => {
  assert.deepEqual(
    memberToolFilter(0).deny,
    [...CAPTAIN_TOOL_NAMES, 'subagent', 'send_message'],
    'the built-in depth entries name the default host tool names verbatim',
  )
  assert.deepEqual(memberToolFilter(1).deny, [...CAPTAIN_TOOL_NAMES], 'delegation-allowed members carry no depth entries')
  // Host compositions register the delegation tool under a configurable name
  // (dsh-tool-subagent `toolName`, default `subagent`; the dsh-base web-style
  // composition ships `subagent_fork`). tools.restrict() rejects unknown names
  // and aborts the whole spawn, so the lenient retry drops exactly the names
  // the running host reports unknown — never an owner-declared policy name.
  const surviving = await startMemberWithLenientFilter(
    async candidate => {
      if (candidate.deny.includes('subagent')) throw new Error('unknown inherited tool "subagent"')
      return candidate
    },
    memberToolFilter(0),
  )
  assert.ok(!surviving.deny.includes('subagent'), 'spawn survives hosts that renamed the delegation tool')
  assert.ok(surviving.deny.includes('send_message'), 'parent-report channel stays denied')
  assert.ok(CAPTAIN_TOOL_NAMES.every(name => surviving.deny.includes(name)), 'captain tools stay denied')
  await assert.rejects(
    startMemberWithLenientFilter(
      async () => { throw new Error('unknown inherited tool "custom_lock"') },
      { deny: ['custom_lock'] },
      [],
    ),
    /unknown inherited tool/,
    'a name the owner declared is never relaxed: the spawn fails loud',
  )
})

await test('managed activations restore scoped persona and tools before fresh and cold requests', async t => {
  const workspace = await mkdtemp(join(tmpdir(), 'agent-teams-managed-'))
  t.after(() => rm(workspace, { recursive: true, force: true }))
  const setup = { persona: 'EXACT_MEMBER_PERSONA', toolFilter: { deny: ['captain_only'] } }
  const team = { id: 'team', name: 'Team', captainSessionId: 'captain', createdAt: 1, taskSeq: 0, tasks: [],
    members: [{ id: 'member-id', name: 'worker', status: 'idle', joinedAt: 1,
      provider: 'primary', model: 'model', runtimeSetup: setup }] }
  await createTeamDir(join(workspace, '.agent-teams'), team)
  for (const cold of [false, true]) {
    const ctx = scope({ subagents: { ...managedRuntime(), startActivation() {} } })
    const bridge = installMemberSelectionRuntime(ctx, '.agent-teams')
    const agent = child({ workspace })
    const installed = new Map()
    agent.ctx.tools = { restrict(filter) { installed.set('filter', filter); return () => installed.delete('filter') } }
    agent.ctx.systemPrompt = { getSectionOrder: () => 1, section(section) {
      installed.set('persona', section.text); return () => installed.delete('persona')
    } }
    const admit = async () => {
      ctx.emitGlobal('agent/created', { agent, source: 'startup' })
      assert.deepEqual(installed.get('filter'), setup.toolFilter)
      assert.equal(installed.get('persona'), setup.persona)
      assert.equal((await selection(agent)).provider, 'primary')
    }
    if (cold) await admit()
    else await bridge.withPending('captain', 'agent-teams:team:worker', { provider: 'primary', model: 'model' }, admit, setup)
    ctx.dispose()
    assert.equal(installed.size, 0)
  }
})

await test('startMember strips retired options and guards native activation creation', async () => {
  let received
  const runtime = {
    async startActivation(spec) { assert.equal(this, runtime); received = spec; return { childId: 'child', result: Promise.resolve({}) } },
  }
  const ctx = scope({ subagents: runtime })
  guardSubagentCreation(ctx, parent => { if (parent.id === 'member') throw Error('depth exceeded') })
  const spec = { provider: 'spawn', label: 'worker', signal, request: { parent: { id: 'captain' }, prompt: content, persona: 'role', toolFilter: { deny: [] } } }
  assert.equal((await startMember(runtime, spec)).childId, 'child')
  assert.equal(received.delivery, 'parent')
  assert.equal(received.parent.id, 'captain')
  assert.deepEqual(received.prompt, content)
  assert.ok(!('request' in received)); assert.ok(!('persona' in received)); assert.ok(!('toolFilter' in received))
  await assert.rejects(runtime.startActivation({ ...spec.request, parent: { id: 'member' }, provider: spec.provider, label: spec.label, signal, delivery: 'parent' }), /depth exceeded/)
  ctx.dispose()
  await runtime.startActivation({ ...spec.request, parent: { id: 'member' }, provider: spec.provider, label: spec.label, signal, delivery: 'parent' })
})

await test('startMember fails explicitly when the managed activation API is missing', async () => {
  const spec = { provider: 'spawn', label: 'worker', signal, request: { parent: { id: 'captain' }, prompt: content } }
  await assert.rejects(startMember({}, spec), /missing managed activation API/)
  await assert.rejects(startMember({ startActivation: 42 }, spec), /missing managed activation API/)
})

await test('managed cold resume rejects missing setup and fresh failed persona rolls back tool scope', async t => {
  const workspace = await mkdtemp(join(tmpdir(), 'agent-teams-managed-failure-'))
  t.after(() => rm(workspace, { recursive: true, force: true }))
  await createTeamDir(join(workspace, '.agent-teams'), {
    id: 'team', name: 'Team', captainSessionId: 'captain', createdAt: 1, taskSeq: 0, tasks: [],
    members: [{ id: 'member-id', name: 'worker', status: 'idle', joinedAt: 1, provider: 'primary', model: 'model' }],
  })
  const ctx = scope({ subagents: { ...managedRuntime(), startActivation() {} } })
  const bridge = installMemberSelectionRuntime(ctx, '.agent-teams')
  const cold = child({ workspace })
  assert.throws(() => ctx.emitGlobal('agent/created', { agent: cold, source: 'startup' }), /runtime setup is missing/)
  assert.equal(cold.ctx.listeners.get('agent/pre-step').size, 0)
  const fresh = child({ workspace })
  let restricted = false
  fresh.ctx.tools = { restrict() { restricted = true; return () => { restricted = false } } }
  fresh.ctx.systemPrompt = { getSectionOrder: () => 1, section() { throw Error('persona refused') } }
  await assert.rejects(bridge.withPending('captain', 'agent-teams:team:worker', { provider: 'primary', model: 'model' }, async () => {
    ctx.emitGlobal('agent/created', { agent: fresh, source: 'startup' })
  }, { persona: 'role', toolFilter: { deny: [] } }), /persona refused/)
  assert.equal(restricted, false)
  assert.equal(fresh.ctx.listeners.get('agent/pre-step').size, 0)
  assert.equal(bridge.isPendingMember(fresh), false)
  ctx.dispose()
})

await test('reload rehydrates live agents once and a failing restoration fails loud at install', async () => {
  const agent = child()
  const extra = { subagents: managedRuntime(), agents: { list: () => [agent] } }
  let installed = 0, disposed = 0
  const setup = () => { installed++; return () => { disposed++ } }
  const first = scope(extra)
  installContinuableMemberSetup(first, setup)
  first.dispose()
  const second = scope(extra)
  installContinuableMemberSetup(second, setup)
  second.emitGlobal('agent/created', { agent, source: 'startup' })
  assert.deepEqual({ installed, disposed }, { installed: 2, disposed: 1 },
    'the dispatch is a no-op for an already hydrated Agent')
  second.dispose()
  assert.equal(disposed, 2)
  const broken = scope(extra)
  assert.throws(() => installContinuableMemberSetup(broken, () => { throw new Error('invalid saved setup') }),
    /member initialization failed.*invalid saved setup/,
    'a member whose saved contract cannot be restored must not start on a default route')
  broken.dispose()
  assert.equal(disposed, 2, 'a failed install contributes nothing to dispose')
  assert.equal((await requestSelection(agent)).model, 'parent-model')
  agent.ctx.dispose()
  assert.equal(disposed, 2)
})

await test('managed delivery wakes a cold member through manager.deliverPrompt', async () => {
  const calls = []
  const manager = {
    resident: new Map(),
    async deliverPrompt(childId, body, options) {
      assert.equal(this, manager)
      calls.push({ id: childId, body, delivery: options.delivery })
      this.resident.set(childId, { childId, ancestors: ['captain'] })
      return 'accepted'
    },
  }
  const runtime = { manager }
  const captain = { id: 'captain' }
  assert.equal(await queueMemberPrompt(runtime, captain, 'cold-worker', content, signal), 'accepted')
  assert.equal(await steerMemberPrompt(runtime, captain, 'cold-worker', content, signal), 'accepted')
  assert.deepEqual(calls, [
    { id: 'cold-worker', body: content, delivery: 'queue' },
    { id: 'cold-worker', body: content, delivery: 'steer' },
  ], 'both modes address the child id through the manager, so its resume keeps working')
})

await test('serial agent/created installs before first request, deduplicates and cleans up', () => {
  const ctx = scope({ subagents: managedRuntime() })
  const agent = child()
  let installed = 0, disposed = 0
  installContinuableMemberSetup(ctx, () => { installed++; return () => { disposed++ } })
  ctx.emitGlobal('agent/created', { agent, source: 'startup' })
  assert.equal(installed, 1)
  ctx.emitGlobal('agent/created', { agent, source: 'startup' })
  assert.equal(installed, 1, 'duplicate setup must not leak handlers')
  ctx.dispose()
  assert.equal(disposed, 1)
  agent.ctx.dispose()
  assert.equal(disposed, 1)
})

await test('a host with the resident registry disposes exact activations and descendants', async () => {
  const disposed = []
  const managed = {
    manager: {
      resident: new Map([
        ['one', { childId: 'one' }],
        ['nested', { childId: 'nested', ancestors: ['one'] }],
        ['other', { childId: 'other' }],
      ]),
      async dispose(activation) { disposed.push(activation.childId) },
    },
  }
  await drainMemberChildren(managed, { id: 'captain' }, ['one'])
  assert.deepEqual(disposed.sort(), ['nested', 'one'])
  await drainMemberChildren(managed, { id: 'captain' }, ['missing'])
  assert.equal(disposed.length, 2, 'unknown ids drain nothing through the registry path')
})

await test('a host without a targeted drain interrupts the exact removed members', async () => {
  const interrupted = []
  const runtime = {
    interrupt(id, authority) { interrupted.push([id, authority.kind, authority.agent.id]) },
  }
  const captain = { id: 'captain' }
  await drainMemberChildren(runtime, captain, ['one', 'two'])
  assert.deepEqual(interrupted, [['one', 'ancestor', 'captain'], ['two', 'ancestor', 'captain']])
  await assert.rejects(drainMemberChildren({}, captain, ['one']), /missing targeted child drain/)
})

await test('member-relative delegation limit covers managed creations and preserves unrelated siblings', async t => {
  const workspace = await mkdtemp(join(tmpdir(), 'agent-teams-compat-depth-'))
  t.after(() => rm(workspace, { recursive: true, force: true }))
  await createTeamDir(join(workspace, '.agent-teams'), {
    id: 'team', name: 'Team', captainSessionId: 'captain', createdAt: 1, taskSeq: 0, tasks: [],
    members: [{ id: 'worker-session', name: 'worker', joinedAt: 1, status: 'working', provider: 'primary', model: 'model' }],
  })
  const created = []
  const hctx = scope({
    subagents: { async startActivation(spec) { created.push(spec.parent.id); return { childId: 'new', result: Promise.resolve({}) } } },
    agents: { get: id => id === 'worker-session' ? memberAgent(workspace) : undefined },
  })
  installMemberDelegationGuard(hctx, '.agent-teams', 0)
  // The managed activation request is flat: parent, prompt, and signal are
  // top-level fields, unlike the pre-0.3 startContinuable spec.
  const start = parent => hctx.subagents.startActivation({ provider: 'spawn', label: 'nested', signal, parent, prompt: content, delivery: 'parent' })
  await assert.rejects(start(memberAgent(workspace)), /delegation limit/)
  // A member's descendant resolves the member parent through the live registry chain.
  const belowMember = { id: 'below', session: { header: { cwd: workspace, parentSession: 'worker-session' }, ownEvents: () => [] } }
  await assert.rejects(start(belowMember), /delegation limit/)
  await start({ id: 'captain', session: { header: {}, ownEvents: () => [] } })
  assert.deepEqual(created, ['captain'])
  hctx.dispose()
  await start(memberAgent(workspace))
  assert.deepEqual(created, ['captain', 'worker-session'], 'HMR disposal makes the guard inert')
})

await test('the retired-member delivery guard throws SubagentError NOT_RESUMABLE', async () => {
  const manager = { async deliverPrompt() { return 'accepted' } }
  const runtime = { manager }
  const ctx = scope({ subagents: runtime })
  guardSubagentDelivery(ctx, async id => id === 'gone')
  await assert.rejects(queueMemberPrompt(runtime, { id: 'captain' }, 'gone', content, signal),
    error => error instanceof SubagentError && error.code === 'NOT_RESUMABLE')
  ctx.dispose()
})
