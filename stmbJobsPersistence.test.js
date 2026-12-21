// Copyright (C) 2024–2026 Aiko Hanasaki
// SPDX-License-Identifier: AGPL-3.0-only

import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';
import * as compaction from './queueCompaction.js';
import * as lanePolicy from './sidePromptLanePolicy.js';
import * as retryPolicy from './stmbJobRetryPolicy.js';
import * as queuePolicy from './stmbJobQueuePolicy.js';
import { getSourceTierForTarget, getSummaryTierLabel, getSummaryTypeKey } from './summaryTiers.js';

/** A jobs module with an in-memory localforage, owning the saved queue like the only open tab. */
function jobsHarness(saved, { localStorage, logger = console, now = Date.now, ownsQueue = true } = {}) {
    const source = readFileSync(new URL('./stmbJobs.js', import.meta.url), 'utf8')
        .replace(/^import[\s\S]*?;\r?\n/gm, '').replace(/^export /gm, '');
    const deps = {
        ...compaction, ...lanePolicy, ...retryPolicy, ...queuePolicy, ownsQueue,
        POPUP_RESULT: { CUSTOM1: 1001 }, structuredClone, console: logger, setTimeout, clearTimeout, AbortController, DOMException,
        Date: class extends Date { static now() { return now(); } },
        escapeHtml: String, tr: (_, fallback, args) => fallback.replace('{{count}}', args?.count),
        translate: fallback => fallback,
        createViewSort: () => ({ field: null, direction: 1, order: rows => rows, reset() {} }),
        extension_settings: { STMemoryBooks: { moduleSettings: { sidePromptsMaxConcurrent: 2 } } },
        guardPendingProgress: () => false,
        isProgressChatLoaded: () => true,
        document: {
            getElementById: () => ({}),
            addEventListener(name, fn) {
                if (localStorage) localStorage[name] = hidden => { this.hidden = hidden; fn(); };
            },
        },
        getContext: () => ({ characterId: 0, chatId: 'A', characters: [{ avatar: 'A.png', chat: 'A', name: 'A' }] }),
        localStorage,
        window: { addEventListener(name, fn) { if (localStorage) localStorage[name] = fn; } },
        setInterval: () => 1,
        localforage: {
            async getItem(key) { return saved.get(key) ?? null; },
            async setItem(key, value) { saved.set(key, structuredClone(value)); },
            async removeItem(key) { saved.delete(key); },
        },
    };
    return vm.runInNewContext(`(function () { ${source}
        jobsEnabled = true;
        queueOwner = ownsQueue;
        const store = () => jobStores.get(getStmbChatKey());
        const click = dataset => handlePanelClick({ target: { closest: () => ({ dataset }) } });
        const render = () => {
            jobsRows = {}; jobsSummary = {}; jobsActions = {};
            topBarButton = { setAttribute() {} };
            topBarBadge = { style: {}, classList: { toggle() {} } };
            jobsUiInitialized = true;
            renderStmbJobsUi();
            jobsUiInitialized = false;
            return { html: jobsRows.innerHTML, actions: jobsActions.innerHTML, summary: jobsSummary.textContent };
        };
        return { autoCompactOutput, queueRequest, getStmbModuleSettings, render, hasActiveStmbJobs, cancelActiveStmbJob, cancelAllStmbJobs, startQueuePersistence, enqueueStmbJob, registerStmbJobExecutor, restorePersistedQueue, persistQueueNow, store, click,
            hasActiveStmbSidePromptLane, didStmbLaneComplete, cancelStmbJobsForChat, getStmbJobCancelCount, getJobGroupKey, cloneJobForView, getStmbChatKey, checkQueueOwnership,
            setRestored: value => { queueRestored = value; } };
    })()`, deps);
}

const tracker = (name, range) => ({
    type: 'sidePrompt',
    title: name,
    detail: `Messages ${range}`,
    payload: { lorebookName: 'Book', unifiedTitle: name, tpl: { settings: {} }, conn: { api: 'openai', apiKey: 'secret' } },
});

const flush = () => new Promise(resolve => setImmediate(resolve));

test('queued side prompt runs survive a reload and start again in order', async () => {
    const saved = new Map();
    const before = jobsHarness(saved);
    await before.restorePersistedQueue();
    before.registerStmbJobExecutor('sidePrompt', () => new Promise(() => {}));
    for (const range of ['0-9', '10-19', '20-29']) before.enqueueStmbJob(tracker('Assess', range));
    before.enqueueStmbJob({ type: 'memory', title: 'not persisted' });
    before.persistQueueNow();
    await flush();
    assert.equal(JSON.stringify([...saved.values()]).includes('secret'), false);

    const after = jobsHarness(saved);
    const started = [];
    after.registerStmbJobExecutor('sidePrompt', job => { started.push(job.detail); return new Promise(() => {}); });
    await after.restorePersistedQueue();
    await flush();
    // The first run was in progress when the page closed; it runs again first, marked so it can check it saved.
    assert.deepEqual(started, ['Messages 0-9']);
    const running = after.store().runningJobs[0];
    assert.ok(running.payload.resumedFromRunningAt > 0);
    assert.deepEqual(Array.from(after.store().queue, job => job.detail), ['Messages 10-19', 'Messages 20-29']);
    assert.ok(after.store().queue.every(job => job.restoredAt > 0));
    assert.equal(after.store().queue.some(job => job.type === 'memory'), false);
});

test('nothing is written before the saved queue has been read', async () => {
    const saved = new Map([['STMemoryBooks_jobQueue', { version: 1, savedAt: 1, stores: {} }]]);
    const api = jobsHarness(saved);
    api.setRestored(false);
    api.registerStmbJobExecutor('sidePrompt', () => new Promise(() => {}));
    api.enqueueStmbJob(tracker('Assess', '0-9'));
    api.persistQueueNow();
    await flush();
    assert.deepEqual(saved.get('STMemoryBooks_jobQueue').stores, {});
});

test('a lane with queued runs is reported active, so the interval trigger does not queue it again', async () => {
    const api = jobsHarness(new Map());
    await api.restorePersistedQueue();
    api.registerStmbJobExecutor('sidePrompt', () => new Promise(() => {}));
    const chatKey = api.getStmbChatKey();
    assert.equal(api.hasActiveStmbSidePromptLane(chatKey, 'Book', 'Assess'), false);
    api.enqueueStmbJob(tracker('Assess', '0-9'));
    assert.equal(api.hasActiveStmbSidePromptLane(chatKey, 'Book', 'Assess'), true);
    assert.equal(api.hasActiveStmbSidePromptLane(chatKey, 'Book', 'Plot'), false);
});

test('canceling a group cancels its waiting runs and leaves the running one and other groups', async () => {
    const api = jobsHarness(new Map());
    await api.restorePersistedQueue();
    api.registerStmbJobExecutor('sidePrompt', () => new Promise(() => {}));
    for (const range of ['0-9', '10-19', '20-29']) api.enqueueStmbJob(tracker('Assess', range));
    api.enqueueStmbJob(tracker('Plot', '0-9'));
    api.enqueueStmbJob(tracker('Plot', '10-19'));
    await flush();
    const key = api.getJobGroupKey(api.cloneJobForView(api.store().runningJobs[0]));
    api.click({ action: 'cancel-group', groupKey: encodeURIComponent(key) });
    assert.deepEqual(Array.from(api.store().runningJobs, job => `${job.title} ${job.detail}`), ['Assess Messages 0-9', 'Plot Messages 0-9']);
    assert.deepEqual(Array.from(api.store().queue, job => `${job.title} ${job.detail}`), ['Plot Messages 10-19']);
    assert.deepEqual(Array.from(api.store().recentHistory, job => job.state), ['canceled', 'canceled']);
});

test('a lane paused twice comes back with both pauses in order, and new runs queue after restored ones', async () => {
    const lane = 'Book\u0000Assess';
    const chatKey = jobsHarness(new Map()).getStmbChatKey();
    const stored = (id, extra = {}) => ({ id, chatKey, type: 'sidePrompt', title: 'Assess', detail: id,
        payload: { lorebookName: 'Book', unifiedTitle: 'Assess' }, ...extra });
    const saved = new Map([['STMemoryBooks_jobQueue', { version: 1, savedAt: 1, stores: { [chatKey]: {
        jobs: [],
        heldLanes: [
            { lane, blocker: stored('x1', { state: 'failed' }), jobs: [] },
            { lane, blocker: stored('x2', { state: 'failed' }), jobs: [stored('h1', { queueSequence: 40 })] },
        ],
    } } }]]);
    const api = jobsHarness(saved);
    api.registerStmbJobExecutor('sidePrompt', () => new Promise(() => {}));
    await api.restorePersistedQueue();
    const segments = api.store().heldLanes.get(lane);
    assert.deepEqual(Array.from(segments, segment => [segment.blockerId, Array.from(segment.jobs, job => job.id)]),
        [['x1', []], ['x2', ['h1']]]);
    assert.equal(segments[1].jobs[0].state, 'held');
    assert.equal(segments[1].jobs[0].queueSequence, 40);
    // A new run of this lane waits behind the last pause.
    api.enqueueStmbJob(tracker('Assess', '50-59'));
    assert.deepEqual(Array.from(segments[1].jobs, job => job.detail), ['h1', 'Messages 50-59']);
    assert.ok(segments[1].jobs[1].queueSequence > 40);
});

/** A localStorage shared by two tabs. */
function sharedLocalStorage() {
    const items = new Map();
    return {
        getItem: key => (items.has(key) ? items.get(key) : null),
        setItem: (key, value) => { items.set(key, String(value)); },
        removeItem: key => { items.delete(key); },
    };
}

test('a tab that loses the saved queue to another tab stops the runs that tab resumes, and their saves', async () => {
    const saved = new Map();
    const localStorage = sharedLocalStorage();
    const api = jobsHarness(saved, { localStorage });
    await api.restorePersistedQueue();
    api.checkQueueOwnership();
    const signals = [];
    let saves = 0;
    api.registerStmbJobExecutor('sidePrompt', async (job, context) => {
        signals.push(context.signal);
        await new Promise(resolve => context.signal.addEventListener('abort', resolve));
        // An executor checks before it saves; a run moved to another tab must not save here.
        context.throwIfCancelled();
        saves++;
    });
    for (const range of ['0-9', '10-19']) api.enqueueStmbJob(tracker('Assess', range));
    api.enqueueStmbJob(tracker('Plot', '0-9'));
    await flush();
    api.persistQueueNow();
    await flush();
    const savedBefore = JSON.stringify(saved.get('STMemoryBooks_jobQueue'));

    // The tab slept past its heartbeat and another tab claimed the saved queue and resumed it.
    localStorage.setItem('STMemoryBooks_jobQueueOwner', JSON.stringify({ tabId: 'other-tab', at: Date.now() }));
    // A run queued after the last save is this tab's own; the other tab does not have it.
    api.enqueueStmbJob(tracker('Assess', '20-29'));
    api.checkQueueOwnership();
    await flush();

    assert.ok(signals.length >= 2 && signals.slice(0, 2).every(signal => signal.aborted));
    assert.equal(saves, 0);
    // The moved runs are gone from this tab, with no lane pause or history left behind them.
    const store = api.store();
    assert.deepEqual(Array.from(store.queue, job => job.detail).concat(Array.from(store.runningJobs, job => job.detail)),
        ['Messages 20-29']);
    assert.equal(store.heldLanes.size, 0);
    assert.equal(store.recentHistory.length, 0);
    // And this tab no longer writes the saved queue.
    api.persistQueueNow();
    await flush();
    assert.equal(JSON.stringify(saved.get('STMemoryBooks_jobQueue')), savedBefore);
});

test('a lane emptied because its runs moved to another tab does not count as a finished run', async () => {
    const localStorage = sharedLocalStorage();
    const api = jobsHarness(new Map(), { localStorage });
    await api.restorePersistedQueue();
    api.checkQueueOwnership();
    api.registerStmbJobExecutor('sidePrompt', (job, context) => (job.detail === 'Messages 0-9'
        ? Promise.resolve()
        : new Promise(resolve => context.signal.addEventListener('abort', resolve))));
    const chatKey = api.getStmbChatKey();
    // An earlier run of the lane completed.
    api.enqueueStmbJob(tracker('Assess', '0-9'));
    await flush();
    await flush();
    assert.equal(api.store().recentHistory[0].state, 'completed');
    api.enqueueStmbJob(tracker('Assess', '10-19'));
    await flush();
    // An interval check starts waiting on the busy lane.
    const didComplete = api.didStmbLaneComplete(chatKey, 'Book', 'Assess');
    api.persistQueueNow();
    await flush();
    // Another tab takes the queue over; the running run moves there and empties the lane here.
    localStorage.setItem('STMemoryBooks_jobQueueOwner', JSON.stringify({ tabId: 'other-tab', at: Date.now() }));
    api.checkQueueOwnership();
    await flush();
    assert.equal(api.hasActiveStmbSidePromptLane(chatKey, 'Book', 'Assess'), false);
    assert.equal(didComplete(), false);
});

test('a transfer after the first run finishes drops the old tab wait but the receiving tab can observe its own completion', async () => {
    const saved = new Map();
    const localStorage = sharedLocalStorage();
    let now = 1730000000000;
    const old = jobsHarness(saved, { localStorage, now: () => now });
    await old.restorePersistedQueue();
    old.checkQueueOwnership();
    let finishOld;
    old.registerStmbJobExecutor('sidePrompt', (job, context) => new Promise(resolve => {
        finishOld = resolve;
        context.signal.addEventListener('abort', resolve);
    }));
    const key = old.getStmbChatKey();
    old.enqueueStmbJob(tracker('Assess', '0-9'));
    old.enqueueStmbJob(tracker('Assess', '10-19'));
    const didOldComplete = old.didStmbLaneComplete(key, 'Book', 'Assess');
    finishOld();
    await flush();
    assert.equal(didOldComplete(), true);
    assert.equal(old.hasActiveStmbSidePromptLane(key, 'Book', 'Assess'), true);
    await old.persistQueueNow();

    now += 151000;
    const next = jobsHarness(saved, { localStorage, now: () => now, ownsQueue: false });
    let finishNext;
    next.registerStmbJobExecutor('sidePrompt', job => new Promise(resolve => {
        assert.equal(job.detail, 'Messages 10-19');
        finishNext = resolve;
    }));
    next.checkQueueOwnership();
    await flush();
    assert.equal(next.hasActiveStmbSidePromptLane(key, 'Book', 'Assess'), true);
    const didNextComplete = next.didStmbLaneComplete(key, 'Book', 'Assess');
    old.checkQueueOwnership();
    await flush();
    assert.equal(old.hasActiveStmbSidePromptLane(key, 'Book', 'Assess'), false);
    assert.equal(didOldComplete(), false);
    assert.equal(didNextComplete(), false);
    finishNext();
    await flush();
    assert.equal(didNextComplete(), true);
    assert.equal(didOldComplete(), false);
    assert.deepEqual(Array.from(old.store().recentHistory, job => job.initialDetail), ['Messages 0-9']);
    assert.deepEqual(Array.from(next.store().recentHistory, job => job.initialDetail), ['Messages 10-19']);
});

test('a run that wakes after another tab took the queue over stops before saving, without waiting for the heartbeat', async () => {
    const localStorage = sharedLocalStorage();
    const api = jobsHarness(new Map(), { localStorage });
    await api.restorePersistedQueue();
    api.checkQueueOwnership();
    let wake;
    let saves = 0;
    api.registerStmbJobExecutor('sidePrompt', async (job, context) => {
        // The tab was frozen mid-request; the response lands after another tab took over.
        await new Promise(resolve => { wake = resolve; });
        context.throwIfCancelled();
        saves++;
    });
    api.enqueueStmbJob(tracker('Assess', '0-9'));
    await flush();
    api.persistQueueNow();
    await flush();
    localStorage.setItem('STMemoryBooks_jobQueueOwner', JSON.stringify({ tabId: 'other-tab', at: Date.now() }));
    // No heartbeat and no queue save run before the executor checks.
    wake();
    await flush();
    assert.equal(saves, 0);
    assert.equal(api.store().runningJobs.length + api.store().recentHistory.length, 0);
});

test('a run that finishes, or is found already saved, in the same millisecond as a wait counts as finished', async () => {
    const api = jobsHarness(new Map(), { now: () => 1730000000000 });
    await api.restorePersistedQueue();
    let finish;
    api.registerStmbJobExecutor('sidePrompt', (job, context) => new Promise(resolve => {
        finish = () => {
            if (job.detail === 'Messages 10-19') context.patch({ state: 'skipped' });
            resolve();
        };
    }));
    const chatKey = api.getStmbChatKey();
    for (const range of ['0-9', '10-19']) {
        api.enqueueStmbJob(tracker('Assess', range));
        await flush();
        const didComplete = api.didStmbLaneComplete(chatKey, 'Book', 'Assess');
        assert.equal(didComplete(), false);
        finish();
        await flush();
        assert.equal(didComplete(), true, range);
    }
    assert.deepEqual(Array.from(api.store().recentHistory, job => job.state), ['skipped', 'completed']);
});

test('a lane completion check survives history trimming and dismissal', async () => {
    const api = jobsHarness(new Map());
    await api.restorePersistedQueue();
    api.registerStmbJobExecutor('sidePrompt', async () => {});
    const key = api.getStmbChatKey();
    const didComplete = api.didStmbLaneComplete(key, 'Book', 'Assess');
    api.enqueueStmbJob(tracker('Assess', '0-9'));
    await flush();
    for (let index = 0; index < 26; index++) {
        api.enqueueStmbJob(tracker('Plot', `${index}-${index}`));
        await flush();
    }
    assert.equal(api.store().recentHistory.some(job => job.title === 'Assess'), false);
    assert.equal(didComplete(), true);
    api.click({ action: 'dismiss-terminal' });
    assert.equal(api.store().recentHistory.length, 0);
    assert.equal(didComplete(), true);
});

test('canceling a lane after an earlier success invalidates only that lane completion check', async () => {
    const api = jobsHarness(new Map(), { now: () => 1730000000000 });
    await api.restorePersistedQueue();
    const finish = new Map();
    api.registerStmbJobExecutor('sidePrompt', (job, context) => new Promise(resolve => {
        finish.set(`${job.title} ${job.detail}`, resolve);
        context.signal.addEventListener('abort', resolve);
    }));
    const key = api.getStmbChatKey();
    api.enqueueStmbJob(tracker('Assess', '0-9'));
    const canceled = api.enqueueStmbJob(tracker('Assess', '10-19'));
    api.enqueueStmbJob(tracker('Plot', '0-9'));
    const didAssessComplete = api.didStmbLaneComplete(key, 'Book', 'Assess');
    const didPlotComplete = api.didStmbLaneComplete(key, 'Book', 'Plot');
    finish.get('Assess Messages 0-9')();
    await flush();
    assert.equal(didAssessComplete(), true);
    assert.equal(api.cancelActiveStmbJob(key, canceled.id), true);
    finish.get('Plot Messages 0-9')();
    await flush();
    assert.equal(api.hasActiveStmbSidePromptLane(key, 'Book', 'Assess'), false);
    assert.equal(didAssessComplete(), false);
    assert.equal(didPlotComplete(), true);
});

test('Stop and a rollback of one chat change the cancel count that interval checks compare', async () => {
    const api = jobsHarness(new Map());
    await api.restorePersistedQueue();
    const chatKey = api.getStmbChatKey();
    const before = api.getStmbJobCancelCount(chatKey);
    const otherBefore = api.getStmbJobCancelCount('other-chat');
    assert.equal(api.cancelStmbJobsForChat(chatKey, 'memory-auto-rollback'), 0);
    const afterRollback = api.getStmbJobCancelCount(chatKey);
    assert.notEqual(afterRollback, before);
    assert.equal(api.getStmbJobCancelCount('other-chat'), otherBefore);
    assert.equal(api.cancelAllStmbJobs(), 0);
    assert.notEqual(api.getStmbJobCancelCount(chatKey), afterRollback);
    assert.notEqual(api.getStmbJobCancelCount('other-chat'), otherBefore);
});

test('a write after another tab took the queue over is not made, and stops the moved runs', async () => {
    const saved = new Map();
    const localStorage = sharedLocalStorage();
    const api = jobsHarness(saved, { localStorage });
    await api.restorePersistedQueue();
    api.checkQueueOwnership();
    api.registerStmbJobExecutor('sidePrompt', (job, context) => new Promise(resolve => context.signal.addEventListener('abort', resolve)));
    api.enqueueStmbJob(tracker('Assess', '0-9'));
    api.enqueueStmbJob(tracker('Assess', '10-19'));
    api.persistQueueNow();
    await flush();
    const savedBefore = JSON.stringify(saved.get('STMemoryBooks_jobQueue'));
    localStorage.setItem('STMemoryBooks_jobQueueOwner', JSON.stringify({ tabId: 'other-tab', at: Date.now() }));
    api.persistQueueNow();
    await flush();
    assert.equal(JSON.stringify(saved.get('STMemoryBooks_jobQueue')), savedBefore);
    assert.equal(api.store().queue.length + api.store().runningJobs.length, 0);
});

test('an automatic retry restored during its delay starts once the delay is over', async () => {
    const chatKey = jobsHarness(new Map()).getStmbChatKey();
    const saved = new Map([['STMemoryBooks_jobQueue', { version: 1, savedAt: 1, stores: { [chatKey]: {
        jobs: [{ id: 'retry', chatKey, type: 'sidePrompt', title: 'Assess', detail: 'Messages 0-9',
            notBefore: Date.now() + 150, payload: { lorebookName: 'Book', unifiedTitle: 'Assess', autoRetryAttempt: 1 } }],
        heldLanes: [],
    } } }]]);
    const api = jobsHarness(saved);
    const started = [];
    api.registerStmbJobExecutor('sidePrompt', job => { started.push(job.id); return new Promise(() => {}); });
    await api.restorePersistedQueue();
    await flush();
    assert.deepEqual(started, []);
    await new Promise(resolve => setTimeout(resolve, 300));
    assert.deepEqual(started, ['retry']);
});

test('Stop excludes a still-settling request from the next reload', async () => {
    const saved = new Map();
    const api = jobsHarness(saved);
    await api.restorePersistedQueue();
    api.registerStmbJobExecutor('sidePrompt', () => new Promise(() => {}));
    api.enqueueStmbJob(tracker('Assess', '0-9'));
    await api.persistQueueNow();
    assert.ok(saved.size);
    api.cancelAllStmbJobs();
    await api.persistQueueNow();
    assert.equal(saved.size, 0);
});

test('a cached page stops transferred jobs even when the other owner already closed', async () => {
    const localStorage = sharedLocalStorage();
    const saved = new Map();
    const api = jobsHarness(saved, { localStorage });
    await api.restorePersistedQueue();
    api.startQueuePersistence();
    api.registerStmbJobExecutor('sidePrompt', (job, context) => new Promise(resolve => context.signal.addEventListener('abort', resolve)));
    api.enqueueStmbJob(tracker('Assess', '0-9'));
    await flush();
    const signal = api.store().runningJobs[0].abortController.signal;
    localStorage.pagehide({ persisted: true });
    await flush();
    localStorage.removeItem('STMemoryBooks_jobQueueOwner');
    saved.clear();
    localStorage.pageshow({ persisted: true });
    await flush();
    assert.ok(signal.aborted);
    assert.equal(api.store().runningJobs.length, 0);
});

test('backgrounding saves immediately and foregrounding checks for transfer before the next heartbeat', async () => {
    const localStorage = sharedLocalStorage();
    const saved = new Map();
    const api = jobsHarness(saved, { localStorage });
    await api.restorePersistedQueue();
    api.startQueuePersistence();
    api.registerStmbJobExecutor('sidePrompt', (job, context) => new Promise(resolve => context.signal.addEventListener('abort', resolve)));
    api.enqueueStmbJob(tracker('Assess', '0-9'));
    await flush();
    localStorage.visibilitychange(true);
    await flush();
    assert.ok(saved.has('STMemoryBooks_jobQueue'));
    const signal = api.store().runningJobs[0].abortController.signal;
    localStorage.setItem('STMemoryBooks_jobQueueOwner', JSON.stringify({ tabId: 'other', at: Date.now() }));
    localStorage.visibilitychange(false);
    await flush();
    assert.equal(signal.aborted, true);
});

test('failed storage writes do not transfer jobs another tab cannot recover', async () => {
    const localStorage = sharedLocalStorage();
    const saved = new Map();
    const api = jobsHarness(saved, { localStorage });
    await api.restorePersistedQueue();
    api.checkQueueOwnership();
    api.registerStmbJobExecutor('sidePrompt', () => new Promise(() => {}));
    api.enqueueStmbJob(tracker('Assess', '0-9'));
    await api.persistQueueNow();
    api.enqueueStmbJob(tracker('Plot', '0-9'));
    saved.set = () => { throw 'simulated quota failure'; };
    await api.persistQueueNow();
    localStorage.setItem('STMemoryBooks_jobQueueOwner', JSON.stringify({ tabId: 'other', at: Date.now() }));
    api.checkQueueOwnership();
    const jobs = api.store().runningJobs;
    assert.equal(jobs.find(job => job.title === 'Assess').cancelled, true);
    assert.equal(jobs.find(job => job.title === 'Plot').cancelled, false);
});

test('a manual pause with no pending runs survives reload and remains controllable', async () => {
    const saved = new Map();
    const api = jobsHarness(saved);
    await api.restorePersistedQueue();
    api.registerStmbJobExecutor('sidePrompt', async () => {});
    api.enqueueStmbJob(tracker('Assess', '1-10'));
    await flush();
    assert.match(api.render().html, /pause-track/);
    api.click({ action: 'pause-track', lane: encodeURIComponent('Book\u0000Assess') });
    api.click({ action: 'dismiss-terminal' });
    await api.persistQueueNow();
    const next = jobsHarness(saved);
    const started = [];
    next.registerStmbJobExecutor('sidePrompt', job => started.push(job.title));
    await next.restorePersistedQueue();
    assert.match(next.render().actions, /resume-all/);
    next.enqueueStmbJob(tracker('Assess', '11-20'));
    assert.equal(next.hasActiveStmbJobs(next.getStmbChatKey()), false);
    assert.equal(next.render().summary, '1 paused');
    assert.match(next.render().html, /resume-track/);
    assert.deepEqual(started, []);
    next.click({ action: 'resume-all' });
    await flush();
    assert.deepEqual(started, ['Assess']);
});

test('Stop waiting releases a hung provider and Retry All remains accessible', async () => {
    const api = jobsHarness(new Map());
    let signal;
    api.registerStmbJobExecutor('sidePrompt', async (job, context) => {
        await context.request(value => { signal = value; return new Promise(() => {}); });
    });
    api.enqueueStmbJob(tracker('Plot', '1-10'));
    await flush();
    const active = api.store().runningJobs[0];
    api.click({ action: 'stop-request', jobId: active.id });
    await flush();
    assert.ok(signal.aborted);
    assert.equal(api.store().runningJobs.length, 0);
    assert.equal(api.store().recentHistory[0].state, 'failed');
    assert.match(api.render().actions, /retry-visible/);
});

test('returning to a visible tab stops an overdue request without waiting for suspended timers', async () => {
    const localStorage = sharedLocalStorage();
    const api = jobsHarness(new Map(), { localStorage });
    await api.restorePersistedQueue();
    api.startQueuePersistence();
    let signal;
    api.registerStmbJobExecutor('sidePrompt', async (job, context) => {
        await context.request(value => { signal = value; return new Promise(() => {}); });
    });
    api.enqueueStmbJob(tracker('Assess', '1-10'));
    await flush();
    api.store().runningJobs[0].requestDeadline = Date.now() - 1;
    localStorage.visibilitychange(false);
    await flush();
    assert.ok(signal.aborted);
    assert.equal(api.store().recentHistory[0].state, 'failed');
});

test('auto-compaction lives outside Jobs and archives each independent output before requesting a shorter draft', async () => {
    const saved = new Map();
    const api = jobsHarness(saved);
    const settings = api.getStmbModuleSettings();
    const ui = api.render();
    assert.doesNotMatch(ui.actions + ui.html, /queue-settings|track-settings/);
    settings.queueDefaults = { enabled: true, words: 2 };
    settings.queueOverrides = { 'type:arc': { enabled: true, words: 2 } };
    let calls = 0;
    const args = {
        original: 'one two three', chatKey: 'A', check() {},
        generate: async () => {
            calls++;
            assert.ok([...saved.values()].includes('one two three'));
            return 'one two';
        },
    };
    assert.equal(await api.autoCompactOutput({ ...args, type: 'memory' }), args.original);
    assert.equal(await api.autoCompactOutput({ ...args, type: 'arc' }), 'one two');
    const tpl = { key: 'tracker', name: 'Tracker' };
    assert.equal(await api.autoCompactOutput({ ...args, tpl, additionalRun: true }), args.original);
    settings.queueDefaults.allRuns = true;
    assert.equal(await api.autoCompactOutput({ ...args, tpl, additionalRun: true }), 'one two');
    assert.equal(calls, 2);
    assert.equal(saved.size, 2);
});

test('summary and topical-clip compaction keep the complete original when the provider truncates', async t => {
    const original = 'First fact and second fact.';
    const shortened = 'Both facts.';
    const providerResponses = [
        { full: { choices: [{ finish_reason: 'length' }] }, error: 'PROVIDER_TRUNCATION' },
        { full: { truncated: true }, error: 'PROVIDER_TRUNCATION_FLAG' },
        { full: { choices: [{ finish_reason: 'stop' }] }, error: null },
    ];
    const load = (file, name, deps) => {
        const source = readFileSync(new URL(file, import.meta.url), 'utf8')
            .replace(/^import[\s\S]*?;\r?\n/gm, '')
            .replace(/^export\s+\{[\s\S]*?\}\s+from[^;]*;\r?\n/gm, '')
            .replace(/^[ \t]*export /gm, '');
        return vm.runInNewContext(`${source}\n${name}`, deps);
    };
    const logger = { debug() {}, info() {}, warn() {} };
    const assertProviderDidNotTruncate = load('./stmemory.js', 'assertProviderDidNotTruncate', { window: {}, console: logger });

    for (const type of ['arc', 'topic']) {
        await t.test(type, async () => {
            for (const { full, error } of providerResponses) {
                const saved = new Map();
                const warnings = [];
                const { autoCompactOutput, getStmbModuleSettings } = jobsHarness(saved, {
                    logger: { warn: (_module, warning) => warnings.push(warning.code) },
                });
                getStmbModuleSettings().queueOverrides = { ['type:' + type]: { enabled: true, words: 2 } };
                const requests = [];
                const request = async ({ prompt }) => {
                    requests.push(prompt);
                    if (requests.length > 1) {
                        assert.deepEqual([...saved.values()], [original]);
                        return { full, text: shortened };
                    }
                    return { text: type === 'arc'
                        ? JSON.stringify({ summaries: [{ title: 'Arc', summary: original }], unassigned_items: [] })
                        : original };
                };
                const deps = { autoCompactOutput, assertProviderDidNotTruncate, getStmbChatKey: () => 'A', console: logger };
                let result;
                if (type === 'arc') {
                    const run = load('./arcanalysis.js', 'runSummaryAnalysisSequential', {
                        ...deps, sendRawCompletionRequest: request, extension_settings: {},
                        createStmbInFlightTask: () => ({ throwIfStopped() {}, finish() {} }),
                        throwIfStmbStopped() {}, estimateTokens: async () => ({ total: 100 }),
                        CONSOLIDATION_REGENERATION_PRESET_KEY: 'regeneration',
                        getSourceTierForTarget, getSummaryTierLabel, getSummaryTypeKey,
                        tr: (_key, fallback) => fallback, translate: value => value,
                    });
                    const response = await run([{ uid: 1, content: 'Memory' }],
                        { promptText: 'Summarize', presetKey: 'arc_default' }, { api: 'test', model: 'test' });
                    result = response.summaryCandidates[0].summary;
                } else {
                    const run = load('./clipManager.js', 'requestTopicalClipDraft', {
                        ...deps, requestCompletion: request, extension_settings: {}, oai_settings: {},
                        getCurrentApiInfo: () => ({ completionSource: 'test' }),
                        getUIModelSettings: () => ({ model: 'test' }), normalizeCompletionSource: value => value,
                    });
                    result = await run('Draft a clip', 0, false, 'A');
                }
                assert.equal(requests.length, 2, type);
                assert.equal(result, error ? original : shortened, type);
                assert.deepEqual(warnings, error ? [error] : [], type);
            }
        });
    }
});

test('queued memory generation and auto-compaction have separate timeout windows', async t => {
    const original = 'One fact and another fact.';
    const shortened = 'Two facts.';
    const memorySource = readFileSync(new URL('./stmemory.js', import.meta.url), 'utf8')
        .replace(/^import[\s\S]*?;\r?\n/gm, '').replace(/^[ \t]*export /gm, '');
    const indexSource = readFileSync(new URL('./index.js', import.meta.url), 'utf8');
    const executorSource = indexSource.slice(indexSource.indexOf('async function executeQueuedMemoryJob('),
        indexSource.indexOf('function fingerprintLorebookEntry('));
    function fixture(mode) {
        let elapsed = 0;
        const archives = new Map();
        const book = { entries: {} };
        const requests = [];
        const warnings = [];
        const saved = [];
        const logger = { warn: (_module, error) => warnings.push(String(error.message)), debug() {} };
        const jobs = jobsHarness(archives, { now: () => elapsed, logger });
        const settings = jobs.getStmbModuleSettings();
        settings.queueTimeoutMinutes = 1;
        settings.queueOverrides = { 'type:memory': { enabled: true, words: 2 } };
        const job = {
            id: 'memory', chatKey: 'chat', lorebookName: 'Book', abortController: new AbortController(),
            payload: {
                sceneData: { sceneStart: 0, sceneEnd: 19 }, settings: { moduleSettings: { allowSceneOverlap: true } },
                compiledScene: { messages: [{ mes: 'Source' }], metadata: { sceneStart: 0, sceneEnd: 19 } },
                profileSettings: { name: 'Test', prompt: 'Generate a memory', skipStructuredOutput: true, connection: { api: 'test' } },
                memoryBooksContext: {},
            },
        };
        const cancelled = () => new DOMException('Cancelled', 'AbortError');
        const deps = {
            window: {}, console: logger, extension_settings: {}, oai_settings: {},
            autoCompactOutput: jobs.autoCompactOutput, normalizeCompletionSource: value => value,
            getStmbChatKey: () => job.chatKey, isStmbStopError: error => error.name === 'AbortError',
            StmbCancelledError: class extends Error { constructor() { super('Cancelled'); this.name = 'AbortError'; } },
            applyGroupMemoryPolicy() {}, getGroupMemoryProfile: value => value,
            mockPrompt: () => 'Generate a memory', estimateTokens: () => ({ total: 100 }),
            provider: async ({ signal }) => {
                requests.push({ signal, deadline: job.requestDeadline });
                if (requests.length === 1) {
                    elapsed += 40000;
                    return { text: JSON.stringify({ content: original, title: 'Memory', keywords: [] }) };
                }
                assert.deepEqual([...archives.values()], [original]);
                if (mode === 'cancel') job.abortController.abort();
                if (mode === 'timeout') job.interruptRequest();
                elapsed += 30000;
                return { text: shortened };
            },
        };
        const createMemory = vm.runInNewContext(`${memorySource}
            waitForCharacterData = async () => true;
            buildPrompt = mockPrompt;
            sendRawCompletionRequest = provider;
            createMemory;`, deps);
        const execute = vm.runInNewContext(`${executorSource}\nexecuteQueuedMemoryJob`, {
            createMemory, translate: text => text, getStmbChatKey: () => job.chatKey,
            validateMultiCharacterLorebookBindingsForMemory: async () => ({ valid: true }),
            shouldWriteMultiCharacterLorebooks: () => false, getAutomaticGroupMemoryAddOptions: () => ({}),
            withLorebookWriteLanes: (_names, write) => write(),
            loadWorldInfo: async () => book, addMemoryToLorebook: async memory => {
                saved.push(memory.content);
                return { success: true, entryId: 1 };
            },
            deepClone: structuredClone,
            updateHighestMemoryProcessedForChatRef: async () => ({ status: 'saved' }),
            applyQueuedMemoryAutoHide: async () => {}, completeQueuedMemoryPostSave: async () => {},
        });
        const context = {
            request: work => jobs.queueRequest(job, work),
            setState() {}, patch() {},
            throwIfCancelled() { if (job.abortController.signal.aborted) throw cancelled(); },
        };
        return { run: () => execute(job, context), requests, saved, warnings };
    }

    await t.test('each request can finish within its own deadline', async () => {
        const f = fixture('success');
        await f.run();
        assert.deepEqual(f.requests.map(request => request.deadline), [60000, 100000]);
        assert.deepEqual(f.saved, [shortened]);
    });
    await t.test('a compaction timeout still saves the complete original', async () => {
        const f = fixture('timeout');
        await f.run();
        assert.notEqual(f.requests[0].signal, f.requests[1].signal);
        assert.equal(f.requests[0].signal.aborted, false);
        assert.equal(f.requests[1].signal.aborted, true);
        assert.deepEqual(f.warnings, ['Request timed out']);
        assert.deepEqual(f.saved, [original]);
    });
    await t.test('canceling during compaction still prevents a save', async () => {
        const f = fixture('cancel');
        await assert.rejects(f.run(), { name: 'AbortError' });
        assert.equal(f.requests[1].signal.aborted, true);
        assert.deepEqual(f.saved, []);
    });
});
