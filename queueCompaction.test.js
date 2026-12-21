// SPDX-License-Identifier: AGPL-3.0-only
import test from 'node:test';
import assert from 'node:assert/strict';
import { compactReport, measureReport, reportLimits, overLimit } from './queueCompaction.js';

const tpl = { key: 'demo', prompt: 'Absolute ceiling for the entire report: 1,500 words.' };
const defaults = { queueDefaults: { enabled: true, tokens: 6000 } };

test('disabled by default, template overrides global limits, word counts are measured', () => {
    assert.equal(reportLimits(tpl, {}), null);
    assert.deepEqual(reportLimits(tpl, defaults), { words: 1500, tokens: 6000 });
    assert.equal(reportLimits(tpl, { ...defaults, queueOverrides: { 'tpl:demo': { enabled: false } } }), null);
    assert.equal(measureReport('one two, три!').words, 3);
    assert.ok(overLimit(measureReport('word '.repeat(1501)), reportLimits(tpl, defaults)));
});

test('one extra request only above the limit, backed up before compaction and remeasured', async () => {
    const calls = [];
    const args = { tpl, original: 'one two three', limits: { words: 2 }, check() {},
        backup: async value => calls.push(value), generate: async () => { calls.push('request'); return 'one two'; } };
    assert.equal(await compactReport({ ...args, original: 'one two' }), 'one two');
    assert.deepEqual(calls, []);
    assert.equal(await compactReport(args), 'one two');
    assert.deepEqual(calls, ['one two three', 'request']);
    for (const draft of ['', 'a b c', 'too long for the limit']) {
        await assert.rejects(compactReport({ ...args, generate: async () => draft }));
    }
    await assert.rejects(compactReport({ ...args, backup: async () => { throw Error('full'); } }), /full/);
    assert.equal(calls.filter(value => value === 'request').length, 1);
});

test('no extra model request after cancellation during backup', async () => {
    let stopped = false;
    let called = false;
    await assert.rejects(compactReport({
        original: 'one two three', limits: { tokens: 2 }, tpl,
        backup: async () => { stopped = true; },
        check: () => { if (stopped) throw Error('cancelled'); },
        generate: async () => { called = true; },
    }), /cancelled/);
    assert.equal(called, false);
});

test('output types do not inherit report limits or each other', async () => {
    const { outputLimits } = await import('./queueCompaction.js');
    const settings = { ...defaults, queueOverrides: { 'type:arc': { enabled: true, words: 170 } } };
    assert.deepEqual(outputLimits('arc', settings), { words: 170, tokens: 0 });
    for (const key of ['memory', 'chapter', 'book', 'legend', 'series', 'epic', 'topic']) {
        assert.equal(outputLimits(key, settings), null);
    }
    assert.deepEqual(reportLimits(tpl, settings), { words: 1500, tokens: 6000 });
});
