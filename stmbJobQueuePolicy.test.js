// Copyright (C) 2024–2026 Aiko Hanasaki
// SPDX-License-Identifier: AGPL-3.0-only

import test from 'node:test';
import assert from 'node:assert/strict';
import {
    buildPersistedQueue,
    countPersistedJobs,
    findStrippedConnectionKey,
    groupJobRows,
    isReadablePersistedQueue,
    listPersistedJobIds,
    serializeJobForStorage,
    summarizeJobGroup,
} from './stmbJobQueuePolicy.js';

const sideJob = (id, extra = {}) => ({
    id,
    type: 'sidePrompt',
    state: 'queued',
    title: 'Assess',
    detail: `Messages ${id}`,
    chatKey: 'chat',
    payload: { lorebookName: 'Book', unifiedTitle: 'Assess', conn: { api: 'openai', model: 'm', apiKey: 'sk-secret' } },
    abortController: { signal: {} },
    ...extra,
});

test('stored jobs never carry an API key', () => {
    const stored = serializeJobForStorage(sideJob('a'));
    assert.equal(stored.payload.conn.apiKey, null);
    assert.equal(stored.payload.conn.apiKeyStripped, true);
    assert.equal('abortController' in stored, false);
    const batch = serializeJobForStorage({ id: 'b', type: 'sidePromptBatch', payload: { items: [{ conn: { apiKey: 'k' } }] } });
    assert.equal(batch.payload.items[0].conn.apiKey, null);
    assert.equal(JSON.stringify([stored, batch]).includes('sk-secret'), false);
});

test('only side prompt jobs are stored, and a running batch is not', () => {
    assert.equal(serializeJobForStorage({ id: 'm', type: 'memory' }), null);
    assert.equal(serializeJobForStorage({ id: 'b', type: 'sidePromptBatch', state: 'running' }, { wasRunning: true }), null);
    const running = serializeJobForStorage(sideJob('r', { state: 'generating', startedAt: 123, initialDetail: 'Messages 0-9', detail: 'Assess' }), { wasRunning: true });
    assert.equal(running.state, 'queued');
    assert.equal(running.payload.resumedFromRunningAt, 123);
    assert.equal(running.detail, 'Messages 0-9');
});

test('the stored queue keeps running runs first and paused lanes with the run that paused them', () => {
    const blocker = sideJob('x', { state: 'failed', error: { message: 'boom' } });
    const saved = buildPersistedQueue([
        ['chat', {
            running: [sideJob('r', { state: 'generating', startedAt: 5 })],
            queue: [sideJob('q1'), { id: 'mem', type: 'memory' }, sideJob('q2')],
            heldLanes: new Map([['Book\u0000Plot', [{ blockerId: 'x', jobs: [sideJob('h1', { state: 'held' })] }]]]),
            recentHistory: [blocker],
        }],
        ['empty', { running: [], queue: [{ id: 'mem2', type: 'memory' }], heldLanes: new Map(), recentHistory: [] }],
    ], 1000);
    assert.ok(isReadablePersistedQueue(saved));
    assert.deepEqual(Object.keys(saved.stores), ['chat']);
    assert.deepEqual(saved.stores.chat.jobs.map(job => job.id), ['r', 'q1', 'q2']);
    assert.equal(saved.stores.chat.heldLanes[0].blocker.id, 'x');
    assert.equal(saved.stores.chat.heldLanes[0].blocker.state, 'failed');
    assert.equal(countPersistedJobs(saved), 4);
    assert.equal(isReadablePersistedQueue({ version: 99, stores: {} }), false);
});

test('a lane with several pauses is stored pause by pause, in lane order', () => {
    const lane = 'Book\u0000Assess';
    const saved = buildPersistedQueue([
        ['chat', {
            running: [],
            queue: [],
            heldLanes: new Map([[lane, [
                // An earlier pause with no runs of its own still keeps the later pause waiting.
                { blockerId: 'x1', jobs: [] },
                { blockerId: 'x2', jobs: [sideJob('h1', { state: 'held', queueSequence: 7 })] },
                // A trailing pause with nothing behind it keeps nothing back.
                { blockerId: 'x3', jobs: [] },
            ]]]),
            recentHistory: ['x1', 'x2', 'x3'].map(id => sideJob(id, { state: 'failed' })),
        }],
    ], 1000);
    assert.deepEqual(saved.stores.chat.heldLanes.map(entry => [entry.lane, entry.blocker.id, entry.jobs.map(job => job.id)]),
        [[lane, 'x1', []], [lane, 'x2', ['h1']]]);
    assert.equal(saved.stores.chat.heldLanes[1].jobs[0].queueSequence, 7);
    assert.equal(countPersistedJobs(saved), 1);
});

test('rows with the same key are grouped where the first one would be', () => {
    const rows = [
        { id: 'm', key: 'memory' },
        { id: 'a1', key: 'A' },
        { id: 'b1', key: 'B' },
        { id: 'a2', key: 'A' },
        { id: 'a3', key: 'A', own: true },
    ];
    const out = groupJobRows(rows, { keyFor: row => row.key, canGroup: row => !row.own });
    assert.deepEqual(out.map(entry => entry.kind === 'group' ? `group:${entry.jobs.map(j => j.id).join(',')}` : entry.job.id),
        ['m', 'group:a1,a2', 'b1', 'a3']);
});

test('a group shows the run in flight, else the earliest queued run', () => {
    const job = (state, start) => ({ state, range: { sceneStart: start } });
    let summary = summarizeJobGroup([job('completed', 0), job('queued', 20), job('generating', 10), job('queued', 30)]);
    assert.equal(summary.current.range.sceneStart, 10);
    assert.deepEqual({ ...summary.counts }, { running: 1, queued: 2, held: 0, completed: 1, failed: 0, canceled: 0, other: 0 });
    summary = summarizeJobGroup([job('queued', 30), job('queued', 20), job('completed', 0)]);
    assert.equal(summary.current.range.sceneStart, 20);
});

test('a stored connection gets its key only from the profile it names, on the same provider and endpoint', () => {
    const profiles = [
        { profileKey: 'a', connection: { api: 'openai', endpoint: 'https://x', apiKey: 'key-a' } },
        { profileKey: 'b', connection: { api: 'openai', endpoint: 'https://x', apiKey: 'key-b' } },
    ];
    const conn = { api: 'openai', endpoint: 'https://x', apiKey: null, apiKeyStripped: true, profileKey: 'b' };
    assert.deepEqual({ ...findStrippedConnectionKey(conn, profiles) }, { apiKey: 'key-b', reason: '' });
    assert.equal(findStrippedConnectionKey({ ...conn, profileKey: 'gone' }, profiles).reason, 'missing');
    assert.equal(findStrippedConnectionKey({ ...conn, profileKey: '' }, profiles).reason, 'missing');
    const moved = [{ profileKey: 'b', connection: { api: 'claude', endpoint: '', apiKey: 'key-b' } }];
    assert.deepEqual({ ...findStrippedConnectionKey(conn, moved) }, { apiKey: '', reason: 'changed' });
    // The profile key is not a secret and is kept when the API key is stripped.
    const stored = serializeJobForStorage(sideJob('k', { payload: { conn: { api: 'openai', apiKey: 'sk', profileKey: 'b' } } }));
    assert.equal(stored.payload.conn.profileKey, 'b');
    assert.equal(stored.payload.conn.apiKey, null);
});

test('the ids of a stored queue include its paused runs and their blockers', () => {
    const saved = buildPersistedQueue([['chat', {
        running: [sideJob('r', { state: 'generating' })],
        queue: [sideJob('q')],
        heldLanes: new Map([['Book\u0000Assess', [{ blockerId: 'x', jobs: [sideJob('h', { state: 'held' })] }]]]),
        recentHistory: [sideJob('x', { state: 'failed' })],
    }]]);
    assert.deepEqual(listPersistedJobIds(saved).sort(), ['h', 'q', 'r', 'x']);
    assert.deepEqual(listPersistedJobIds(null), []);
});
