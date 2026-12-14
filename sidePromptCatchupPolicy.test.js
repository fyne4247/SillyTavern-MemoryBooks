// Copyright (C) 2024–2026 Aiko Hanasaki
// SPDX-License-Identifier: AGPL-3.0-only

import test from 'node:test';
import assert from 'node:assert/strict';
import { buildSidePromptCatchupChunks, collectMemoryCatchupRanges, parseSidePromptCatchupArgs } from './sidePromptCatchupPolicy.js';

const chatOf = (count, hidden = []) => Array.from({ length: count }, (_, i) => ({ is_system: hidden.includes(i) }));

test('splits a range into full intervals and reports what is left over', () => {
    const { chunks, remainder } = buildSidePromptCatchupChunks(chatOf(25), 0, 24, 10);
    assert.deepEqual(chunks.map(c => [c.start, c.end]), [[0, 9], [10, 19]]);
    assert.equal(remainder, 5);
});

test('hidden messages do not count toward an interval', () => {
    const { chunks } = buildSidePromptCatchupChunks(chatOf(12, [3, 4]), 0, 11, 5);
    assert.deepEqual(chunks.map(c => [c.start, c.end, c.visible]), [[0, 6, 5], [7, 11, 5]]);
});

test('can include the shorter last chunk', () => {
    const { chunks, remainder } = buildSidePromptCatchupChunks(chatOf(25), 5, 24, 10, { includeRemainder: true });
    assert.deepEqual(chunks.map(c => [c.start, c.end]), [[5, 14], [15, 24]]);
    assert.equal(remainder, 0);
    const tail = buildSidePromptCatchupChunks(chatOf(25), 3, 24, 10, { includeRemainder: true });
    assert.deepEqual(tail.chunks.map(c => [c.start, c.end]), [[3, 12], [13, 22], [23, 24]]);
});

test('an end past the chat is clamped and an empty range gives no chunks', () => {
    assert.deepEqual(buildSidePromptCatchupChunks(chatOf(5), 0, 99, 5).chunks.map(c => [c.start, c.end]), [[0, 4]]);
    assert.deepEqual(buildSidePromptCatchupChunks(chatOf(5), 5, 4, 5).chunks, []);
});

test('parses bare and quoted names with an optional range', () => {
    assert.deepEqual(parseSidePromptCatchupArgs(''), { name: '', range: null, interval: null, error: null });
    assert.deepEqual(parseSidePromptCatchupArgs('Assess'), { name: 'Assess', range: null, interval: null, error: null });
    assert.deepEqual(parseSidePromptCatchupArgs('"Scene Tracker" 10-200'), { name: 'Scene Tracker', range: { start: 10, end: 200 }, interval: null, error: null });
    assert.deepEqual(parseSidePromptCatchupArgs('0-50'), { name: '', range: { start: 0, end: 50 }, interval: null, error: null });
    assert.equal(parseSidePromptCatchupArgs('Assess 50-10').error, 'range');
});

test('reads interval=N written anywhere in the text', () => {
    assert.deepEqual(parseSidePromptCatchupArgs('1-200 interval=10'), { name: '', range: { start: 1, end: 200 }, interval: 10, error: null });
    assert.deepEqual(parseSidePromptCatchupArgs('Assess interval=10 1-200'), { name: 'Assess', range: { start: 1, end: 200 }, interval: 10, error: null });
    assert.deepEqual(parseSidePromptCatchupArgs('interval=5 "Scene Tracker"'), { name: 'Scene Tracker', range: null, interval: 5, error: null });
    assert.equal(parseSidePromptCatchupArgs('1-200 interval=0').error, 'interval');
    assert.equal(parseSidePromptCatchupArgs('1-200 interval=abc').error, 'interval');
});

test('after-memory catch-up uses the ranges of this chat\'s memories past the checkpoint', () => {
    const memory = (start, end, chatId) => ({ stmemorybooks: true, STMB_start: start, STMB_end: end, ...(chatId ? { STMB_chatId: chatId } : {}) });
    const entries = [
        memory(20, 29, 'A'), memory(0, 9, 'A'), memory(10, 19), memory(30, 39, 'B'),
        memory(10, 19), { STMB_start: 40, STMB_end: 49 }, { stmemorybooks: true, comment: 'no range' }, memory(40, 49, 'A'),
    ];
    assert.deepEqual(collectMemoryCatchupRanges(entries, { chatId: 'A', start: 10, end: 99 }), [{ start: 10, end: 19 }, { start: 20, end: 29 }, { start: 40, end: 49 }]);
    assert.deepEqual(collectMemoryCatchupRanges(entries, { chatId: 'A', start: 0, end: 29 }), [{ start: 0, end: 9 }, { start: 10, end: 19 }, { start: 20, end: 29 }]);
});

test('nested memories never rewind the checkpoint', () => {
    const memories = [[0, 20], [5, 10]].map(([STMB_start, STMB_end]) => ({ stmemorybooks: true, STMB_start, STMB_end }));
    assert.deepEqual(collectMemoryCatchupRanges(memories).map(range => range.end), [10, 20]);
});
