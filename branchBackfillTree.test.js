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
    assert.deepEqual([...stop.files].sort(), ['A', 'B', 'C', 'D']);
    assert.deepEqual(stop.units.map(u => [u.kind, u.jobs.length]), [['memory', 4], ['report', 4]]);
    // The trunk is the straight line of the branch that runs furthest.
    assert.equal(stop.lane, tree.lanes.get('A'));
    assert.equal(tree.edges.length, 0);
});

const everyTen = files => files.flatMap(file => [[0, 9], [10, 19], [20, 24], [25, 29]]
    .map(([start, end]) => ({ file, kind: 'memory', start, end })));

test('the furthest branch runs straight, forks alternate sides and families stay on their side', () => {
    const long = { file: 'B', messages: messages('B', 20, 40, A) };
    const tree = layoutBackfillTree([chats[0], chats[1], chats[2], long], everyTen(['A', 'B', 'C', 'D']));
    const lane = file => tree.lanes.get(file);
    // B runs furthest, so the trunk follows it through every fork.
    for (const stop of tree.stops) if (stop.family.includes('B')) assert.equal(stop.lane, lane('B'));
    // D leaves the trunk at 10 and A at 20: they go to opposite sides.
    assert.ok(Math.sign(lane('D') - lane('B')) !== Math.sign(lane('A') - lane('B')));
    const at = end => tree.stops.filter(stop => stop.end === end).map(stop => stop.files.join(''));
    assert.equal(at(9).length, 1);
    assert.equal(at(19).length, 2);
    assert.equal(at(24).length, 3);
    assert.equal(at(29).length, 4);
    assert.equal(tree.rows, 4);
    assert.equal(tree.columns, 4);
    const keys = tree.edges.map(edge => edge.from + '>' + edge.to);
    assert.equal(new Set(keys).size, keys.length);
});

test('earlier forks on one side sit outside later ones, so wires never cross', () => {
    // E forks at 5, D at 10, F at 15 and G at 25, all off the same long trunk T.
    const T = messages('T', 0, 40);
    const fork = (file, at) => ({ file, messages: messages(file, at, 35, T) });
    const list = [{ file: 'T', messages: T }, fork('E', 5), fork('D', 10), fork('F', 15), fork('G', 25)];
    const tree = layoutBackfillTree(list, everyTen(list.map(chat => chat.file)));
    const offset = file => tree.lanes.get(file) - tree.lanes.get('T');
    // Sides alternate in fork order: E right, D left, F right, G left.
    assert.deepEqual(['E', 'D', 'F', 'G'].map(file => Math.sign(offset(file))), [1, -1, 1, -1]);
    // On each side the earlier fork is further out.
    assert.ok(Math.abs(offset('E')) > Math.abs(offset('F')));
    assert.ok(Math.abs(offset('D')) > Math.abs(offset('G')));
    assert.equal(tree.columns, 5);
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
