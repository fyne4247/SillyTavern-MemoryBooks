// Copyright (C) 2024–2026 Aiko Hanasaki
// SPDX-License-Identifier: AGPL-3.0-only

import { sharedMessageCount } from './branchCatchup.js';

/**
 * Order chats so every family of branches sits side by side: split a group at its
 * earliest fork, keep each side together, and keep the plan's order within a level.
 */
function laneOrder(files, shared) {
    if (files.length < 2) return files;
    let fork = Infinity;
    for (const a of files) for (const b of files) if (a !== b) fork = Math.min(fork, shared(a, b));
    const groups = [];
    for (const file of files) {
        const group = groups.find(g => shared(g[0], file) > fork);
        if (group) group.push(file);
        else groups.push([file]);
    }
    // Every chat shares exactly the fork: nothing more to split.
    if (groups.length === 1) return files;
    return groups.flatMap(group => laneOrder(group, shared));
}

/**
 * Lay out a backfill's jobs as a branch tree, one stop per place where work happens.
 * A stop is the range end reached by one set of chats that still share that history,
 * so a range several branches need is drawn once, on their shared trunk.
 *
 * chats: [{ file, messages }] in plan order. jobs: [{ file, kind, start, end, title }],
 * indexed as the run indexes them. Returns lanes (file -> column), stops in row order
 * (key, row, lane, end, files that work there, units: one per predicted generation,
 * each with the job indexes it feeds), edges between the stops of each chat, and the
 * number of columns and rows.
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
    const order = laneOrder(planned, shared);
    const lanes = new Map(order.map((file, i) => [file, i]));

    const stops = new Map();
    jobs.forEach((job, index) => {
        if (!lanes.has(job.file)) return;
        const split = job.kind === 'split';
        // The chats that still have this job's range in common with it.
        const family = split ? [job.file] : order.filter(file => shared(job.file, file) > job.end);
        const key = split ? 'split\n' + job.file : family.join('\n') + '\n' + job.end;
        let stop = stops.get(key);
        if (!stop) {
            const lane = family.reduce((sum, file) => sum + lanes.get(file), 0) / family.length;
            stop = { key, lane, end: split ? null : job.end, split, family, files: [], units: [] };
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

    // Rows follow range ends; copies with no range go last.
    const ends = [...new Set([...stops.values()].filter(s => !s.split).map(s => s.end))].sort((a, b) => a - b);
    const list = [...stops.values()];
    for (const stop of list) {
        stop.row = stop.split ? ends.length : ends.indexOf(stop.end);
        stop.files.sort((a, b) => lanes.get(a) - lanes.get(b));
        // Memories first, then side prompts by name.
        stop.units.sort((a, b) => Number(a.kind !== 'memory') - Number(b.kind !== 'memory') || a.title.localeCompare(b.title));
    }
    list.sort((a, b) => a.row - b.row || a.lane - b.lane);

    const edges = [];
    const seen = new Set();
    for (const file of order) {
        const path = list.filter(stop => stop.files.includes(file));
        for (let i = 1; i < path.length; i++) {
            const key = path[i - 1].key + '\n\n' + path[i].key;
            if (seen.has(key)) continue;
            seen.add(key);
            edges.push({ from: path[i - 1].key, to: path[i].key });
        }
    }
    const rows = list.length ? Math.max(...list.map(stop => stop.row)) + 1 : 0;
    return { lanes, stops: list, edges, columns: order.length, rows };
}

/** One state for several jobs: failed beats running beats waiting; done only when all are. */
export function combinedState(states) {
    if (!states.length) return 'pending';
    if (states.includes('failed')) return 'failed';
    if (states.includes('running')) return 'running';
    if (states.every(state => state === 'done')) return 'done';
    return states.some(state => state === 'done') ? 'partial' : 'pending';
}
