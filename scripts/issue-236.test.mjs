// Issue #236 regression, on the 0.3-only boundary.
//
// The original bug chose between a released `plugin` wrapper and the modern
// source from a resolved DSH module constant that could go stale in a pinned
// profile. The 0.3 refactor removed the choice entirely: agentTeamsSource()
// passes the modern kind through unconditionally, so a stale module copy can
// no longer flip the wrapper. These cases pin the surviving contract:
// the modern and command kinds round-trip untouched, and the two real call
// sites (captain steering, the /agent-teams gesture boundary) stamp sources
// through that single path.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { agentTeamsSource } from '../lib/harness-compat.js'
import { steerCaptainReport } from '../lib/members.js'
import { createUserMessage } from '@deepseek-ai/dsh-llm'

const modern = { kind: 'agent-teams' }
const command = { kind: 'agent-teams-command', goal: 'report on the plugin' }

await test('sources pass through unconditionally, with no format negotiation', () => {
  assert.deepEqual(agentTeamsSource(modern), modern)
  assert.deepEqual(agentTeamsSource(command), command)
})

await test('a captain report through a real call site stamps the modern source', () => {
  const steered = []
  const captain = { steer(message) { steered.push(message) } }
  assert.equal(steerCaptainReport(captain, 'member-1', 'done'), true)
  assert.equal(steered.length, 1)
  assert.deepEqual(steered[0].source, modern)
})

await test('the /agent-teams gesture boundary stamps the command source', async () => {
  const { installAgentTeamsGestureBoundary } = await import('../lib/command.js')
  let listener
  installAgentTeamsGestureBoundary({ on(event, callback) { assert.equal(event, 'agent/pre-step'); listener = callback } })
  const messages = [createUserMessage({ content: [{ type: 'text', text: '/agent-teams inspect this task' }], source: { kind: 'user' } })]
  const result = await listener({ agent: { session: { header: { version: 4 } } }, messages, signal: new AbortController().signal }, async () => ({ kind: 'enter', messages }))
  assert.equal(result.kind, 'enter')
  assert.equal(result.messages.at(-1).source.kind, 'agent-teams-command')
})
