// Copyright (C) 2024–2026 Aiko Hanasaki
// SPDX-License-Identifier: AGPL-3.0-only

// A paused or stopped branch backfill, kept in browser storage until it finishes.
// Settings and progress counts are kept: a resume scans again, so saved entries are never
// planned twice and edits made in the meantime are planned around.
export const BACKFILL_RESUME_KEY = 'STMemoryBooks_branchBackfillPaused';
const MODES = ['both', 'memories', 'sideprompts'];

function storageOf(storage) {
    if (storage) return storage;
    try {
        return globalThis.localStorage || null;
    } catch {
        return null;
    }
}

function valid(record) {
    return !!record && typeof record === 'object' && typeof record.avatarUrl === 'string' && !!record.avatarUrl &&
        Number.isSafeInteger(record.interval) && record.interval >= 1 && MODES.includes(record.mode) &&
        Array.isArray(record.files) && record.files.length > 0 && record.files.every(file => typeof file === 'string') &&
        (record.failedFiles === undefined || (Array.isArray(record.failedFiles) && record.failedFiles.every(file => typeof file === 'string'))) &&
        Number.isSafeInteger(record.done) && record.done >= 0 && Number.isSafeInteger(record.total) && record.total >= record.done;
}

/** Paused backfills keyed by character avatar. Invalid entries are dropped. */
export function readPausedBackfills(storage) {
    const store = storageOf(storage);
    if (!store) return {};
    try {
        const parsed = JSON.parse(store.getItem(BACKFILL_RESUME_KEY) || '{}');
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
        return Object.fromEntries(Object.entries(parsed).filter(([key, record]) => valid(record) && record.avatarUrl === key));
    } catch {
        return {};
    }
}

function write(records, storage) {
    const store = storageOf(storage);
    if (!store) return false;
    try {
        if (Object.keys(records).length) store.setItem(BACKFILL_RESUME_KEY, JSON.stringify(records));
        else store.removeItem(BACKFILL_RESUME_KEY);
        return true;
    } catch {
        return false;
    }
}

export function getPausedBackfill(avatarUrl, storage) {
    return readPausedBackfills(storage)[avatarUrl] || null;
}

export function clearPausedBackfill(avatarUrl, storage) {
    const records = readPausedBackfills(storage);
    if (!records[avatarUrl]) return false;
    delete records[avatarUrl];
    return write(records, storage);
}

/**
 * Work outside the current selection. A fresh scan's counts take precedence over
 * the previous record. For a missing or blocked chat, keep its last known count.
 * Older records only have an aggregate count, so retain any unallocated remainder
 * of that count if there are still chats whose work cannot be measured.
 */
export function unselectedBackfillWork(resumed, files, planned, remaining = {}) {
    const unselected = (resumed?.files || []).filter(file => !files.includes(file));
    let total = 0;
    let unknown = false;
    for (const file of unselected) {
        const count = Object.hasOwn(remaining, file) ? remaining[file]
            : Object.hasOwn(resumed.remaining || {}, file) ? resumed.remaining[file] : undefined;
        if (Number.isSafeInteger(count) && count >= 0) total += count;
        else unknown = true;
    }
    if (unknown) total = Math.max(total, resumed.total - resumed.done - planned);
    return { files: unselected, total };
}

/** Build the record even if browser storage is unavailable, so the popup can retry. */
export function pendingBackfillRecord({ ref, interval, mode, files, result, resumed = null, remaining = {}, now = Date.now() }) {
    if (!ref?.avatarUrl) return null;
    const done = (resumed?.done || 0) + (result.completed || 0);
    const other = unselectedBackfillWork(resumed, files, result.total || 0, remaining);
    const listed = [...new Set([...(resumed?.files || []), ...files])];
    const priorFailures = resumed?.failedFiles || (resumed?.reason === 'failed' ? other.files : []);
    const failedFiles = [...new Set([
        ...priorFailures.filter(file => other.files.includes(file)),
        ...(result.failed || []).map(item => item.file),
    ])];
    const unfinished = result.paused || result.stopped || failedFiles.length > 0 || other.files.length > 0;
    if (!unfinished) return null;
    const counts = { ...resumed?.remaining, ...remaining };
    return {
        avatarUrl: ref.avatarUrl, characterName: String(ref.characterName || ''), origin: String(ref.fileName || ''),
        interval, mode, files: listed, done, total: done + Math.max(0, (result.total || 0) - (result.completed || 0)) + other.total,
        remaining: Object.fromEntries(listed.filter(file => Object.hasOwn(counts, file)).map(file => [file, counts[file]])),
        failed: failedFiles.length, failedFiles,
        reason: result.paused ? 'paused' : result.stopped ? (result.reason || 'stopped') : failedFiles.length ? 'failed' : 'paused',
        updatedAt: now,
    };
}

/**
 * Keep or drop the record after a run.
 * resumed: the record this run resumed, if any. Its counts carry over.
 * Returns the record now stored, or null when nothing is left to resume.
 */
export function recordBackfillRun(args, storage) {
    const { ref, interval, mode, files } = args;
    if (!ref?.avatarUrl) return null;
    const record = pendingBackfillRecord(args);
    if (!record) {
        const existing = getPausedBackfill(ref.avatarUrl, storage);
        // A finished run only closes a record it covered: same settings and every chat it listed.
        const covered = existing && existing.interval === interval && existing.mode === mode &&
            existing.files.every(file => files.includes(file));
        if (covered) clearPausedBackfill(ref.avatarUrl, storage);
        return covered || !existing ? null : existing;
    }
    const records = readPausedBackfills(storage);
    records[ref.avatarUrl] = record;
    return write(records, storage) ? record : null;
}
