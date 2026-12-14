// Copyright (C) 2024–2026 Aiko Hanasaki
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Job queue persistence and grouping.
 *
 * Persistence: side prompt jobs carry a full snapshot of what they will send and save, so they can
 * be written to browser storage and run again after the page is reloaded. Other job types read
 * live chat state while they run and are not persisted.
 *
 * Grouping: many runs of the same side prompt (for example a catch-up) are shown as one card.
 */

export const JOB_QUEUE_STORAGE_VERSION = 1;

/** Job types whose queued runs survive a reload. */
export const PERSISTED_JOB_TYPES = new Set(['sidePrompt', 'sidePromptBatch']);

/**
 * Job types that may resume a run that was in flight when the page closed. A batch saves its
 * items one lorebook at a time, so a half-finished batch cannot tell which items were saved.
 */
const RESUMABLE_RUNNING_TYPES = new Set(['sidePrompt']);

function clonePlain(value) {
    if (value === undefined) return undefined;
    return JSON.parse(JSON.stringify(value));
}

/**
 * Returns the connection without its API key. A stripped key is looked up again from the saved
 * Memory Books profiles when the job runs, so keys are never written to browser storage.
 */
export function stripConnectionSecret(conn) {
    if (!conn || typeof conn !== 'object' || !conn.apiKey) return conn;
    return { ...conn, apiKey: null, apiKeyStripped: true };
}

/**
 * The API key for a stored connection, taken only from the Memory Books profile it came from
 * (conn.profileKey). That profile must still use the stored provider and endpoint, so a key is
 * never sent somewhere it was not saved for.
 * @param {object} conn stored connection, without its key
 * @param {object[]} profiles saved Memory Books profiles
 * @param {(api: string) => string} normalizeApi
 * @returns {{ apiKey: string, reason: ''|'missing'|'changed' }}
 */
export function findStrippedConnectionKey(conn, profiles = [], normalizeApi = api => String(api || '')) {
    const profileKey = String(conn?.profileKey || '').trim();
    const profile = profileKey
        ? (Array.isArray(profiles) ? profiles : []).find(item => String(item?.profileKey || '').trim() === profileKey)
        : null;
    const saved = profile?.connection;
    if (!saved?.apiKey) return { apiKey: '', reason: 'missing' };
    if (normalizeApi(saved.api) !== normalizeApi(conn.api)
        || String(saved.endpoint || '') !== String(conn.endpoint || '')) {
        return { apiKey: '', reason: 'changed' };
    }
    return { apiKey: String(saved.apiKey), reason: '' };
}

function sanitizePayload(type, payload) {
    const copy = clonePlain(payload || {});
    if (type === 'sidePrompt' && copy.conn) copy.conn = stripConnectionSecret(copy.conn);
    if (type === 'sidePromptBatch' && Array.isArray(copy.items)) {
        copy.items = copy.items.map(item => ({ ...item, conn: stripConnectionSecret(item.conn) }));
    }
    return copy;
}

/**
 * The stored form of a job, or null when it cannot be stored.
 * @param {object} job
 * @param {{ wasRunning?: boolean }} options
 */
export function serializeJobForStorage(job, { wasRunning = false } = {}) {
    const type = String(job?.type || '');
    if (!PERSISTED_JOB_TYPES.has(type)) return null;
    if (wasRunning && !RESUMABLE_RUNNING_TYPES.has(type)) return null;
    const stored = {
        id: String(job.id || ''),
        chatKey: String(job.chatKey || ''),
        chatRef: clonePlain(job.chatRef || null),
        type,
        state: String(job.state || 'queued'),
        title: String(job.title || ''),
        detail: String(wasRunning ? (job.initialDetail || job.detail || '') : (job.detail || '')),
        initialDetail: String(job.initialDetail ?? job.detail ?? ''),
        lorebookName: String(job.lorebookName || ''),
        range: clonePlain(job.range || null),
        payload: sanitizePayload(type, job.payload),
        chatTitle: String(job.chatTitle || ''),
        characterName: String(job.characterName || ''),
        parentJobId: String(job.parentJobId || ''),
        parentJobOrder: job.parentJobOrder ?? null,
        createdAt: Number(job.createdAt || 0),
        startedAt: Number(job.startedAt || 0),
        finishedAt: Number(job.finishedAt || 0),
        notBefore: Number(job.notBefore || 0),
        queueSequence: Number(job.queueSequence || 0),
        error: job.error ? { message: String(job.error.message || '') } : null,
    };
    if (wasRunning) {
        // Its save may have landed before the page closed; the executor checks before running it again.
        stored.payload.resumedFromRunningAt = Number(job.startedAt || job.updatedAt || Date.now());
        stored.state = 'queued';
    }
    return stored;
}

/**
 * Builds the stored queue for every chat.
 * A lane can have several pauses, in lane order; each is stored as its own entry, in that order.
 * A pause with no runs of its own is kept while a later pause of its lane is stored, because it
 * keeps that later pause waiting until its run is retried or skipped.
 * @param {Iterable<[string, {running: object[], queue: object[], heldLanes: Map<string, Array<{blockerId: string, jobs: object[]}>>, recentHistory: object[]}]>} stores
 */
export function buildPersistedQueue(stores, now = Date.now()) {
    const result = { version: JOB_QUEUE_STORAGE_VERSION, savedAt: now, stores: {} };
    for (const [chatKey, store] of stores) {
        const jobs = [
            ...(store.running || []).filter(job => !job.cancelled).map(job => serializeJobForStorage(job, { wasRunning: true })),
            ...(store.queue || []).map(job => serializeJobForStorage(job)),
        ].filter(Boolean);
        const heldLanes = [];
        for (const [lane, segments] of (store.heldLanes || new Map()).entries()) {
            const laneEntries = [];
            for (const segment of Array.isArray(segments) ? segments : [segments]) {
                const blocker = (store.recentHistory || []).find(job => job.id === segment?.blockerId);
                laneEntries.push({
                    lane,
                    blocker: blocker ? serializeJobForStorage(blocker) : null,
                    jobs: (segment?.jobs || []).map(job => serializeJobForStorage(job)).filter(Boolean),
                });
            }
            // Leading pauses are kept only for the runs paused behind them.
            while (laneEntries.length > 0 && laneEntries[laneEntries.length - 1].jobs.length === 0) laneEntries.pop();
            heldLanes.push(...laneEntries);
        }
        const pauses = [...(store.pauses || [])];
        if (!jobs.length && !heldLanes.length && !pauses.length) continue;
        result.stores[chatKey] = { jobs, heldLanes, pauses };
    }
    return result;
}

/** Whether a stored queue is one this version can read. */
export function isReadablePersistedQueue(value) {
    return Boolean(value && typeof value === 'object'
        && value.version === JOB_QUEUE_STORAGE_VERSION
        && value.stores && typeof value.stores === 'object');
}

/** Number of jobs in a stored queue. */
export function countPersistedJobs(value) {
    if (!isReadablePersistedQueue(value)) return 0;
    return Object.values(value.stores).reduce((sum, store) => (
        sum + (store.jobs?.length || 0) + (store.heldLanes || []).reduce((n, lane) => n + (lane.jobs?.length || 0), 0)
    ), 0);
}

/** Ids of every job in a stored queue, the blockers of its paused lanes included. */
export function listPersistedJobIds(value) {
    if (!isReadablePersistedQueue(value)) return [];
    const ids = [];
    for (const store of Object.values(value.stores)) {
        for (const job of store.jobs || []) if (job?.id) ids.push(job.id);
        for (const lane of store.heldLanes || []) {
            if (lane?.blocker?.id) ids.push(lane.blocker.id);
            for (const job of lane?.jobs || []) if (job?.id) ids.push(job.id);
        }
    }
    return ids;
}

/**
 * Groups job rows for display. Rows that share a key become one group placed where its first
 * row would be. A tracker keeps its controls even for a single run.
 * @param {object[]} rows rows in display order
 * @param {{ keyFor: (row: object) => string, canGroup: (row: object) => boolean }} options
 * @returns {Array<{kind: 'job', job: object} | {kind: 'group', key: string, jobs: object[]}>}
 */
export function groupJobRows(rows = [], { keyFor, canGroup }) {
    const members = new Map();
    for (const row of rows) {
        if (!canGroup(row)) continue;
        const key = keyFor(row);
        if (!key) continue;
        if (!members.has(key)) members.set(key, []);
        members.get(key).push(row);
    }
    const out = [];
    const placed = new Set();
    for (const row of rows) {
        const key = canGroup(row) ? keyFor(row) : '';
        const group = key ? members.get(key) : null;
        if (!group || (group.length < 2 && !row.laneKey)) {
            out.push({ kind: 'job', job: row });
            continue;
        }
        if (placed.has(key)) continue;
        placed.add(key);
        out.push({ kind: 'group', key, jobs: group });
    }
    return out;
}

const IN_FLIGHT_STATES = new Set(['running', 'capturing_scene', 'assembling_prompt', 'generating', 'compacting', 'awaiting_approval', 'needs_review', 'saving', 'post_save']);

/**
 * Counts a group's rows by state and picks the one to show on the card: the run in flight, else
 * the next queued run, else the next paused run, else the most recent.
 * @param {object[]} jobs rows of one group, in queue order
 */
export function summarizeJobGroup(jobs = []) {
    const counts = { running: 0, queued: 0, held: 0, completed: 0, failed: 0, canceled: 0, other: 0 };
    for (const job of jobs) {
        const state = String(job.state || '');
        if (IN_FLIGHT_STATES.has(state)) counts.running++;
        else if (state === 'queued') counts.queued++;
        else if (state === 'held') counts.held++;
        else if (state === 'completed') counts.completed++;
        else if (state === 'failed' || state === 'blocked') counts.failed++;
        else if (state === 'canceled' || state === 'skipped') counts.canceled++;
        else counts.other++;
    }
    const byRangeStart = (a, b) => (Number(a.range?.sceneStart ?? Infinity) - Number(b.range?.sceneStart ?? Infinity))
        || (Number(a.createdAt || 0) - Number(b.createdAt || 0));
    const pick = predicate => jobs.filter(predicate).sort(byRangeStart)[0] || null;
    const current = pick(job => IN_FLIGHT_STATES.has(String(job.state || '')))
        || pick(job => job.state === 'queued')
        || pick(job => job.state === 'held')
        || jobs[0]
        || null;
    return { counts, current, total: jobs.length };
}
