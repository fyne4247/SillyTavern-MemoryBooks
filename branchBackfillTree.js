// Copyright (C) 2024–2026 Aiko Hanasaki
// SPDX-License-Identifier: AGPL-3.0-only

import { sharedMessageCount } from './branchCatchup.js';

/**
 * The fork tree of the chats: each node is a set of chats over the messages they all
 * share, split where the first of them parts. A single chat is a leaf that runs on.
 */
function forkTree(files, shared, length) {
    let fork = Infinity;
    for (const a of files) for (const b of files) if (a !== b) fork = Math.min(fork, shared(a, b));
    const node = { files, fork, reach: Math.max(...files.map(length)), children: [] };
    if (files.length < 2) return node;
    const groups = [];
    for (const file of files) {
        const group = groups.find(g => shared(g[0], file) > fork);
        if (group) group.push(file);
        else groups.push([file]);
    }
    node.children = groups.map(group => forkTree(group, shared, length));
    return node;
}

/**
 * Columns as TimelinesPlus lays them out: the branch that runs furthest continues
 * straight down, every other branch peels off to a side, forks off the trunk alternate
 * sides, descendants stay on their branch's side, and the straight path is walked first
 * so later forks take the inner columns and earlier forks the outer ones. Nothing crosses.
 */
function assignLanes(root) {
    const laneOf = new Map();
    let left = 0;
    let right = 0;
    let nextSide = 1;
    const stack = [{ node: root, side: 0 }];
    while (stack.length) {
        const { node, side } = stack.pop();
        const lane = side === 0 ? 0 : side > 0 ? ++right : --left;
        let current = node;
        while (current) {
            laneOf.set(current, lane);
            // The furthest-reaching branch continues; a tie keeps the plan's order.
            const continuation = current.children.reduce((best, child) => (!best || child.reach > best.reach ? child : best), null);
            for (const child of current.children) {
                if (child === continuation) continue;
                stack.push({ node: child, side: side || nextSide });
                if (!side) nextSide *= -1;
            }
            current = continuation;
        }
    }
    for (const [node, lane] of laneOf) laneOf.set(node, lane - left);
    return { laneOf, columns: right - left + 1 };
}

/**
 * Lay out a backfill's jobs as a branch tree that reads left to right, one stop per place
 * where work happens. A stop is the range end reached by one set of chats that still share
 * that history, so a range several branches need is drawn once, on their shared trunk.
 *
 * chats: [{ file, messages }] in plan order. jobs: [{ file, kind, start, end, title }],
 * indexed as the run indexes them. Returns:
 * - lanes: file -> lane of its own line; laneCount: how many lanes.
 * - root: the lane of message 0, where every chat starts.
 * - stops in message order: key, lane, at (message), end (null for a copy), files that
 *   work there, units (one per predicted generation, each with the job indexes it feeds).
 * - segments: { lane, from, to, work } the stretch of history each lane draws. work is
 *   the first message with work to do; before it, the history is already saved.
 * - forks: { from, to, at } where a lane leaves its parent's lane, at the last shared message.
 * - marks: every message that has a place on the axis, in order.
 */
export function layoutBackfillTree(chats, jobs) {
    const byFile = new Map(chats.map(chat => [chat.file, chat]));
    const files = [...new Set(jobs.map(job => job.file))].filter(file => byFile.has(file));
    // Plan order, so the open chat stays first.
    const planned = chats.map(chat => chat.file).filter(file => files.includes(file));
    const cache = new Map();
    const shared = (a, b) => {
        if (a === b) return Infinity;
        const key = a < b ? a + '\n' + b : b + '\n' + a;
        if (!cache.has(key)) cache.set(key, sharedMessageCount(byFile.get(a).messages, byFile.get(b).messages));
        return cache.get(key);
    };
    const last = file => Math.max(0, byFile.get(file).messages.length - 1);
    const tree = planned.length ? forkTree(planned, shared, file => byFile.get(file).messages.length) : null;
    const { laneOf, columns } = tree ? assignLanes(tree) : { laneOf: new Map(), columns: 0 };
    // Every set of chats that shares a stretch of history has one lane.
    const laneOfFamily = new Map([...laneOf].map(([node, lane]) => [[...node.files].sort().join('\n'), lane]));
    const lanes = new Map([...laneOf].filter(([node]) => node.files.length === 1).map(([node, lane]) => [node.files[0], lane]));
    const order = [...planned].sort((a, b) => lanes.get(a) - lanes.get(b));

    const stops = new Map();
    jobs.forEach((job, index) => {
        if (!lanes.has(job.file)) return;
        const split = job.kind === 'split';
        // The chats that still have this job's range in common with it.
        const family = split ? [job.file] : order.filter(file => shared(job.file, file) > job.end);
        const key = split ? 'split\n' + job.file : family.join('\n') + '\n' + job.end;
        let stop = stops.get(key);
        if (!stop) {
            const lane = laneOfFamily.get([...family].sort().join('\n')) ?? lanes.get(job.file);
            // A copy with no range of its own sits at the end of its chat.
            stop = { key, lane, at: split ? last(job.file) : job.end, end: split ? null : job.end, split, family, files: [], units: [] };
            stops.set(key, stop);
        }
        if (!stop.files.includes(job.file)) stop.files.push(job.file);
        const unitKey = job.kind + '\n' + (job.title || '') + '\n' + (job.start ?? '');
        let unit = stop.units.find(u => u.key === unitKey);
        if (!unit) {
            unit = { key: unitKey, kind: job.kind, title: job.title || '', start: job.start, end: job.end, jobs: [] };
            stop.units.push(unit);
        }
        unit.jobs.push(index);
    });
    const list = [...stops.values()];
    for (const stop of list) {
        stop.files.sort((a, b) => lanes.get(a) - lanes.get(b));
        // Memories first, then side prompts by name.
        stop.units.sort((a, b) => Number(a.kind !== 'memory') - Number(b.kind !== 'memory') || a.title.localeCompare(b.title));
    }
    list.sort((a, b) => a.at - b.at || a.lane - b.lane);

    // Each family draws its stretch: from where it leaves its parent to where it splits or ends.
    const segments = [];
    const forks = [];
    const walk = (node, parent) => {
        const lane = laneOf.get(node);
        const from = parent ? Math.max(0, parent.fork - 1) : 0;
        const to = node.children.length ? Math.max(from, node.fork - 1) : Math.max(from, ...node.files.map(last));
        const starts = list.filter(stop => stop.lane === lane && stop.at > from && stop.at <= to)
            .flatMap(stop => stop.units.map(unit => unit.start ?? stop.at));
        const work = starts.length ? Math.max(from, Math.min(...starts)) : to;
        segments.push({ lane, from, to, work });
        if (parent && laneOf.get(parent) !== lane) forks.push({ from: laneOf.get(parent), to: lane, at: from });
        for (const child of node.children) walk(child, node);
    };
    if (tree) walk(tree, null);
    const marks = [...new Set([0, ...list.map(stop => stop.at), ...segments.flatMap(s => [s.from, s.to])])].sort((a, b) => a - b);
    return { lanes, laneCount: columns, root: tree ? laneOf.get(tree) : 0, stops: list, segments, forks, marks };
}

/**
 * Horizontal places for the marks: proportional to the message number, but never closer
 * than gap, so close range ends do not overlap. Returns message -> x.
 */
export function placeMarks(marks, { scale, gap, start = 0 }) {
    const at = new Map();
    let previous = -Infinity;
    for (const mark of marks) {
        const x = Math.max(start + mark * scale, previous + gap);
        at.set(mark, x);
        previous = x;
    }
    return at;
}

/** Place a boundary between axis marks without introducing another minimum gap. */
export function markPosition(positions, message) {
    if (positions.has(message)) return positions.get(message);
    let previous;
    for (const [mark, x] of positions) {
        if (mark > message) {
            if (!previous) return x;
            const [before, left] = previous;
            return left + (x - left) * (message - before) / (mark - before);
        }
        previous = [mark, x];
    }
    return previous?.[1] ?? 0;
}

/** One state for several jobs: failed beats running beats waiting; done only when all are. */
export function combinedState(states) {
    if (!states.length) return 'pending';
    if (states.includes('failed')) return 'failed';
    if (states.includes('running')) return 'running';
    if (states.every(state => state === 'done')) return 'done';
    return states.some(state => state === 'done') ? 'partial' : 'pending';
}
