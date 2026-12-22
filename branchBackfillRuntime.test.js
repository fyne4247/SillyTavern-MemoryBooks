// Copyright (C) 2024–2026 Aiko Hanasaki
// SPDX-License-Identifier: AGPL-3.0-only

import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';
import * as profiles from './profileSelection.js';
import * as groups from './groupChatPolicy.js';
import * as history from './sidePromptHistory.js';
import * as regeneration from './memoryRegeneration.js';
import * as sets from './sidePromptSetDefaults.js';
import { fingerprintRollbackEntry, matchesSidePromptSnapshot } from './memoryRollback.js';
import { createBranchBackfill } from './branchBackfill.js';
import { findStoredBookName } from './storedLorebookLookup.js';
import { isRetryableError } from './memoryRetryPolicy.js';
import { autoRetryDelayMs, normalizeAutoRetryLimit } from './sidePromptLanePolicy.js';
import { MEMORY_GENERATION } from './constants.js';
import { createBranchCatchup, branchBookName, isCurrentReport } from './branchCatchup.js';

// Exercise the real compiler, prompt builders, history resolution, entry staging
// and attachment, with network, host globals and AI calls replaced.
function loadModule(file, deps, exports, overrides = '') {
    const code = readFileSync(new URL(file, import.meta.url), 'utf8')
        .replace(/^import[\s\S]*?;\r?\n/gm, '').replace(/^[ \t]*export /gm, '');
    Object.assign(deps, vm.runInNewContext('(function () {\n' + code + '\n' + overrides +
        '\nreturn { ' + exports + ' }; })()', deps, { filename: file }));
}

function harness() {
    const messages = ['hello', 'first', 'second', 'third'].map((mes, i) => ({
        name: i % 2 ? 'Speaker' : 'Guide', is_user: !!(i % 2), mes, send_date: 100 + i,
    }));
    const copies = { A: messages, B: structuredClone(messages) };
    // Set to an array to accept closed-chat saves; left null they fail like an offline server.
    let chatSaves = null;
    copies.B[3].mes = 'unique ending';
    const meta = { A: { STMemoryBooks: {} }, B: { STMemoryBooks: {}, main_chat: 'A' } };
    const settings = {
        moduleSettings: { sidePromptVersioningEnabled: true, defaultMemoryCount: 1, tokenWarningThreshold: 30000 },
        profiles: [{ profileKey: 'one', connection: { api: 'current_st' }, name: 'Primary',
            prompt: 'Write for {{user}} and {{char}}.', titleFormat: '[000] {{user}} / {{title}}' },
        { profileKey: 'two', connection: { api: 'custom', model: 'other' }, name: 'Other', prompt: 'Custom {{group}}.' }],
    };
    const reports = [{
        key: 'quest', name: 'Quest', enabled: true, prompt: 'Update {{user}} and {{char}}.', responseFormat: 'Notes on {{user}}',
        triggers: { onInterval: { visibleMessages: 2 } },
        settings: { saveAllVersions: true, lorebook: { entryKeywords: '{{char}}, {{user}}' } },
    }];
    const taskController = new AbortController();
    const task = { signal: taskController.signal, throwIfStopped: () => taskController.signal.throwIfAborted() };
    const calls = [];
    const saves = [];
    const cache = new Map();
    const books = {};
    const disk = value => JSON.parse(JSON.stringify(value));
    const io = {
        ref: () => ({ type: 'character', avatarUrl: 'guide.png', fileName: 'A', characterName: 'Guide' }),
        manual: () => false, locked: () => false, messages: () => messages, meta: () => meta.A,
        async post(path, { file_name, name, chat }) {
            if (path === '/api/characters/chats') {
                return Object.keys(copies).map(file => ({ file_name: file + '.jsonl', chat_metadata: disk(meta[file]) }));
            }
            if (path === '/api/chats/get') return disk([{ chat_metadata: meta[file_name] }, ...copies[file_name]]);
            if (path === '/api/worldinfo/list') return Object.keys(books).map(file_id => ({ file_id }));
            if (path === '/api/settings/get') return { world_names: Object.keys(books) };
            if (path === '/api/worldinfo/get') return disk(books[name] || { entries: {} });
            if (path === '/api/chats/save' && chatSaves) {
                chatSaves.push(file_name);
                meta[file_name] = disk(chat[0].chat_metadata);
                copies[file_name] = disk(chat.slice(1));
                return { ok: true };
            }
            assert.fail(path);
        },
        names: () => Object.keys(books), load: name => disk(books[name]),
        lane: (_, work) => work(), refresh() {}, saveMeta() {},
        async save(name, data) {
            cache.set(name, data);
            saves.push(name);
            books[name] = disk(data);
        },
    };
    const waits = [];
    const fail = { memory: 0, report: 0 };
    const deps = {
        structuredClone, console: { log() {}, warn() {}, error() {}, debug() {} }, window: {}, newWorldInfoEntryTemplate: {},
        newWorldInfoEntryDefinition: { characterFilter: { default: [] } },
        ...profiles, ...history, ...regeneration, ...groups, ...sets, fingerprintRollbackEntry, matchesSidePromptSnapshot,
        createBranchBackfill, findStoredBookName, isRetryableError, autoRetryDelayMs, normalizeAutoRetryLimit, MEMORY_GENERATION,
        // Retry waits are recorded and skipped.
        setTimeout: (work, ms) => { waits.push(ms); return setTimeout(work, 0); }, clearTimeout, name1: 'Active only', power_user: { personas: { locked: 'Branch user' } },
        chat: [{ mes: 'DO NOT READ', name: 'Active only' }], extension_settings: { STMemoryBooks: settings },
        worldInfoCache: cache, getStmbChatKey: ref => ref.fileName, isStmbQueueRestoring: () => false,
        hasPendingProgress: () => false, getActiveStmbJobsSnapshot: () => [], hasActiveStmbSidePromptLane: () => false,
        getCurrentApiInfo: () => ({ completionSource: 'test' }), getUIModelSettings: () => ({ model: 'default' }),
        resolveEffectiveConnectionFromProfile: profile => profile.effectiveConnection,
        normalizeCompletionSource: value => value,
        isStmbStopError: () => false, autoCompactOutput: async ({ original }) => original,
        requestWithStmbTimeout: (signal, work) => work(signal), estimateTokens: text => ({ total: text.length }),
        clampInt: value => Number(value), CONTEXT_NONE_KEY: '__none__', getContextSetting: async () => null,
        translate: text => text, tr: (_, text) => text, i18n: (_, text) => text, __st_t_tag: String.raw,
        createWorldInfoEntry: (name, data) => {
            const uid = Object.keys(data.entries).length;
            return data.entries[uid] = { uid, disable: false };
        },
        moment: () => ({ format: () => 'time' }), isReportTitle: history.isSidePromptEntryTitle,
        extractMacroTokens: text => text.match(/{{[^{}]+}}/g) || [], listTemplates: async () => reports,
        state: { calls, reports, fail },
    };
    loadModule('chatcompile.js', deps, 'compileScene, toReadableText');
    loadModule('stmemory.js', deps, 'createMemory, appendAdditionalContextSection', `
        generateMemoryWithAI = async (prompt, profile) => {
            if (state.fail.memory-- > 0) throw new Error('network down');
            state.calls.push({ type: 'memory', prompt, model: profile.effectiveConnection.model, proxy: !!profile.effectiveConnection.reverseProxy });
            return { title: 'New memory', content: 'Summary ' + state.calls.length, keywords: ['guide'] };
        };
    `);
    loadModule('addlore.js', deps, 'addMemoryToLorebook, upsertLorebookEntryByTitle');
    loadModule('sidePrompts.js', deps, 'branchReportRecipes, generateBranchReport, stageBranchReport', `
        runLLM = async (prompt, conn) => {
            if (state.fail.report-- > 0) throw new Error('network down');
            state.calls.push({ type: 'report', prompt, model: conn.model, proxy: !!conn.reverseProxy });
            return 'Report ' + state.calls.length;
        };
    `);
    loadModule('branchBackfillRuntime.js', deps, 'createBackfillRuntime, backfillMemoryRetries, backfillChatsAtOnce');
    const engine = deps.createBackfillRuntime({ io, catchup: createBranchCatchup(io), task, settings, getPrompt: p => p.prompt });
    const scan = (mode = 'both') => engine.scan({ mode, interval: 2 });
    const run = (plan, files = ['A', 'B'], progress) => engine.run(plan, new Set(files), progress);
    return { waits, fail, deps, settings, meta, copies, reports, books, cache, saves, calls, scan, run, io, taskController,
        acceptChatSaves: () => (chatSaves = []) };
}

test('real staged memories and versioned reports use the right transcript and survive a JSON save and rescan', async () => {
    const h = harness();
    const plan = await h.scan();
    assert.deepEqual(plan.branches.map(b => b.blocked), [undefined, undefined]);
    assert.equal(h.calls.length, 0);
    assert.equal(h.saves.length, 0);
    const result = await h.run(plan);
    assert.deepEqual(result.failed, []);
    assert.equal(result.completed, 8);
    assert.equal(result.generated, 6);
    assert.equal(result.shared, 2);
    assert.equal(h.calls.length, 6);
    assert.equal(h.saves.length, 8);
    assert.ok(h.calls.every(c => !c.prompt.includes('Active only') && !c.prompt.includes('DO NOT READ')));
    assert.equal(h.calls.filter(c => c.prompt.includes('unique ending')).length, 2);
    assert.ok(h.calls.some(c => c.type === 'memory' && c.prompt.includes('Summary 1')));
    assert.ok(h.calls.some(c => c.type === 'report' && c.prompt.includes('Report 2')));
    for (const branch of plan.branches) {
        const entries = Object.values(h.books[branch.name].entries);
        const memories = entries.filter(e => e.stmemorybooks);
        assert.deepEqual(memories.map(e => e.STMB_chatId), [branch.file, branch.file]);
        assert.deepEqual(memories.map(e => e.comment), ['001 Speaker / New memory', '002 Speaker / New memory']);
        const reports = entries.filter(e => e.STMB_sidePromptHistory);
        assert.deepEqual(reports.map(e => e.disable), [true, false]);
        assert.deepEqual(reports.map(e => e.STMB_sidePromptHistory.sequence), [1, 2]);
        assert.deepEqual(reports[1].key, ['Guide', 'Speaker']);
        assert.ok(reports.every(e => isCurrentReport(e) && e.STMB_sidePromptRegeneration.chatId === branch.file));
        assert.equal(reports[1].STMB_sidePromptRegeneration.priorContent, reports[0].content);
    }
    assert.equal(h.meta.A.STMemoryBooks.highestMemoryProcessed, 3);
    assert.equal(h.meta.B.world_info, undefined);
    const retry = await h.scan();
    assert.deepEqual(retry.branches.map(b => b.protectedReports), [0, 0]);
    assert.equal((await h.run(retry)).total, 0);
});

test('the selected profile and locked persona follow each chat, even before the fork', async () => {
    const h = harness();
    h.meta.B.persona = 'locked';
    h.meta.B.STMemoryBooks.memoryProfileKey = 'two';
    const result = await h.run(await h.scan());
    assert.equal(result.shared, 0);
    assert.equal(result.completed, 8);
    assert.equal(h.calls.filter(c => c.model === 'other').length, 4);
    assert.ok(h.calls.some(c => c.prompt.includes('Custom Guide.')));
    assert.ok(h.calls.some(c => c.prompt.includes('Update Branch user and Guide.')));
    assert.ok(h.calls.some(c => c.prompt.includes('Write for Speaker and Guide.')));
});

test('a persona lock with the same user name still shares the range with an unlocked branch', async () => {
    const h = harness();
    h.deps.power_user.personas.same = 'Speaker';
    h.meta.B.persona = 'same';
    const result = await h.run(await h.scan());
    assert.deepEqual(result.failed, []);
    assert.equal(result.completed, 8);
    // The same sharing as two unlocked branches.
    assert.equal(result.generated, 6);
    assert.equal(result.shared, 2);
});

test('dynamic profiles preserve their own reverse proxy choice for memories and side prompts', async () => {
    const h = harness();
    h.settings.profiles[0].connection.reverseProxy = true;
    h.settings.profiles[1].useDynamicSTSettings = true;
    h.meta.B.STMemoryBooks.memoryProfileKey = 'two';
    const plan = await h.scan();
    assert.equal(h.calls.length, 0);
    for (const [branch, proxy] of [[plan.root, true], [plan.branches[1], false]]) {
        assert.equal(branch.memories[0].recipe.identity.connection.reverseProxy, proxy);
        assert.equal(branch.reports[0].recipe.identity.connection.reverseProxy, proxy);
    }
    assert.equal((await h.run(plan)).completed, 8);
    assert.ok(h.calls.every(c => c.model === 'default'));
    for (const type of ['memory', 'report']) {
        // Both branches run at once, so only the mix is fixed, not the order.
        assert.deepEqual(h.calls.filter(c => c.type === type).map(c => c.proxy).sort(), [false, false, true, true]);
    }
});

test('new backfill entries match the host filter format and earlier unfiltered reports survive its migration', async () => {
    const h = harness();
    const plan = await h.scan();
    await h.run(plan, ['A']);
    const entries = Object.values(h.books[plan.root.name].entries);
    assert.ok(entries.every(e => Array.isArray(e.characterFilter) && !e.characterFilter.length));
    // Before the host's array-based character filter, unfiltered reports
    // omitted the field. On load SillyTavern adds it without updating STMB.
    const last = entries.find(e => e.STMB_sidePromptHistory && !e.disable);
    delete last.characterFilter;
    last.STMB_sidePromptRegeneration.writtenFingerprint = fingerprintRollbackEntry(last, { excludeSidePromptSnapshot: true });
    last.characterFilter = [];
    h.cache.clear();
    h.copies.A.push(...structuredClone(h.copies.A.slice(0, 2)));
    const resume = await h.scan();
    assert.equal(resume.root.protectedReports, 0);
    assert.equal(resume.root.reports.length, 1);
    assert.equal((await h.run(resume, ['A'])).completed, 2);
    assert.ok(h.calls.at(-1).prompt.includes(last.content));
    const versions = Object.values(h.books[plan.root.name].entries).filter(e => e.STMB_sidePromptHistory);
    assert.ok(versions.every(isCurrentReport));
    last.characterFilter = [{ name: 'Other', state: 'excluded' }];
    assert.equal(isCurrentReport(last), false);
    last.characterFilter = [];
    last.content = 'edited';
    assert.equal(isCurrentReport(last), false);
});

test('do not substitute the active chat for a missing profile, unresolved macro or context', async () => {
    const h = harness();
    h.meta.A.STMemoryBooks.memoryProfileKey = 'gone';
    h.meta.B.STMemoryBooks.contextSettingKey = 'missing';
    assert.deepEqual((await h.scan()).branches.map(b => b.blocked), ['profile', 'profile']);
    delete h.meta.A.STMemoryBooks.memoryProfileKey;
    h.settings.profiles[0].prompt = 'use {{lastMessage}}';
    assert.equal((await h.scan()).root.blocked, 'profile');
    h.reports[0].responseFormat = '{{getvar::private}}';
    const plan = await h.scan('sideprompts');
    assert.equal(plan.root.protectedReports, 1);
    assert.equal((await h.run(plan)).total, 0);
    assert.equal(h.calls.length, 0);
    assert.equal(h.saves.length, 0);
});

test('respect paused, externally targeted or modified reports, and skip generation above the token warning', async () => {
    const h = harness();
    h.meta.B.STMemoryBooks.sidePromptLorebookOverrides = { quest: 'Other book' };
    h.deps.hasActiveStmbSidePromptLane = key => key === 'A';
    assert.deepEqual((await h.scan()).branches.map(b => b.protectedReports), [1, 1]);
    h.deps.hasActiveStmbSidePromptLane = () => false;
    h.settings.moduleSettings.tokenWarningThreshold = 1;
    const restricted = await h.run(await h.scan());
    assert.deepEqual(restricted.failed.map(b => b.reason), ['threshold', 'threshold']);
    // A coded failure adds no detail beyond its notice.
    assert.deepEqual(restricted.errors.map(e => e.detail), ['', '']);
    assert.equal(h.calls.length, 0);
    h.settings.moduleSettings.tokenWarningThreshold = 30000;
    assert.equal((await h.run(await h.scan('sideprompts'))).completed, 2);
    const book = h.books[await branchBookName(h.io.ref(), 'A')];
    book.entries[1].content = 'hand edit';
    h.cache.clear();
    assert.equal((await h.scan()).root.protectedReports, 1);
    assert.equal(h.saves.length, 2);
});

test('use each chat’s own set and resolve its item labels, fields and stored values outside the open chat', async () => {
    const h = harness();
    const tpl = h.reports[0];
    tpl.prompt = 'Act for {{subject}}';
    tpl.settings.lorebook.entryKeywords = '{{subject}}';
    h.meta.B.persona = 'locked';
    h.meta.B.STMemoryBooks.sidePromptAfterMemorySetKey = 'local';
    h.deps.FILE_NAMES = { SIDE_PROMPTS_FILE: 'templates' };
    h.deps.state.sets = { local: { key: 'local', name: 'Set', items: [
        { promptKey: 'quest', label: 'First {{user}}', runtimeMacros: { '{{subject}}': '{{user}}' } },
        { promptKey: 'quest', label: 'Second {{user}}', runtimeMacros: { '{{subject}}': '{{user}}' } },
        { promptKey: 'quest', label: 'Third', runtimeMacros: { '{{subject}}': '{{lastMessage}}' } },
    ] } };
    loadModule('sidePromptsManager.js', h.deps, 'resolveSetItemsForRun, listTemplates',
        'cachedDoc = { prompts: { quest: state.reports[0] }, sets: state.sets };');
    const plan = await h.scan('sideprompts');
    assert.equal(plan.root.protectedReports, 1);
    const b = plan.branches[1];
    assert.equal(b.protectedReports, 1);
    const result = await h.run(plan);
    assert.deepEqual(result.failed, []);
    assert.equal(result.completed, 4);
    assert.ok(h.calls.every(c => c.prompt.includes('Act for Branch user')));
    const heads = Object.values(h.books[b.name].entries).filter(e => !e.disable);
    assert.deepEqual(heads.map(e => e.STMB_sidePromptHistory.titleBase), ['First Branch user', 'Second Branch user']);
    assert.deepEqual(heads.map(e => e.key), [['Branch user'], ['Branch user']]);
    assert.ok(heads.every(e => e.STMB_sidePromptRegeneration.runtimeMacros['{{subject}}'] === 'Branch user'));
});

test('missing or invalid prompt files are never created or repaired from a preview', async () => {
    const requests = [];
    let status = 404;
    const deps = {
        FILE_NAMES: { PROMPTS_FILE: 'summaries', SIDE_PROMPTS_FILE: 'templates' },
        DISPLAY_NAME_DEFAULTS: {}, getRequestHeaders: () => ({}),
        getBuiltInPresetPrompts: () => ({ summary: 'Built-in' }), getDefaultPrompt: () => 'default',
        fetch: async (url, options) => {
            requests.push(options.method);
            return { ok: status === 200, status, text: async () => 'invalid' };
        },
    };
    loadModule('summaryPromptManager.js', deps, 'getPrompt');
    loadModule('sidePromptsManager.js', deps, 'loadSidePrompts');
    const options = { readOnly: true };
    assert.equal(await deps.getPrompt('summary', null, options), 'Built-in');
    assert.equal(await deps.getPrompt('deleted', null, options), '');
    for (status of [200, 503]) {
        await assert.rejects(deps.getPrompt('summary', null, options));
        await assert.rejects(deps.loadSidePrompts(options));
    }
    assert.deepEqual(requests, Array(6).fill('GET'));
});

test('a lane paused after preview cannot start, and progress never carries the profile or prompt', async () => {
    const h = harness();
    const plan = await h.scan();
    h.deps.hasActiveStmbSidePromptLane = key => key === 'A';
    const progress = [];
    const result = await h.run(plan, ['A'], event => progress.push(event));
    assert.deepEqual(result.failed, [{ file: 'A', reason: 'busy' }]);
    // Only the side prompt's display title is added, never its recipe, profile or prompt.
    assert.deepEqual(progress[0].op, { file: 'A', kind: 'memory', start: 0, end: 1, title: '' });
    assert.equal(h.saves.length, 0);
    assert.equal(h.calls.length, 0);
});

test('a missing side prompt context does not suppress valid memories', async () => {
    const h = harness();
    h.reports[0].settings.additionalContext = { enabled: true, mode: 'fixed', contextSettingKey: 'gone' };
    const plan = await h.scan();
    assert.equal(plan.root.protectedReports, 1);
    assert.equal((await h.run(plan)).completed, 4);
    assert.ok(h.calls.every(call => call.type === 'memory'));
});

test('do not expand the open chat’s variables in a selected regex or silently switch a missing override to profile zero', async () => {
    const h = harness();
    const opts = h.settings.moduleSettings;
    opts.useRegex = true;
    opts.selectedRegexOutgoing = ['idx:0'];
    h.deps.getRegexScripts = () => [{ replaceString: '{{getvar::story}}' }];
    assert.equal((await h.scan()).root.blocked, 'profile');
    h.deps.getRegexScripts = () => [{ replaceString: '{{match}}' }];
    h.reports[0].settings.overrideProfileEnabled = true;
    h.reports[0].settings.overrideProfileIndex = null;
    assert.equal((await h.scan()).root.protectedReports, 1);
    h.reports[0].settings.overrideProfileIndex = 1;
    const plan = await h.scan();
    assert.equal(plan.root.protectedReports, 0);
    assert.equal(plan.root.profile, 'Primary / Other');
    assert.equal(h.calls.length, 0);
    opts.useRegex = false;
    assert.equal((await h.run(await h.scan(), ['A'])).completed, 4);
    assert.deepEqual(h.calls.filter(c => c.type === 'report').map(c => c.model), ['other', 'other']);
});


function storageListing(h, listing, settings) {
    const originalPost = h.io.post;
    const reads = [];
    h.io.post = async (path, body, signal) => {
        if (path === '/api/worldinfo/list' || path === '/api/settings/get') {
            reads.push(path);
            assert.equal(signal, h.taskController.signal);
            return path === '/api/worldinfo/list' ? listing() : settings();
        }
        return originalPost(path, body, signal);
    };
    return reads;
}

const httpError = status => Object.assign(new Error(`HTTP ${status}`), { httpStatus: status });

test('the settings name list alone permits creating absent branch books', async () => {
    const h = harness();
    const reads = storageListing(h, () => assert.fail('Unexpected full list'), () => ({ world_names: Object.keys(h.books) }));
    const plan = await h.scan('memories');
    assert.deepEqual(plan.branches.map(b => b.blocked), [undefined, undefined]);
    assert.deepEqual((await h.run(plan)).failed, []);
    assert.equal(Object.keys(h.books).length, 2);
    assert.ok(reads.length >= 2);
    assert.ok(reads.every(path => path === '/api/settings/get'));
});

for (const status of [404, 500]) {
    test(`settings HTTP ${status} falls back to the full lorebook list`, async () => {
        const h = harness();
        const reads = storageListing(h, () => Object.keys(h.books).map(file_id => ({ file_id })), () => { throw httpError(status); });
        // One chat at a time, so each lookup's two reads stay next to each other.
        h.settings.moduleSettings.backfillChatsAtOnce = 1;
        const plan = await h.scan('memories');
        assert.deepEqual((await h.run(plan)).failed, []);
        assert.ok(reads.every((path, i) => path === (i % 2 === 0 ? '/api/settings/get' : '/api/worldinfo/list')));
    });
}

for (const differentCase of [false, true]) {
    test(`the settings name list detects an occupied destination ${differentCase ? 'in a different case' : 'by exact name'}`, async () => {
        const h = harness();
        const generated = await branchBookName(h.io.ref(), 'A');
        storageListing(h, () => assert.fail('Unexpected full list'), () => ({
            world_names: [differentCase ? generated.toUpperCase() : generated],
        }));
        const plan = await h.scan('memories');
        const result = await h.run(plan, ['A']);
        assert.deepEqual(result.failed, [{ file: 'A', reason: 'changed' }]);
        assert.deepEqual(h.saves, []);
        assert.deepEqual(h.calls, []);
    });
}

test('the settings name list confirms a genuinely existing empty bound book by normalized name', async () => {
    const h = harness();
    h.meta.A.world_info = 'My Book';
    h.books['My Book'] = { entries: {} };
    storageListing(h, () => assert.fail('Unexpected full list'), () => ({ world_names: ['MY BOOK'] }));
    const plan = await h.scan('memories');
    assert.equal(plan.root.name, 'My Book');
    assert.equal(plan.root.blocked, undefined);
});

const badSettings = [() => ({}), () => ({ world_names: [null] }), () => { throw httpError(500); }];
for (const scenario of [
    { name: 'malformed full list', list: () => ({}) },
    { name: 'invalid filename in the full list', list: () => [{ file_id: null }] },
    { name: 'HTTP 500 from the full list', list: () => { throw httpError(500); } },
]) {
    for (const [index, settings] of badSettings.entries()) {
        test(`storage lookup fails closed after unusable settings (${index}) and a ${scenario.name}`, async () => {
            const h = harness();
            const reads = storageListing(h, scenario.list, settings);
            const plan = await h.scan('memories');
            const result = await h.run(plan);
            assert.deepEqual(result.failed.map(item => item.reason), ['unavailable', 'unavailable']);
            assert.ok(reads.includes('/api/worldinfo/list'));
            assert.deepEqual(h.saves, []);
            assert.deepEqual(h.calls, []);
        });
    }
}

test('storage lookup fails closed after a request timeout', async () => {
    const h = harness();
    const reads = storageListing(h, () => assert.fail('Unexpected full list'), () => { throw new Error('Request timed out'); });
    const result = await h.run(await h.scan('memories'));
    assert.deepEqual(result.failed.map(item => item.reason), ['unavailable', 'unavailable']);
    assert.ok(reads.every(path => path === '/api/settings/get'));
    assert.deepEqual(h.saves, []);
});

test('backfill abort during the storage lookup produces no writes', async () => {
    const h = harness();
    const reads = storageListing(h, () => assert.fail('Unexpected full list'), () => {
        h.taskController.abort();
        return { world_names: [] };
    });
    assert.equal((await h.run(await h.scan('memories'))).stopped, true);
    assert.deepEqual(reads, ['/api/settings/get']);
    assert.deepEqual(h.saves, []);
    assert.deepEqual(h.calls, []);
});

test('a closed branch is bound at the end of the run only while its file is unchanged', async () => {
    const h = harness();
    const saved = h.acceptChatSaves();
    const before = JSON.stringify(h.copies.B);
    const result = await h.run(await h.scan());
    assert.deepEqual(result.failed, []);
    assert.deepEqual(result.unbound, []);
    assert.deepEqual(saved, ['B']);
    assert.equal(JSON.stringify(h.copies.B), before);
    const name = h.meta.B.world_info;
    assert.ok(name && h.books[name]);
    assert.equal(name, h.meta.B.STMemoryBooks.branchCatchupAttachedBooks.chat);
    assert.ok(h.meta.B.STMemoryBooks.highestMemoryProcessed >= 0);
    assert.ok(!name.startsWith('STMB Branch'));

    // A chat edited after the scan is left for its next open.
    const g = harness();
    const none = g.acceptChatSaves();
    const plan = await g.scan();
    const originalPost = g.io.post;
    let edited = false;
    g.io.post = async (path, body, signal) => {
        if (path === '/api/chats/get' && body.file_name === 'B' && g.saves.length && !edited) {
            edited = true;
            g.meta.B = { ...g.meta.B, note: 'edited elsewhere' };
            g.copies.B = [...g.copies.B, { mes: 'new', name: 'Guide', send_date: 'later', swipe_id: 0 }];
        }
        return originalPost(path, body, signal);
    };
    const later = await g.run(plan);
    assert.ok(later.failed.length || later.unbound.includes('B'));
    assert.deepEqual(none, []);
});

test('with closed-chat binding off, a closed branch is never written and binds when opened', async () => {
    const h = harness();
    h.settings.moduleSettings.backfillBindClosedChats = false;
    const saved = h.acceptChatSaves();
    const before = JSON.stringify({ meta: h.meta.B, copy: h.copies.B });
    const result = await h.run(await h.scan());
    assert.deepEqual(result.failed, []);
    assert.deepEqual(result.unbound, ['B']);
    assert.deepEqual(saved, []);
    assert.equal(JSON.stringify({ meta: h.meta.B, copy: h.copies.B }), before);
});

test('backfill memories retry with the backfill setting and side prompts with their own auto-retry', async () => {
    const h = harness();
    assert.equal(h.deps.backfillMemoryRetries({}), 2);
    assert.equal(h.deps.backfillChatsAtOnce({}), 3);
    assert.equal(h.deps.backfillChatsAtOnce({ backfillChatsAtOnce: 40 }), 40);
    assert.equal(h.deps.backfillChatsAtOnce({ backfillChatsAtOnce: 0 }), 3);
    h.fail.memory = 2;
    h.fail.report = 1;
    for (const tpl of h.reports) tpl.settings = { ...tpl.settings, autoRetryLimit: 1 };
    const result = await h.run(await h.scan(), ['A']);
    assert.deepEqual(result.failed, []);
    assert.equal(result.completed, 4);
    assert.deepEqual(h.waits.filter(ms => ms >= 2000).sort(), [2000, 2000, 5000]);

    const g = harness();
    g.settings.moduleSettings.backfillMemoryRetries = 0;
    g.fail.memory = 1;
    const failed = await g.run(await g.scan('memories'), ['A']);
    assert.deepEqual(failed.failed, [{ file: 'A', reason: 'unavailable' }]);
    assert.deepEqual(g.waits.filter(ms => ms >= 2000), []);
});

test('backfill runs side prompts one at a time per chat by default, apart from the regular side prompt limit', () => {
    const h = harness();
    // The engine gets the backfill setting, not sidePromptsMaxConcurrent. The real clamp, not the harness stub.
    let engineIo;
    const deps = { ...h.deps, clampInt: (n, min, max) => Math.min(Math.max(n, min), max),
        createBranchBackfill: io => { engineIo = io; return {}; } };
    loadModule('branchBackfillRuntime.js', deps, 'createBackfillRuntime, backfillSidePromptsAtOnce');
    assert.equal(deps.backfillSidePromptsAtOnce({}), 1);
    assert.equal(deps.backfillSidePromptsAtOnce({ backfillSidePromptsAtOnce: 4 }), 4);
    assert.equal(deps.backfillSidePromptsAtOnce({ backfillSidePromptsAtOnce: 40 }), 10);
    assert.equal(deps.backfillSidePromptsAtOnce({ backfillSidePromptsAtOnce: 0 }), 1);
    assert.equal(deps.backfillSidePromptsAtOnce({ backfillSidePromptsAtOnce: 'x' }), 1);
    const settings = { ...h.settings, moduleSettings: { ...h.settings.moduleSettings, sidePromptsMaxConcurrent: 5, backfillChatsAtOnce: 3 } };
    deps.createBackfillRuntime({ io: h.io, catchup: createBranchCatchup(h.io), task: { signal: new AbortController().signal }, settings });
    assert.deepEqual({ ...engineIo.limits() }, { chats: 3, sidePrompts: 1 });
    settings.moduleSettings.backfillSidePromptsAtOnce = 2;
    assert.deepEqual({ ...engineIo.limits() }, { chats: 3, sidePrompts: 2 });
});

test('an emptied or invalid backfill setting field keeps the stored value', () => {
    const deps = {};
    loadModule('branchBackfillRuntime.js', deps, 'backfillSettingNumber');
    for (const value of ['', '   ', null, undefined, 'x']) assert.equal(deps.backfillSettingNumber(value, 4), 4);
    assert.equal(deps.backfillSettingNumber('0', 4), 0);
    assert.equal(deps.backfillSettingNumber('2.7', 4), 2);
    assert.equal(deps.backfillSettingNumber(3, 4), 3);
});
