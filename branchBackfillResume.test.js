// Copyright (C) 2024–2026 Aiko Hanasaki
// SPDX-License-Identifier: AGPL-3.0-only
import test from 'node:test';
import assert from 'node:assert/strict';
import {
    BACKFILL_RESUME_KEY, clearPausedBackfill, getPausedBackfill, readPausedBackfills, recordBackfillRun,
} from './branchBackfillResume.js';

function memoryStorage() {
    const map = new Map();
    return {
        getItem: key => (map.has(key) ? map.get(key) : null),
        setItem: (key, value) => map.set(key, String(value)),
        removeItem: key => map.delete(key),
        map,
    };
}
const ref = { type: 'character', avatarUrl: 'a.png', characterName: 'Ann', fileName: 'A' };
const base = { ref, interval: 20, mode: 'both', files: ['A', 'B'] };

test('a paused run is kept with its settings and counts, and a resume adds to them', () => {
    const storage = memoryStorage();
    const first = recordBackfillRun({ ...base, result: { completed: 3, total: 10, failed: [], paused: true }, now: 1 }, storage);
    assert.deepEqual(first, {
        avatarUrl: 'a.png', characterName: 'Ann', origin: 'A', interval: 20, mode: 'both', files: ['A', 'B'],
        done: 3, total: 10, failed: 0, reason: 'paused', updatedAt: 1,
    });
    assert.deepEqual(getPausedBackfill('a.png', storage), first);
    const second = recordBackfillRun({ ...base, resumed: first, result: { completed: 2, total: 7, failed: [], stopped: true, reason: 'stopped' } }, storage);
    assert.equal(second.done, 5);
    assert.equal(second.total, 10);
    assert.equal(second.reason, 'stopped');
    assert.equal(recordBackfillRun({ ...base, resumed: second, result: { completed: 5, total: 5, failed: [] } }, storage), null);
    assert.equal(getPausedBackfill('a.png', storage), null);
    assert.equal(storage.map.has(BACKFILL_RESUME_KEY), false);
});

test('failures keep the record; a finished run with other settings or fewer chats leaves it alone', () => {
    const storage = memoryStorage();
    const failed = recordBackfillRun({ ...base, result: { completed: 4, total: 5, failed: [{ file: 'B' }] } }, storage);
    assert.equal(failed.reason, 'failed');
    assert.equal(failed.failed, 1);
    assert.deepEqual(recordBackfillRun({ ...base, files: ['A'], result: { completed: 1, total: 1, failed: [] } }, storage), failed);
    assert.deepEqual(recordBackfillRun({ ...base, interval: 30, result: { completed: 1, total: 1, failed: [] } }, storage), failed);
    assert.equal(recordBackfillRun({ ...base, files: ['B', 'A', 'C'], result: { completed: 1, total: 1, failed: [] } }, storage), null);
    assert.deepEqual(readPausedBackfills(storage), {});
});

test('records are kept per character and invalid storage is ignored', () => {
    const storage = memoryStorage();
    recordBackfillRun({ ...base, result: { completed: 1, total: 2, failed: [], paused: true } }, storage);
    recordBackfillRun({ ...base, ref: { ...ref, avatarUrl: 'b.png' }, result: { completed: 1, total: 2, failed: [], paused: true } }, storage);
    assert.deepEqual(Object.keys(readPausedBackfills(storage)).sort(), ['a.png', 'b.png']);
    assert.equal(clearPausedBackfill('a.png', storage), true);
    assert.deepEqual(Object.keys(readPausedBackfills(storage)), ['b.png']);
    storage.setItem(BACKFILL_RESUME_KEY, '{"x.png":{"avatarUrl":"y.png"},"b.png":{"bad":1}');
    assert.deepEqual(readPausedBackfills(storage), {});
    storage.setItem(BACKFILL_RESUME_KEY, JSON.stringify({ 'x.png': { avatarUrl: 'y.png', interval: 1, mode: 'both', files: ['A'], done: 0, total: 1 } }));
    assert.deepEqual(readPausedBackfills(storage), {});
    assert.equal(recordBackfillRun({ ...base, ref: {}, result: { paused: true, failed: [] } }, storage), null);
});
