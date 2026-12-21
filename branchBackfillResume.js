// Copyright (C) 2024–2026 Aiko Hanasaki
// SPDX-License-Identifier: AGPL-3.0-only

// A paused or stopped branch backfill, kept in browser storage until it finishes.
// Only the settings are kept: a resume scans again, so saved entries are never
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
 * Keep or drop the record after a run.
 * resumed: the record this run resumed, if any. Its counts carry over.
 * Returns the record now stored, or null when nothing is left to resume.
 */
export function recordBackfillRun({ ref, interval, mode, files, result, resumed = null, now = Date.now() }, storage) {
    if (!ref?.avatarUrl) return null;
    const done = (resumed?.done || 0) + (result.completed || 0);
    const unfinished = result.paused || result.stopped || result.failed?.length > 0;
    const existing = getPausedBackfill(ref.avatarUrl, storage);
    if (!unfinished) {
        // A finished run only closes a record it covered: same settings and every chat it listed.
        const covered = existing && existing.interval === interval && existing.mode === mode &&
            existing.files.every(file => files.includes(file));
        if (covered) clearPausedBackfill(ref.avatarUrl, storage);
        return covered || !existing ? null : existing;
    }
    const record = {
        avatarUrl: ref.avatarUrl, characterName: String(ref.characterName || ''), origin: String(ref.fileName || ''),
        interval, mode, files: [...files], done, total: Math.max(done, (resumed?.done || 0) + (result.total || 0)),
        failed: result.failed?.length || 0, reason: result.paused ? 'paused' : result.stopped ? (result.reason || 'stopped') : 'failed',
        updatedAt: now,
    };
    const records = readPausedBackfills(storage);
    records[ref.avatarUrl] = record;
    return write(records, storage) ? record : null;
}
