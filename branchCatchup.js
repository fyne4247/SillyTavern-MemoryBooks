// SPDX-License-Identifier: AGPL-3.0-only
import { cloneLorebookForBranch, collectKnownBranchNames } from './branchLorebooks.js';
import { fingerprintRollbackChatPrefix as prefix, fingerprintRollbackEntry as fingerprint,
    getRollbackEntryRange, isRollbackBaseMemory, matchesSidePromptSnapshot as snapshotCurrent } from './memoryRollback.js';
import { getSidePromptHistoryStreamKey, isSidePromptEntryTitle } from './sidePromptHistory.js';

const digest = entry => prefix([{ mes: fingerprint(entry) }], 0);
const marker = 'STMB_branchCatchup';
const owner = (ref, file) => JSON.stringify([ref.avatarUrl, file]);
const binding = (meta, manual) => (manual ? meta.STMemoryBooks?.manualLorebook : meta.world_info) || '';
const attachmentMode = manual => manual ? 'manual' : 'chat';
const checkpoints = entry => Object.keys(entry).filter(k => /^STMB_sp_.+_lastMsgId$/.test(k));
const legacyCheckpoints = ['STMB_tracker_lastMsgId', 'STMB_score_lastMsgId'];
// Books made before readable names. Still found and accepted, never chosen for a new book
// unless the readable name belongs to another book.
const legacyBookName = async (ref, file) => 'STMB Branch ' + (await prefix([{ mes: owner(ref, file) }], 0)).replace(':', '-').slice(0, 24);
const DEFAULT_TEMPLATE = 'LTM - {{char}} - {{chat}}';
const MAX_NAME = 60;

/**
 * The readable name for a branch's book, from the Memory Books name template.
 * Deterministic for a character and chat file: {{user}} is left out because the
 * persona can change. A chat name that repeats the character's name drops that
 * prefix, and an over-long name keeps its end, where "Branch #N" is.
 */
export function readableBranchBookName(template, characterName, file) {
    let pattern = String(template || '').trim() || DEFAULT_TEMPLATE;
    const character = String(characterName || '').trim();
    let chat = String(file || '').trim();
    if (character && pattern.includes('{{char}}') && chat.startsWith(character + ' - ')) chat = chat.slice(character.length + 3);
    // Every branch needs its own name.
    if (!pattern.includes('{{chat}}')) pattern += ' - {{chat}}';
    let name = pattern.replace(/\{\{char\}\}/g, character).replace(/\{\{chat\}\}/g, chat).replace(/\{\{user\}\}/g, '');
    name = name.replace(/[\/\\:*?"<>|]/g, '_').replace(/_{2,}/g, '_')
        .replace(/(\s*-\s*){2,}/g, ' - ').replace(/^[\s-]+|[\s-]+$/g, '').replace(/\s{2,}/g, ' ');
    if (name.length > MAX_NAME) name = '…' + name.slice(-(MAX_NAME - 1)).trimStart();
    return name;
}

const bookName = async (ref, file, template) => readableBranchBookName(template, ref.characterName, file);

/** The names this chat's book may have: readable first, then the legacy hash name. */
async function bookNameCandidates(ref, file, template) {
    return [...new Set([await bookName(ref, file, template), await legacyBookName(ref, file)])];
}

/**
 * The base name for this chat's book: a candidate this chat already owns, else the
 * first candidate no other book uses. Null when every candidate belongs to another book.
 */
async function resolveBookName(ref, file, { template, names, load }) {
    const candidates = await bookNameCandidates(ref, file, template);
    for (const name of candidates) {
        if (names.includes(name) && (await load(name))?.[marker]?.owner === owner(ref, file)) return name;
    }
    // A book made under an earlier name template still carries this chat's name
    // (or its end, when shortened). Keep it instead of making a duplicate.
    const chatName = readableBranchBookName('{{chat}}', '', file);
    const tail = chatName.slice(-24);
    if (tail) {
        for (const name of names) {
            if (candidates.includes(name) || !name.includes(tail)) continue;
            if ((await load(name))?.[marker]?.owner === owner(ref, file)) return name;
        }
    }
    return candidates.find(name => !names.includes(name)) ?? null;
}

// A later fork may inherit this chat's own generated book. Derive exactly one
// candidate from the current binding so a closed chat can find its pending split.
// Never search for an unused number or adopt an unverified book with that name.
export function nextBranchBookName(base, bound) {
    if (bound === base) return base + ' (2)';
    const match = bound.startsWith(base) && /^ \(([1-9]\d*)\)$/.exec(bound.slice(base.length));
    if (!match) return base;
    const next = Number(match[1]) + 1;
    return Number.isSafeInteger(next) ? `${base} (${next})` : base;
}

const blankDate = value => value == null || value === '';

/**
 * Keep discovery and verification on the same message identity as rollback.
 * blankDates: a message with no send_date matches one that has a date when
 * everything else is identical. Some imports leave dates out of the history they
 * copy from the parent. Use it only for chats already linked as branches.
 */
export function sharedMessageCount(left, right, { blankDates = false } = {}) {
    const keys = ['name', 'is_user', 'original_avatar', 'mes', 'swipe_id'];
    const sameDate = (a, b) => (a ?? null) === (b ?? null) || (blankDates && (blankDate(a) || blankDate(b)));
    let count = 0;
    while (count < left.length && count < right.length && left[count] && right[count] &&
        sameDate(left[count].send_date, right[count].send_date) &&
        keys.every(key => (left[count][key] ?? null) === (right[count][key] ?? null))) count++;
    return count;
}

function getPreviousMemoryEnd(summaries = [], file) {
    if (!Array.isArray(summaries)) return null;
    let end = -1;
    for (const summary of summaries) {
        const { start, end: last } = summary?.range || {};
        if (summary?.chatId !== file || !Number.isInteger(start) || !Number.isInteger(last) || start < 0 || last < start) {
            return null;
        }
        end = Math.max(end, last);
    }
    return end;
}

function refreshSnapshot(entry, current) {
    if (current) entry.STMB_sidePromptRegeneration.writtenFingerprint =
        fingerprint(entry, { excludeSidePromptSnapshot: true });
}

function acceptsBinding(meta, bound, name, manual, inherited) {
    return bound === name || (bound === inherited &&
        meta.STMemoryBooks?.branchCatchupAttachedBooks?.[attachmentMode(manual)] !== name);
}

function reportCheckpointKeys(entry) {
    return [...checkpoints(entry), ...legacyCheckpoints.filter(key => Object.hasOwn(entry, key))];
}

function checkpointIsShared(value, end) {
    if (typeof value !== 'number' && (typeof value !== 'string' || !value.trim())) return false;
    const index = Number(value);
    return Number.isSafeInteger(index) && index >= 0 && index <= end;
}

function getReportCheckpointEnd(entry) {
    const values = reportCheckpointKeys(entry).map(key => entry[key]).filter(value => value != null);
    if (!values.length || !values.every(value => checkpointIsShared(value, Number.MAX_SAFE_INTEGER))) return null;
    return Math.max(...values.map(Number));
}

function reportIsShared(entry, end) {
    const last = getReportCheckpointEnd(entry);
    return last !== null && last <= end;
}

function belongsToChat(entry, file) {
    return ![entry.STMB_chatId, entry.STMB_sidePromptHistory?.chatId, entry.STMB_sidePromptRegeneration?.chatId]
        .some(chat => chat && chat !== file);
}

// A report cannot bring along prior text or a restorable entry from beyond the
// shared range, even when its own checkpoint fits.
function safePrior(entry, end, file, versions) {
    const snapshot = entry.STMB_sidePromptRegeneration;
    if (snapshot == null) return true;
    if (typeof snapshot !== 'object' || Array.isArray(snapshot) || (snapshot.chatId && snapshot.chatId !== file) ||
        (snapshot.sceneEnd !== undefined && !checkpointIsShared(snapshot.sceneEnd, end))) return false;
    const prior = snapshot.priorEntryState;
    if (prior == null) {
        if (snapshot.priorEntryExisted) return false;
        if (!snapshot.priorContent) return true;
        // Save-all-versions appends a new entry instead of overwriting one.
        // Prove the prior text against its separate, immediately preceding version.
        const history = entry.STMB_sidePromptHistory;
        const stream = getSidePromptHistoryStreamKey(history);
        if (!stream || history.chatId !== file || !Number.isSafeInteger(history.sequence) || history.sequence < 2 ||
            snapshot.version !== 2 || snapshot.priorEntryExisted !== false) return false;
        const matches = versions.filter(old => getSidePromptHistoryStreamKey(old.STMB_sidePromptHistory) === stream &&
            old.STMB_sidePromptHistory.sequence === history.sequence - 1);
        const last = getReportCheckpointEnd(entry);
        return matches.length === 1 && last !== null && matches[0].content === snapshot.priorContent &&
            belongsToChat(matches[0], file) && reportIsShared(matches[0], Math.min(end, last - 1));
    }
    return typeof prior === 'object' && !Array.isArray(prior) && !prior.STMB_sidePromptRegeneration &&
        snapshot.priorEntryExisted !== false && (!snapshot.priorContent || snapshot.priorContent === prior.content) &&
        belongsToChat(prior, file) && reportIsShared(prior, end);
}

function usesPrimaryBook(meta, entry, name) {
    if (isRollbackBaseMemory(entry)) return true;
    const key = checkpoints(entry)[0]?.slice('STMB_sp_'.length, -'_lastMsgId'.length);
    const target = meta.STMemoryBooks?.sidePromptLorebookOverrides?.[key];
    return !target || target === '__memory__' || target === name;
}

function restoreInheritedReportHeads(reports, file) {
    const streams = new Map();
    for (const report of reports) {
        const history = report.entry.STMB_sidePromptHistory;
        const key = history?.chatId === file && getSidePromptHistoryStreamKey(history);
        if (!key) continue;
        if (!streams.has(key)) streams.set(key, []);
        streams.get(key).push({ ...report, sequence: history.sequence });
    }
    for (const versions of streams.values()) {
        const sequences = versions.map(version => version.sequence);
        if (sequences.some(sequence => !Number.isSafeInteger(sequence) || sequence < 1) ||
            new Set(sequences).size !== sequences.length) continue;
        versions.sort((a, b) => b.sequence - a.sequence);
        const [latest, ...older] = versions;
        // The source must have had exactly one active version, and it must
        // be the newest version discarded because it goes past the fork.
        if (!latest.beyondFork || latest.entry.disable || older.some(version => !version.entry.disable)) continue;
        const restored = older.find(version => version.retained)?.entry;
        if (!restored) continue;
        const current = snapshotCurrent(restored);
        if (restored.STMB_sidePromptRegeneration?.version === 2 && !current) continue;
        restored.disable = false;
        refreshSnapshot(restored, current);
    }
}

async function inheritBook(original, plan, file, name, source, sharedEnd) {
    if (!original?.entries) return;
    const data = cloneLorebookForBranch(original, {
        parentChatId: plan.ref.fileName, branchChatId: file,
        copyNameBySource: new Map([[plan.source, name]]),
    });
    const inheritedReports = [];
    const originals = Object.values(original.entries);
    let hasIncomingEntry = false;
    for (const [id, entry] of Object.entries(data.entries)) {
        // The incoming result is staged below with normal collision checks.
        if (source && String(source.uid) === id && fingerprint(original.entries[id]) === fingerprint(source)) {
            hasIncomingEntry = true;
            inheritedReports.push({ id, entry, retained: false, beyondFork: false });
            delete data.entries[id];
            continue;
        }
        if ([entry.STMB_chatId, entry.STMB_sidePromptHistory?.chatId].some(chat => chat && chat !== file)) return;
        if (isRollbackBaseMemory(entry)) {
            const range = getRollbackEntryRange(entry);
            if (!range) return;
            if (range.end > sharedEnd) delete data.entries[id];
        } else if (reportCheckpointKeys(entry).length || entry.STMB_sidePromptHistory || entry.STMB_sidePromptRegeneration ||
            isSidePromptEntryTitle(entry.comment)) {
            const last = getReportCheckpointEnd(entry);
            const retained = last !== null && last <= sharedEnd &&
                safePrior(original.entries[id], sharedEnd, plan.ref.fileName, originals);
            // A discarded successor may contain source-only prior text. Its own
            // checkpoint is enough to identify the split; only retained reports carry text.
            const beyondFork = last !== null && last > sharedEnd;
            inheritedReports.push({ id, entry, retained, beyondFork });
            if (!retained) delete data.entries[id];
        } else if (entry.stmbSummary || entry.stmbArc || entry.stmemorybooks || entry.STMB_chatId) {
            // Unverifiable coverage: leave the existing binding intact.
            return;
        }
    }
    restoreInheritedReportHeads(inheritedReports, file);
    const reports = Object.fromEntries(await Promise.all(inheritedReports
        .filter(report => report.retained).map(async ({ id, entry }) => [id, await digest(entry)])));
    return { data, reports, hasIncomingEntry };
}

// Stage on a detached copy. Never overwrite an independent tracker or overlap a local memory.
async function stageBranchEntry(seed, source, plan, file, name, end) {
    const data = structuredClone(seed.data);
    const entries = Object.values(data.entries);
    const from = plan.ref.fileName;
    const entry = cloneLorebookForBranch({ entries: { 0: source } }, {
        parentChatId: from, branchChatId: file, copyNameBySource: new Map([[plan.source, name]]),
    }).entries[0];
    const current = snapshotCurrent(entry);
    if (entry.STMB_sidePromptHistory && entry.STMB_sidePromptHistory.chatId !== file) return;
    if (entry.STMB_sidePromptRegeneration && entry.STMB_sidePromptRegeneration.chatId !== file) return;
    const range = getRollbackEntryRange(entry);
    let uid = 0;
    while (Object.hasOwn(data.entries, uid)) uid++;
    if (isRollbackBaseMemory(entry)) {
        if (!range || range.end !== end || entry.STMB_chatId !== file) return;
        for (const old of entries.filter(isRollbackBaseMemory)) {
            const prior = getRollbackEntryRange(old);
            if (!prior || prior.end >= range.start && prior.start <= end) return;
        }
    } else {
        if (checkpoints(entry).length !== 1 || !safePrior(entry, end, file, entries)) return;
        const [key] = checkpoints(entry);
        if (!key || Number(entry[key]) !== end) return;
        const stream = getSidePromptHistoryStreamKey(entry.STMB_sidePromptHistory);
        const related = entries.filter(old => getSidePromptHistoryStreamKey(old.STMB_sidePromptHistory) === stream &&
            (stream || Object.hasOwn(old, key)));
        if (related.some(old => !reportIsShared(old, end - 1))) return;
        const active = related.filter(old => !old.disable);
        // Appending a version on the source disables its earlier reports before
        // the first fork. Accept that history only if we removed the saved current
        // version from this seed and are about to stage that exact version.
        if (related.length && active.length !== 1 && !(active.length === 0 && seed.hasIncomingEntry && !entry.disable)) return;
        const old = active[0];
        if (old) {
            // Only advance a copied stream while its last report is untouched.
            const lastDigest = data[marker]?.reports?.[old.uid] ?? seed.reports[old.uid];
            if (lastDigest !== await digest(old)) return;
            if (stream && entry.STMB_sidePromptHistory.sequence > old.STMB_sidePromptHistory.sequence) {
                const valid = snapshotCurrent(old);
                old.disable = true;
                refreshSnapshot(old, valid);
            } else {
                uid = old.uid;
            }
        }
        if (entries.some(other => other !== old && other.comment === entry.comment)) return;
    }
    const prior = entry.STMB_sidePromptRegeneration?.priorEntryState;
    if (prior) prior.uid = uid;
    entry.uid = uid;
    refreshSnapshot(entry, current);
    data.entries[uid] = entry;
    return { data, entry };
}

/**
 * Bind a verified branch book in chat metadata and advance the memory boundary
 * through contiguous ranges. A manually set boundary stays. Returns whether
 * anything changed. The caller has already verified ownership and the transcript.
 */
function applyAttachment(meta, { bound, file, name, manual, book, generated }) {
    const stmb = meta.STMemoryBooks ||= {};
    const mode = attachmentMode(manual);
    const rememberAttachment = generated && stmb.branchCatchupAttachedBooks?.[mode] !== name;
    if (rememberAttachment) {
        // Persist this with the binding so a later empty binding is recognizable as a removal.
        stmb.branchCatchupAttachedBooks = { ...stmb.branchCatchupAttachedBooks, [mode]: name };
    }
    if (manual) stmb.manualLorebook = name;
    else meta.world_info = name;
    let high = stmb.highestMemoryProcessed ?? -1;
    const ranges = Object.values(book.entries).filter(e => isRollbackBaseMemory(e) && e.STMB_chatId === file)
        .map(getRollbackEntryRange).filter(Boolean).sort((a,b) => a.start - b.start);
    for (const range of ranges) {
        if (range.start <= high + 1) high = Math.max(high, range.end);
    }
    if (!stmb.highestMemoryProcessedManuallySet && high >= 0 && high > (stmb.highestMemoryProcessed ?? -1)) {
        stmb.highestMemoryProcessed = high;
    } else if (bound === name && !rememberAttachment) return false;
    return true;
}

export function createBranchCatchup(io) {
    async function read(ref, file, signal) {
        const records = await io.post('/api/chats/get', {
            avatar_url: ref.avatarUrl, ch_name: ref.characterName, file_name: file,
        }, signal);
        if (!Array.isArray(records) || !records[0]?.chat_metadata) return null;
        return { meta: records[0].chat_metadata, messages: records.slice(1) };
    }

    async function withPreviousMemories(plan, summaries) {
        if (!plan) return plan;
        const previousEnd = getPreviousMemoryEnd(summaries, plan.ref.fileName);
        if (previousEnd === null) return null;
        if (previousEnd === -1) return plan;
        const currentRef = io.ref();
        if (currentRef.type !== 'character' || owner(currentRef, currentRef.fileName) !== owner(plan.ref, plan.ref.fileName)) return null;

        const messages = io.messages();
        const contextEnd = Math.max(plan.end, previousEnd);
        const [sceneHash, contextHash] = await Promise.all([prefix(messages, plan.end), prefix(messages, contextEnd)]);
        if (sceneHash !== plan.hash || !contextHash) return null;
        return { ...plan, contextEnd, contextHash };
    }

    async function prepare(manual) {
        const ref = io.ref();
        if (ref.type !== 'character' || !ref.avatarUrl || !ref.fileName || io.locked()) throw new Error('STMB branches: unsupported chat or locked book');
        const messages = io.messages().map(({ send_date, name, is_user, original_avatar, mes, swipe_id }) =>
            ({ send_date, name, is_user, original_avatar, mes, swipe_id }));
        const meta = io.meta();
        const links = collectKnownBranchNames(io.messages());
        const list = await io.post('/api/characters/chats', { avatar_url: ref.avatarUrl, metadata: true });
        const targets = [];
        const uses = new Map();
        for (const row of list) {
            const name = binding(row.chat_metadata || {}, manual);
            if (name) uses.set(name, (uses.get(name) || 0) + 1);
        }
        for (const row of list) {
            const file = row.file_name.replace(/\.jsonl$/i, '');
            if (!file || file === ref.fileName) continue;
            const other = await read(ref, file);
            if (!other) continue;
            const linked = links.has(file) || meta.main_chat === file || other.meta.main_chat === ref.fileName ||
                (meta.main_chat && meta.main_chat === other.meta.main_chat) || collectKnownBranchNames(other.messages).has(ref.fileName);
            // Never infer kinship from a stock greeting alone.
            const shared = sharedMessageCount(messages, other.messages);
            if (shared < (linked ? 1 : 2)) continue;
            const bound = binding(other.meta, manual);
            targets.push({ file, shared, sharedHash: bound ? await prefix(messages, shared - 1) : null, bound, sharedBook: (uses.get(bound) || 0) > 1 });
        }
        return async (end, summaries) => {
            const hash = await prefix(messages, end);
            if (!hash || hash !== await prefix(io.messages(), end) ||
                owner(ref, ref.fileName) !== owner(io.ref(), io.ref().fileName)) throw new Error('STMB branches: chat changed');
            return withPreviousMemories({ ref, manual, targets: targets.filter(target => target.shared > end), end, hash }, summaries);
        };
    }

    async function copy(plan, { file, bound: plannedBinding, sharedBook, shared, sharedHash }, source, cancelled) {
        const { ref, manual, end, contextEnd, contextHash } = plan;
        const bound = plannedBinding || '';
        if (shared <= contextEnd || (sharedBook && bound !== plan.source)) return;
        const generated = await resolveBookName(ref, file, { template: io.template?.(), names: io.names(), load: io.load });
        if (!generated) return;
        const name = bound && bound !== plan.source ? bound : generated;
        if (name === plan.source) return;
        await io.lane(name, async () => {
            const fresh = await read(ref, file);
            if (!fresh || await prefix(fresh.messages, contextEnd) !== contextHash) return;
            const actual = binding(fresh.meta, manual);
            if (actual !== bound && (actual !== generated || name !== generated)) return;
            if (fresh.meta.STMemoryBooks?.narratorMode?.enabled || !usesPrimaryBook(fresh.meta, source, name)) return;
            const exists = io.names().includes(name);
            if (!exists && name !== generated) return;
            const book = exists ? await io.load(name) : { entries: {} };
            if (!book?.entries) return;
            const expected = fingerprint(book);
            if (exists && fingerprint(await io.post('/api/worldinfo/get', { name })) !== expected) {
                throw new Error('STMB branches: book changed');
            }
            const state = book[marker];
            if (actual !== bound && (!state || state.inherited !== bound)) return;
            if (name === generated && !acceptsBinding(fresh.meta, actual, name, manual, state?.inherited ?? bound)) return;
            if (state && (state.owner !== owner(ref, file) || state.manual !== manual ||
                await prefix(fresh.messages, state.end) !== state.hash)) return;
            if (exists) {
                const ids = Object.values(book.entries).flatMap(e =>
                    [e.STMB_chatId, e.STMB_sidePromptHistory?.chatId, e.STMB_sidePromptRegeneration?.chatId]).filter(Boolean);
                if (ids.some(id => id !== file)) return;
                if (!state && (name === generated || !ids.length)) return;
            }
            let seed = { data: book, reports: {} };
            let coverage = { end: contextEnd, hash: contextHash };
            if (!exists && bound === plan.source) {
                if (!sharedHash || await prefix(fresh.messages, shared - 1) !== sharedHash) return;
                seed = await inheritBook(await io.load(bound), plan, file, name, source, shared - 1);
                if (!seed) return;
                coverage = { end: shared - 1, hash: sharedHash };
            }
            const staged = await stageBranchEntry(seed, source, plan, file, name, end);
            if (!staged) return;
            const { data, entry } = staged;
            const mark = data[marker] ||= { owner: owner(ref, file), manual, ...coverage, inherited: bound, reports: seed.reports };
            if (contextEnd > mark.end) Object.assign(mark, { end: contextEnd, hash: contextHash });
            if (!isRollbackBaseMemory(source)) {
                mark.reports[entry.uid] = await digest(entry);
            }
            // Recheck both copies after staging, including time spent reading the
            // inherited book. A newer edit to the chat or book wins.
            const [latest, disk] = await Promise.all([read(ref, file), io.post('/api/worldinfo/get', { name })]);
            if (!latest || binding(latest.meta, manual) !== actual || latest.meta.STMemoryBooks?.narratorMode?.enabled ||
                !usesPrimaryBook(latest.meta, source, name) || await prefix(latest.messages, mark.end) !== mark.hash ||
                (name === generated && !acceptsBinding(latest.meta, actual, name, manual, mark.inherited))) return;
            if (fingerprint(disk) !== expected || io.names().includes(name) !== exists ||
                (exists && fingerprint(await io.load(name)) !== expected)) throw new Error('STMB branches: book changed');
            const liveRef = io.ref();
            if (liveRef.type === 'character' && owner(liveRef, liveRef.fileName) === mark.owner) {
                // Unsaved edits and binding changes in the open chat take precedence over the disk snapshot.
                const liveMeta = io.meta();
                if (await prefix(io.messages(), mark.end) !== mark.hash || liveMeta !== io.meta() || io.locked() ||
                    (io.manual && io.manual() !== manual) || !usesPrimaryBook(liveMeta, source, name) ||
                    !acceptsBinding(liveMeta, binding(liveMeta, manual), name, manual, mark.inherited)) return;
            }
            if (cancelled()) return;
            await io.save(name, data);
            if (!exists) await io.refresh();
            if (isRollbackBaseMemory(source)) {
                const meta = io.meta();
                if (binding(meta, manual) === name) {
                    await reconcileActiveBook(meta, name, file, name, manual, data, name === generated);
                }
            }
        });
    }

    async function distribute(plan, sourceName, source, summaries, cancelled = () => false) {
        if (!plan?.hash || !source || !sourceName) return;
        const previousEnd = getPreviousMemoryEnd(summaries, plan.ref.fileName);
        if (previousEnd === null) return;
        const contextEnd = Math.max(plan.end, previousEnd);
        const contextHash = contextEnd === plan.end ? plan.hash : plan.contextEnd === contextEnd && plan.contextHash;
        if (!contextHash) return;
        if (!isRollbackBaseMemory(source) && (!reportIsShared(source, plan.end) ||
            !belongsToChat(source, plan.ref.fileName) ||
            (Object.hasOwn(plan, 'priorEnd') && (!Number.isInteger(plan.priorEnd) || plan.priorEnd > plan.end)))) return;
        source = structuredClone(source);
        for (const target of plan.targets) {
            if (cancelled()) break;
            try {
                await copy({ ...plan, source: sourceName, contextEnd, contextHash }, target, source, cancelled);
            } catch (error) {
                io.warn(error);
            }
        }
    }

    async function attach(manual) {
        const ref = io.ref();
        if (ref.type !== 'character' || !ref.fileName || !ref.avatarUrl || io.locked()) return;
        const file = ref.fileName;
        const meta = io.meta();
        const bound = binding(meta, manual);
        const base = await resolveBookName(ref, file, { template: io.template?.(), names: io.names(), load: io.load });
        if (!base) return;
        const generated = nextBranchBookName(base, bound);
        const pending = io.names().includes(generated) ? await io.load(generated) : null;
        const state = pending?.[marker];
        // A formerly independent book may now be shared. Only a verified,
        // not-yet-attached backfill copy can supersede its own marked source.
        const split = state?.backfillSplit && state.owner === owner(ref, file) && state.manual === manual &&
            acceptsBinding(meta, bound, generated, manual, state.inherited);
        const current = !split && bound && io.names().includes(bound) ? await io.load(bound) : null;
        if (current?.[marker]?.owner === owner(ref, file)) {
            await reconcileActiveBook(meta, bound, file, bound, manual, current, generated !== base);
        } else if (state?.owner === owner(ref, file) && (generated === base || split)) {
            await reconcileActiveBook(meta, bound, file, generated, manual, pending, true);
        }
    }

    async function reconcileActiveBook(meta, bound, file, name, manual, book, generated) {
        const state = book[marker];
        const isCurrent = () => {
            const ref = io.ref();
            return ref.type === 'character' && owner(ref, ref.fileName) === state.owner &&
                meta === io.meta() && binding(meta, manual) === bound && !io.locked() &&
                (!io.manual || io.manual() === manual);
        };
        if (state.manual !== manual || !acceptsBinding(meta, bound, name, manual, state.inherited) || !isCurrent() ||
            await prefix(io.messages(), state.end) !== state.hash || !isCurrent() ||
            !acceptsBinding(meta, bound, name, manual, state.inherited)) return;
        if (applyAttachment(meta, { bound, file, name, manual, book, generated })) await io.saveMeta();
    }
    return { prepare, withPreviousMemories, distribute, attach, read };
}

// The full backfill uses the same ownership, attachment and inheritance rules.
export {
    marker as branchBookMarker, owner as branchBookOwner, binding as branchBookBinding,
    bookName as branchBookName, acceptsBinding as acceptsBranchBinding, applyAttachment as applyBranchAttachment, resolveBookName as resolveBranchBookName,
    bookNameCandidates as branchBookNameCandidates, legacyBookName as legacyBranchBookName,
    inheritBook as inheritBranchBook, getReportCheckpointEnd, snapshotCurrent as isCurrentReport,
};
