// Copyright (C) 2024–2026 Aiko Hanasaki
// SPDX-License-Identifier: AGPL-3.0-only
import test from 'node:test';
import assert from 'node:assert/strict';
import { layoutBackfillTree, combinedState } from './branchBackfillTree.js';

const messages = (prefix, shared, length, base = []) => [...base.slice(0, shared),
    ...Array.from({ length: length - shared }, (_, i) => ({ mes: prefix + (shared + i), name: 'N', send_date: shared + i, swipe_id: 0 }))];
const A = messages('A', 0, 30);
const B = messages('B', 20, 30, A);
const C = messages('C', 25, 30, B);
const D = messages('D', 10, 30, A);
// Plan order puts the open chat first, the rest in any order.
const chats = [{ file: 'A', messages: A }, { file: 'D', messages: D }, { file: 'C', messages: C }, { file: 'B', messages: B }];

test('a range several branches share is one stop on their trunk, with one unit per generation', () => {
    const jobs = [];
    for (const file of ['A', 'B', 'C', 'D']) {
        jobs.push({ file, kind: 'memory', start: 0, end: 9 });
        jobs.push({ file, kind: 'report', start: 0, end: 9, title: 'Plot' });
    }
    const tree = layoutBackfillTree(chats, jobs);
    assert.equal(tree.stops.length, 1);
    const [stop] = tree.stops;
    assert.deepEqual(stop.files, ['A', 'B', 'C', 'D'].sort((a, b) => tree.lanes.get(a) - tree.lanes.get(b)));
    assert.deepEqual(stop.units.map(u => [u.kind, u.jobs.length]), [['memory', 4], ['report', 4]]);
    assert.equal(stop.lane, 1.5);
    assert.equal(tree.edges.length, 0);
});

test('nested forks keep each family side by side and split the trunk where the chats part', () => {
    const jobs = [];
    for (const file of ['A', 'B', 'C', 'D']) {
        for (const [start, end] of [[0, 9], [10, 19], [20, 24], [25, 29]]) jobs.push({ file, kind: 'memory', start, end });
    }
    const tree = layoutBackfillTree(chats, jobs);
    // A, B and C stay together; B and C stay next to each other.
    const lane = file => tree.lanes.get(file);
    assert.equal(Math.abs(lane('B') - lane('C')), 1);
    assert.ok(lane('D') === 0 || lane('D') === 3);
    const at = end => tree.stops.filter(stop => stop.end === end).map(stop => stop.files.join(''));
    assert.deepEqual(at(9), ['ABCD'.split('').sort((a, b) => lane(a) - lane(b)).join('')]);
    assert.equal(at(19).length, 2);
    assert.equal(at(24).length, 3);
    assert.equal(at(29).length, 4);
    assert.equal(tree.rows, 4);
    // Every chat walks one path down the tree with no repeated wire.
    const keys = tree.edges.map(edge => edge.from + '>' + edge.to);
    assert.equal(new Set(keys).size, keys.length);
    assert.equal(tree.edges.filter(edge => edge.from === tree.stops[0].key).length, 2);
});

test('only chats in the run get a lane, and a separate copy sits in its own last row', () => {
    const jobs = [{ file: 'B', kind: 'memory', start: 0, end: 9 }, { file: 'D', kind: 'split' }];
    const tree = layoutBackfillTree(chats, jobs);
    assert.deepEqual([...tree.lanes.keys()].sort(), ['B', 'D']);
    const copy = tree.stops.find(stop => stop.split);
    assert.equal(copy.row, 1);
    assert.equal(copy.end, null);
    // A shared range lists only the chats in the run.
    assert.deepEqual([...tree.stops[0].family].sort(), ['B', 'D']);
});

test('combined state', () => {
    assert.equal(combinedState([]), 'pending');
    assert.equal(combinedState(['done', 'running']), 'running');
    assert.equal(combinedState(['done', 'failed', 'running']), 'failed');
    assert.equal(combinedState(['done', 'done']), 'done');
    assert.equal(combinedState(['done', 'pending']), 'partial');
});
