// Copyright (C) 2024–2026 Aiko Hanasaki
// SPDX-License-Identifier: AGPL-3.0-only
import test from 'node:test';
import assert from 'node:assert/strict';
import { createBranchBackfill, missingMemoryRanges } from './branchBackfill.js';
import { branchBookName, createBranchCatchup } from './branchCatchup.js';
import { buildSidePromptHistoryRequest } from './sidePromptHistory.js';
import { buildSidePromptRegenerationSnapshot } from './memoryRegeneration.js';

function fork(base, shared, length, label) {
    return [...structuredClone(base.slice(0, shared)), ...Array.from({ length: length - shared },
        (_, i) => ({ mes: label + (i + shared), name: 'Speaker', send_date: i + shared, swipe_id: 0 }))];
}
const memory = (file, start, end, uid = 0, content = 'existing') => ({
    uid, comment: 'Memory ' + start, stmemorybooks: true, STMB_chatId: file, STMB_start: start, STMB_end: end, content,
});
const report = (file, key, end, uid = 1, content = 'prior') => {
    const entry = { uid, comment: key, content, ['STMB_sp_' + key + '_lastMsgId']: end };
    entry.STMB_sidePromptRegeneration = buildSidePromptRegenerationSnapshot({
        templateKey: key, writtenEntry: entry, compiledScene: { metadata: { sceneStart: 0, sceneEnd: end, chatId: file } },
    });
    return entry;
};

function fixture({ manual = false, hooks = {}, root = 'A' } = {}) {
    const A = fork([], 0, 10, 'A');
    const B = fork(A, 5, 11, 'B');
    const chats = { A, B, C: fork(B, 9, 10, 'C'), D: fork(A, 1, 9, 'D') };
    const meta = Object.fromEntries(Object.keys(chats).map(file => [file, { STMemoryBooks: {} }]));
    const books = {};
    const saved = [];
    const calls = [];
    const compiled = [];
    const lanes = new Map();
    const state = { active: root, manual, hooks, chats, meta, books, saved, calls, compiled, waits: [] };
    const ref = () => ({ type: 'character', avatarUrl: 'avatar.png', fileName: state.active });
    function bind(file, name) {
        if (manual) meta[file].STMemoryBooks.manualLorebook = name;
        else meta[file].world_info = name;
    }
    const bound = file => manual ? meta[file].STMemoryBooks.manualLorebook : meta[file].world_info;
    const fake = {
        ref, locked: () => !!state.locked, manual: () => state.manual,
        meta: () => meta[state.active], messages: () => chats[state.active],
        names: () => Object.keys(books), cached: name => state.cache?.[name],
        load: async name => structuredClone(books[name]),
        post: async (url, body) => {
            assert.equal(url, '/api/worldinfo/get');
            const data = structuredClone(books[body.name] || { entries: {} });
            // Optionally arrive late, after the book's next save if one comes within 20 ms.
            if (state.raceBook === body.name) {
                await new Promise(resolve => {
                    state.onRaceSave = resolve;
                    setTimeout(resolve, 20);
                });
            }
            return data;
        },
        // One write lane per book, like the host's.
        lane: (name, work) => {
            const next = (lanes.get(name) || Promise.resolve()).then(async () => {
                await hooks.beforeSave?.(state);
                return work();
            });
            lanes.set(name, next.catch(() => {}));
            return next;
        },
        save: async (name, data) => {
            await hooks.save?.(state, name, data);
            books[name] = structuredClone(data);
            // The host's save publishes the new book to the editor cache.
            if (state.raceBook === name) {
                (state.cache ||= {})[name] = structuredClone(data);
                state.onRaceSave?.();
            }
            saved.push(name);
        },
        refresh() {}, saveMeta() {}, warn: assert.fail,
    };
    const distribution = createBranchCatchup(fake);
    const io = {
        ...fake, attach: distribution.attach,
        list: async () => Object.keys(chats).map(file => ({ file_name: file + '.jsonl', chat_metadata: structuredClone(meta[file]) })),
        read: async (_, file) => chats[file] && structuredClone({ meta: meta[file], messages: chats[file] }),
        busy: ref => state.busy === ref.fileName,
        check: () => { if (state.stop) throw Error('cancelled'); },
        limits: () => state.limits,
        retryLimit: op => state.retries?.[op.kind] ?? 0,
        retryable: error => !error.fatal,
        retryDelay: (op, attempt) => (op.kind === 'memory' ? 2000 : 5000 * attempt),
        wait: async ms => { state.waits.push(ms); await hooks.wait?.(state, ms); },
        configure: async (chat, mode) => {
            const settings = chat.meta.STMemoryBooks || {};
            const profile = settings.memoryProfileKey || 'standard';
            const memory = mode === 'sideprompts' ? null :
                { identity: [profile, settings.contextSettingKey], previous: state.previous || 0, includeHidden: !!state.unhide };
            const reports = mode === 'memories' ? [] : (state.trackers || []).map(([key, interval]) => ({
                key, interval, identity: [key, profile], previous: state.previous || 0, includeHidden: !interval,
                history: buildSidePromptHistoryRequest({ key, name: key }, {}, { chatRef: chat.ref, chatId: chat.file }, key, [key]),
            }));
            return { memory, reports, profile };
        },
        generate: async (chat, op, context) => {
            const { kind, start, end } = op;
            calls.push({ file: chat.file, kind, start, end, ...context });
            await hooks.generate?.(state, chat, op);
            const scene = chat.messages.slice(start, end + 1).filter(m => op.recipe.includeHidden || !m.is_system);
            return [context.prior, ...scene.map(m => m.mes)].filter(Boolean).join(' ');
        },
        stage: async (chat, op, context, output) => {
            const data = structuredClone(chat.data);
            const { kind, start, end, recipe } = op;
            let uid = 0;
            while (Object.hasOwn(data.entries, uid)) uid++;
            const old = Object.values(data.entries).find(e => e.comment === recipe.key);
            const entry = kind === 'memory' ? memory(chat.file, start, end, uid, output)
                : report(chat.file, recipe.key, end, old?.uid ?? uid, output);
            data.entries[entry.uid] = entry;
            compiled.push({ file: chat.file, start, end, output, ...context });
            return { data, entry };
        },
    };
    const api = createBranchBackfill(io);
    const scan = (mode = 'memories', interval = 4) => api.scan({ mode, interval });
    const run = (plan, files = plan.branches.map(b => b.file), progress) => api.run(plan, new Set(files), progress);
    const open = async file => { state.active = file; await distribution.attach(manual); return books[bound(file)]; };
    return Object.assign(state, { io, scan, run, open, bind, ref, bound });
}

test('plan memory gaps without truncating the tail or duplicating overlapping saved ranges', () => {
    assert.deepEqual(missingMemoryRanges(17, 4, [{ start: 6, end: 9 }, { start: 8, end: 11 }]), [
        { start: 0, end: 3 }, { start: 4, end: 5 }, { start: 12, end: 15 }, { start: 16, end: 16 },
    ]);
    assert.deepEqual(missingMemoryRanges(10, 4, [{ start: 0, end: 7 }], 6), [{ start: 8, end: 9 }]);
    assert.throws(() => missingMemoryRanges(5, 0, []));
});

for (const manual of [false, true]) {
    test('nested branches generate every unique continuation once and rerun without new calls, manual=' + manual, async () => {
        const f = fixture({ manual });
        const before = structuredClone(f.chats);
        const plan = await f.scan();
        assert.deepEqual(plan.branches.map(b => b.file), ['A', 'B', 'C']);
        assert.deepEqual(f.calls, []);
        assert.deepEqual(f.books, {});
        const result = await f.run(plan);
        assert.deepEqual(result.failed, []);
        assert.equal(result.completed, 9);
        assert.equal(result.generated, 6);
        assert.equal(result.shared, 3);
        assert.equal(f.active, 'A');
        assert.deepEqual(f.chats, before);
        assert.equal(f.bound('B'), undefined);
        assert.equal(f.meta.A.STMemoryBooks.highestMemoryProcessed, 9);
        const rerun = await f.run(await f.scan());
        assert.equal(rerun.total, 0);
        assert.equal(f.calls.length, 6);
        for (const file of ['A', 'B', 'C']) {
            const book = await f.open(file);
            const entries = Object.values(book.entries);
            assert.ok(entries.every(e => e.STMB_chatId === file));
            assert.equal(entries.map(e => e.content).join(' '), f.chats[file].map(m => m.mes).join(' '));
            assert.equal(f.meta[file].STMemoryBooks.highestMemoryProcessed, f.chats[file].length - 1);
        }
        assert.equal(await f.open('D'), undefined);
    });
}

test('each save says whether its result was reused from another branch', async () => {
    const f = fixture();
    const saves = [];
    const result = await f.run(await f.scan(), undefined, event => {
        if (event.type === 'done') saves.push(event.reused);
    });
    assert.equal(saves.length, result.completed);
    assert.equal(saves.filter(Boolean).length, result.shared);
    assert.equal(saves.filter(reused => reused === false).length, result.generated);
});

test('explicit links reach greeting-only descendants, unrelated greetings and changed swipe identities stay separate', async () => {
    const f = fixture();
    f.chats.B[4].extra = { branches: ['D'] };
    f.chats.C[0].swipe_id = 1;
    const plan = await f.scan();
    assert.deepEqual(plan.branches.map(b => b.file), ['A', 'B', 'D']);
    const result = await f.run(plan, ['D']);
    assert.equal(result.generated, 3);
    assert.ok(f.calls.every(call => call.file === 'D'));
    assert.equal(f.bound('A'), undefined);
});

test('past context is sequential and never includes a later saved memory, even when filling an early hole', async () => {
    const f = fixture();
    f.previous = 2;
    f.books.local = { entries: { 2: memory('A', 8, 9, 2, 'private ending'), 0: memory('A', 0, 1, 0, 'edited') } };
    f.bind('A', 'local');
    const plan = await f.scan();
    assert.deepEqual(plan.root.memories.map(op => [op.start, op.end]), [[2, 5], [6, 7]]);
    await f.run(plan, ['A']);
    assert.deepEqual(f.calls.map(call => call.previous.map(m => m.content)), [['edited'], ['edited', 'A2 A3 A4 A5']]);
    assert.equal(f.books.local.entries[2].content, 'private ending');
    assert.equal(f.books.local.entries[0].content, 'edited');
});

test('all branches sharing a book split independently and preserve the untouched original', async () => {
    const f = fixture();
    f.bind('A', 'shared');
    f.bind('B', 'shared');
    f.bind('C', 'shared');
    const original = { entries: { 0: memory('A', 0, 3), 1: memory('A', 4, 7, 1, 'A only'), 2: memory('A', 8, 9, 2) } };
    f.books.shared = structuredClone(original);
    const result = await f.run(await f.scan());
    assert.deepEqual(result.failed, []);
    assert.deepEqual(f.books.shared, original);
    assert.equal(f.saved.includes('shared'), false);
    assert.equal((await f.open('A')).entries[1].content, 'A only');
    for (const file of ['B', 'C']) {
        const book = await f.open(file);
        assert.equal(book.entries[0].content, 'existing');
        assert.equal(book.entries[0].STMB_chatId, file);
        assert.equal(book.entries[1].content, 'A4 B5 B6 B7');
    }
});

test('manual boundaries, hidden-only chunks, profiles and edited input context constrain sharing', async () => {
    const f = fixture();
    f.meta.A.STMemoryBooks = { highestMemoryProcessed: 3, highestMemoryProcessedManuallySet: true };
    f.meta.B.STMemoryBooks.memoryProfileKey = 'alternative';
    f.meta.C.STMemoryBooks.contextSettingKey = 'other';
    f.chats.A.slice(4, 8).forEach(m => m.is_system = true);
    const plan = await f.scan();
    assert.equal(plan.root.hidden, 1);
    const result = await f.run(plan);
    assert.equal(result.shared, 0);
    assert.equal(f.meta.A.STMemoryBooks.highestMemoryProcessed, 3);
    assert.deepEqual(f.calls.filter(c => c.file === 'A').map(c => c.start), [8]);
    f.unhide = true;
    await f.run(await f.scan(), ['A']);
    assert.equal(f.calls.at(-1).start, 4);
    assert.equal(f.chats.A[4].is_system, true);
});

test('own interval and after-memory histories advance in order, with the last partial visible interval left alone', async () => {
    const f = fixture();
    f.trackers = [['interval', 4], ['after', null]];
    const result = await f.run(await f.scan('both'));
    assert.deepEqual(result.failed, []);
    assert.equal(result.completed, 24);
    assert.equal(result.shared, 9);
    for (const file of ['A', 'B', 'C']) {
        const entries = Object.values((await f.open(file)).entries);
        for (const key of ['interval', 'after']) {
            const expected = key === 'interval' ? 8 : f.chats[file].length;
            const entry = entries.find(e => e.comment === key);
            assert.equal(entry.content, f.chats[file].slice(0, expected).map(m => m.mes).join(' '));
            assert.equal(entry.STMB_sidePromptRegeneration.chatId, file);
        }
    }
    assert.equal((await f.run(await f.scan('both'))).total, 0);
});

test('report-only mode reads existing memory ranges and preserves edited reports', async () => {
    const f = fixture();
    f.trackers = [['interval', 3], ['after', null]];
    const edited = report('A', 'interval', 2, 1);
    edited.content = 'edited by hand';
    f.bind('A', 'local');
    f.books.local = { entries: { 0: memory('A', 0, 4), 1: edited, 2: memory('A', 5, 9, 2) } };
    const plan = await f.scan('sideprompts');
    assert.equal(plan.root.protectedReports, 1);
    await f.run(plan, ['A']);
    assert.deepEqual(f.calls.map(c => [c.kind, c.start, c.end]), [['report', 0, 4], ['report', 5, 9]]);
    assert.deepEqual(f.books.local.entries[1], edited);
});

test('a failed save stops only its own branch and the next scan fills only remaining gaps', async () => {
    let fail = true;
    const f = fixture({ hooks: { save: (_, name, data) => {
        if (fail && data.entries[1]?.STMB_chatId === 'B') throw Error('write failed');
    } } });
    const result = await f.run(await f.scan());
    assert.deepEqual(result.failed.map(b => b.file), ['B']);
    assert.equal(result.completed, 7);
    // The real error and the job it hit are kept for the popup and console.
    assert.equal(result.errors.length, 1);
    assert.equal(result.errors[0].file, 'B');
    assert.equal(result.errors[0].detail, 'write failed');
    assert.equal(result.errors[0].job.kind, 'memory');
    assert.equal(result.errors[0].job.file, 'B');
    fail = false;
    f.calls.length = 0;
    const next = await f.run(await f.scan());
    assert.deepEqual(next.failed, []);
    assert.deepEqual(f.calls.map(c => [c.file, c.start]), [['B', 4], ['B', 8]]);
});

test('cancellation during generation leaves earlier saves intact and is resumable', async () => {
    const f = fixture({ hooks: { generate: state => { if (state.calls.length === 2) state.stop = true; } } });
    const result = await f.run(await f.scan());
    assert.equal(result.stopped, true);
    // One branch at a time: only the first branch's first memory was saved.
    assert.equal(f.saved.length, 1);
    assert.equal(result.deferred, true);
    f.stop = false;
    const next = await f.run(await f.scan());
    // A keeps its saved memory; B and C, never bound to it, share one new first range.
    assert.equal(next.completed, 8);
    assert.deepEqual(f.calls.slice(2).filter(c => c.start === 0).map(c => c.file), ['B']);
    assert.equal(f.calls.slice(2).some(c => c.file === 'A' && c.start === 0), false);
});

test('current chat switch or queued cancellation while waiting for a write never saves', async () => {
    for (const action of [state => { state.active = 'D'; }, state => { state.stop = true; },
        state => { state.chats.A[0].mes = 'edit'; }, state => { state.locked = true; }]) {
        const f = fixture({ hooks: { beforeSave: action } });
        const result = await f.run(await f.scan());
        assert.equal(result.stopped, true);
        assert.deepEqual(f.saved, []);
    }
});

test('a newly shared, changed or busy destination is not overwritten', async () => {
    for (const change of [
        s => { s.meta.D.world_info = 'owned'; },
        s => { s.meta.B.world_info = 'changed'; },
        s => { s.chats.B[1].mes = 'changed'; },
        s => { s.chats.B[1].is_system = true; },
        s => { s.books.owned.entries[0].content = 'edited'; },
        s => { s.cache = { owned: { entries: {} } }; },
        s => { s.busy = 'B'; },
    ]) {
        const f = fixture({ hooks: { beforeSave: change } });
        f.bind('B', 'owned');
        f.books.owned = { entries: { 0: memory('B', 0, 3) } };
        const result = await f.run(await f.scan(), ['B']);
        assert.deepEqual(result.failed.map(b => b.file), ['B']);
        assert.deepEqual(f.saved, []);
    }
});

test('skip narrator, busy, foreign or detached books, and reject locked source chats', async () => {
    const f = fixture();
    f.locked = true;
    await assert.rejects(f.scan(), /locked/);
    f.locked = false;
    f.busy = 'A';
    f.meta.B.STMemoryBooks.narratorMode = { enabled: true };
    f.meta.C.STMemoryBooks.branchCatchupAttachedBooks = { chat: await branchBookName(f.ref(), 'C') };
    assert.deepEqual((await f.scan()).branches.map(b => b.blocked), ['busy', 'locked', 'book']);
    f.bind('A', 'foreign');
    f.books.foreign = { entries: { 0: memory('D', 0, 3) } };
    assert.equal((await f.scan()).root.blocked, 'book');
});

test('a child can resume after the original owner has already attached its separate copy', async () => {
    const f = fixture();
    f.bind('A', 'shared');
    f.bind('B', 'shared');
    f.books.shared = { entries: { 0: memory('A', 0, 3) } };
    await f.run(await f.scan(), ['A']);
    assert.notEqual(f.bound('A'), 'shared');
    const plan = await f.scan();
    assert.equal(plan.branches.find(b => b.file === 'B').blocked, undefined);
    const result = await f.run(plan, ['B']);
    assert.equal(result.completed, 2);
    assert.equal((await f.open('B')).entries[0].STMB_chatId, 'B');
    assert.equal(f.books.shared.entries[0].STMB_chatId, 'A');
    assert.equal(f.saved.includes('shared'), false);
});

test('verify otherwise indistinguishable missing and empty books against the server list', async () => {
    for (const exists of [true, false]) {
        const f = fixture();
        f.io.bookExists = async () => !exists;
        if (exists) {
            f.bind('A', 'empty');
            f.books.empty = { entries: {} };
        }
        const plan = await f.scan();
        if (exists) assert.equal(plan.root.blocked, 'changed');
        else assert.equal((await f.run(plan, ['A'])).failed[0].reason, 'changed');
        assert.equal(f.calls.length, 0);
        assert.equal(f.saved.length, 0);
    }
});

test('unlinked stock opening lines without timestamps are not branch evidence', async () => {
    const f = fixture();
    for (const messages of Object.values(f.chats)) delete messages[1].send_date;
    assert.deepEqual((await f.scan()).branches.map(b => b.file), ['A']);
    f.meta.B.main_chat = 'A';
    assert.deepEqual((await f.scan()).branches.map(b => b.file), ['A', 'B']);
});

test('legacy first-open defaults are harmless but a changed saved chat identity is not', async () => {
    const f = fixture();
    const read = f.io.read;
    f.meta.A.integrity = 'first-open';
    f.meta.A.STMemoryBooks.narratorMode = { enabled: false };
    f.io.read = async (ref, file) => file === 'A' ? { meta: {}, messages: structuredClone(f.chats.A) } : read(ref, file);
    assert.equal((await f.scan()).root.blocked, undefined);
    f.io.read = read;
    const plan = await f.scan();
    f.meta.A.integrity = 'different-chat';
    const result = await f.run(plan);
    assert.equal(result.stopped, true);
    assert.equal(result.reason, 'changed');
    assert.equal(f.saved.length, 0);
});

test('overlapping memories advance a report once, while reports without edit evidence are protected', async () => {
    const f = fixture();
    f.trackers = [['interval', 2], ['after', null]];
    f.bind('A', 'saved');
    const legacy = { uid: 3, comment: 'interval', content: 'user text', STMB_tracker_lastMsgId: 1 };
    f.books.saved = { entries: {
        0: memory('A', 0, 4), 1: memory('A', 0, 4, 1), 2: memory('A', 3, 9, 2), 3: legacy,
    } };
    const plan = await f.scan('sideprompts');
    assert.equal(plan.root.protectedReports, 1);
    assert.deepEqual(plan.root.reports.map(op => [op.start, op.end]), [[0, 4], [5, 9]]);
    assert.equal((await f.run(plan, ['A'])).completed, 2);
    assert.deepEqual(f.books.saved.entries[3], legacy);
    assert.equal(f.books.saved.entries[4].content, f.chats.A.map(m => m.mes).join(' '));
});

test('a previously backfilled book that is now shared can give its original owner an independent copy', async () => {
    const f = fixture();
    f.bind('A', 'local');
    f.books.local = { entries: { 0: memory('A', 0, 3) } };
    await f.run(await f.scan(), ['A']);
    assert.equal(f.meta.A.world_info, 'local');
    const original = structuredClone(f.books.local);
    f.bind('B', 'local');
    const result = await f.run(await f.scan(), ['A', 'B']);
    assert.deepEqual(result.failed, []);
    assert.equal(result.deferred, undefined);
    assert.deepEqual(f.books.local, original);
    assert.notEqual(f.bound('A'), 'local');
    const child = await f.open('B');
    assert.notEqual(f.bound('B'), f.bound('A'));
    assert.ok(Object.values(child.entries).every(e => e.STMB_chatId === 'B'));
    assert.equal((await f.run(await f.scan(), ['A', 'B'])).total, 0);
});

test('books shared through a second binding mode or another chat’s side prompt stay intact', async () => {
    for (const settings of [{ manualLorebook: 'shared' }, { sidePromptLorebookOverrides: { quest: 'shared' } }]) {
        const f = fixture();
        f.bind('A', 'shared');
        f.meta.D.STMemoryBooks = settings;
        const original = { entries: { 0: memory('A', 0, 3) } };
        f.books.shared = structuredClone(original);
        await f.run(await f.scan(), ['A']);
        assert.deepEqual(f.books.shared, original);
        assert.notEqual(f.bound('A'), 'shared');
    }
});

test('protect a local edit that arrives during the last server read', async () => {
    const f = fixture();
    f.bind('B', 'owned');
    f.books.owned = { entries: { 0: memory('B', 0, 3) } };
    const plan = await f.scan();
    const post = f.io.post;
    let reads = 0;
    f.io.post = async (...args) => {
        const disk = await post(...args);
        if (++reads === 2) f.cache = { owned: { entries: { 0: memory('B', 0, 3, 0, 'unsaved edit') } } };
        return disk;
    };
    const result = await f.run(plan, ['B']);
    assert.deepEqual(result.failed, [{ file: 'B', reason: 'changed' }]);
    assert.deepEqual(f.saved, []);
    assert.equal(f.cache.owned.entries[0].content, 'unsaved edit');
});

test('a versioned report from another character with the same chat filename prevents writes and inheritance', async () => {
    const f = fixture();
    const entry = report('A', 'quest', 2);
    entry.STMB_sidePromptHistory = {
        version: 1, sequence: 1, templateKey: 'quest', chatId: 'A',
        chatKey: JSON.stringify(['character', 'different.png', 'A']), titleSource: 'name',
    };
    f.books.foreign = { entries: { 1: entry } };
    f.bind('A', 'foreign');
    assert.equal((await f.scan()).root.blocked, 'book');
    f.bind('B', 'foreign');
    const plan = await f.scan();
    assert.deepEqual(plan.branches.slice(0, 2).map(branch => branch.blocked), ['book', 'book']);
    assert.equal((await f.run(plan, ['A', 'B'])).total, 0);
    assert.deepEqual(f.saved, []);
});

test('a generated book that becomes shared can split again without changing an unchecked branch', async () => {
    const f = fixture();
    await f.run(await f.scan(), ['A']);
    for (const child of ['B', 'C']) {
        const originalName = f.bound('A');
        const original = structuredClone(f.books[originalName]);
        f.bind(child, originalName);
        f.meta[child].STMemoryBooks = structuredClone(f.meta.A.STMemoryBooks);
        f.chats.A.push({ mes: 'another message ' + child, name: 'Speaker', send_date: f.chats.A.length, swipe_id: 0 });
        const plan = await f.scan();
        assert.equal(plan.root.blocked, undefined);
        assert.equal(plan.root.memories.length, 1);
        const result = await f.run(plan, ['A']);
        assert.equal(result.completed, 1);
        assert.deepEqual(result.failed, []);
        assert.notEqual(f.bound('A'), originalName);
        assert.equal(f.bound(child), originalName);
        assert.deepEqual(f.books[originalName], original);
        assert.equal((await f.scan()).root.memories.length, 0);
        const complete = await f.run(await f.scan(), [child]);
        assert.deepEqual(complete.failed, []);
        assert.ok(complete.completed > 0);
        await f.open(child);
        assert.notEqual(f.bound(child), originalName);
        assert.deepEqual(f.books[originalName], original);
        await f.open('A');
    }
});

test('a closed owner finds only its verified replacement and never writes over an occupied name', async () => {
    for (const manual of [false, true]) {
        const f = fixture({ manual });
        await f.run(await f.scan(), ['A']);
        const originalName = f.bound('A');
        const original = structuredClone(f.books[originalName]);
        f.bind('B', originalName);
        await f.open('C');
        const plan = await f.scan();
        const replacement = plan.branches.find(chat => chat.file === 'A').name;
        assert.notEqual(replacement, originalName);
        const occupied = { entries: { 0: memory('D', 0, 2) } };
        f.books[replacement] = structuredClone(occupied);
        assert.equal((await f.run(plan, ['A'])).completed, 0);
        assert.equal((await f.scan()).branches.find(chat => chat.file === 'A').blocked, 'book');
        assert.deepEqual(f.books[replacement], occupied);
        await f.open('A');
        assert.equal(f.bound('A'), originalName);
        delete f.books[replacement];
        await f.open('C');
        assert.equal((await f.run(await f.scan(), ['A'])).completed, 1);
        assert.equal(f.bound('A'), originalName);
        await f.open('A');
        assert.equal(f.bound('A'), replacement);
        assert.equal(f.bound('B'), originalName);
        assert.deepEqual(f.books[originalName], original);
    }
});

test('a paused run stops between jobs, lists its jobs first, and a rescan finishes the rest', async () => {
    const f = fixture();
    const plan = await f.scan('both');
    let listed = [];
    let seen = 0;
    const result = await createBranchBackfill(f.io).run(plan, new Set(plan.branches.map(b => b.file)), event => { if (event.type === 'start') seen++; }, {
        paused: () => seen >= 2,
        onJobs: jobs => { listed = jobs; },
    });
    assert.equal(result.paused, true);
    assert.equal(result.stopped, false);
    assert.equal(result.completed, 2);
    assert.equal(listed.length, result.total);
    assert.ok(listed.every(job => typeof job.file === 'string' && ['memory', 'report', 'split'].includes(job.kind)));
    const rest = await f.run(await f.scan('both'));
    assert.deepEqual(rest.failed, []);
    assert.equal(rest.paused, false);
    // Unbound branches now start from the memories the first run saved, so the rest needs no more jobs.
    assert.ok(result.completed + rest.completed <= result.total);
    assert.equal((await f.run(await f.scan('both'))).total, 0);
});

test('a linked import whose copied history has no dates joins the family; an unlinked one does not', async () => {
    const f = fixture();
    const undated = label => fork(f.chats.A, 5, 8, label).map((m, i) => (i < 5 ? { ...m, send_date: '' } : m));
    f.chats.E = undated('E');
    f.meta.E = { STMemoryBooks: {}, main_chat: 'A' };
    const plan = await f.scan();
    assert.ok(plan.branches.some(b => b.file === 'E'));
    const g = fixture();
    g.chats.F = fork(g.chats.A, 5, 8, 'F').map((m, i) => (i < 5 ? { ...m, send_date: '' } : m));
    g.meta.F = { STMemoryBooks: {} };
    assert.ok(!(await g.scan()).branches.some(b => b.file === 'F'));
    const result = await f.run(plan, ['E']);
    assert.deepEqual(result.failed, []);
    const book = await f.open('E');
    assert.equal(Object.values(book.entries).map(e => e.content).join(' '), f.chats.E.map(m => m.mes).join(' '));
});

test('an unbound branch starts from the related chat whose own book covers the most shared history', async () => {
    const f = fixture();
    // A owns a book; B (shares 0-4 with A) and C (shares 0-8 with B) have none.
    f.bind('A', 'A book');
    f.books['A book'] = { entries: { 0: memory('A', 0, 3), 1: memory('A', 4, 7, 1, 'A only') } };
    f.bind('B', 'B book');
    f.books['B book'] = { entries: { 0: memory('B', 0, 3, 0, 'B first'), 1: memory('B', 4, 7, 1, 'B second') } };
    const original = structuredClone(f.books);
    const plan = await f.scan();
    const c = plan.branches.find(b => b.file === 'C');
    // C shares 0-8 with B and 0-4 with A: B covers more, so both of B's memories carry over.
    assert.deepEqual(c.memories.map(op => [op.start, op.end]), [[8, 9]]);
    const result = await f.run(plan, ['C']);
    assert.deepEqual(result.failed, []);
    assert.deepEqual(f.books['A book'], original['A book']);
    assert.deepEqual(f.books['B book'], original['B book']);
    const book = await f.open('C');
    const entries = Object.values(book.entries).sort((x, y) => x.STMB_start - y.STMB_start);
    assert.deepEqual(entries.map(e => [e.STMB_chatId, e.STMB_start, e.content]),
        [['C', 0, 'B first'], ['C', 4, 'B second'], ['C', 8, 'B8 C9']]);
});

const tick = () => new Promise(resolve => setTimeout(resolve, 1));
// Tracks how many generations run at once, overall and per branch. own: the side prompts
// of a branch's own part, past its fork from every other chat of the run (all by default).
function concurrency(f, own = () => true) {
    const live = new Map();
    const peak = { all: 0, files: 0, reports: {}, shared: 0 };
    f.hooks.generate = async (state, chat, op) => {
        live.set(op, chat.file);
        peak.all = Math.max(peak.all, live.size);
        peak.files = Math.max(peak.files, new Set(live.values()).size);
        const reports = [...live].filter(([o, file]) => file === chat.file && o.kind === 'report' && own(file, o)).length;
        peak.reports[chat.file] = Math.max(peak.reports[chat.file] || 0, reports);
        peak.shared = Math.max(peak.shared, [...live].filter(([o, file]) => o.kind === 'report' && !own(file, o)).length);
        await tick();
        live.delete(op);
    };
    return peak;
}
// A range is a branch's own when no other chat of the run has all of it.
const ownRange = (f, files) => (file, op) => files.every(other => other === file ||
    f.chats[other].findIndex((m, i) => m.mes !== f.chats[file][i]?.mes) <= op.end);

for (const chats of [1, 2, 3]) {
    test('branches run at once up to the chats limit, in order within each, with shared ranges generated once, chats=' + chats, async () => {
        const f = fixture();
        f.limits = { chats };
        const peak = concurrency(f);
        const result = await f.run(await f.scan());
        assert.deepEqual(result.failed, []);
        assert.equal(result.completed, 9);
        assert.equal(result.generated, 6);
        assert.equal(result.shared, 3);
        assert.ok(peak.files <= chats);
        if (chats > 1) assert.ok(peak.files > 1);
        for (const file of ['A', 'B', 'C']) {
            const starts = f.compiled.filter(c => c.file === file).map(c => c.start);
            assert.deepEqual(starts, [...starts].sort((a, b) => a - b));
            const book = await f.open(file);
            assert.equal(Object.values(book.entries).map(e => e.content).join(' '), f.chats[file].map(m => m.mes).join(' '));
        }
    });
}

for (const sidePrompts of [1, 2]) {
    test('past a fork, a branch runs its own side prompts together up to the limit, each in order with itself, limit=' + sidePrompts, async () => {
        const f = fixture();
        f.limits = { chats: 3, sidePrompts };
        f.trackers = [['interval', 4], ['after', null]];
        const peak = concurrency(f, ownRange(f, ['A', 'B', 'C', 'D']));
        const result = await f.run(await f.scan('both'));
        assert.deepEqual(result.failed, []);
        assert.equal(result.completed, 24);
        assert.equal(result.shared, 9);
        assert.ok(Object.values(peak.reports).every(n => n <= sidePrompts));
        // Different report chains can reach their own-history ranges at different
        // times. Check their upper bound here; use a synchronized pair below to
        // verify that the two-slot setting actually allows overlap.
        for (const file of ['A', 'B', 'C']) {
            const entries = Object.values((await f.open(file)).entries);
            for (const key of ['interval', 'after']) {
                const expected = key === 'interval' ? 8 : f.chats[file].length;
                assert.equal(entries.find(e => e.comment === key).content, f.chats[file].slice(0, expected).map(m => m.mes).join(' '));
            }
        }
    });
}

test('two ready side prompts can overlap on one branch’s unique history', { timeout: 2000 }, async () => {
    const f = fixture();
    f.limits = { chats: 1, sidePrompts: 2 };
    f.trackers = [['left', 2], ['right', 2]];
    for (const file of ['A', 'B']) {
        Object.assign(f.meta[file].STMemoryBooks, {
            highestMemoryProcessed: 7, highestMemoryProcessedManuallySet: true,
        });
    }
    const started = [];
    let unblock;
    const pair = new Promise(resolve => { unblock = resolve; });
    f.hooks.generate = async (_, chat, op) => {
        if (chat.file !== 'A') return;
        started.push(op.recipe.key);
        if (started.length === 2) unblock();
        await pair;
    };
    const result = await f.run(await f.scan('sideprompts'), ['A', 'B']);
    assert.deepEqual(started.sort(), ['left', 'right']);
    assert.deepEqual(result.failed, []);
    assert.equal(result.completed, 4);
});

test('side prompts on a range other chats share run together whatever the limit', async () => {
    const f = fixture();
    f.limits = { chats: 1, sidePrompts: 1 };
    f.trackers = [['interval', 4], ['after', null], ['third', 4]];
    const peak = concurrency(f, ownRange(f, ['A', 'B', 'C', 'D']));
    const result = await f.run(await f.scan('both'));
    assert.deepEqual(result.failed, []);
    assert.ok(peak.shared > 1);
    assert.ok(Object.values(peak.reports).every(n => n <= 1));
});

test('a run of one chat runs its different side prompts together whatever the limit', async () => {
    const f = fixture();
    f.limits = { chats: 1, sidePrompts: 1 };
    f.trackers = [['interval', 4], ['after', null]];
    const peak = concurrency(f);
    const result = await f.run(await f.scan('both'), ['A']);
    assert.deepEqual(result.failed, []);
    assert.ok(peak.reports.A > 1);
});

test('a skipped branch lorebook copy written mid-run does not count as a changed chat', async () => {
    const f = fixture({ hooks: { generate: state => {
        state.meta.B.STMemoryBooks.branchLorebookCopies = { version: 1, status: 'skipped', parentChatId: 'A', branchChatId: 'B', mappings: [] };
    } } });
    const result = await f.run(await f.scan());
    assert.deepEqual(result.failed, []);
});

test('a failed chat retried during the run saves its remaining jobs once, after its running jobs finish', async () => {
    let failures = 1;
    const f = fixture({ hooks: { generate: (state, chat, op) => {
        if (chat.file === 'B' && op.start === 8 && failures-- > 0) throw Object.assign(Error('down'), { fatal: true });
    } } });
    f.limits = { chats: 3 };
    const control = {};
    const answers = [];
    const plan = await f.scan();
    const result = await createBranchBackfill(f.io).run(plan, new Set(plan.branches.map(b => b.file)), event => {
        if (event.type === 'failed') answers.push(control.retry(event.file), control.retry(event.file));
    }, control);
    // The second ask finds nothing failed any more.
    assert.deepEqual(answers, [true, false]);
    assert.deepEqual(result.failed, []);
    assert.equal(result.completed, result.total);
    const book = await f.open('B');
    const starts = Object.values(book.entries).map(e => e.STMB_start).sort((a, b) => a - b);
    assert.deepEqual(starts, [...new Set(starts)]);
    assert.equal(Object.values(book.entries).map(e => e.content).join(' '), f.chats.B.map(m => m.mes).join(' '));
    // Once the run is over, only a new scan can retry.
    assert.equal(control.retry('B'), false);
});

test('a chat that failed because it changed is not retried during the run', async () => {
    const f = fixture({ hooks: { generate: (state, chat) => {
        if (chat.file === 'B') state.chats.B = [...state.chats.B, { mes: 'new', name: 'Speaker', send_date: 99, swipe_id: 0 }];
    } } });
    const control = {};
    const answers = [];
    const plan = await f.scan();
    const result = await createBranchBackfill(f.io).run(plan, new Set(['B']), event => {
        if (event.type === 'failed') answers.push(control.retry('B'));
    }, control);
    assert.deepEqual(answers, [false]);
    assert.deepEqual(result.failed.map(item => [item.file, item.reason]), [['B', 'changed']]);
});

test('a side prompt that reads past memories waits for them; a memory never waits for a side prompt', async () => {
    const f = fixture();
    f.limits = { chats: 1, sidePrompts: 2 };
    f.previous = 1;
    f.trackers = [['after', null]];
    await f.run(await f.scan('both'), ['A']);
    // Each run after the first reads the memory just before its range, so that memory was saved first.
    const reports = f.calls.filter(c => c.kind === 'report');
    assert.deepEqual(reports.map(c => c.start), [0, 4, 8]);
    for (const call of reports.filter(c => c.start > 0)) {
        assert.equal(call.previous.length, 1);
        assert.equal(call.previous[0].content, f.chats.A.slice(call.start - 4, call.start).map(m => m.mes).join(' '));
    }
});

test('retryable generation errors retry up to the limit, 2 s apart, and the branch fails only after the last', async () => {
    let failures = 1;
    const f = fixture({ hooks: { generate: (state, chat, op) => {
        if (chat.file === 'A' && op.start === 4 && failures-- > 0) throw Error('timeout');
    } } });
    f.retries = { memory: 2 };
    const events = [];
    const plan = await f.scan();
    const result = await createBranchBackfill(f.io).run(plan, new Set(['A']), event => events.push(event));
    assert.deepEqual(result.failed, []);
    assert.equal(result.completed, 3);
    assert.deepEqual(f.waits, [2000]);
    const retry = events.find(e => e.type === 'retry');
    assert.deepEqual([retry.attempt, retry.limit, retry.op.start], [1, 2, 4]);
    // Each later event names the job it belongs to.
    assert.deepEqual(events.filter(e => e.type === 'done').map(e => e.op.start), [0, 4, 8]);

    failures = 10;
    const g = fixture({ hooks: { generate: (state, chat, op) => { if (op.start === 4 && failures-- > 0) throw Error('timeout'); } } });
    g.retries = { memory: 2 };
    const failed = await g.run(await g.scan(), ['A']);
    assert.deepEqual(failed.failed, [{ file: 'A', reason: 'unavailable' }]);
    assert.equal(g.calls.filter(c => c.start === 4).length, 3);
    assert.deepEqual(g.waits, [2000, 2000]);
});

test('side prompts retry with their own limit, 5 s times the attempt', async () => {
    let failures = 2;
    const f = fixture({ hooks: { generate: (state, chat, op) => {
        if (op.kind === 'report' && failures-- > 0) throw Error('blank');
    } } });
    f.trackers = [['interval', 4]];
    f.retries = { report: 3 };
    const result = await f.run(await f.scan('sideprompts'), ['A']);
    assert.deepEqual(result.failed, []);
    assert.deepEqual(f.waits, [5000, 10000]);
});

test('coded, non-retryable and stopped failures are never retried', async () => {
    for (const error of [Object.assign(Error('threshold'), { backfillReason: 'threshold' }), Object.assign(Error('bad profile'), { fatal: true })]) {
        const f = fixture({ hooks: { generate: (state, chat) => { if (chat.file === 'A') throw error; } } });
        f.retries = { memory: 5 };
        const result = await f.run(await f.scan(), ['A']);
        assert.equal(result.failed.length, 1);
        assert.deepEqual(f.waits, []);
        assert.equal(f.calls.length, 1);
    }
    const f = fixture({ hooks: { generate: state => { state.stop = true; throw Error('timeout'); } } });
    f.retries = { memory: 5 };
    const result = await f.run(await f.scan(), ['A']);
    assert.equal(result.stopped, true);
    assert.deepEqual(result.failed, []);
    assert.deepEqual(f.waits, []);
});

test('when a shared range fails in its owner, a waiting branch generates it itself', async () => {
    const f = fixture({ hooks: { generate: async (state, chat, op) => {
        await tick();
        if (chat.file === 'A' && op.start === 0) throw Object.assign(Error('bad'), { fatal: true });
    } } });
    f.limits = { chats: 3 };
    const result = await f.run(await f.scan());
    assert.deepEqual(result.failed.map(b => b.file), ['A']);
    assert.deepEqual(f.calls.filter(c => c.start === 0).map(c => c.file).sort(), ['A', 'B']);
    // B and C still share the range B generated.
    assert.equal(result.completed, 6);
});

test('pause lets running jobs of several branches finish, then stops; a rescan finishes the rest', async () => {
    let pause = false;
    const f = fixture({ hooks: { generate: async () => { pause = true; await tick(); } } });
    f.limits = { chats: 3 };
    const plan = await f.scan();
    const result = await createBranchBackfill(f.io).run(plan, new Set(['A', 'B', 'C']), () => {}, { paused: () => pause });
    assert.equal(result.paused, true);
    assert.equal(result.stopped, false);
    // A generated the shared first range while B and C waited for it: all three saved it.
    assert.equal(result.completed, 3);
    assert.equal(f.calls.length, 1);
    pause = false;
    f.hooks.generate = null;
    const rest = await f.run(await f.scan());
    assert.deepEqual(rest.failed, []);
    assert.equal((await f.run(await f.scan())).total, 0);
});

test('stop cancels every running job of every branch and saves nothing after it', async () => {
    const f = fixture({ hooks: { generate: async state => { await tick(); state.stop = true; } } });
    f.limits = { chats: 3 };
    const result = await f.run(await f.scan());
    assert.equal(result.stopped, true);
    assert.deepEqual(result.failed, []);
    assert.deepEqual(f.saved, []);
});

test('a branch seeded from a donor still verifies while the donor branch saves to that book at the same time', async () => {
    const f = fixture();
    f.bind('B', 'B book');
    f.books['B book'] = { entries: { 0: memory('B', 0, 3, 0, 'B first'), 1: memory('B', 4, 7, 1, 'B second') } };
    const plan = await f.scan();
    f.limits = { chats: 3 };
    // Every read of B's book is overtaken by B's next save, unless it waits for B's write lane.
    f.raceBook = 'B book';
    // B fills its own last range while C, seeded from B's book, checks the copied part of it.
    const result = await f.run(plan, ['B', 'C']);
    assert.deepEqual(result.failed, []);
    assert.equal(result.completed, 2);
    const entries = Object.values((await f.open('C')).entries).sort((x, y) => x.STMB_start - y.STMB_start);
    assert.deepEqual(entries.map(e => [e.STMB_chatId, e.STMB_start]), [['C', 0], ['C', 4], ['C', 8]]);
});

for (const visible of [true, false]) {
    test('a saved first range survives a failed refresh, names visible=' + visible, async () => {
        const f = fixture();
        let names = [];
        let refreshes = 0;
        if (!visible) f.io.names = () => names;
        f.io.refresh = async () => {
            if (++refreshes <= 2) throw Error('refresh failed');
            names = Object.keys(f.books);
        };
        // Fail the first refresh after persistence and the subsequent verification's
        // attempt to refresh, then retry the chat with the same plan.
        const plan = await f.scan();
        const control = {};
        const saves = [];
        const result = await createBranchBackfill(f.io).run(plan, new Set(['A']), event => {
            if (event.type === 'done') saves.push([event.op.start, event.op.end, event.completed]);
            if (event.type === 'failed') assert.equal(control.retry('A'), true);
        }, control);
        assert.equal(refreshes, 3);
        assert.deepEqual(result.failed, []);
        assert.equal(result.completed, 3);
        assert.equal(result.generated, 3);
        assert.equal(result.shared, 0);
        assert.deepEqual(saves, [[0, 3, 1], [4, 7, 2], [8, 9, 3]]);
        assert.deepEqual(Object.values(f.books[plan.root.name].entries).map(e => [e.STMB_start, e.STMB_end]), [[0, 3], [4, 7], [8, 9]]);
    });
}

test('a split-only save survives a failed initial refresh', async () => {
    const f = fixture();
    f.bind('A', 'shared');
    f.bind('B', 'shared');
    f.books.shared = { entries: { 0: memory('A', 0, 9) } };
    let refreshes = 0;
    f.io.refresh = async () => { if (++refreshes === 1) throw Error('refresh failed'); };
    const plan = await f.scan();
    assert.equal(plan.root.split, true);
    assert.equal(plan.root.memories.length, 0);
    const result = await f.run(plan, ['A']);
    assert.equal(result.total, 1);
    assert.equal(result.completed, 1);
    assert.equal(f.saved.length, 1);
    assert.equal(refreshes, 2);
    assert.deepEqual(result.failed, []);
});

for (const failureAt of ['stage', 'save']) {
    test('retry regenerates an unstageable result and reuses its own output after a save failure: ' + failureAt, async () => {
        const f = fixture();
        let first = true;
        const original = f.io[failureAt];
        f.io[failureAt] = async (...args) => {
            if (first) {
                first = false;
                throw Error(failureAt + ' failed');
            }
            return original(...args);
        };
        const plan = await f.scan();
        const control = {};
        const reused = [];
        const accepted = [];
        const result = await createBranchBackfill(f.io).run(plan, new Set(['A']), event => {
            if (event.type === 'failed') accepted.push(control.retry('A'));
            if (event.type === 'done') reused.push(event.reused);
        }, control);
        assert.deepEqual(accepted, [true]);
        assert.deepEqual(result.failed, []);
        assert.equal(result.completed, 3);
        assert.equal(result.generated, failureAt === 'stage' ? 4 : 3);
        assert.equal(result.shared, 0);
        assert.deepEqual(reused, [false, false, false]);
        assert.equal(f.saved.length, 3);
    });
}

for (const interruption of [null, 'pause', 'stop']) {
    test('retry rejoins the bounded queue with one branch slot; interruption=' + interruption, async () => {
        let pause = false;
        let first = true;
        const live = new Set();
        let peak = 0;
        const f = fixture({ hooks: { generate: async (state, chat) => {
            live.add(chat.file);
            peak = Math.max(peak, live.size);
            try {
                await tick();
                if (chat.file === 'A' && first) {
                    first = false;
                    throw Error('down');
                }
                if (chat.file === 'B') {
                    if (interruption === 'pause') pause = true;
                    if (interruption === 'stop') state.stop = true;
                }
            } finally {
                live.delete(chat.file);
            }
        } } });
        f.limits = { chats: 1 };
        const control = { paused: () => pause };
        const answers = [];
        const plan = await f.scan();
        const result = await createBranchBackfill(f.io).run(plan, new Set(['A', 'B']), event => {
            if (event.type === 'failed') answers.push(control.retry('A'), control.retry('A'));
        }, control);
        assert.deepEqual(answers, [true, false]);
        assert.equal(peak, 1);
        if (interruption) {
            assert.deepEqual(f.calls.map(c => c.file), ['A', 'B']);
            assert.equal(result[interruption === 'pause' ? 'paused' : 'stopped'], true);
            assert.deepEqual(result.failed.map(item => item.file), ['A']);
        } else {
            assert.equal(result.completed, result.total);
            assert.deepEqual(result.failed, []);
            assert.deepEqual(f.calls.map(c => c.file), ['A', 'B', 'B', 'B', 'A', 'A']);
        }
    });
}

for (const interruption of ['pause', 'stop']) {
    test('retry refuses an already requested ' + interruption, async () => {
        let pause = false;
        const f = fixture({ hooks: { generate: () => { throw Error('down'); } } });
        const control = { paused: () => pause };
        const answers = [];
        const result = await createBranchBackfill(f.io).run(await f.scan(), new Set(['A']), event => {
            if (event.type === 'failed') {
                if (interruption === 'pause') pause = true;
                else f.stop = true;
                answers.push(control.retry('A'));
            }
        }, control);
        assert.deepEqual(answers, [false]);
        assert.deepEqual(result.failed.map(item => item.file), ['A']);
        assert.equal(f.calls.length, 1);
    });
}

test('retry waits for the failed chat’s running side prompt to finish before using the same branch slot', async () => {
    let release;
    const reportRunning = new Promise(resolve => { release = resolve; });
    let reportStarted;
    const reportStartedPromise = new Promise(resolve => { reportStarted = resolve; });
    let failMemory = true;
    const f = fixture({ hooks: { generate: async (state, chat, op) => {
        if (chat.file !== 'A' || op.start !== 0) return;
        if (op.kind === 'memory' && failMemory) {
            failMemory = false;
            await reportStartedPromise;
            throw Error('memory down');
        }
        if (op.kind === 'report') {
            reportStarted();
            await reportRunning;
        }
    } } });
    f.trackers = [['tracker', 4]];
    f.limits = { chats: 1 };
    const control = {};
    const done = [];
    const accepted = [];
    const result = await createBranchBackfill(f.io).run(await f.scan('both'), new Set(['A', 'B']), event => {
        if (event.type === 'failed') {
            accepted.push(control.retry('A'), control.retry('A'));
            release();
        }
        if (event.type === 'done') done.push([event.file, event.op.kind, event.op.start]);
    }, control);
    assert.deepEqual(accepted, [true, false]);
    assert.deepEqual(result.failed, []);
    assert.equal(result.completed, result.total);
    assert.equal(done.length, new Set(done.map(job => JSON.stringify(job))).size);
    assert.deepEqual(done[0], ['A', 'report', 0]);
    const firstB = done.findIndex(job => job[0] === 'B');
    assert.equal(firstB, 1);
    assert.ok(done.slice(firstB, done.findIndex(job => job[0] === 'A' && job[1] === 'memory')).every(job => job[0] === 'B'));
});

test('a retry starts in an idle chat slot while another chat is still running', { timeout: 2000 }, async () => {
    let releaseD, startedD, failedA, restartedA, releaseA, completedD;
    const dRunning = new Promise(resolve => { startedD = resolve; });
    const dGate = new Promise(resolve => { releaseD = resolve; });
    const aFailed = new Promise(resolve => { failedA = resolve; });
    const aRestarted = new Promise(resolve => { restartedA = resolve; });
    const aGate = new Promise(resolve => { releaseA = resolve; });
    const dCompleted = new Promise(resolve => { completedD = resolve; });
    let first = true;
    let dReleased = false;
    const f = fixture({ hooks: { generate: async (_, chat) => {
        if (chat.file === 'D') {
            startedD();
            await dGate;
        } else if (first) {
            first = false;
            throw Error('A down');
        } else {
            restartedA();
            await aGate;
        }
    } } });
    f.meta.D.main_chat = 'A';
    f.limits = { chats: 2 };
    const control = {};
    let finished = false;
    const run = createBranchBackfill(f.io).run(await f.scan(), new Set(['A', 'D']), event => {
        if (event.type === 'failed') failedA();
        if (event.type === 'done' && event.file === 'D' && event.op.end === f.chats.D.length - 1) completedD();
    }, control).then(result => {
        finished = true;
        return result;
    });
    await Promise.all([dRunning, aFailed]);
    // Let A's failed pass drain into its idle worker without releasing D.
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(control.retry('A'), true);
    await aRestarted;
    assert.equal(dReleased, false);
    assert.equal(finished, false);
    dReleased = true;
    releaseD();
    await dCompleted;
    // The remaining original chat finished, but the retry is still running.
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(finished, false);
    releaseA();
    const result = await run;
    assert.deepEqual(result.failed, []);
    assert.equal(result.completed, result.total);
});
