// Copyright (C) 2024–2026 Aiko Hanasaki
// SPDX-License-Identifier: AGPL-3.0-only

import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';
import * as catchupPolicy from './sidePromptCatchupPolicy.js';
import { createIntervalLaneWaits } from './sidePromptLanePolicy.js';
import { findStrippedConnectionKey } from './stmbJobQueuePolicy.js';

/**
 * sidePrompts.js with its imports stubbed and the steps that read lorebooks or call the model
 * replaced, to follow how catch-up and the interval trigger queue runs.
 */
function sidePromptsHarness({ chatLength = 40, interval = 10 } = {}) {
    const state = {
        chatKey: 'A',
        activeLanes: new Set(),
        cancelledLanes: new Set(),
        lastRunAt: null,
        lastRunAtByKey: {},
        lastMsgId: -1,
        lastMsgIdByKey: {},
        queued: [],
        listeners: new Set(),
        timers: [],
        onCompile: null,
        profiles: [],
    };
    const tpl = { key: 'assess', name: 'Assess', triggers: { onInterval: { visibleMessages: interval } } };
    const runItem = { tpl, runtimeMacros: {}, name: 'Assess', catchupTrigger: 'onInterval' };
    state.runItems = [runItem];
    const source = readFileSync(new URL('./sidePrompts.js', import.meta.url), 'utf8')
        .replace(/^import[\s\S]*?;\r?\n/gm, '').replace(/^export /gm, '');
    const deps = {
        clampInt: value => Number(value), resolveAutomaticSidePromptSet: () => ({}),
        listByTrigger: async () => [tpl, { ...tpl, key: 'plot', name: 'Plot' }],
        __st_t_tag: strings => strings.join(''),
        ...catchupPolicy, createIntervalLaneWaits, findStrippedConnectionKey, structuredClone,
        console: { log() {}, debug() {}, warn() {}, error() {} },
        chat: Array.from({ length: chatLength }, (_, i) => ({ mes: `m${i}` })),
        extension_settings: { STMemoryBooks: { get profiles() { return state.profiles; }, moduleSettings: {} } },
        toastr: { error() {}, info() {}, success() {}, warning() {} },
        tr: (key, fallback) => fallback,
        translate: fallback => fallback,
        escapeHtml: value => String(value),
        normalizeCompletionSource: value => String(value || ''),
        setTimeout: (fn, ms) => { const timer = { fn, ms }; state.timers.push(timer); return timer; },
        clearTimeout: timer => { state.timers = state.timers.filter(item => item !== timer); },
        createStmbInFlightTask: () => ({ epoch: 1, finish() {} }),
        throwIfStmbStopped() { if (state.stopped) throw new Error('stop'); },
        getStmbStopEpoch: () => Number(!!state.stopped),
        isStmbQueueRestoring: () => !!state.restoring,
        didStmbLaneComplete: (_chatKey, _book, title) => () => !state.cancelled && !state.cancelledLanes.has(title),
        getStmbJobCancelCount: () => state.cancelCount || 0,
        isStmbStopError: err => err.message === 'stop',
        areStmbJobsEnabled: () => true,
        getCurrentStmbChatRef: () => ({ chatId: state.chatKey }),
        getStmbChatKey: ref => String(ref?.chatId || state.chatKey),
        hasActiveStmbSidePromptLane: (chatKey, lorebookName, title) => state.activeLanes.has(`${chatKey}|${lorebookName}|${title}`),
        subscribeToStmbJobs: listener => { state.listeners.add(listener); return () => state.listeners.delete(listener); },
        enqueueStmbJob: job => { state.queued.push(job); return job; },
        resolveSidePromptHistory: (_data, tpl) => {
            const lastRunAt = state.lastRunAtByKey[tpl.key] ?? state.lastRunAt;
            return { latest: lastRunAt ? { [`STMB_sp_${tpl.key}_lastRunAt`]: new Date(lastRunAt).toISOString() } : null };
        },
    };
    const api = vm.runInNewContext(`(function () { ${source}
        resolveCatchupRunItems = async () => [runItem];
        resolveAutomaticRunItems = async () => { state.onResolveItems?.(); return state.runItems; };
        ensureSidePromptJobExecutorRegistered = () => {};
        resolveSidePromptConnection = () => ({ api: 'openai' });
        resolveSidePromptLorebook = async () => {
            const name = state.bookByChat ? state.bookByChat[state.chatKey] : 'Book';
            await state.onLookup?.();
            return { name, data: { entries: {} } };
        };
        getUnifiedSidePromptTitle = tpl => tpl.name;
        getSidePromptHistory = tpl => tpl;
        getSidePromptLastMessageId = tpl => state.lastMsgIdByKey[tpl.key] ?? state.lastMsgId;
        countVisibleMessagesSince = (from, to) => to - from;
        compileRange = async (start, end) => {
            await null;
            state.onCompile?.(start, end);
            return { metadata: { sceneStart: start, sceneEnd: end }, readFromChat: getStmbChatKey() };
        };
        prepareSidePromptRun = async () => {
            state.onPrepare?.();
            return { finalPrompt: 'p', conn: {}, unifiedTitle: 'Assess', promptParts: { prevSummaries: state.prevSummaries } };
        };
        buildSidePromptJob = ({ tpl, lore, compiledScene, chatRef = null, chatKey = null }) => ({
            type: 'sidePrompt',
            title: tpl.name,
            lorebookName: lore.name,
            chatKey: chatKey || getStmbChatKey(chatRef || getCurrentStmbChatRef()),
            range: compiledScene.metadata,
            readFromChat: compiledScene.readFromChat,
        });
        getEffectiveLorebookSettingsForTemplate = () => ({});
        makeUpsertParamsFromLorebook = () => ({});
        reportSidePromptHistoryConflict = () => false;
        return { runAfterMemory, runSidePromptCatchup, evaluateTrackers, restoreConnectionSecret };
    })()`, Object.assign(deps, { state, runItem }));
    const notify = () => { for (const listener of [...state.listeners]) listener(); };
    const runTimers = async () => {
        const timers = state.timers;
        state.timers = [];
        for (const timer of timers) timer.fn();
        await new Promise(resolve => setImmediate(resolve));
    };
    return { api, state, notify, runTimers };
}

test('catch-up stops when another chat is opened while it prepares runs, and queues nothing from that chat', async () => {
    const { api, state } = sidePromptsHarness();
    state.onCompile = start => { if (start >= 10) state.chatKey = 'B'; };
    await api.runSidePromptCatchup('');
    // The first interval was compiled from chat A; the second was read after B was opened and is dropped.
    assert.deepEqual(state.queued.map(job => [job.chatKey, job.readFromChat, job.range.sceneStart]), [['A', 'A', 0]]);
});

test('catch-up queues every interval into its own chat when the chat does not change', async () => {
    const { api, state } = sidePromptsHarness();
    await api.runSidePromptCatchup('');
    assert.deepEqual(state.queued.map(job => [job.chatKey, job.range.sceneStart]), [['A', 0], ['A', 10], ['A', 20], ['A', 30]]);
});

test('an interval check skipped while its lane is busy runs again when the lane drains', async () => {
    const { api, state, notify, runTimers } = sidePromptsHarness({ chatLength: 30, interval: 10 });
    state.activeLanes.add('A|Book|Assess');
    await api.evaluateTrackers();
    assert.equal(state.queued.length, 0);
    // Still busy: nothing is checked again.
    notify();
    assert.equal(state.timers.length, 0);
    // The lane drains; the check runs again without a new message and queues the due run.
    state.activeLanes.clear();
    notify();
    assert.equal(state.timers.length, 1);
    await runTimers();
    assert.deepEqual(state.queued.map(job => [job.chatKey, job.range.sceneStart, job.range.sceneEnd]), [['A', 0, 29]]);
    assert.equal(state.listeners.size, 0);
});

test('a drained interval check inside the debounce is tried again after the debounce, not dropped', async () => {
    const { api, state, notify, runTimers } = sidePromptsHarness({ chatLength: 30, interval: 10 });
    state.activeLanes.add('A|Book|Assess');
    await api.evaluateTrackers();
    state.activeLanes.clear();
    // The lane's last run saved just now.
    state.lastRunAt = Date.now() - 4_000;
    notify();
    await runTimers();
    assert.equal(state.queued.length, 0);
    assert.equal(state.timers.length, 1);
    assert.ok(state.timers[0].ms > 5_000 && state.timers[0].ms <= 6_100, `rechecks after the debounce, not ${state.timers[0].ms}ms`);
    state.lastRunAt = Date.now() - 11_000;
    await runTimers();
    assert.equal(state.queued.length, 1);
});

test('an interval check skipped by the debounce alone is not re-run on a timer', async () => {
    const { api, state } = sidePromptsHarness({ chatLength: 30, interval: 10 });
    state.lastRunAt = Date.now() - 1_000;
    await api.evaluateTrackers();
    assert.equal(state.queued.length, 0);
    assert.equal(state.timers.length, 0);
});

test('a resumed run takes the API key of the profile it came from, and never another profile', () => {
    const { api, state } = sidePromptsHarness();
    state.profiles = [
        { profileKey: 'first', connection: { api: 'openai', endpoint: '', model: 'm', apiKey: 'key-first' } },
        { profileKey: 'second', connection: { api: 'openai', endpoint: '', model: 'm', apiKey: 'key-second' } },
    ];
    const stored = { api: 'openai', endpoint: '', model: 'm', apiKey: null, apiKeyStripped: true, profileKey: 'second' };
    const restored = api.restoreConnectionSecret(stored);
    assert.equal(restored.apiKey, 'key-second');
    assert.equal('apiKeyStripped' in restored, false);
    state.profiles = state.profiles.slice(0, 1);
    assert.throws(() => api.restoreConnectionSecret(stored), error => error.name === 'StmbJobNeedsReview' && /no longer saved/.test(error.message));
    assert.throws(() => api.restoreConnectionSecret({ ...stored, profileKey: undefined }), error => error.name === 'StmbJobNeedsReview');
});

test('Stop during prompt preparation prevents the last catch-up enqueue', async () => {
    const { api, state } = sidePromptsHarness({ chatLength: 10 });
    state.onPrepare = () => { state.stopped = true; };
    await api.runSidePromptCatchup('');
    assert.equal(state.stopped, true);
    assert.equal(state.queued.length, 0);
});

test('canceling the last run drops the interval wait', async () => {
    const { api, state, notify } = sidePromptsHarness();
    state.activeLanes.add('A|Book|Assess');
    await api.evaluateTrackers();
    state.cancelled = true;
    state.activeLanes.clear();
    notify();
    assert.equal(state.listeners.size + state.timers.length, 0);
});

test('a pending interval re-check is dropped when the runs of its chat are canceled before it runs', async () => {
    const { api, state, notify, runTimers } = sidePromptsHarness({ chatLength: 30, interval: 10 });
    state.activeLanes.add('A|Book|Assess');
    await api.evaluateTrackers();
    state.activeLanes.clear();
    notify();
    assert.equal(state.timers.length, 1);
    // An auto-rollback of this chat cancels its runs before the check runs; the stop epoch is unchanged.
    state.cancelCount = 1;
    await runTimers();
    assert.equal(state.queued.length, 0);
});

test('an interval wait drops its re-check when the runs of its chat were canceled while it waited', async () => {
    const { api, state, notify } = sidePromptsHarness({ chatLength: 30, interval: 10 });
    state.activeLanes.add('A|Book|Assess');
    await api.evaluateTrackers();
    state.cancelCount = 1;
    state.activeLanes.clear();
    notify();
    assert.equal(state.listeners.size + state.timers.length, 0);
    assert.equal(state.queued.length, 0);
});

test('an interval run built while the runs of its chat are canceled is not queued', async () => {
    const { api, state } = sidePromptsHarness({ chatLength: 30, interval: 10 });
    state.onPrepare = () => { state.cancelCount = 1; };
    await api.evaluateTrackers();
    assert.equal(state.queued.length, 0);
});

for (const during of ['onResolveItems', 'onLookup', 'onCompile', 'onPrepare']) {
    test(`an interval abandons the original chat after a switch during ${during}`, async () => {
        const { api, state } = sidePromptsHarness({ chatLength: 30 });
        state.bookByChat = { A: 'Book-A', B: 'Book-B' };
        state[during] = () => {
            state.chatKey = 'B';
            state[during] = null;
        };
        await api.evaluateTrackers();
        assert.deepEqual(state.queued, []);
        // The next message in B gets a fresh evaluation and uses B's own queue and book.
        await api.evaluateTrackers();
        assert.deepEqual(state.queued.map(job => [job.chatKey, job.readFromChat, job.lorebookName]),
            [['B', 'B', 'Book-B']]);
    });
}

test('a successful lane retries through restoration and debounce without reviving a canceled lane', async () => {
    const { api, state, notify, runTimers } = sidePromptsHarness({ chatLength: 30 });
    state.runItems.push({ tpl: { ...state.runItems[0].tpl, key: 'plot', name: 'Plot' }, name: 'Plot' });
    state.activeLanes.add('A|Book|Assess');
    state.activeLanes.add('A|Book|Plot');
    await api.evaluateTrackers();
    assert.equal(state.queued.length, 0);

    state.cancelledLanes.add('Assess');
    state.activeLanes.delete('A|Book|Assess');
    notify();
    assert.equal(state.timers.length, 0);
    state.activeLanes.delete('A|Book|Plot');
    state.lastMsgIdByKey.plot = 9;
    state.lastRunAtByKey.plot = Date.now() - 1000;
    notify();
    assert.equal(state.timers.length, 1);

    state.restoring = true;
    await runTimers();
    assert.equal(state.queued.length, 0);
    assert.equal(state.timers.length, 1);
    state.restoring = false;
    await runTimers();
    assert.equal(state.queued.length, 0);
    assert.equal(state.timers.length, 1);
    state.lastRunAtByKey.plot = Date.now() - 11000;
    await runTimers();
    assert.deepEqual(state.queued.map(job => [job.title, job.range.sceneStart]), [['Plot', 10]]);
    assert.equal(state.timers.length, 0);

    // A genuine new message still checks every tracker, including the canceled one.
    state.lastMsgIdByKey.plot = 29;
    await api.evaluateTrackers();
    assert.deepEqual(state.queued.map(job => [job.title, job.range.sceneStart]), [['Plot', 10], ['Assess', 0]]);
});

test('a later unsuccessful lane event invalidates its pending completion retry without dropping another lane', async () => {
    const { api, state, notify, runTimers } = sidePromptsHarness({ chatLength: 30 });
    state.runItems.push({ tpl: { ...state.runItems[0].tpl, key: 'plot', name: 'Plot' }, name: 'Plot' });
    state.activeLanes.add('A|Book|Assess');
    state.activeLanes.add('A|Book|Plot');
    await api.evaluateTrackers();
    state.activeLanes.delete('A|Book|Assess');
    notify();
    state.activeLanes.delete('A|Book|Plot');
    notify();
    assert.equal(state.timers.length, 1);
    state.cancelledLanes.add('Assess');
    await runTimers();
    assert.deepEqual(state.queued.map(job => job.title), ['Plot']);
});

test('an interval waits for queue restoration before checking the tracker', async () => {
    const { api, state, runTimers } = sidePromptsHarness();
    state.restoring = true;
    await api.evaluateTrackers();
    assert.equal(state.queued.length, 0);
    state.restoring = false;
    await runTimers();
    assert.equal(state.queued.length, 1);
});

test('a fresh message after rollback replaces the stale restoration timer', async () => {
    const { api, state, runTimers } = sidePromptsHarness();
    state.restoring = true;
    await api.evaluateTrackers();
    const stale = state.timers[0];
    state.cancelCount = 1;
    await api.evaluateTrackers();
    assert.equal(state.timers.length, 1);
    assert.notEqual(state.timers[0], stale);
    state.restoring = false;
    // Even if a cleared timer was already dispatched, it cannot consume the fresh check.
    stale.fn();
    await runTimers();
    assert.deepEqual(state.queued.map(job => job.chatKey), ['A']);
});

test('a fresh message in a new chat replaces a restoration timer from the old chat', async () => {
    const { api, state, runTimers } = sidePromptsHarness();
    state.restoring = true;
    state.bookByChat = { A: 'Book-A', B: 'Book-B' };
    await api.evaluateTrackers();
    const stale = state.timers[0];
    state.chatKey = 'B';
    await api.evaluateTrackers();
    assert.equal(state.timers.length, 1);
    assert.notEqual(state.timers[0], stale);
    state.restoring = false;
    await runTimers();
    assert.deepEqual(state.queued.map(job => [job.chatKey, job.lorebookName]), [['B', 'Book-B']]);
});

test('full memory ranges include hidden content without issuing chat commands', async () => {
    const source = readFileSync(new URL('./messageRange.js', import.meta.url), 'utf8')
        .replace(/^import.*$/gm, '').replace(/^export /gm, '');
    const compile = vm.runInNewContext(source + '\ncompileMessageRange', {
        createSceneRequest: (start, end) => ({ start, end }),
        compileScene: (range, options) => options.includeHiddenMessages && range.end === 9,
    });
    assert.equal(await compile(0, 9, { includeHiddenMessages: true }), true);
});

test('Stop also invalidates a pending interval timer', async () => {
    const { api, state, runTimers } = sidePromptsHarness();
    state.restoring = true;
    await api.evaluateTrackers();
    state.stopped = true;
    state.restoring = false;
    await runTimers();
    assert.equal(state.queued.length, 0);
});

test('one preparation failure leaves other trackers queued and retries only the missing tracker', async () => {
    const { api, state } = sidePromptsHarness();
    const options = { parentJobId: 'saved', queuedIdentities: [], sceneMarkers: {}, sceneContext: {} };
    const scene = { metadata: { sceneStart: 1, sceneEnd: 10 } };
    state.onPrepare = () => { state.onPrepare = null; throw new Error('unavailable'); };
    await assert.rejects(api.runAfterMemory(scene, null, options), /Assess/);
    assert.equal(state.queued.length, 1);
    await api.runAfterMemory(scene, null, options);
    assert.equal(state.queued.length, 2);
    assert.equal(options.queuedIdentities.length, 2);
});

test('Stop during branch planning prevents enqueueing the pending report', async () => {
    const { api, state } = sidePromptsHarness();
    await api.runSidePromptCatchup('', { prepareBranches: async () => async () => {
        state.stopped = true;
        return {};
    } });
    assert.equal(state.stopped, true);
    assert.equal(state.queued.length, 0);
});


test('side-prompt catch-up verifies the previous memories included in each prompt', async () => {
    const { api, state } = sidePromptsHarness({ chatLength: 10 });
    state.prevSummaries = [{ chatId: 'A', range: { start: 0, end: 4 } }];
    const plans = [];
    await api.runSidePromptCatchup('', { prepareBranches: async () => async (end, summaries) => {
        plans.push({ end, summaries });
        return null;
    } });
    assert.deepEqual(plans, [{ end: 9, summaries: state.prevSummaries }]);
    assert.equal(state.queued.length, 1);
});
