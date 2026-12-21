// SPDX-License-Identifier: AGPL-3.0-only
import test from 'node:test';
import assert from 'node:assert/strict';
import { createBranchCatchup } from './branchCatchup.js';
import { fingerprintRollbackEntry } from './memoryRollback.js';
import { buildSidePromptRegenerationSnapshot } from './memoryRegeneration.js';

function fixture(overrides = {}) {
    const fork = (base, n, length, label) => [...base.slice(0, n),
        ...Array.from({ length: length - n }, (_, i) => ({ mes: label + i, name: 'speaker', send_date: n + i }))];
    const C = fork([], 0, 237, 'c');
    const A = fork(C, 186, 297, 'a');
    const chats = { C, A, B: fork(C, 159, 241, 'b'), D: fork(C, 111, 145, 'd'),
        E: fork(C, 184, 185, 'e'), F: fork(A, 187, 197, 'f'), unrelated: fork(C, 1, 5, 'z') };
    const meta = Object.fromEntries(Object.keys(chats).map(id => [id, {}]));
    let active = 'C';
    const books = {};
    const warnings = [];
    const api = createBranchCatchup({
        ref: () => ({ type: 'character', avatarUrl: 'test.png', fileName: active }),
        meta: () => meta[active], messages: () => chats[active], locked: () => false,
        post: async (path, body) => path === '/api/worldinfo/get' ? books[body.name] || { entries: {} }
            : path === '/api/characters/chats'
            ? Object.keys(chats).map(id => ({ file_name: id + '.jsonl', chat_metadata: meta[id] }))
            : [{ chat_metadata: meta[body.file_name] }, ...chats[body.file_name]],
        names: () => Object.keys(books), load: async name => books[name],
        save: async (name, data) => { books[name] = structuredClone(data); },
        refresh() {}, saveMeta() {}, lane: (_, work) => work(), warn: e => warnings.push(e), ...overrides,
    });
    return { api, chats, meta, books, warnings, switchTo: id => { active = id; }, open: async (id, manual = false) => {
        active = id;
        await api.attach(manual);
        return books[manual ? meta[id].STMemoryBooks?.manualLorebook : meta[id].world_info];
    } };
}

const memory = (start, end) => ({ uid: 9, stmemorybooks: true, STMB_chatId: 'C', STMB_start: start, STMB_end: end });
const report = (end, sequence = 1) => ({
    uid: 3, content: String(end), comment: 'tracker ' + sequence, STMB_sp_test_lastMsgId: end,
    STMB_sidePromptHistory: { version: 1, chatKey: '["character","test.png","C"]',
        chatId: 'C', templateKey: 'test', titleSource: 'name', sequence },
});

test('A–F: full chunks only, no duplicate on retry, open binds only the matching branch', async () => {
    const { api, books, meta, open, warnings } = fixture();
    const plan = await api.prepare(false);
    for (let start = 0; start < 237; start += 20) {
        const end = Math.min(start + 19, 236);
        const job = JSON.parse(JSON.stringify(await plan(end)));
        await api.distribute(job, 'source', memory(start, end));
        await api.distribute(job, 'source', memory(start, end));
    }
    assert.deepEqual(warnings, []);
    assert.equal(Object.keys(books).length, 5);
    for (const [file, count] of Object.entries({ A: 9, B: 7, D: 5, E: 9, F: 9 })) {
        const entries = Object.values((await open(file)).entries);
        assert.equal(entries.length, count);
        assert.ok(entries.every(e => e.STMB_chatId === file));
        assert.equal(meta[file].STMemoryBooks.highestMemoryProcessed, count * 20 - 1);
    }
    assert.equal(await open('unrelated'), undefined);
});

test('saved reports advance independently, preserve versions and stop on manual edits', async () => {
    const { api, open, warnings } = fixture();
    const plan = await api.prepare(true);
    await api.distribute(await plan(19), 'source', report(19));
    await api.distribute(await plan(39), 'source', report(39, 2));
    const a = await open('A', true);
    assert.equal(a.entries[0].disable, true);
    assert.equal(a.entries[1].STMB_sidePromptHistory.chatId, 'A');
    a.entries[1].content = 'hand edited';
    await open('C', true);
    await api.distribute(await plan(59), 'source', report(59, 2));
    assert.equal((await open('A', true)).entries[1].content, 'hand edited');
    assert.equal((await open('B', true)).entries[1].content, '59');
    assert.deepEqual(warnings, []);
});

test('skip changed prefixes, leave overlapping local entries intact and never jump over gaps', async () => {
    const { api, open, chats, meta, books, warnings } = fixture();
    meta.A.world_info = 'A book';
    books['A book'] = { entries: { 0: { ...memory(0, 29), uid: 0, STMB_chatId: 'A' } } };
    const plan = await api.prepare(false);
    const job = await plan(39);
    chats.B[12] = { mes: 'edited' };
    await api.distribute(job, 'source', memory(20, 39));
    assert.equal(await open('B'), undefined);
    assert.equal(Object.keys((await open('A')).entries).length, 1);
    await open('D');
    assert.equal(meta.D.STMemoryBooks.highestMemoryProcessed, undefined);
    chats.E[7] = { mes: 'edited' };
    assert.equal(await open('E'), undefined);
    assert.deepEqual(warnings, []);
});

test('one failed save leaves other destinations usable and a retry fills only the gap', async () => {
    let fail = true;
    const f = fixture({ save(name, data) {
        if (fail && data.entries[0].STMB_chatId === 'A') throw new Error('test failure');
        f.books[name] = structuredClone(data);
    } });
    const plan = await f.api.prepare(false);
    const job = await plan(19);
    await f.api.distribute(job, 'source', memory(0, 19));
    assert.equal(f.warnings.length, 1);
    assert.equal(Object.keys(f.books).length, 4);
    fail = false;
    await f.api.distribute(job, 'source', memory(0, 19));
    assert.equal(Object.keys(f.books).length, 5);
    for (const book of Object.values(f.books)) assert.equal(Object.keys(book.entries).length, 1);
});

test('do not overwrite stale books, redirect a changed binding or advance a manual boundary', async () => {
    const f = fixture({ load: name => name === 'local' ? { entries: {} } : f.books[name] });
    f.meta.A.world_info = 'local';
    f.books.local = { entries: { 0: { ...memory(0, 4), STMB_chatId: 'A' } } };
    f.meta.D.STMemoryBooks = { highestMemoryProcessed: 4, highestMemoryProcessedManuallySet: true };
    const plan = await f.api.prepare(false);
    const job = await plan(19);
    f.meta.B.world_info = 'chosen later';
    await f.api.distribute(job, 'source', memory(0, 19));
    assert.equal(f.warnings.length, 1);
    assert.equal(f.books.local.entries[0].STMB_end, 4);
    assert.equal(await f.open('B'), undefined);
    assert.equal(f.meta.B.world_info, 'chosen later');
    await f.open('D');
    assert.equal(f.meta.D.STMemoryBooks.highestMemoryProcessed, 4);
    await assert.rejects(plan(39), /chat changed/);
});

test('splitting an inherited book retains earlier shared memories and excludes future events', async () => {
    const f = fixture();
    f.meta.C.world_info = f.meta.A.world_info = 'source';
    f.meta.A.STMemoryBooks = { highestMemoryProcessed: 19 };
    f.books.source = { entries: {
        0: { ...memory(0, 19), uid: 0 }, 1: { ...memory(200, 219), uid: 1 }, 9: memory(20, 39),
    } };
    const plan = await f.api.prepare(false);
    await f.api.distribute(await plan(39), 'source', memory(20, 39));
    const book = await f.open('A');
    assert.deepEqual(Object.values(book.entries).map(e => [e.STMB_chatId, e.STMB_end]), [['A', 19], ['A', 39]]);
    assert.equal(f.meta.A.STMemoryBooks.highestMemoryProcessed, 39);
    assert.equal(f.books.source.entries[0].STMB_chatId, 'C');
    assert.deepEqual(f.warnings, []);
});

test('opening a destination between queued chunks keeps the verified new binding eligible', async () => {
    const f = fixture();
    const plan = await f.api.prepare(false);
    const jobs = [await plan(19), await plan(39)];
    await f.api.distribute(jobs[0], 'source', memory(0, 19));
    await f.open('A');
    await f.api.distribute(jobs[1], 'source', memory(20, 39));
    assert.equal(f.meta.A.STMemoryBooks.highestMemoryProcessed, 39);
    assert.equal(Object.keys((await f.open('A')).entries).length, 2);
});

test('an early run cannot share later prior content or a later rollback snapshot', async () => {
    const f = fixture();
    const plan = await f.api.prepare(false);
    const job = await plan(19);
    await f.api.distribute({ ...job, priorEnd: 199 }, 'source', report(19));
    await f.api.distribute(job, 'source', { ...report(19), STMB_sidePromptRegeneration: {
        chatId: 'C', priorEntryState: report(199),
    } });
    assert.deepEqual(f.books, {});
});

test('splitting a shared book keeps the disabled report history and adds the new version', async () => {
    const f = fixture();
    f.meta.C.world_info = f.meta.A.world_info = 'source';
    const prior = { ...report(19), uid: 2, disable: true };
    const incoming = { ...report(39, 2), disable: false };
    f.books.source = { entries: { 2: prior, 3: incoming } };
    const plan = await f.api.prepare(false);

    await f.api.distribute(await plan(39), 'source', incoming);

    const book = await f.open('A');
    assert.deepEqual(Object.values(book.entries).map(entry => [
        entry.STMB_sidePromptHistory.chatId, entry.STMB_sp_test_lastMsgId, entry.disable,
    ]).sort((a, b) => a[1] - b[1]), [['A', 19, true], ['A', 39, false]]);
    assert.equal(f.books.source.entries[2].STMB_sidePromptHistory.chatId, 'C');
    assert.deepEqual(f.warnings, []);
});


test('queued results with unverified previous memories are never distributed', async () => {
    const f = fixture();
    const plan = await f.api.prepare(false);
    const job = await plan(19);
    await f.api.distribute(job, 'source', memory(0, 19), [{ chatId: 'C', range: { start: 140, end: 179 } }]);
    await f.api.distribute(job, 'source', report(19), [{ chatId: 'Other', range: { start: 0, end: 1 } }]);
    assert.deepEqual(f.books, {});
});

test('both kinds of catch-up share later previous-memory context only across matching history', async () => {
    for (const entry of [memory(0, 19), report(19)]) {
        const f = fixture();
        const plan = await f.api.prepare(false);
        const previous = [{ chatId: 'C', range: { start: 140, end: 179 } }];
        const job = await plan(19, previous);
        // F shared through 185 when prepared, then edited a message beyond the scene.
        f.chats.F[170] = { mes: 'edited' };
        await f.api.distribute(job, 'source', entry, previous);
        assert.ok(await f.open('A'));
        assert.ok(await f.open('E'));
        for (const id of ['B', 'D', 'F']) {
            assert.equal(await f.open(id), undefined);
        }
        assert.deepEqual(f.warnings, []);
    }
});

test('active progress stays manual and does not write across a chat switch during save', async () => {
    let switchDuringSave = false;
    let saves = 0;
    const f = fixture({
        save(name, data) {
            f.books[name] = structuredClone(data);
            if (switchDuringSave && data.STMB_branchCatchup.owner === '["test.png","A"]') {
                f.meta.unrelated.world_info = name;
                f.switchTo('unrelated');
            }
        },
        saveMeta() { saves++; },
    });
    const plan = await f.api.prepare(false);
    const jobs = await Promise.all([19, 39, 59].map(end => plan(end)));
    await f.api.distribute(jobs[0], 'source', memory(0, 19));
    await f.open('A');
    f.meta.A.STMemoryBooks.highestMemoryProcessedManuallySet = true;
    await f.api.distribute(jobs[1], 'source', memory(20, 39));
    assert.equal(f.meta.A.STMemoryBooks.highestMemoryProcessed, 19);
    assert.equal(saves, 1);

    f.meta.A.STMemoryBooks.highestMemoryProcessedManuallySet = false;
    switchDuringSave = true;
    await f.api.distribute(jobs[2], 'source', memory(40, 59));
    assert.equal(f.meta.A.STMemoryBooks.highestMemoryProcessed, 19);
    assert.equal(f.meta.unrelated.STMemoryBooks, undefined);
    assert.equal(saves, 1);
    await f.open('A');
    assert.equal(f.meta.A.STMemoryBooks.highestMemoryProcessed, 59);
});

test('inheriting a shared book keeps only legacy and modern reports with shared checkpoints and prior states', async () => {
    const f = fixture();
    f.meta.C.world_info = f.meta.A.world_info = 'source';
    const snapshot = priorEntryState => ({ chatId: 'C', sceneStart: 20, sceneEnd: 39, priorEntryState });
    const entries = {
        1: { uid: 1, comment: 'Legacy tracker', STMB_tracker_lastMsgId: '19' },
        2: { uid: 2, comment: 'Legacy score', STMB_score_lastMsgId: 39,
            STMB_sidePromptRegeneration: snapshot({ STMB_tracker_lastMsgId: 19 }) },
        3: { uid: 3, comment: 'Future tracker', STMB_tracker_lastMsgId: 219 },
        4: { uid: 4, comment: 'Future score', STMB_score_lastMsgId: 219 },
        5: { uid: 5, comment: 'Future legacy checkpoint', STMB_sp_test_lastMsgId: 39, STMB_score_lastMsgId: 219 },
        6: { uid: 6, comment: 'Future prior state', STMB_tracker_lastMsgId: 39,
            STMB_sidePromptRegeneration: snapshot({ STMB_tracker_lastMsgId: 19, STMB_score_lastMsgId: 219 }) },
        7: { uid: 7, comment: 'Another chat’s snapshot', STMB_sp_test_lastMsgId: 39,
            STMB_sidePromptRegeneration: { ...snapshot(null), chatId: 'Other' } },
        8: { uid: 8, comment: 'Malformed checkpoint', STMB_score_lastMsgId: false },
        9: { uid: 9, comment: 'Ordinary lorebook entry' },
        10: { uid: 10, comment: 'Unverifiable report', STMB_sidePromptRegeneration: snapshot(null) },
        11: { uid: 11, comment: 'Another chat’s prior state', STMB_tracker_lastMsgId: 39,
            STMB_sidePromptRegeneration: snapshot({ STMB_score_lastMsgId: 19, STMB_sidePromptHistory: { chatId: 'Other' } }) },
        12: { uid: 12, comment: 'Title only (STMB Tracker)' },
        13: { uid: 13, comment: 'Prior text changed', STMB_tracker_lastMsgId: 39,
            STMB_sidePromptRegeneration: { ...snapshot({ STMB_score_lastMsgId: 19, content: 'Earlier text' }),
                priorContent: 'Unverified text' } },
    };
    f.books.source = { entries: structuredClone(entries) };
    const plan = await f.api.prepare(false);

    await f.api.distribute(await plan(19), 'source', memory(0, 19));

    const book = await f.open('A');
    assert.notEqual(book, f.books.source);
    assert.deepEqual(Object.values(book.entries).filter(entry => entry.comment).map(entry => entry.comment),
        ['Legacy tracker', 'Legacy score', 'Ordinary lorebook entry']);
    assert.equal(book.entries[2].STMB_sidePromptRegeneration.chatId, 'A');
    assert.deepEqual(f.books.source.entries, entries);
    assert.deepEqual(f.warnings, []);
});

for (const manual of [false, true]) {
    for (const inherited of [false, true]) {
        test(`clearing an attached ${manual ? 'manual' : 'chat-bound'} book respects the user after an ${inherited ? 'inherited' : 'empty'} start`, async () => {
            const f = fixture();
            const bindingKey = manual ? 'manualLorebook' : 'world_info';
            const metadata = id => manual ? f.meta[id].STMemoryBooks ??= {} : f.meta[id];
            metadata('C')[bindingKey] = 'source';
            if (inherited) metadata('A')[bindingKey] = 'source';
            f.books.source = { entries: {} };
            const first = await f.api.prepare(manual);
            const queued = await first(39);
            await f.api.distribute(await first(19), 'source', memory(0, 19));

            assert.ok(await f.open('A', manual));
            const generated = metadata('A')[bindingKey];
            assert.notEqual(generated, 'source');
            const saved = structuredClone(f.books[generated]);
            assert.equal(f.meta.A.STMemoryBooks.branchCatchupAttachedBooks[manual ? 'manual' : 'chat'], generated);
            if (inherited) {
                // Older generated books lacked a chat-side attachment record.
                delete f.meta.A.STMemoryBooks.branchCatchupAttachedBooks;
            }
            delete metadata('A')[bindingKey];
            f.switchTo('C');

            // A job prepared before clearing and a new run after clearing both leave the old book alone.
            await f.api.distribute(queued, 'source', memory(20, 39));
            const later = await f.api.prepare(manual);
            await f.api.distribute(await later(59), 'source', memory(40, 59));

            assert.equal(await f.open('A', manual), undefined);
            assert.equal(metadata('A')[bindingKey], undefined);
            assert.deepEqual(f.books[generated], saved);
            if (!inherited) {
                delete f.books[generated];
                f.switchTo('C');
                const afterRemoval = await f.api.prepare(manual);
                await f.api.distribute(await afterRemoval(79), 'source', memory(60, 79));
                assert.equal(f.books[generated], undefined);
            }
        });
    }
}


test('an open chat’s unsaved clear wins over its old saved binding', async () => {
    let savedA;
    const f = fixture({ post: async (path, body) => {
        if (path === '/api/worldinfo/get') return f.books[body.name] || { entries: {} };
        if (path === '/api/characters/chats') {
            return Object.keys(f.chats).map(id => ({ file_name: id + '.jsonl', chat_metadata: f.meta[id] }));
        }
        return [{ chat_metadata: body.file_name === 'A' && savedA ? savedA : f.meta[body.file_name] },
            ...f.chats[body.file_name]];
    } });
    const first = await f.api.prepare(false);
    const queued = await first(39);
    await f.api.distribute(await first(19), 'source', memory(0, 19));
    await f.open('A');
    savedA = structuredClone(f.meta.A);
    const oldBook = structuredClone(f.books[savedA.world_info]);
    delete f.meta.A.world_info;

    await f.api.distribute(queued, 'source', memory(20, 39));

    assert.equal(f.meta.A.world_info, undefined);
    assert.deepEqual(f.books[savedA.world_info], oldBook);
});

function withReportSnapshot(entry, priorContent = '') {
    return {
        ...entry,
        STMB_sidePromptRegeneration: {
            version: 2, chatId: 'C', sceneStart: 0, sceneEnd: entry.STMB_sp_test_lastMsgId,
            priorEntryExisted: false, priorEntryState: null, priorContent,
            writtenFingerprint: fingerprintRollbackEntry(entry, { excludeSidePromptSnapshot: true }),
        },
    };
}

// Appending a version creates a new entry. The previous version stays in the
// same book, so the real snapshot has priorContent but no priorEntryState.
function appendedReport(end, sequence, prior = '') {
    const entry = { ...report(end, sequence), uid: sequence, disable: false };
    entry.STMB_sidePromptRegeneration = buildSidePromptRegenerationSnapshot({
        templateKey: 'test', priorContent: prior, priorEntry: null, writtenEntry: entry,
        compiledScene: { metadata: { sceneStart: end - 19, sceneEnd: end, chatId: 'C' } },
    });
    return entry;
}

test('real append snapshots advance only from an exact, verified previous version', async () => {
    const f = fixture();
    const plan = await f.api.prepare(false);
    const first = appendedReport(19, 1);
    await f.api.distribute(await plan(19), 'source', first);
    const job = await plan(39);
    for (const invalid of [appendedReport(39, 2, 'unverified'), appendedReport(39, 3, first.content)]) {
        await f.api.distribute(job, 'source', invalid);
    }
    assert.equal(Object.keys((await f.open('A')).entries).length, 1);
    await f.api.distribute(job, 'source', appendedReport(39, 2, first.content));
    const versions = Object.values((await f.open('A')).entries);
    assert.deepEqual(versions.map(v => [v.content, v.disable]), [['19', true], ['39', false]]);
    assert.equal(versions[1].STMB_sidePromptRegeneration.priorEntryState, null);
    assert.equal(versions[1].STMB_sidePromptRegeneration.chatId, 'A');
});

test('a memory-first split keeps verified append snapshots but rejects a later predecessor', async () => {
    const f = fixture();
    f.meta.C.world_info = f.meta.A.world_info = 'source';
    const first = appendedReport(19, 1);
    first.disable = true;
    const second = appendedReport(39, 2, first.content);
    const outOfOrder = appendedReport(19, 3, second.content);
    f.books.source = { entries: { 1: first, 2: second, 3: outOfOrder } };
    const plan = await f.api.prepare(false);
    await f.api.distribute(await plan(59), 'source', memory(40, 59));
    const book = await f.open('A');
    assert.equal(book.entries[2]?.content, '39');
    assert.equal(book.entries[3], undefined);
});

test('a cancelled run cannot copy after waiting for a destination write', async () => {
    let cancelled = false;
    const f = fixture({ lane: (_, work) => { cancelled = true; return work(); } });
    const plan = await f.api.prepare(false);
    await f.api.distribute(await plan(19), 'source', memory(0, 19), [], () => cancelled);
    assert.deepEqual(f.books, {});
});

test('a destination with unsaved chat edits or a different live binding cannot receive queued writes', async () => {
    for (const change of ['edit', 'rebind']) {
        const f = fixture({
            messages: () => !active ? f.chats.C :
                change === 'edit' ? [{ mes: 'changed' }, ...f.chats.A.slice(1)] : f.chats.A,
            meta: () => !active ? f.meta.C : change === 'rebind' ? other : f.meta.A,
        });
        const other = { world_info: 'different' };
        let active = false;
        f.meta.A.world_info = 'local';
        const original = { entries: { 0: { ...memory(0, 19), uid: 0, STMB_chatId: 'A' } } };
        f.books.local = structuredClone(original);
        const plan = await f.api.prepare(false);
        const job = await plan(39);
        f.switchTo('A');
        active = true;
        await f.api.distribute(job, 'source', memory(20, 39));
        assert.deepEqual(f.books.local, original);
    }
});

test('a disk edit while preparing an inherited book prevents a stale write', async () => {
    const f = fixture({ load: name => {
        if (name === 'source') f.meta.A.world_info = 'different';
        return f.books[name];
    } });
    f.meta.A.world_info = f.meta.C.world_info = 'source';
    f.books.source = { entries: { 9: memory(0, 19) } };
    const plan = await f.api.prepare(false);
    await f.api.distribute(await plan(19), 'source', memory(0, 19));
    assert.equal(Object.values(f.books).some(book => book.entries[0]?.STMB_chatId === 'A'), false);
    assert.equal(f.meta.A.world_info, 'different');
});

test('an explicit side prompt target cannot be redirected into a branch primary book', async () => {
    const f = fixture();
    f.meta.A.STMemoryBooks = { sidePromptLorebookOverrides: { test: 'Other' } };
    const plan = await f.api.prepare(false);
    await f.api.distribute(await plan(19), 'source', report(19));
    assert.equal(await f.open('A'), undefined);
    assert.equal((await f.open('B')).entries[0].content, '19');
});

test('memory-first inheritance restores the latest shared report and leaves it eligible for side-prompt catch-up', async () => {
    const f = fixture();
    f.meta.C.world_info = f.meta.A.world_info = f.meta.F.world_info = 'source';
    const first = { ...report(19), uid: 1, disable: true };
    const latest = withReportSnapshot({ ...report(39, 2), uid: 2, disable: true });
    // The version was adopted into history while it still used a legacy checkpoint.
    delete latest.STMB_sp_test_lastMsgId;
    latest.STMB_tracker_lastMsgId = 39;
    latest.STMB_sidePromptRegeneration.writtenFingerprint = fingerprintRollbackEntry(latest, { excludeSidePromptSnapshot: true });
    const future = withReportSnapshot({ ...report(219, 3), uid: 3, disable: false }, latest.content);
    const original = { entries: { 1: first, 2: latest, 3: future } };
    f.books.source = structuredClone(original);
    const plan = await f.api.prepare(false);
    const [memoryPlan, reportPlan] = await Promise.all([plan(19), plan(59)]);

    await f.api.distribute(memoryPlan, 'source', memory(0, 19));
    const book = await f.open('A');
    assert.equal(book.entries[1].disable, true);
    assert.equal(book.entries[2].disable, false);
    assert.equal(book.entries[3], undefined);
    const restored = book.entries[2];
    assert.equal(restored.STMB_sidePromptRegeneration.chatId, 'A');
    assert.equal(restored.STMB_sidePromptRegeneration.writtenFingerprint,
        fingerprintRollbackEntry(restored, { excludeSidePromptSnapshot: true }));

    const edited = await f.open('F');
    edited.entries[2].content = 'Hand-edited branch report';
    await f.api.distribute(reportPlan, 'source', { ...report(59, 4), uid: 4, disable: false });
    const editedAfter = await f.open('F');
    assert.equal(editedAfter.entries[2].content, 'Hand-edited branch report');
    assert.equal(editedAfter.entries[2].disable, false);
    assert.equal(Object.values(editedAfter.entries).filter(entry => entry.STMB_sidePromptHistory && !entry.disable).length, 1);
    const updated = await f.open('A');
    const reports = Object.values(updated.entries).filter(entry => entry.STMB_sidePromptHistory);
    assert.deepEqual(reports.filter(entry => !entry.disable).map(entry => entry.STMB_sp_test_lastMsgId), [59]);
    assert.equal(updated.entries[2].disable, true);
    assert.equal(updated.entries[2].STMB_sidePromptRegeneration.writtenFingerprint,
        fingerprintRollbackEntry(updated.entries[2], { excludeSidePromptSnapshot: true }));
    assert.deepEqual(f.books.source, original);
});

test('only an unambiguous dropped active successor reactivates inherited history', async () => {
    const f = fixture();
    f.meta.C.world_info = f.meta.A.world_info = 'source';
    const version = (uid, end, sequence, stream, disable) => ({
        ...report(end, sequence), uid, comment: stream + sequence + '-' + uid, disable,
        STMB_sidePromptHistory: { ...report(end, sequence).STMB_sidePromptHistory, templateKey: stream },
    });
    const edited = withReportSnapshot(version(7, 19, 1, 'edited', true));
    edited.content = 'Edited by hand';
    const original = { entries: {
        1: version(1, 19, 1, 'disabled', true),
        2: version(2, 219, 2, 'disabled', true),
        3: version(3, 19, 1, 'duplicate', true),
        4: version(4, 39, 1, 'duplicate', true),
        5: version(5, 219, 2, 'duplicate', false),
        6: version(6, 19, 1, 'active', false),
        7: edited,
        8: version(8, 219, 2, 'edited', false),
        10: version(10, 19, 1, 'bad-successor', true),
        11: { ...version(11, 39, 2, 'bad-successor', false),
            STMB_sidePromptRegeneration: { chatId: 'C', priorContent: 'Unverified' } },
        12: version(12, 19, 1, 'retains-active', false),
        13: version(13, 39, 2, 'retains-active', true),
        14: version(14, 219, 3, 'retains-active', false),
    } };
    f.books.source = structuredClone(original);
    const plan = await f.api.prepare(false);

    await f.api.distribute(await plan(19), 'source', memory(0, 19));

    const book = await f.open('A');
    assert.deepEqual(Object.values(book.entries).filter(entry => entry.STMB_sidePromptHistory && !entry.disable)
        .map(entry => entry.uid), [6, 12]);
    assert.equal(book.entries[7].content, 'Edited by hand');
    assert.equal(book.entries[7].disable, true);
    assert.notEqual(book.entries[7].STMB_sidePromptRegeneration.writtenFingerprint,
        fingerprintRollbackEntry(book.entries[7], { excludeSidePromptSnapshot: true }));
    assert.deepEqual(f.books.source, original);
});
