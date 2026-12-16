// SPDX-License-Identifier: AGPL-3.0-only
import test from 'node:test';
import assert from 'node:assert/strict';
import { createBranchCatchup } from './branchCatchup.js';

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
    return { api, chats, meta, books, warnings, open: async (id, manual = false) => {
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
