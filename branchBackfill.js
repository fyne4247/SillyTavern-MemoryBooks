// Copyright (C) 2024–2026 Aiko Hanasaki
// SPDX-License-Identifier: AGPL-3.0-only

import {
    branchBookMarker, branchBookOwner, branchBookBinding, branchBookNameCandidates, resolveBranchBookName, acceptsBranchBinding,
    applyBranchAttachment,
    sharedMessageCount, inheritBranchBook, getReportCheckpointEnd, isCurrentReport, nextBranchBookName,
} from './branchCatchup.js';
import { cloneLorebookForBranch, collectKnownBranchNames } from './branchLorebooks.js';
import { fingerprintRollbackChatPrefix as prefix, fingerprintRollbackEntry as fingerprint,
    getRollbackEntryRange, isRollbackBaseMemory } from './memoryRollback.js';
import { buildSidePromptCatchupChunks } from './sidePromptCatchupPolicy.js';
import { resolveSidePromptHistory } from './sidePromptHistory.js';
import { getSidePromptRegenerationSnapshot } from './memoryRegeneration.js';

const fileId = row => String(row?.file_name || '').replace(/\.jsonl$/i, '');
const currentBook = (chat, manual) => branchBookBinding(chat.meta, manual);
const failure = reason => Object.assign(new Error(reason), { backfillReason: reason });
const rangeOrder = (a, b) => a.end - b.end || a.start - b.start;

// A new branch may still point at an ancestor's book or have no binding yet.
// Never turn those temporary bindings into writes to the original book.
function bookOwner(book, ref) {
    const owners = new Set();
    for (const entry of Object.values(book.entries)) {
        // Chat filenames are local to a character. Use the full identity
        // whenever it is available, including before copying a shared book.
        const history = entry.STMB_sidePromptHistory;
        if (history && (!history.chatId || history.chatKey !== JSON.stringify(['character', ref.avatarUrl, history.chatId]))) {
            throw failure('book');
        }
        for (const id of [entry.STMB_chatId, history?.chatId, entry.STMB_sidePromptRegeneration?.chatId]) {
            if (id) owners.add(id);
        }
        if (isRollbackBaseMemory(entry) && (!entry.STMB_chatId || !getRollbackEntryRange(entry))) throw failure('book');
    }
    if (owners.size > 1) throw failure('book');
    return [...owners][0];
}

function bindingUsers(rows, name) {
    // A different chat may still rely on this book when it changes mode or
    // writes a report to a custom target. Never write through that reference.
    return rows.filter(row => {
        const meta = row.chat_metadata || {};
        return branchBookBinding(meta, false) === name || branchBookBinding(meta, true) === name ||
            Object.values(meta.STMemoryBooks?.sidePromptLorebookOverrides || {}).includes(name);
    }).map(fileId).sort();
}

function branchSettings(meta, manual) {
    const markers = meta.STMemoryBooks || {};
    return fingerprint({
        binding: branchBookBinding(meta, manual), main: meta.main_chat, persona: meta.persona,
        narrator: !!markers.narratorMode?.enabled, attachments: markers.branchCatchupAttachedBooks,
        boundary: markers.highestMemoryProcessed ?? -1, manualBoundary: !!markers.highestMemoryProcessedManuallySet,
        profile: markers.memoryProfileKey, context: markers.contextSettingKey,
        set: markers.sidePromptAfterMemorySetKey, targets: markers.sidePromptLorebookOverrides,
        copies: markers.branchLorebookCopies,
    });
}

function sameChat(chat, next, manual) {
    // SillyTavern assigns an integrity ID on the first open of a legacy chat.
    // Once an ID is known it must still match, even with identical messages.
    if (!next || chat.messages.length !== next.messages.length ||
        (chat.meta.integrity && chat.meta.integrity !== next.meta.integrity) ||
        branchSettings(chat.meta, manual) !== branchSettings(next.meta, manual)) return false;
    return sharedMessageCount(chat.messages, next.messages) === chat.messages.length &&
        chat.messages.every((message, i) => !!message.is_system === !!next.messages[i].is_system);
}

function linked(left, right) {
    const a = left.meta.main_chat;
    const b = right.meta.main_chat;
    return left.links.has(right.file) || right.links.has(left.file) ||
        a === right.file || b === left.file || (a && a === b);
}

// Walk links transitively. A stock greeting by itself is never evidence of kinship.
function relatedChats(root, all) {
    const found = [root];
    const remaining = new Set(all);
    remaining.delete(root);
    for (const parent of found) {
        for (const other of remaining) {
            const isLinked = linked(parent, other);
            // A linked branch may be an import whose copied history has no dates.
            const shared = sharedMessageCount(parent.messages, other.messages, { blankDates: isLinked });
            if (!shared || (!isLinked && (shared < 2 || parent.messages[1].send_date == null))) continue;
            found.push(other);
            remaining.delete(other);
        }
    }
    return found;
}

function memoryRanges(data, file, length) {
    const ranges = [];
    for (const entry of Object.values(data.entries).filter(isRollbackBaseMemory)) {
        const range = getRollbackEntryRange(entry);
        if (!range || entry.STMB_chatId !== file || range.end >= length) throw failure('book');
        ranges.push({ ...range, entry });
    }
    return ranges.sort(rangeOrder);
}

/** Fill holes, respecting a manual lower bound and never slicing an interval at a fork. */
export function missingMemoryRanges(length, interval, saved, floor = 0) {
    if (!Number.isSafeInteger(interval) || interval < 1) throw failure('interval');
    let start = floor;
    const chunks = [];
    for (const range of [...saved].sort((a, b) => a.start - b.start).concat({ start: length, end: length })) {
        while (start < range.start) {
            const end = Math.min(start + interval - 1, range.start - 1);
            chunks.push({ start, end });
            start = end + 1;
        }
        start = Math.max(start, range.end + 1);
    }
    return chunks;
}

function getReport(data, recipe, length) {
    const { latest, versions } = resolveSidePromptHistory(data, recipe.history);
    if (!latest) return { end: -1, prior: '' };
    const end = getReportCheckpointEnd(latest);
    const snapshot = getSidePromptRegenerationSnapshot(latest);
    if (end === null || end >= length || latest.disable || versions.some(v => v !== latest && !v.disable) ||
        !isCurrentReport(latest) || snapshot?.sceneEnd !== end || snapshot.chatId !== recipe.history.chatId ||
        snapshot.templateKey !== recipe.history.templateKey) throw failure('report');
    return { end, prior: latest.content || '' };
}

function afterMemoryChunks(ranges, start) {
    const chunks = [];
    for (const range of ranges) {
        // Overlapping manual memories may cover the same message more than once.
        // Advance the report only over the part it has not already read.
        if (range.end < start) continue;
        chunks.push({ start: Math.max(start, range.start), end: range.end });
        start = range.end + 1;
    }
    return chunks;
}

function planOperations(chat, config, interval) {
    const markers = chat.meta.STMemoryBooks || {};
    const length = chat.messages.length;
    const manual = markers.highestMemoryProcessedManuallySet && markers.highestMemoryProcessed != null;
    if (manual && (!Number.isSafeInteger(markers.highestMemoryProcessed) || markers.highestMemoryProcessed < -1)) {
        throw failure('book');
    }
    const floor = manual ? markers.highestMemoryProcessed + 1 : 0;
    const saved = memoryRanges(chat.data, chat.file, length);
    const memories = [];
    let hidden = 0;
    if (config.memory) {
        for (const range of missingMemoryRanges(length, interval, saved, floor)) {
            if (!config.memory.includeHidden && chat.messages.slice(range.start, range.end + 1).every(m => m.is_system)) {
                hidden++;
                continue;
            }
            memories.push({ ...range, kind: 'memory', recipe: config.memory });
        }
    }
    const reports = [];
    let protectedReports = config.skipped || 0;
    const ranges = [...saved, ...memories].sort(rangeOrder);
    for (const recipe of config.reports || []) {
        try {
            const checkpoint = getReport(chat.data, recipe, length);
            const start = Math.max(checkpoint.end + 1, floor);
            const chunks = recipe.interval
                ? buildSidePromptCatchupChunks(chat.messages, start, length - 1, recipe.interval).chunks
                : afterMemoryChunks(ranges, start);
            for (const range of chunks) {
                reports.push({ start: range.start, end: range.end, recipe, kind: 'report' });
            }
        } catch {
            // Ambiguous, edited or disabled histories are never silently reset.
            protectedReports++;
        }
    }
    return { memories, reports, hidden, protectedReports };
}

function previousMemories(chat, op) {
    if (!op.recipe.previous) return [];
    return memoryRanges(chat.data, chat.file, chat.messages.length)
        .filter(range => range.end < op.start).slice(-op.recipe.previous)
        .map(({ entry }) => ({ title: entry.comment, content: entry.content, keywords: entry.key || [] }));
}

function inputs(chat, op) {
    const previous = previousMemories(chat, op);
    let prior = '';
    if (op.kind === 'report') {
        const checkpoint = getReport(chat.data, op.recipe, chat.messages.length);
        if (checkpoint.end >= op.start) throw failure('changed');
        prior = checkpoint.prior;
    }
    return { previous, prior };
}

function compatible(left, right, op) {
    if (sharedMessageCount(left.messages, right.messages) <= op.end) return false;
    if (op.recipe.includeHidden) return true;
    for (let i = op.start; i <= op.end; i++) {
        if (!!left.messages[i].is_system !== !!right.messages[i].is_system) return false;
    }
    return true;
}

/**
 * No active-chat switching and no writes to closed chat files. The only on-disk
 * checkpoints are the saved entries and the same book marker used by catch-up.
 * A repeat scan starts from those verified checkpoints, including partial runs.
 */
export function createBranchBackfill(io) {
    async function readBook(name, exists) {
        if (!exists && io.bookExists) {
            if (await io.bookExists(name) || io.cached(name)) throw failure('changed');
            return { entries: {} };
        }
        const data = await io.post('/api/worldinfo/get', { name });
        if (!data?.entries || typeof data.entries !== 'object' || Array.isArray(data.entries)) throw failure('book');
        if (exists && io.bookExists && !Object.keys(data.entries).length && !(await io.bookExists(name))) throw failure('changed');
        // An editor can publish a new cached value while the request is in flight.
        const cached = io.cached(name);
        if ((!exists && fingerprint(data) !== fingerprint({ entries: {} })) ||
            (cached && fingerprint(cached) !== fingerprint(data))) throw failure('changed');
        return data;
    }

    /**
     * The best book for an unbound chat to start from: another chat in the family
     * whose bound book it alone owns and whose transcript checks pass, with the most
     * memories inside the history the two chats share. Only those memories and side
     * prompt checkpoints are copied. Null when no chat qualifies.
     */
    async function findDonor(chat, family, manual, generated) {
        const { ref, file, messages } = chat;
        let best = null;
        for (const other of family) {
            if (other === chat || other.meta.STMemoryBooks?.narratorMode?.enabled) continue;
            const name = currentBook(other, manual);
            if (!name || !io.names().includes(name)) continue;
            try {
                const shared = sharedMessageCount(messages, other.messages, { blankDates: linked(chat, other) });
                if (!shared) continue;
                const sharedEnd = shared - 1;
                const data = await readBook(name, true);
                if (bookOwner(data, ref) !== other.file) continue;
                const state = data[branchBookMarker];
                if (state && (state.owner !== branchBookOwner(ref, other.file) || state.manual !== manual ||
                    await prefix(other.messages, state.end) !== state.hash)) continue;
                const covered = memoryRanges(data, other.file, other.messages.length)
                    .filter(range => range.end <= sharedEnd).reduce((end, range) => Math.max(end, range.end), -1);
                if (covered < 0) continue;
                // Most shared coverage wins; on a tie prefer a chat linked as a branch.
                const score = [covered, Number(linked(chat, other))];
                if (best && (best.score[0] > score[0] || (best.score[0] === score[0] && best.score[1] >= score[1]))) continue;
                const seed = await inheritBranchBook(data, { source: name, ref: other.ref }, file, generated, null, sharedEnd);
                if (!seed) continue;
                best = { chat: other, name, sharedEnd, seed, score };
            } catch {
                // A book that cannot be verified is never copied.
            }
        }
        return best;
    }

    async function prepareBook(chat, family, rows, manual) {
        const { ref, file, meta, messages } = chat;
        const bound = currentBook(chat, manual);
        const names = io.names();
        const base = await resolveBranchBookName(ref, file, {
            template: io.template?.(), names, load: name => readBook(name, true),
        });
        if (!base) throw failure('book');
        const generated = nextBranchBookName(base, bound);
        const attached = meta.STMemoryBooks?.branchCatchupAttachedBooks?.[manual ? 'manual' : 'chat'];
        if ((!bound && attached) || (bound && !names.includes(bound))) throw failure('book');

        // Prefer a previously created, fully verified pending book. A detached,
        // renamed or occupied destination must never be rebound by a retry.
        if (names.includes(generated)) {
            const pending = await readBook(generated, true);
            const state = pending[branchBookMarker];
            if (state?.owner === branchBookOwner(ref, file) && state.manual === manual && (generated === base || state.backfillSplit) &&
                acceptsBranchBinding(meta, bound, generated, manual, state.inherited)) {
                return { name: generated, data: pending, exists: true };
            }
            if (!bound) throw failure('book');
        }
        if (attached === generated && bound !== generated) throw failure('book');
        if (!bound) {
            // No book yet: start from the related chat whose own book covers the most shared history.
            const donor = await findDonor(chat, family, manual, generated);
            if (!donor) return { name: generated, data: { entries: {} }, exists: false };
            return {
                name: generated, data: donor.seed.data, exists: false, reportsFromParent: donor.seed.reports,
                source: { name: donor.name, expected: fingerprint(donor.seed.data), parent: donor.chat, donor: { generated } },
                sharedEnd: donor.sharedEnd,
            };
        }
        const data = await readBook(bound, true);
        if (generated !== base && data[branchBookMarker]?.owner !== branchBookOwner(ref, file)) throw failure('book');
        const owner = bookOwner(data, ref);
        const users = bindingUsers(rows, bound);
        if (users.length === 1 && users[0] === file && (!owner || owner === file)) {
            return { name: bound, data, exists: true };
        }
        if (names.includes(generated)) throw failure('book');
        const parent = family.find(c => c.file === owner);
        // Only split an identifiable family book. An empty shared book needs
        // no transcript inference. Never borrow an unrelated chat's history.
        if (!parent && (owner || Object.keys(data.entries).length)) throw failure('book');
        if (parent && parent.meta.STMemoryBooks?.narratorMode?.enabled) throw failure('book');
        if (parent && currentBook(parent, manual) !== bound) {
            // The owner may already have attached its independent book before
            // an interrupted child's first save. Prove that exact relationship.
            const next = currentBook(parent, manual);
            const candidates = await branchBookNameCandidates(ref, parent.file, io.template?.());
            if (!next || !candidates.some(base => next === nextBranchBookName(base, bound))) throw failure('book');
            const proof = (await readBook(next, true))[branchBookMarker];
            if (proof?.owner !== branchBookOwner(ref, parent.file) || proof.manual !== manual ||
                proof.inherited !== bound || await prefix(parent.messages, proof.end) !== proof.hash) throw failure('book');
        }
        const sharedEnd = parent ? sharedMessageCount(messages, parent.messages, { blankDates: linked(chat, parent) }) - 1 : -1;
        const state = data[branchBookMarker];
        if (state && (!parent || state.owner !== branchBookOwner(ref, owner) || state.manual !== manual ||
            await prefix(parent.messages, state.end) !== state.hash)) throw failure('changed');
        // An owner's own copy must retain its entire book, including edited
        // reports which cannot be proved safe to carry across a split.
        let seed;
        if (owner === file) {
            const copy = cloneLorebookForBranch(data, {
                parentChatId: file, branchChatId: file, copyNameBySource: new Map([[bound, generated]]),
            });
            seed = { data: copy, reports: {} };
        } else {
            seed = await inheritBranchBook(data, { source: bound, ref: parent?.ref || ref }, file, generated, null, sharedEnd);
        }
        if (!seed) throw failure('book');
        return {
            name: generated, data: seed.data, exists: false, reportsFromParent: seed.reports,
            source: { name: bound, expected: fingerprint(data), parent: parent === chat ? null : parent }, sharedEnd,
        };
    }

    function guard(root, manual) {
        io.check();
        const now = io.ref();
        if (now.type !== 'character' || now.fileName !== root.file || now.avatarUrl !== root.ref.avatarUrl ||
            io.manual() !== manual || io.locked() || (root.liveId && root.liveId !== io.meta()?.integrity) ||
            !sameChat(root, { meta: io.meta(), messages: io.messages() }, manual)) {
            throw failure('changed');
        }
    }

    async function scan({ interval, mode = 'both' }) {
        if (!Number.isSafeInteger(interval) || interval < 1 || !['both', 'memories', 'sideprompts'].includes(mode)) {
            throw failure('interval');
        }
        const ref = io.ref();
        const manual = io.manual();
        if (ref.type !== 'character' || !ref.fileName || !ref.avatarUrl || io.locked()) throw failure('locked');
        const rows = await io.list(ref);
        const all = [];
        const files = new Set();
        for (const row of rows) {
            io.check();
            const file = fileId(row);
            if (!file || files.has(file)) throw failure('changed');
            files.add(file);
            const records = await io.read(ref, file);
            if (!records?.messages?.length) continue;
            if (branchBookBinding(row.chat_metadata || {}, manual) !== currentBook(records, manual)) throw failure('changed');
            all.push({ ...records, file, ref: { ...ref, fileName: file }, links: collectKnownBranchNames(records.messages) });
        }
        const root = all.find(chat => chat.file === ref.fileName);
        if (!root) throw failure('changed');
        root.liveId = io.meta()?.integrity;
        guard(root, manual);
        const family = relatedChats(root, all);
        const branches = [];
        for (const chat of family) {
            io.check();
            try {
                if (chat.meta.STMemoryBooks?.narratorMode?.enabled) throw failure('locked');
                const book = await prepareBook(chat, family, rows, manual);
                const { name, data, exists } = book;
                if (io.busy(chat.ref, name)) throw failure('busy');
                const owner = bookOwner(data, ref);
                const state = data[branchBookMarker];
                if (owner && owner !== chat.file) throw failure('book');
                if (state && (state.owner !== branchBookOwner(ref, chat.file) || state.manual !== manual ||
                    await prefix(chat.messages, state.end) !== state.hash)) throw failure('changed');
                const users = bindingUsers(rows, name);
                if (users.some(file => file !== chat.file)) throw failure('book');
                Object.assign(chat, book, { expected: exists ? fingerprint(data) : fingerprint({ entries: {} }), users });
                const config = await io.configure(chat, mode);
                chat.profile = config.profile;
                const ops = planOperations(chat, config, interval);
                const reportTitles = [...new Set(ops.reports.map(op => op.recipe.title))];
                const split = !exists && !!book.source && Object.values(data.entries).some(entry =>
                    (config.memory && isRollbackBaseMemory(entry)) ||
                    config.reports?.some(recipe => entry.STMB_sidePromptRegeneration?.templateKey === recipe.history.templateKey));
                Object.assign(chat, ops, { split, reportTitles });
            } catch (error) {
                io.check();
                chat.blocked = error.backfillReason || 'unavailable';
            }
            branches.push(chat);
        }
        guard(root, manual);
        return { root, branches, manual, interval, mode };
    }

    async function verify(plan, chat, writing = false) {
        const { root, manual } = plan;
        guard(root, manual);
        const { name, ref, file } = chat;
        if (io.busy(ref, name, chat.reportTitles)) throw failure('busy');
        if (!sameChat(chat, await io.read(ref, file), manual)) throw failure('changed');
        if (chat.source && !chat.exists) {
            const { parent, expected, name: inherited, donor } = chat.source;
            if (parent && !sameChat(parent, await io.read(ref, parent.file), manual)) throw failure('changed');
            const source = await readBook(inherited, true);
            // A donor's book may grow in the same run. Only the part copied from it must be unchanged.
            const current = donor
                ? (await inheritBranchBook(source, { source: inherited, ref: parent.ref }, file, donor.generated, null, chat.sharedEnd))?.data
                : source;
            if (!current || fingerprint(current) !== expected) throw failure('changed');
        }
        if (writing) {
            const rows = await io.list(ref);
            const latest = rows.find(row => fileId(row) === file);
            if (!latest || branchSettings(latest.chat_metadata || {}, manual) !== branchSettings(chat.meta, manual)) {
                throw failure('changed');
            }
            const users = bindingUsers(rows, name);
            if (JSON.stringify(users) !== JSON.stringify(chat.users)) throw failure('changed');
        }
        if (fingerprint(await readBook(name, chat.exists)) !== chat.expected ||
            chat.exists !== io.names().includes(name)) throw failure('changed');
        guard(root, manual);
        if (io.busy(ref, name, chat.reportTitles)) throw failure('busy');
    }

    async function commit(plan, chat, staged, end) {
        const { name, file, ref } = chat;
        const data = staged.data;
        const state = data[branchBookMarker] ||= {
            owner: branchBookOwner(ref, file), manual: plan.manual, inherited: currentBook(chat, plan.manual),
            reports: chat.reportsFromParent || {},
        };
        if (chat.source) state.backfillSplit = true;
        const last = Math.max(end, state.end ?? -1, chat.sharedEnd ?? -1);
        if (last < 0) throw failure('book');
        state.hash = await prefix(chat.messages, last);
        state.end = last;
        if (!state.hash) throw failure('changed');
        if (staged.entry && !isRollbackBaseMemory(staged.entry)) {
            // A branch's own tracker cannot subsequently be overwritten by a copied stream.
            delete state.reports?.[staged.entry.uid];
        }
        await io.lane(name, async () => {
            await verify(plan, chat, true);
            io.check();
            await io.save(name, data);
            const created = !chat.exists;
            chat.exists = true;
            chat.data = data;
            chat.expected = fingerprint(data);
            chat.written = true;
            if (created) await io.refresh();
        });
    }

    /**
     * Bind a closed chat to the book this run wrote for it. Only when the chat on
     * disk is unchanged since the scan, the book's ownership and transcript checks
     * pass, and the file is still identical just before the save. The save keeps
     * every record and only changes chat metadata. Otherwise binding waits until
     * the chat is opened. Returns whether the chat is bound.
     */
    async function bindClosedChat(plan, chat) {
        const { manual } = plan;
        const { ref, file, name } = chat;
        return io.lane(name, async () => {
            const records = await io.readChat(ref, file);
            if (!Array.isArray(records) || !records[0]?.chat_metadata) return false;
            const fresh = { meta: records[0].chat_metadata, messages: records.slice(1) };
            if (!sameChat(chat, fresh, manual)) return false;
            const book = await readBook(name, true);
            const state = book[branchBookMarker];
            if (!state || state.owner !== branchBookOwner(ref, file) || state.manual !== manual ||
                await prefix(fresh.messages, state.end) !== state.hash) return false;
            const bound = currentBook(fresh, manual);
            if (!acceptsBranchBinding(fresh.meta, bound, name, manual, state.inherited)) return false;
            const meta = structuredClone(fresh.meta);
            if (!applyBranchAttachment(meta, { bound, file, name, manual, book, generated: bound !== name })) return true;
            const latest = await io.readChat(ref, file);
            if (JSON.stringify(latest) !== JSON.stringify(records)) return false;
            await io.saveChat(ref, file, [{ ...records[0], chat_metadata: meta }, ...records.slice(1)]);
            return true;
        });
    }

    // control.paused() stops between jobs; control.onJobs gets the ordered job list before the first one.
    async function run(plan, selected, progress = () => {}, control = {}) {
        const included = plan.branches.filter(chat => !chat.blocked && selected.has(chat.file));
        const jobs = included.flatMap(chat => [...chat.memories, ...chat.reports].map(op => ({ chat, op })));
        jobs.sort((a, b) => a.op.end - b.op.end || Number(a.op.kind === 'report') - Number(b.op.kind === 'report'));
        // A completely covered branch may still need its independent copy.
        for (const chat of included) {
            if (chat.split && !chat.memories.length && !chat.reports.length) jobs.push({ chat, op: { kind: 'split' } });
        }
        const result = { total: jobs.length, completed: 0, generated: 0, shared: 0, failed: [], errors: [], stopped: false, paused: false };
        const view = ({ chat, op }) => ({ file: chat.file, kind: op.kind, start: op.start, end: op.end, title: op.recipe?.title || '' });
        control.onJobs?.(jobs.map(view));
        let lastEnd;
        let reuse = [];
        try {
            for (const [index, { chat, op }] of jobs.entries()) {
                if (chat.failed) continue;
                if (control.paused?.()) {
                    result.paused = true;
                    break;
                }
                guard(plan.root, plan.manual);
                const job = view({ chat, op });
                progress({ ...result, index, file: chat.file, op: job });
                try {
                    if (op.kind === 'split') {
                        await commit(plan, chat, { data: structuredClone(chat.data) }, chat.sharedEnd);
                    } else {
                        await verify(plan, chat);
                        const context = inputs(chat, op);
                        if (op.end !== lastEnd) { lastEnd = op.end; reuse = []; }
                        const key = fingerprint({ kind: op.kind, start: op.start, recipe: op.recipe.identity, context });
                        const hit = reuse.find(item => item.key === key && compatible(item.chat, chat, op));
                        let output = hit?.output;
                        if (!hit) {
                            output = await io.generate(chat, op, context);
                            guard(plan.root, plan.manual);
                            result.generated++;
                        }
                        const staged = await io.stage(chat, op, context, structuredClone(output));
                        if (!staged?.entry || !staged?.data?.entries) throw failure('unavailable');
                        await commit(plan, chat, staged, op.end);
                        if (hit) result.shared++;
                        else reuse.push({ chat, key, output });
                    }
                    result.completed++;
                } catch (error) {
                    guard(plan.root, plan.manual);
                    chat.failed = true;
                    result.failed.push({ file: chat.file, reason: error.backfillReason || 'unavailable' });
                    // What failed and why, for the popup and the console. A coded failure's message is only its code.
                    const message = String(error?.message || '');
                    result.errors.push({
                        file: chat.file, job: view({ chat, op }), error,
                        detail: message && message !== error?.backfillReason ? message : '',
                    });
                }
            }
        } catch (error) {
            result.stopped = true;
            result.reason = error.backfillReason || 'stopped';
        }
        if (plan.root.written) {
            try {
                guard(plan.root, plan.manual);
                await io.attach(plan.manual);
                if (branchBookBinding(io.meta(), plan.manual) !== plan.root.name) result.deferred = true;
            } catch {
                result.deferred = true;
            }
        }
        // Chats that bind when opened instead. With closed-chat binding turned off, all of them do.
        result.unbound = [];
        if (!result.stopped) {
            const bindClosed = io.readChat && io.saveChat && io.bindClosed?.() !== false;
            for (const chat of included) {
                if (!chat.written || chat === plan.root) continue;
                if (!bindClosed) {
                    result.unbound.push(chat.file);
                    continue;
                }
                try {
                    if (!await bindClosedChat(plan, chat)) result.unbound.push(chat.file);
                } catch {
                    result.unbound.push(chat.file);
                }
            }
        }
        return result;
    }

    return { scan, run };
}
