// Copyright (C) 2024–2026 Aiko Hanasaki
// SPDX-License-Identifier: AGPL-3.0-only

import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';
import * as lanePolicy from './sidePromptLanePolicy.js';
import * as queuePolicy from './stmbJobQueuePolicy.js';
import * as retryPolicy from './stmbJobRetryPolicy.js';

function jobsHarness({ limit = 7 } = {}) {
    const source = readFileSync(new URL('./stmbJobs.js', import.meta.url), 'utf8')
        .replace(/^import[\s\S]*?;\r?\n/gm, '').replace(/^export /gm, '');
    const deps = {
        ...lanePolicy, ...retryPolicy,
        ...queuePolicy,
        POPUP_RESULT: { CUSTOM1: 1001 }, structuredClone, console, setTimeout, clearTimeout, AbortController,
        translate: fallback => fallback,
        createViewSort: () => ({ field: null, direction: 1, order: rows => rows, reset() {} }),
        extension_settings: { STMemoryBooks: { moduleSettings: { sidePromptsMaxConcurrent: limit } } },
        guardPendingProgress: () => false,
        isProgressChatLoaded: () => true,
        document: { getElementById: () => ({}) },
        getContext: () => ({ characterId: 0, chatId: 'A', characters: [{ avatar: 'A.png', chat: 'A', name: 'A' }] }),
    };
    const api = vm.runInNewContext(`(function () { ${source}
        jobsEnabled = true;
        const click = (action, jobId, lane) => handlePanelClick({ target: { closest: () => ({ dataset: { action, jobId, lane: encodeURIComponent(lane || "") } }) } });
        const store = () => jobStores.get(getStmbChatKey());
        const runNow = () => {
            for (const job of store().queue) job.notBefore = 0;
            return runNextJob(getStmbChatKey());
        };
        const setEnabled = value => { jobsEnabled = value; };
        const laneButtons = jobId => {
            const found = findHeldSegment(store(), jobId);
            if (!found) return [];
            const html = renderLaneActions({ id: jobId }, heldSegmentHasRuns(store(), jobId));
            return [...html.matchAll(/data-action="([^"]+)"/g)].map(match => match[1]);
        };
        const pauses = () => [...store().heldLanes.values()].flat()
            .map(segment => ({ blocker: segment.blockerId, jobs: segment.jobs.map(job => job.title) }));
        // Simulate a pause saved by versions where Cancel also held successors.
        const legacyPause = id => {
            const job = store().queue.find(item => item.id === id);
            const index = store().queue.indexOf(job);
            click('cancel-job', id);
            holdLaneAfter(store(), job, index);
        };
        return { legacyPause, enqueueStmbJob, registerStmbJobExecutor, click, store, getCurrentStoreRows, runNow, setEnabled, laneButtons, pauses };
    })()`, deps);
    return api;
}

/** An executor whose runs finish only when the test says so. */
function controlledExecutor(api) {
    const started = [];
    const pending = new Map();
    api.registerStmbJobExecutor('sidePrompt', job => new Promise((resolve, reject) => {
        started.push(job.title);
        pending.set(job.title, { resolve, reject });
    }));
    return {
        started,
        running: () => [...pending.keys()],
        async finish(title, error = null) {
            const run = pending.get(title);
            assert.ok(run, `${title} is not running`);
            pending.delete(title);
            if (error) run.reject(error); else run.resolve();
            await new Promise(resolve => setImmediate(resolve));
        },
    };
}

const tracker = (name, range, autoRetryLimit = 0) => ({
    type: 'sidePrompt',
    title: `${name} ${range}`,
    payload: { lorebookName: 'Book', unifiedTitle: name, tpl: { settings: { autoRetryLimit } } },
});

const rowStates = api => Object.fromEntries(api.getCurrentStoreRows().map(row => [row.title, row.state]));

test('one tracker runs its ranges in order while other trackers run beside it', async () => {
    const api = jobsHarness({ limit: 7 });
    const runs = controlledExecutor(api);
    for (const range of ['21-30', '31-40', '41-50']) {
        api.enqueueStmbJob(tracker('Status', range));
        api.enqueueStmbJob(tracker('Plot', range));
    }
    assert.deepEqual(runs.running(), ['Status 21-30', 'Plot 21-30']);
    await runs.finish('Status 21-30');
    assert.deepEqual(runs.running(), ['Plot 21-30', 'Status 31-40']);
    await runs.finish('Plot 21-30');
    await runs.finish('Status 31-40');
    await runs.finish('Plot 31-40');
    assert.deepEqual(runs.started, ['Status 21-30', 'Plot 21-30', 'Status 31-40', 'Plot 31-40', 'Status 41-50', 'Plot 41-50']);
});

test('a failed run pauses only its own tracker, and retry resumes it in order', async () => {
    const api = jobsHarness({ limit: 3 });
    const runs = controlledExecutor(api);
    for (const range of ['21-30', '31-40', '41-50']) {
        api.enqueueStmbJob(tracker('Status', range));
        api.enqueueStmbJob(tracker('Plot', range));
    }
    await runs.finish('Status 21-30', new Error('provider error'));
    let states = rowStates(api);
    assert.equal(states['Status 21-30'], 'failed');
    assert.equal(states['Status 31-40'], 'held');
    assert.equal(states['Status 41-50'], 'held');
    assert.ok(!runs.started.includes('Status 31-40'));

    // Plot keeps going.
    await runs.finish('Plot 21-30');
    await runs.finish('Plot 31-40');
    await runs.finish('Plot 41-50');
    assert.deepEqual(runs.running(), []);

    // A new Status run queued meanwhile waits behind the paused ones.
    api.enqueueStmbJob(tracker('Status', '51-60'));
    assert.equal(rowStates(api)['Status 51-60'], 'held');

    const failed = api.getCurrentStoreRows().find(row => row.title === 'Status 21-30');
    api.click('retry-job', failed.id);
    assert.deepEqual(runs.running(), ['Status 21-30']);
    await runs.finish('Status 21-30');
    await runs.finish('Status 31-40');
    await runs.finish('Status 41-50');
    await runs.finish('Status 51-60');
    const statusOrder = runs.started.filter(title => title.startsWith('Status'));
    assert.deepEqual(statusOrder, ['Status 21-30', 'Status 21-30', 'Status 31-40', 'Status 41-50', 'Status 51-60']);
});

test('skip releases a paused tracker without retrying the failed run', async () => {
    const api = jobsHarness();
    const runs = controlledExecutor(api);
    api.enqueueStmbJob(tracker('Status', '21-30'));
    api.enqueueStmbJob(tracker('Status', '31-40'));
    await runs.finish('Status 21-30', new Error('provider error'));
    const failed = api.getCurrentStoreRows().find(row => row.title === 'Status 21-30');
    api.click('skip-lane', failed.id);
    assert.deepEqual(runs.running(), ['Status 31-40']);
});

test('cancel paused cancels the waiting runs of that tracker only', async () => {
    const api = jobsHarness();
    const runs = controlledExecutor(api);
    api.enqueueStmbJob(tracker('Status', '21-30'));
    api.enqueueStmbJob(tracker('Status', '31-40'));
    api.enqueueStmbJob(tracker('Status', '41-50'));
    await runs.finish('Status 21-30', new Error('provider error'));
    const failed = api.getCurrentStoreRows().find(row => row.title === 'Status 21-30');
    api.click('cancel-lane', failed.id);
    const states = rowStates(api);
    assert.equal(states['Status 31-40'], 'canceled');
    assert.equal(states['Status 41-50'], 'canceled');
    assert.deepEqual(runs.running(), []);
    // The tracker is no longer paused.
    api.enqueueStmbJob(tracker('Status', '51-60'));
    assert.deepEqual(runs.running(), ['Status 51-60']);
});

test('dismissing finished jobs keeps the run that paused a tracker', async () => {
    const api = jobsHarness();
    const runs = controlledExecutor(api);
    api.enqueueStmbJob(tracker('Plot', '21-30'));
    api.enqueueStmbJob(tracker('Status', '21-30'));
    api.enqueueStmbJob(tracker('Status', '31-40'));
    await runs.finish('Plot 21-30');
    await runs.finish('Status 21-30', new Error('provider error'));
    api.click('dismiss-terminal');
    const titles = api.getCurrentStoreRows().map(row => row.title);
    assert.ok(titles.includes('Status 21-30'));
    assert.ok(!titles.includes('Plot 21-30'));
});

test('a failed run retries itself before its later runs, then pauses when out of retries', async () => {
    const api = jobsHarness({ limit: 3 });
    const runs = controlledExecutor(api);
    api.enqueueStmbJob(tracker('Status', '21-30', 2));
    api.enqueueStmbJob(tracker('Status', '31-40', 2));
    api.enqueueStmbJob(tracker('Plot', '21-30'));

    await runs.finish('Status 21-30', new Error('rate limited'));
    // Waiting out the delay: Status stays blocked behind its retry, Plot is unaffected.
    assert.deepEqual(runs.running(), ['Plot 21-30']);
    const original = api.getCurrentStoreRows().find(row => row.title === 'Status 21-30' && row.state === 'failed');
    assert.equal(original.autoRetried, true);

    await api.runNow();
    assert.deepEqual(runs.running(), ['Plot 21-30', 'Status 21-30']);
    await runs.finish('Status 21-30', new Error('rate limited'));
    await api.runNow();
    assert.deepEqual(runs.running(), ['Plot 21-30', 'Status 21-30']);
    const second = api.getCurrentStoreRows().find(row => row.title === 'Status 21-30' && row.state === 'running');
    assert.equal(second.autoRetryAttempt, 2);

    // Out of retries: the lane pauses as before.
    await runs.finish('Status 21-30', new Error('rate limited'));
    await api.runNow();
    assert.equal(api.getCurrentStoreRows().find(row => row.title === 'Status 31-40').state, 'held');
    assert.ok(!runs.started.includes('Status 31-40'));
});

test('a successful automatic retry lets the later runs continue in order', async () => {
    const api = jobsHarness();
    const runs = controlledExecutor(api);
    api.enqueueStmbJob(tracker('Status', '21-30', 1));
    api.enqueueStmbJob(tracker('Status', '31-40', 1));
    await runs.finish('Status 21-30', new Error('timeout'));
    await api.runNow();
    await runs.finish('Status 21-30');
    assert.deepEqual(runs.running(), ['Status 31-40']);
    assert.deepEqual(runs.started, ['Status 21-30', 'Status 21-30', 'Status 31-40']);
});

test('side prompts with automatic retry off pause immediately', async () => {
    const api = jobsHarness();
    const runs = controlledExecutor(api);
    api.enqueueStmbJob(tracker('Status', '21-30'));
    api.enqueueStmbJob(tracker('Status', '31-40'));
    await runs.finish('Status 21-30', new Error('timeout'));
    assert.equal(api.getCurrentStoreRows().find(row => row.title === 'Status 31-40').state, 'held');
});

test('a retried job shows its original detail, not the cancel or failure text', async () => {
    const api = jobsHarness();
    const runs = controlledExecutor(api);
    api.enqueueStmbJob({ ...tracker('Assess', '61-70'), detail: 'Messages 61-70' });
    const running = api.getCurrentStoreRows().find(row => row.title === 'Assess 61-70');
    api.click('cancel-job', running.id);
    await runs.finish('Assess 61-70', Object.assign(new Error('Cancelled'), { name: 'AbortError' }));
    const canceled = api.getCurrentStoreRows().find(row => row.state === 'canceled');
    assert.equal(canceled.detail, 'Canceled');
    api.click('retry-job', canceled.id);
    const retried = api.getCurrentStoreRows().find(row => row.state === 'running');
    assert.equal(retried.detail, 'Messages 61-70');
});

test('canceling a queued run leaves successors runnable and retry restores the original order', async () => {
    const api = jobsHarness({ limit: 7 });
    const runs = controlledExecutor(api);
    for (const range of ['1-10', '11-20', '21-30', '31-40']) {
        api.enqueueStmbJob(tracker('Status', range));
    }
    assert.deepEqual(runs.running(), ['Status 1-10']);
    const middle = api.getCurrentStoreRows().find(row => row.title === 'Status 21-30');
    api.click('cancel-job', middle.id);
    let states = rowStates(api);
    assert.equal(states['Status 11-20'], 'queued');
    assert.equal(states['Status 21-30'], 'canceled');
    assert.equal(states['Status 31-40'], 'queued');

    await runs.finish('Status 1-10');
    assert.deepEqual(runs.running(), ['Status 11-20']);

    // Retrying the canceled run keeps it behind 11-20, the report it builds on.
    const canceled = api.getCurrentStoreRows().find(row => row.title === 'Status 21-30' && row.state === 'canceled');
    api.click('retry-job', canceled.id);
    assert.deepEqual(runs.running(), ['Status 11-20']);
    await runs.finish('Status 11-20');
    assert.deepEqual(runs.running(), ['Status 21-30']);
    await runs.finish('Status 21-30');
    await runs.finish('Status 31-40');
    assert.deepEqual(runs.started, ['Status 1-10', 'Status 11-20', 'Status 21-30', 'Status 31-40']);
});

test('two chats sharing a lorebook run the same tracker one at a time', async () => {
    const api = jobsHarness({ limit: 7 });
    const runs = controlledExecutor(api);
    const chatB = {
        chatKey: 'character:B.png:B',
        chatRef: { type: 'character', characterId: 1, characterName: 'B', avatarUrl: 'B.png', fileName: 'B', label: 'B.png:B' },
    };
    const inChat = (chat, name, range) => ({ ...tracker(name, range), title: `${chat} ${name} ${range}` });

    api.enqueueStmbJob(inChat('A', 'Status', '1-10'));
    api.enqueueStmbJob({ ...inChat('B', 'Status', '1-10'), ...chatB });
    api.enqueueStmbJob({ ...inChat('B', 'Plot', '1-10'), ...chatB });
    // Chat B's Status waits for chat A's; its Plot is a different tracker and runs now.
    assert.deepEqual(runs.running(), ['A Status 1-10', 'B Plot 1-10']);

    await runs.finish('A Status 1-10');
    assert.deepEqual(runs.running(), ['B Plot 1-10', 'B Status 1-10']);

    // And the other way round: chat A waits while chat B's run of the tracker is going.
    api.enqueueStmbJob(inChat('A', 'Status', '11-20'));
    assert.ok(!runs.running().includes('A Status 11-20'));
    await runs.finish('B Status 1-10');
    assert.ok(runs.running().includes('A Status 11-20'));
});

test('an earlier failure while later runs are paused keeps both pauses in order', async () => {
    const api = jobsHarness({ limit: 7 });
    const runs = controlledExecutor(api);
    for (const range of ['1-10', '11-20', '21-30', '31-40']) {
        api.enqueueStmbJob(tracker('Status', range));
    }
    const row = (title, state) => api.getCurrentStoreRows().find(item => item.title === title && (!state || item.state === state));
    api.legacyPause(row('Status 21-30').id);
    await runs.finish('Status 1-10', new Error('provider error'));
    let states = rowStates(api);
    assert.equal(states['Status 11-20'], 'held');
    assert.equal(states['Status 31-40'], 'held');

    // Retrying 1-10 releases 11-20 only; 31-40 stays paused behind the canceled 21-30.
    api.click('retry-job', row('Status 1-10', 'failed').id);
    await runs.finish('Status 1-10');
    await runs.finish('Status 11-20');
    assert.deepEqual(runs.running(), []);
    assert.equal(rowStates(api)['Status 31-40'], 'held');

    api.click('retry-job', row('Status 21-30', 'canceled').id);
    await runs.finish('Status 21-30');
    await runs.finish('Status 31-40');
    assert.deepEqual(runs.started, ['Status 1-10', 'Status 1-10', 'Status 11-20', 'Status 21-30', 'Status 31-40']);
});

test('skipping a later pause does not run past an earlier failed run', async () => {
    const api = jobsHarness({ limit: 7 });
    const runs = controlledExecutor(api);
    for (const range of ['1-10', '11-20', '21-30', '31-40']) {
        api.enqueueStmbJob(tracker('Status', range));
    }
    const row = (title, state) => api.getCurrentStoreRows().find(item => item.title === title && (!state || item.state === state));
    api.legacyPause(row('Status 21-30').id);
    await runs.finish('Status 1-10');
    await runs.finish('Status 11-20', new Error('provider error'));
    // 11-20 now pauses the lane too, so it offers Skip and Cancel paused.
    assert.ok(api.store().heldLanes.size > 0);

    api.click('skip-lane', row('Status 21-30', 'canceled').id);
    assert.deepEqual(runs.running(), []);
    assert.equal(rowStates(api)['Status 31-40'], 'held');

    api.click('retry-job', row('Status 11-20', 'failed').id);
    await runs.finish('Status 11-20');
    await runs.finish('Status 31-40');
    assert.deepEqual(runs.started, ['Status 1-10', 'Status 11-20', 'Status 11-20', 'Status 31-40']);
});

const chatB = {
    chatKey: 'character:B.png:B',
    chatRef: { type: 'character', characterId: 1, characterName: 'B', avatarUrl: 'B.png', fileName: 'B', label: 'B.png:B' },
};
const inChat = (chat, name, range, autoRetryLimit = 0) => ({
    ...tracker(name, range, autoRetryLimit),
    title: `${chat} ${name} ${range}`,
    ...(chat === 'B' ? chatB : {}),
});

test('another chat waits while a shared tracker is waiting for its automatic retry', async () => {
    const api = jobsHarness({ limit: 7 });
    const runs = controlledExecutor(api);
    api.enqueueStmbJob(inChat('A', 'Status', '1-10', 1));
    api.enqueueStmbJob(inChat('B', 'Status', '1-10'));
    await runs.finish('A Status 1-10', new Error('rate limited'));
    assert.deepEqual(runs.running(), []);
    await api.runNow();
    assert.deepEqual(runs.running(), ['A Status 1-10']);
    await runs.finish('A Status 1-10');
    assert.deepEqual(runs.running(), ['B Status 1-10']);
});

test('chats take turns on a shared tracker in the order their runs were queued', async () => {
    const api = jobsHarness({ limit: 7 });
    const runs = controlledExecutor(api);
    api.enqueueStmbJob(inChat('A', 'Status', '1-10'));
    api.enqueueStmbJob(inChat('B', 'Status', '1-10'));
    api.enqueueStmbJob(inChat('A', 'Status', '11-20'));
    api.enqueueStmbJob(inChat('A', 'Status', '21-30'));
    await runs.finish('A Status 1-10');
    assert.deepEqual(runs.running(), ['B Status 1-10']);
    await runs.finish('B Status 1-10');
    assert.deepEqual(runs.running(), ['A Status 11-20']);
});

test('two chats that each wait on the other for a different tracker do not loop', async () => {
    const api = jobsHarness({ limit: 1 });
    const runs = controlledExecutor(api);
    // Each chat runs one side prompt at a time and is busy with its own unrelated tracker.
    api.enqueueStmbJob(inChat('A', 'Busy', '1-10'));
    api.enqueueStmbJob(inChat('B', 'Other', '1-10'));
    // B queued Status first, A queued Plot first, so each chat leaves one tracker to the other.
    api.enqueueStmbJob(inChat('B', 'Status', '1-10'));
    api.enqueueStmbJob(inChat('A', 'Plot', '1-10'));
    api.enqueueStmbJob(inChat('A', 'Status', '1-10'));
    api.enqueueStmbJob(inChat('B', 'Plot', '1-10'));
    assert.deepEqual(runs.running(), ['A Busy 1-10', 'B Other 1-10']);
    await runs.finish('A Busy 1-10');
    await runs.finish('B Other 1-10');
    assert.deepEqual(runs.running(), ['A Plot 1-10', 'B Status 1-10']);
});

test('an earlier failure with nothing of its own paused stops pausing once the later pause is canceled', async () => {
    const api = jobsHarness({ limit: 7 });
    const runs = controlledExecutor(api);
    for (const range of ['1-10', '11-20', '21-30']) {
        api.enqueueStmbJob(tracker('Status', range));
    }
    const row = (title, state) => api.getCurrentStoreRows().find(item => item.title === title && (!state || item.state === state));
    api.legacyPause(row('Status 11-20').id);
    await runs.finish('Status 1-10', new Error('provider error'));
    // 1-10 failed ahead of the canceled 11-20; 21-30 is paused behind 11-20, and 1-10 keeps that pause waiting.
    const first = row('Status 1-10', 'failed').id;
    const second = row('Status 11-20', 'canceled').id;
    assert.deepEqual(JSON.parse(JSON.stringify(api.pauses())), [{ blocker: first, jobs: [] }, { blocker: second, jobs: ['Status 21-30'] }]);
    assert.deepEqual([...api.laneButtons(first)], ['skip-lane']);
    assert.deepEqual([...api.laneButtons(second)], ['skip-lane', 'cancel-lane']);

    api.click('cancel-lane', row('Status 11-20', 'canceled').id);
    assert.equal(api.store().heldLanes.size, 0);
    api.enqueueStmbJob(tracker('Status', '31-40'));
    assert.deepEqual(runs.running(), ['Status 31-40']);
});

test('retry and skip do nothing while jobs are turned off, and keep the paused runs', async () => {
    const api = jobsHarness({ limit: 7 });
    const runs = controlledExecutor(api);
    api.enqueueStmbJob(tracker('Status', '1-10'));
    api.enqueueStmbJob(tracker('Status', '11-20'));
    await runs.finish('Status 1-10', new Error('provider error'));
    const failed = api.getCurrentStoreRows().find(item => item.state === 'failed');
    api.setEnabled(false);
    api.click('retry-job', failed.id);
    api.click('skip-lane', failed.id);
    assert.deepEqual(runs.running(), []);
    assert.equal(rowStates(api)['Status 11-20'], 'held');
    assert.ok(api.getCurrentStoreRows().some(item => item.id === failed.id));
    // Canceling the paused runs starts nothing, so it still works.
    api.click('cancel-lane', failed.id);
    assert.equal(api.store().heldLanes.size, 0);
    assert.equal(rowStates(api)['Status 11-20'], 'canceled');
});

test('another chat does not wait on an earlier run that is stuck behind other work in its own chat', async () => {
    const api = jobsHarness({ limit: 1 });
    const runs = controlledExecutor(api);
    api.enqueueStmbJob(inChat('A', 'Busy', '1-10'));
    api.enqueueStmbJob(inChat('A', 'Status', '1-10'));
    api.enqueueStmbJob(inChat('B', 'Status', '1-10'));
    // A's Status came first but A can run one side prompt at a time, so B goes ahead.
    assert.deepEqual(runs.running(), ['A Busy 1-10', 'B Status 1-10']);
    await runs.finish('A Busy 1-10');
    // B still holds the tracker, so A's Status waits for it.
    assert.deepEqual(runs.running(), ['B Status 1-10']);
    await runs.finish('B Status 1-10');
    assert.deepEqual(runs.running(), ['A Status 1-10']);
});

test('a later run waiting out its retry delay in another chat does not hold up an earlier one', async () => {
    const api = jobsHarness({ limit: 1 });
    const runs = controlledExecutor(api);
    api.enqueueStmbJob(inChat('B', 'Busy', '1-10'));
    api.enqueueStmbJob(inChat('B', 'Status', '1-10'));
    api.enqueueStmbJob(inChat('A', 'Status', '11-20', 1));
    assert.deepEqual(runs.running(), ['B Busy 1-10', 'A Status 11-20']);
    await runs.finish('A Status 11-20', new Error('rate limited'));
    await runs.finish('B Busy 1-10');
    // A's retry is waiting, but B queued its Status first, so B runs it now.
    assert.deepEqual(runs.running(), ['B Status 1-10']);
});

test('a run waiting on another chat is not fooled by that chat being busy with a tracker running elsewhere', async () => {
    const api = jobsHarness({ limit: 1 });
    const runs = controlledExecutor(api);
    const chatC = {
        chatKey: 'character:C.png:C',
        chatRef: { type: 'character', characterId: 2, characterName: 'C', avatarUrl: 'C.png', fileName: 'C', label: 'C.png:C' },
    };
    api.enqueueStmbJob({ ...tracker('Plot', '1-10'), title: 'C Plot 1-10', ...chatC });
    api.enqueueStmbJob(inChat('B', 'Plot', '11-20'));
    api.enqueueStmbJob(inChat('B', 'Status', '1-10'));
    api.enqueueStmbJob(inChat('A', 'Status', '11-20'));
    // B's Plot waits for C, so B's one slot goes to its Status, which was queued before A's.
    assert.deepEqual(runs.running(), ['C Plot 1-10', 'B Status 1-10']);
    await runs.finish('B Status 1-10');
    assert.deepEqual(runs.running(), ['C Plot 1-10', 'A Status 11-20']);
});

test('a chat leaves a tracker to an earlier run whose chat is only held up by a tracker waiting on a retry elsewhere', async () => {
    const api = jobsHarness({ limit: 1 });
    const runs = controlledExecutor(api);
    const chatC = {
        chatKey: 'character:C.png:C',
        chatRef: { type: 'character', characterId: 2, characterName: 'C', avatarUrl: 'C.png', fileName: 'C', label: 'C.png:C' },
    };
    api.enqueueStmbJob({ ...tracker('Plot', '1-10', 1), title: 'C Plot 1-10', ...chatC });
    await runs.finish('C Plot 1-10', new Error('rate limited'));
    // C's Plot now waits out its retry delay. B's Plot comes later, so B runs its Status instead.
    api.enqueueStmbJob(inChat('B', 'Busy', '1-10'));
    api.enqueueStmbJob(inChat('B', 'Plot', '11-20'));
    api.enqueueStmbJob(inChat('B', 'Status', '1-10'));
    api.enqueueStmbJob(inChat('A', 'Status', '11-20'));
    // While B is busy, its Status cannot start, so A goes ahead.
    assert.deepEqual(runs.running(), ['B Busy 1-10', 'A Status 11-20']);
    await runs.finish('A Status 11-20');
    api.enqueueStmbJob(inChat('A', 'Status', '21-30'));
    assert.deepEqual(runs.running(), ['B Busy 1-10', 'A Status 21-30']);
});

test('a consolidation is not retried over memories another consolidation has queued since', async () => {
    const api = jobsHarness({ limit: 7 });
    const pending = [];
    let fail = true;
    api.registerStmbJobExecutor('consolidation', () => new Promise((resolve, reject) => {
        if (fail) { fail = false; reject(new Error('provider error')); return; }
        pending.push(resolve);
    }));
    const consolidation = title => ({
        type: 'consolidation', title, lorebookName: 'Book',
        payload: { lorebookName: 'Book', selectedEntries: [{ uid: 1 }, { uid: 2 }] },
    });
    api.enqueueStmbJob(consolidation('Arc A'));
    await new Promise(resolve => setImmediate(resolve));
    const failedA = api.getCurrentStoreRows().find(row => row.title === 'Arc A' && row.state === 'failed');
    assert.ok(failedA);
    api.enqueueStmbJob(consolidation('Arc B'));
    assert.equal(pending.length, 1);

    api.click('retry-job', failedA.id);
    assert.equal(api.store().queue.length, 0);
    assert.ok(api.getCurrentStoreRows().some(row => row.id === failedA.id));

    pending.shift()();
    await new Promise(resolve => setImmediate(resolve));
    api.click('retry-job', failedA.id);
    assert.equal(pending.length, 1);
});

test('pausing every tracker lets memory finish and keeps all follow-ups until Resume All', async () => {
    const api = jobsHarness();
    const runs = controlledExecutor(api);
    const names = ['Status', 'Plot'];
    for (const name of names) {
        api.enqueueStmbJob(tracker(name, '1'));
        api.click('pause-track', '', 'Book\u0000' + name);
        api.enqueueStmbJob(tracker(name, '2'));
    }
    let saved = false;
    api.registerStmbJobExecutor('memory', async (job, context) => {
        saved = true;
        for (const name of names) context.enqueue(tracker(name, '3'));
    });
    api.enqueueStmbJob({ type: 'memory', title: 'Scene' });
    for (const name of names) await runs.finish(name + ' 1');
    assert.equal(saved, true);
    assert.equal(api.getCurrentStoreRows().filter(row => row.manualPause).length, 4);
    const middle = api.getCurrentStoreRows().find(row => row.title === 'Status 2');
    api.click('cancel-job', middle.id);
    api.click('resume-all');
    assert.deepEqual(runs.running().sort(), ['Plot 2', 'Status 3']);
    assert.equal(rowStates(api)['Status 2'], 'canceled');
    await runs.finish('Plot 2');
    assert.ok(runs.running().includes('Plot 3'));
});

test('Retry All restores only stopped runs and respects explicit pauses', async () => {
    const api = jobsHarness();
    const runs = controlledExecutor(api);
    api.enqueueStmbJob(tracker('Plot', '1'));
    api.click('pause-track', '', 'Book\u0000Plot');
    api.enqueueStmbJob(tracker('Plot', '2'));
    api.click('cancel-job', api.store().queue[0].id);
    await runs.finish('Plot 1');
    api.click('retry-visible');
    assert.equal(api.store().queue.length, 1);
    assert.deepEqual(runs.running(), []);
    api.click('resume-track', '', 'Book\u0000Plot');
    assert.deepEqual(runs.started, ['Plot 1', 'Plot 2']);
});
