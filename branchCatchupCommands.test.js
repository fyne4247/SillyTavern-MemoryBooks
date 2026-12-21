// Copyright (C) 2024–2026 Aiko Hanasaki
// SPDX-License-Identifier: AGPL-3.0-only

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const source = readFileSync(new URL('./index.js', import.meta.url), 'utf8');
const between = (from, to) => source.slice(source.indexOf(from), source.indexOf(to, source.indexOf(from)));

test('memory catch-up stays on the original chat and stops before enqueue on interruption', async () => {
    for (const change of ['switch', 'stop', 'during-plan', 'none']) {
        let active = 'A';
        let epoch = 1;
        let prepared = false;
        const queued = [];
        const run = vm.runInNewContext(`
            ${between('function parseRequiredIntegerArg(', 'function validateSceneMemoryRange(')}
            ${between('async function handleStmbCatchupCommand(', 'async function handleNextMemoryCommand(')}
            handleStmbCatchupCommand;`, {
            guardPendingProgress: () => false, isProcessingMemory: false,
            chat: [{}, {}], this_chid: 0, characters: [{}], manualCatchup: () => false,
            getCurrentMemoryBooksContext: () => ({}), initializeSettings: () => ({}),
            getStmbChatKey: () => active, getStmbStopEpoch: () => epoch,
            validateStmbCatchupNonInteractive: async () => {
                if (change === 'switch') active = 'B';
                if (change === 'stop') epoch++;
            },
            branchCatchup: { prepare: async () => {
                prepared = true;
                return async end => { if (change === 'during-plan') epoch++; return { end }; };
            } },
            runSceneMemoryRange: async (start, end, options) => {
                queued.push([active, start, options.branchPlan.end]);
                return true;
            },
            __st_t_tag: String.raw, translate: text => text,
            toastr: { success() {}, info() {}, error: message => assert.fail(message) },
        });
        await run({ start: 0, end: 1, interval: 1, branches: 'true' });
        assert.equal(prepared, ['none', 'during-plan'].includes(change));
        assert.deepEqual(queued, change === 'none' ? [['A', 0, 0], ['A', 1, 1]] : []);
    }
});

test('a rejected memory save never publishes the staged book or returns a successful receipt', async () => {
    const addSource = readFileSync(new URL('./addlore.js', import.meta.url), 'utf8')
        .replace(/^import[\s\S]*?;\r?\n/gm, '').replace(/^export /gm, '');
    const cache = new Map();
    let requests = 0;
    const add = vm.runInNewContext(`${addSource}\naddMemoryToLorebook;`, {
        console: { error() {} }, structuredClone, i18n: (_, text) => text,
        extension_settings: { STMemoryBooks: { moduleSettings: { showNotifications: false } } },
        newWorldInfoEntryTemplate: {}, createWorldInfoEntry: (_, data) => data.entries[0] = { uid: 0 },
        isCharacterAwarenessDisabled: () => false, worldInfoCache: cache,
        getRequestHeaders: () => ({}), fetch: async () => { requests++; return { ok: false, status: 500 }; },
    });
    const result = await add({ content: 'Test', metadata: { chatId: 'C', sceneRange: '0-19' } },
        { valid: true, name: 'source', data: { entries: {} } }, { checkedSave: true, entryTitle: '[01] Test' });
    assert.equal(requests, 1);
    assert.equal(result.success, false);
    assert.match(result.error, /500/);
    assert.equal(cache.size, 0);
});


test('chat changes attach catch-up books before copying and stop after a switch during attachment', async () => {
    for (const switchDuringAttach of [false, true]) {
        let chatKey = 'child';
        const calls = [];
        const handleChatChanged = vm.runInNewContext(`
            ${between('async function attachBranchCatchup(', '  console.log(\n    translate(\n      "STMemoryBooks: Chat changed')}
            }
            handleChatChanged;`, {
            getMemoryReminderController: () => ({ dismiss() {} }),
            progressChatLoaded() {}, getStmbChatKey: () => chatKey, manualCatchup: () => false,
            branchCatchup: { attach: async () => {
                calls.push('attach');
                await Promise.resolve();
                if (switchDuringAttach) chatKey = 'other';
            } },
            getBranchLorebookController: () => ({ handleChatChanged: async id => calls.push(`copy:${id}`) }),
            console: { warn: message => assert.fail(message) },
        });
        await handleChatChanged('child');
        assert.deepEqual(calls, switchDuringAttach ? ['attach'] : ['attach', 'copy:child']);
    }
    assert.match(source, /beforeRetry: attachBranchCatchup/);
});
