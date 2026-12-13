import assert from 'node:assert/strict';

export async function executeTool(tools, input) {
    const { name, arguments: args, callId, agent, signal } = input;
    const batch = {
        calls: [{ type: 'tool-call', id: callId, name, arguments: JSON.stringify(args) }], agent, signal,
    };
    let results;
    try {
        ({ results } = await tools.execute(batch));
    } catch (error) {
        // Host 0.3 drains a batch with a failed call and rejects it, carrying the
        // committed per-call results on `partial`; callers still assert the outcome.
        if (error?.name !== 'ToolBatchExecutionError' || !Array.isArray(error.partial?.results)) throw error;
        ({ results } = error.partial);
    }
    assert.equal(results.length, 1);
    assert.equal(results[0].callId, callId);
    return results[0].result;
}
