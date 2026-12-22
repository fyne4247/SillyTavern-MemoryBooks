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
        done: 3, total: 10, remaining: {}, failed: 0, failedFiles: [], reason: 'paused', updatedAt: 1,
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

for (const outcome of ['success', 'failure', 'pause', 'stop']) {
    test('retrying one of two failed chats preserves the other chat and overall progress: ' + outcome, () => {
        const storage = memoryStorage();
        const failed = recordBackfillRun({ ...base,
            result: { completed: 3, total: 8, failed: [{ file: 'A' }, { file: 'B' }] },
            remaining: { A: 2, B: 3 },
        }, storage);
        const result = {
            completed: outcome === 'success' ? 2 : 1, total: 2,
            failed: outcome === 'failure' ? [{ file: 'A' }] : [],
            paused: outcome === 'pause', stopped: outcome === 'stop',
        };
        const retried = recordBackfillRun({ ...base, files: ['A'], resumed: failed, result,
            remaining: { A: 2 - result.completed, B: 3 },
        }, storage);
        assert.deepEqual(retried.files, ['A', 'B']);
        assert.equal(retried.done, outcome === 'success' ? 5 : 4);
        assert.equal(retried.total, 8);
        assert.deepEqual(retried.failedFiles, outcome === 'failure' ? ['B', 'A'] : ['B']);
        assert.equal(retried.failed, retried.failedFiles.length);
        assert.deepEqual(retried.remaining, { A: 2 - result.completed, B: 3 });
        assert.deepEqual(getPausedBackfill(ref.avatarUrl, storage), retried);
        const rest = recordBackfillRun({ ...base, resumed: retried,
            result: { completed: 8 - retried.done, total: 8 - retried.done, failed: [] },
            remaining: { A: 0, B: 0 },
        }, storage);
        assert.equal(rest, null);
        assert.equal(getPausedBackfill(ref.avatarUrl, storage), null);
    });
}

test('a fresh scan updates the work of an unchecked chat and keeps last known counts for missing chats', () => {
    const storage = memoryStorage();
    const files = ['A', 'B', 'C'];
    const failed = recordBackfillRun({ ...base, files,
        result: { completed: 4, total: 10, failed: [{ file: 'A' }, { file: 'B' }, { file: 'C' }] },
        remaining: { A: 2, B: 3, C: 1 },
    }, storage);
    const partial = recordBackfillRun({ ...base, files: ['A'], resumed: failed,
        result: { completed: 2, total: 2, failed: [] }, remaining: { A: 0, B: 4 },
    }, storage);
    assert.deepEqual(partial.files, files);
    assert.equal(partial.done, 6);
    assert.equal(partial.total, 11);
    assert.deepEqual(partial.remaining, { A: 0, B: 4, C: 1 });
    assert.deepEqual(partial.failedFiles, ['B', 'C']);
});

test('legacy paused records carry forward unmeasured work and are upgraded on a partial retry', () => {
    const storage = memoryStorage();
    const legacy = {
        avatarUrl: 'a.png', characterName: 'Ann', origin: 'A', interval: 20, mode: 'both',
        files: ['A', 'B'], done: 3, total: 8, failed: 2, reason: 'failed', updatedAt: 1,
    };
    storage.setItem(BACKFILL_RESUME_KEY, JSON.stringify({ 'a.png': legacy }));
    assert.deepEqual(getPausedBackfill('a.png', storage), legacy);
    const partial = recordBackfillRun({ ...base, files: ['A'], resumed: legacy,
        result: { completed: 2, total: 2, failed: [] },
        remaining: { A: 0 },
    }, storage);
    assert.deepEqual(partial.files, ['A', 'B']);
    assert.equal(partial.done, 5);
    assert.equal(partial.total, 8);
    assert.deepEqual(partial.failedFiles, ['B']);
});
