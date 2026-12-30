import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createTeamDir, createMessage, appendMailbox, readMailbox, readUnreadMailbox, readPendingMailbox, markMailboxDelivered, writeTeam } from '../lib/state.js'
import { canDeclareDelivery } from '../lib/quality-gates.js'
import { installMailboxAdmission, mailboxPrompt } from '../lib/mailbox.js'
import { installMemberSelectionRuntime, installMemberDelegationGuard } from '../lib/members.js'
import { steerMemberPrompt } from '../lib/harness-compat.js'

function team() { return { id: 'team', name: 'Team', captainSessionId: 'captain', createdAt: 1, taskSeq: 1,
  members: [{ id: 'worker', name: 'worker', joinedAt: 1, status: 'working',
    // Cold resume refuses an unrestricted member: the saved setup the spawn
    // persisted must exist before any admission check can run.
    runtimeSetup: { persona: 'worker persona', toolFilter: { deny: ['captain_only'] } } }],
  tasks: [{ id: 't1', subject: 'Work', assignee: 'worker', status: 'in_progress', attempt: 1, attemptId: 'a1', dependencies: [], createdAt: 1, updatedAt: 1 }],
} }
async function fixture(t) {
  const workspace = await mkdtemp(join(tmpdir(), 'teams-stability-'))
  t.after(() => rm(workspace, { recursive: true, force: true }))
  const root = join(workspace, '.agent-teams'), state = team()
  await createTeamDir(root, state)
  const handlers = new Map(), globalHandlers = new Map(), effects = []
  const ctx = {
    agents: { list: () => [] },
    on(name, fn, options) {
      const target = options?.global === true ? globalHandlers : handlers
      target.set(name, fn)
      return () => target.delete(name)
    },
    effect(setup) { const dispose = setup(); effects.push(dispose); return dispose },
    emit(name, payload) { handlers.get(name)?.(payload) },
    emitGlobal(name, payload) { globalHandlers.get(name)?.(payload) },
    dispose() { for (const dispose of effects.splice(0).reverse()) dispose?.() },
    logger: { info() {}, warn() {} },
  }
  return { root, workspace, state, ctx, handlers, emitGlobal: (name, payload) => ctx.emitGlobal(name, payload) }
}

/** A 0.3 continuable member Agent whose own events carry its descriptor. */
function memberAgent(workspace, hooks) {
  const child = {
    id: 'worker', status: 'running',
    inject() {},
    inbox: { nextStep: [] },
    session: { header: { cwd: workspace, parentSession: 'captain' }, ownEvents: () => [{ type: 'subagent/descriptor', data: {
      version: 3, mode: 'continuable', provider: 'spawn', label: 'agent-teams:team:worker',
    } }] },
  }
 child.ctx = {
   listeners: hooks,
   on(name, fn) { hooks.set(name, fn); return () => hooks.delete(name) },
   effect(setup) { return setup() },
   logger: { info() {}, warn() {} },
    tools: { restrict: () => () => {} },
    systemPrompt: { section: () => () => {}, getSectionOrder: () => 0 },
 }
  return child
}

await test('work, empty, staged, halted and escalated teams cannot falsely declare delivery', () => {
  const state = team()
  for (const status of ['pending', 'claimed', 'in_progress', 'failed']) {
    state.tasks[0].status = status
    assert.equal(canDeclareDelivery(state).ok, false, status)
  }
  state.tasks[0].status = 'completed'
  assert.equal(canDeclareDelivery(state).ok, true)
  for (const extra of [{ phase: 'staged' }, { halted: true }, { escalated: true }, { tasks: [] }]) assert.equal(canDeclareDelivery({ ...state, ...extra }).ok, false)
})

await test('inbox acceptance leaves 32 messages unread; one admitted step consumes them exactly once', async t => {
  const h = await fixture(t)
  installMailboxAdmission(h.ctx, '.agent-teams')
  const messages = Array.from({ length: 32 }, (_, n) => ({ ...createMessage('captain', 'worker', `guidance-${n}`), taskId: 't1', attemptId: 'a1' }))
  for (const message of messages) await appendMailbox(h.root, 'team', 'worker', message)
  await markMailboxDelivered(h.root, 'team', 'worker', messages.map(m => m.id))
  assert.equal((await readUnreadMailbox(h.root, 'team', 'worker')).length, 32)
  assert.equal((await readPendingMailbox(h.root, 'team', 'worker')).length, 0, 'delivered input must not be redelivered by fallback')
  const input = { id: 'host-message', content: [{ type: 'text', text: mailboxPrompt('team', 'worker', messages) }] }
  const payload = { agent: { id: 'worker', session: { header: { cwd: h.workspace }, ownEvents: () => [] } } }
  const admit = () => h.handlers.get('agent/pre-step')(payload, async () => ({ kind: 'enter', messages: [input] }))
  await h.handlers.get('agent/pre-step')(payload, async () => ({ kind: 'reject' }))
  assert.equal((await readUnreadMailbox(h.root, 'team', 'worker')).length, 32, 'rejected step is not consumption')
  assert.equal((await admit()).messages.length, 1)
  assert.equal((await readUnreadMailbox(h.root, 'team', 'worker')).length, 0)
  assert.equal((await admit()).kind, 'reject', 'duplicate wake spends no model call')
  payload.turn = 7
  payload.agent.session.ownEvents = () => [{ type: 'turn/start', data: { turn: 7 } }, { type: 'step/start', data: { turn: 7, step: 1 } }]
  assert.deepEqual(await admit(), { kind: 'enter', messages: [] }, 'already-read mail must not interrupt a pending tool-result continuation')
})

await test('old-generation guidance is discarded while current mail survives the same batch', async t => {
  const h = await fixture(t)
  installMailboxAdmission(h.ctx, '.agent-teams')
  const stale = { ...createMessage('captain', 'worker', 'STALE'), taskId: 't1', attemptId: 'old' }
  const current = { ...createMessage('captain', 'worker', 'CURRENT'), taskId: 't1', attemptId: 'a1' }
  for (const message of [stale, current]) await appendMailbox(h.root, 'team', 'worker', message)
  const decision = await h.handlers.get('agent/pre-step')({ agent: { id: 'worker', session: { header: { cwd: h.workspace }, ownEvents: () => [] } } }, async () => ({ kind: 'enter', messages: [{ content: [{ type: 'text', text: 'Agent captain sent a message:' }, { type: 'text', text: mailboxPrompt('team', 'worker', [stale, current]) }] }] }))
  assert.match(decision.messages[0].content[0].text, /CURRENT/)
  assert.doesNotMatch(decision.messages[0].content[0].text, /STALE/)
  const rows = await readMailbox(h.root, 'team', 'worker')
  assert.ok(rows[0].discardedAt); assert.equal(rows[0].readAt, undefined); assert.ok(rows[1].readAt)
})

await test('reported completion suppresses only redundant native success settlements', async t => {
  const h = await fixture(t)
  installMailboxAdmission(h.ctx, '.agent-teams')
  h.state.tasks[0].status = 'completed'
  await writeTeam(h.root, h.state)
  const summary = 'Background subagent worker finished and will do no further work unless you send it more.'
  const notice = { source: { kind: 'subagent-settled', senderSessionId: 'worker', summary }, content: [{ type: 'text', text: summary }] }
  const payload = { agent: { id: 'captain', session: { header: { cwd: h.workspace }, ownEvents: () => [] } } }
  const admit = messages => h.handlers.get('agent/pre-step')(payload, async () => ({ kind: 'enter', messages }))
  assert.equal((await admit([notice])).messages.length, 1, 'unreported completion must still reach the captain')
  const report = createMessage('worker', 'captain', 'Task t1 completed; concrete result.')
  await appendMailbox(h.root, 'team', 'captain', report)
  assert.equal((await admit([notice])).messages.length, 1, 'unaccepted mailbox report must not hide the fallback')
  await markMailboxDelivered(h.root, 'team', 'captain', [report.id])
  assert.equal((await admit([notice])).kind, 'reject', 'duplicate settlement must spend no model request')
  const user = { source: { kind: 'user' }, content: [{ type: 'text', text: 'Continue with new work' }] }
  assert.deepEqual((await admit([notice, user])).messages, [user], 'unrelated input must survive deduplication')
  for (const altered of [
    { ...notice, source: { ...notice.source, summary: 'Background subagent worker failed before it finished.' } },
    { ...notice, source: { ...notice.source, senderSessionId: 'unrelated' } },
    { ...notice, source: { kind: 'user' } },
  ]) assert.equal((await admit([altered])).messages.length, 1)
  h.state.tasks.push({ ...h.state.tasks[0], id: 't2', status: 'failed', updatedAt: Date.now() + 1 })
  h.state.taskSeq = 2
  await writeTeam(h.root, h.state)
  assert.equal((await admit([notice])).messages.length, 1, 'an older report cannot hide a newer unsuccessful task')
  h.state.tasks.pop()
  h.state.tasks[0].status = 'in_progress'
  await writeTeam(h.root, h.state)
  assert.equal((await admit([notice])).messages.length, 1, 'unfinished work still needs settlement attention')
})

await test('next-step steering delivers through manager.deliverPrompt with the steer mode', async () => {
  const signal = new AbortController().signal, calls = [], captain = { id: 'captain' }, content = [{ type: 'text', text: 'guidance' }]
 const manager = { async deliverPrompt(...args) { assert.equal(this, manager); calls.push(args.at(-1)); return 'id' } }
 await steerMemberPrompt({ manager }, captain, 'worker', content, signal)
  assert.equal(calls[0].delivery, 'steer')
  assert.deepEqual(calls[0].source, { kind: 'agent-teams' }, 'team coordination is host-authored')
  assert.ok(calls[0].signal instanceof AbortSignal)
})

await test('internal wakeups and cold admission are rejected for stopped or retired members', async t => {
  const h = await fixture(t), hooks = new Map()
  const child = memberAgent(h.workspace, hooks)
  h.ctx.subagents = { manager: { async deliverPrompt() {} } }
  installMemberSelectionRuntime(h.ctx, '.agent-teams')
  // 0.3 publishes every member through the serial, vetoable agent/created dispatch.
  h.emitGlobal('agent/created', { agent: child, source: 'startup' })
  const admit = () => hooks.get('agent/pre-step')({ agent: child }, async () => ({ kind: 'enter', messages: [] }))
  assert.equal((await admit()).kind, 'enter')
  h.state.members[0].stopping = true; await writeTeam(h.root, h.state)
  assert.equal((await admit()).kind, 'reject')
  h.state.members[0].stopping = false; h.state.members[0].status = 'removed'; await writeTeam(h.root, h.state)
  assert.equal((await admit()).kind, 'reject')
  await rm(join(h.root, 'team'), { recursive: true })
  assert.equal((await admit()).kind, 'reject')
  h.ctx.dispose()
})

await test('member-relative delegation limit covers managed creations and preserves unrelated siblings', async t => {
  const h = await fixture(t), created = []
  const descriptor = () => [{ type: 'subagent/descriptor', data: { version: 3, mode: 'continuable', provider: 'spawn', label: 'agent-teams:team:worker' } }]
  const worker = { id: 'worker', session: { header: { cwd: h.workspace, parentSession: 'captain' }, ownEvents: descriptor } }
  const nested = { id: 'nested', session: { header: { cwd: h.workspace, parentSession: 'worker' }, ownEvents: () => [] } }
  h.ctx.agents = { get: id => id === 'worker' ? worker : id === 'nested' ? nested : undefined }
  h.ctx.subagents = { async startActivation(spec) { created.push(spec.parent.id); return { childId: 'new', result: Promise.resolve({}) } } }
  installMemberDelegationGuard(h.ctx, '.agent-teams', 0)
  const start = parent => h.ctx.subagents.startActivation({ provider: 'spawn', label: 'child', signal: new AbortController().signal, parent, prompt: [], delivery: 'parent' })
  await assert.rejects(start(worker), /delegation limit/)
  await assert.rejects(start(nested), /delegation limit/, 'descendants resolve the member parent through the live registry chain')
  await start({ id: 'captain', session: { header: {}, ownEvents: () => [] } })
  assert.deepEqual(created, ['captain'])
  h.ctx.dispose()
  await start(worker)
  assert.deepEqual(created, ['captain', 'worker'], 'HMR disposal makes the guard inert')
})
