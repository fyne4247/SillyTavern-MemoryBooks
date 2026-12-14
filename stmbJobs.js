// Copyright (C) 2024–2026 Aiko Hanasaki
// SPDX-License-Identifier: AGPL-3.0-only

import {
    eventSource,
    event_types,
    name2,
    saveSettingsDebounced,
} from '../../../../script.js';
import {
    extension_settings,
    getContext,
    openThirdPartyExtensionMenu,
} from '../../../extensions.js';
import { loadWorldInfo } from '../../../world-info.js';
import { localforage } from '../../../../lib.js';
import { translate } from '../../../i18n.js';
import { Popup, POPUP_RESULT, POPUP_TYPE } from '../../../popup.js';
import { guardPendingProgress, isProgressChatLoaded, updateProgress } from './stmbProgress.js';
import { createViewSort } from './viewSort.js';
import {
    buildJobRetryPlan,
    buildMemoryOnlyRetryPlan,
    buildRetryJobInput,
    collectCanceledAfterMemoryJobs,
} from './stmbJobRetryPolicy.js';
import {
    buildAutoRetryInput,
    getAutoRetryLimit,
    getSidePromptLaneKey,
    laneFrontIndex,
    LANE_HOLD_STATES,
    selectStartableJobs,
    takeLaneJobs,
} from './sidePromptLanePolicy.js';
import {
    buildPersistedQueue,
    countPersistedJobs,
    groupJobRows,
    isReadablePersistedQueue,
    listPersistedJobIds,
    summarizeJobGroup,
} from './stmbJobQueuePolicy.js';

const MODULE_NAME = 'STMemoryBooks-Jobs';
const TOP_INFO_BAR_ID = 'extensionTopBar';
const TOP_INFO_BAR_CHAT_NAME_ID = 'extensionTopBarChatName';
const TOP_INFO_BAR_EXTENSION_URL = 'https://github.com/SillyTavern/Extension-TopInfoBar';
const JOB_BUTTON_ROOT_ID = 'stmb-jobs-topbar';
const JOB_DRAWER_ID = 'top_chat_stmb_jobs';
const INSTALL_TOP_INFO_BAR_RESULT = POPUP_RESULT.CUSTOM1;
const ACTIVE_STATES = new Set(['queued', 'running', 'capturing_scene', 'assembling_prompt', 'generating', 'awaiting_approval', 'needs_review', 'saving', 'post_save']);
const TERMINAL_STATES = new Set(['completed', 'failed', 'canceled', 'blocked', 'skipped']);
const RECENT_LIMIT = 25;
const jobsViewSort = createViewSort();

function updateJobsSortButtons() {
    const bar = jobsRows?.previousElementSibling;
    if (!bar?.classList.contains('stmb-sort-bar')) return;
    for (const button of bar.querySelectorAll('[data-sort-field]')) {
        const field = button.dataset.sortField;
        const label = field === 'title' ? tr('STMemoryBooks_Jobs_SortTitle', 'Job title') : tr('STMemoryBooks_Jobs_SortStatus', 'Status');
        button.textContent = `${label} ${jobsViewSort.field === field ? (jobsViewSort.direction === 1 ? '↑' : '↓') : '↕'}`;
        button.setAttribute('aria-label', `${label}: ${jobsViewSort.field === field
            ? jobsViewSort.direction === 1 ? tr('STMemoryBooks_SortAscending', 'ascending') : tr('STMemoryBooks_SortDescending', 'descending')
            : tr('STMemoryBooks_SortUnsorted', 'unsorted')}`);
    }
}
// Memory Assistance reviews only Clip entries and saves through the lorebook write lane, so it can run
// beside side prompts; its own limit of 1 keeps its runs in order.
const CONCURRENT_JOB_TYPES = new Set(['sidePrompt', 'memoryAssistance']);

const jobStores = new Map();
const jobExecutors = new Map();
const writeLanes = new Map();
const pendingApprovals = new Map();
const jobListeners = new Set();

let jobsUiInitialized = false;
let jobsEnabled = false;
let jobsRenderTimer = null;
let topBarButton = null;
let topBarBadge = null;
let jobsPanel = null;
let jobsSummary = null;
let jobsRows = null;
let jobsActions = null;
let missingTopInfoBarNoticeShown = false;

// Queue persistence: side prompt jobs are saved to browser storage and resumed after a reload.
// Only one tab owns the saved queue, so two open tabs do not both run it.
const QUEUE_STORAGE_KEY = 'STMemoryBooks_jobQueue';
const QUEUE_OWNER_KEY = 'STMemoryBooks_jobQueueOwner';
const QUEUE_OWNER_HEARTBEAT_MS = 30_000;
// Background tabs may run timers only once a minute, so an owner is stale only well after that.
const QUEUE_OWNER_STALE_MS = 150_000;
const QUEUE_PERSIST_DELAY_MS = 300;
const queueTabId = `stmb-tab-${Date.now().toString(16)}-${Math.random().toString(16).slice(2, 10)}`;
let queueOwner = false;
let queueRestored = false;
let queueOwnerTimer = null;
let firstOtherHeartbeat = null;
let queuePersistTimer = null;
// Jobs this tab last wrote to the saved queue. A tab that takes the queue over resumes these, so
// this tab stops them when it loses ownership.
let lastPersistedJobIds = new Set();
// Grouped job cards the user has opened.
const expandedJobGroups = new Set();

function placeJobsTopBarButton(topBar, wrapper) {
    const chatName = document.getElementById(TOP_INFO_BAR_CHAT_NAME_ID);
    const anchor = chatName?.parentElement === topBar ? chatName : null;
    if (wrapper.parentElement !== topBar || wrapper.nextElementSibling !== anchor) {
        topBar.insertBefore(wrapper, anchor);
    }
}

function tr(key, fallback, params = null) {
    let value = translate(fallback, key);
    if (params) {
        value = value.replace(/{{\s*(\w+)\s*}}/g, (_m, name) => {
            const replacement = params[name];
            return replacement === undefined || replacement === null ? '' : String(replacement);
        });
    }
    return value;
}

function getStmbModuleSettings() {
    if (!extension_settings.STMemoryBooks) {
        extension_settings.STMemoryBooks = {};
    }
    if (!extension_settings.STMemoryBooks.moduleSettings) {
        extension_settings.STMemoryBooks.moduleSettings = {};
    }
    return extension_settings.STMemoryBooks.moduleSettings;
}

function clampInt(value, min, max) {
    const number = Number(value);
    if (!Number.isFinite(number)) return min;
    return Math.max(min, Math.min(max, Math.floor(number)));
}

function getSidePromptJobLimit() {
    const moduleSettings = getStmbModuleSettings();
    return clampInt(moduleSettings.sidePromptsMaxConcurrent ?? 2, 1, 10);
}

function showMissingTopInfoBarNotice() {
    if (missingTopInfoBarNoticeShown) return;
    const moduleSettings = getStmbModuleSettings();
    if (moduleSettings.dismissMissingTopInfoBarJobsNotice === true) return;
    missingTopInfoBarNoticeShown = true;
    const noticeText = tr(
        'STMemoryBooks_Jobs_TopInfoBarMissingNotice',
        'Chat Top Bar is either disabled or not installed.\n\nThe optional Memory Books job queue uses Chat Top Bar to show the Jobs button and queue drawer. Chat Top Bar is an official SillyTavern extension by Cohee1207.\n\nInstall or enable Chat Top Bar to use job queueing. If you do not want to use Chat Top Bar, STMB will still work normally; only the job queue function will be unavailable.\n\nOfficial extension:\nhttps://github.com/SillyTavern/Extension-TopInfoBar',
    );
    const noticeHtml = escapeHtml(noticeText)
        .replace(
            escapeHtml(TOP_INFO_BAR_EXTENSION_URL),
            `<a href="${TOP_INFO_BAR_EXTENSION_URL}" target="_blank" rel="noopener noreferrer">${escapeHtml(TOP_INFO_BAR_EXTENSION_URL)}</a>`,
        )
        .split(/\n{2,}/)
        .map((paragraph) => `<p>${paragraph.replace(/\n/g, '<br>')}</p>`)
        .join('');

    const content = `
        <div class="stmb-jobs-topinfobar-notice">
            ${noticeHtml}
            <label class="checkbox_label stmb-jobs-topinfobar-dismiss">
                <input type="checkbox" id="stmb-jobs-dismiss-topinfobar-notice">
                <span>${escapeHtml(tr(
                    'STMemoryBooks_Jobs_TopInfoBarMissingDismiss',
                    'Dismiss and never show this notification again.',
                ))}</span>
            </label>
        </div>`;

    setTimeout(async () => {
        try {
            const popup = new Popup(content, POPUP_TYPE.TEXT, '', {
                okButton: tr('STMemoryBooks_OK', 'OK'),
                cancelButton: false,
                wide: false,
                allowVerticalScrolling: true,
                customButtons: [{
                    text: tr('STMemoryBooks_Jobs_TopInfoBarInstall', 'Install Chat Top Bar'),
                    result: INSTALL_TOP_INFO_BAR_RESULT,
                    classes: ['menu_button', 'whitespacenowrap'],
                }],
            });
            const result = await popup.show();
            if (popup.dlg?.querySelector('#stmb-jobs-dismiss-topinfobar-notice')?.checked) {
                moduleSettings.dismissMissingTopInfoBarJobsNotice = true;
                saveSettingsDebounced();
            }
            if (result === INSTALL_TOP_INFO_BAR_RESULT) {
                await openThirdPartyExtensionMenu(TOP_INFO_BAR_EXTENSION_URL);
            }
        } catch (error) {
            console.warn(`${MODULE_NAME}: missing TopInfoBar notice failed`, error);
        }
    }, 0);
}

function safeClone(value) {
    if (value === undefined) return undefined;
    try {
        return structuredClone(value);
    } catch {
        return JSON.parse(JSON.stringify(value));
    }
}

function normalizeParentJobOrder(value) {
    if (value === undefined || value === null || value === '') return null;
    const order = Number(value);
    return Number.isFinite(order) ? order : null;
}

function escapeHtml(value) {
    return String(value ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

function normalizeLaneIdentity(identity) {
    if (identity && typeof identity === 'object') {
        return Object.entries(identity)
            .sort(([a], [b]) => a.localeCompare(b))
            .map(([key, value]) => `${key}:${String(value ?? '')}`)
            .join('|');
    }
    return String(identity || '').trim() || '__stmb_default_lane__';
}

export async function withStmbWriteLane(identity, task) {
    const key = normalizeLaneIdentity(identity);
    const previousTail = writeLanes.get(key) || Promise.resolve();
    const runPromise = previousTail.catch(() => {}).then(async () => {
        try {
            return await task();
        } finally {
            // The lane is advanced by storedTail below. This finally is intentionally
            // present so cancellation/throw paths cannot skip release semantics.
        }
    });
    const storedTail = runPromise.catch(() => {}).finally(() => {
        if (writeLanes.get(key) === storedTail) {
            writeLanes.delete(key);
        }
    });
    writeLanes.set(key, storedTail);
    return await runPromise;
}

function makeJobId() {
    return `stmb-job-${Date.now().toString(16)}-${Math.random().toString(16).slice(2, 10)}`;
}

export function getCurrentStmbChatRef() {
    const context = getContext();
    if (context?.groupId) {
        const group = Array.isArray(context.groups)
            ? context.groups.find(item => String(item?.id) === String(context.groupId))
            : null;
        const chatId = String(context.chatId || group?.chat_id || '').trim();
        return {
            type: 'group',
            groupId: String(context.groupId),
            chatId,
            fileName: chatId,
            label: chatId || String(context.groupId),
        };
    }

    const character = Array.isArray(context?.characters)
        ? context.characters[context.characterId]
        : null;
    const fileName = String(context?.chatId || character?.chat || '').trim();
    const avatarUrl = String(character?.avatar || '').trim();
    return {
        type: 'character',
        characterId: Number.isFinite(Number(context?.characterId)) ? Number(context.characterId) : null,
        characterName: String(character?.name || name2 || '').trim(),
        avatarUrl,
        fileName,
        label: `${avatarUrl || 'char'}:${fileName || 'chat'}`,
    };
}

export function getStmbChatKey(chatRef = null) {
    const ref = chatRef || getCurrentStmbChatRef();
    if (ref?.type === 'group') {
        const id = String(ref.chatId || ref.fileName || '').trim();
        const groupId = String(ref.groupId || '').trim();
        return `group:${groupId}:${id || '__no_chat__'}`;
    }
    if (ref?.type === 'character') {
        const avatar = String(ref.avatarUrl || ref.characterId || 'char').trim();
        const fileName = String(ref.fileName || '').trim();
        return `character:${avatar}:${fileName || '__no_chat__'}`;
    }
    return `fallback:${String(ref?.label || 'char-chatname').trim()}`;
}

function isSameChatRef(left, right) {
    if (!left || !right || left.type !== right.type) return false;
    if (left.type === 'group') {
        return String(left.groupId || '') === String(right.groupId || '')
            && String(left.chatId || left.fileName || '') === String(right.chatId || right.fileName || '');
    }
    return String(left.avatarUrl || '') === String(right.avatarUrl || '')
        && String(left.fileName || '') === String(right.fileName || '');
}

function ensureStore(chatKey) {
    const key = String(chatKey || '').trim();
    if (!key) {
        throw new Error('STMB job chat key is required.');
    }
    if (!jobStores.has(key)) {
        jobStores.set(key, {
            queue: [],
            runningJobs: [],
            recentHistory: [],
            heldLanes: new Map(),
            runnerActive: false,
            lastUpdated: Date.now(),
        });
    }
    return jobStores.get(key);
}

function getRunningJobs(store) {
    if (!store) return [];
    if (Array.isArray(store.runningJobs)) return store.runningJobs;
    store.runningJobs = store.runningJob ? [store.runningJob] : [];
    delete store.runningJob;
    return store.runningJobs;
}

/**
 * Paused lanes. Each lane maps to its pauses in lane order: [{ blockerId, jobs }]. A pause holds the
 * runs queued after a run that did not complete (its blocker). A lane can have more than one pause:
 * when an earlier run fails while later runs are already paused, the earlier pause goes in front,
 * and the later pause stays paused behind it until the earlier one is resolved.
 */
function getHeldLanes(store) {
    if (!store) return new Map();
    if (!(store.heldLanes instanceof Map)) store.heldLanes = new Map();
    return store.heldLanes;
}

function getHeldSegments(store, lane) {
    const segments = lane ? getHeldLanes(store).get(lane) : null;
    return Array.isArray(segments) ? segments : [];
}

function getAllHeldSegments(store) {
    return [...getHeldLanes(store).values()].flat();
}

function getHeldJobs(store) {
    return getAllHeldSegments(store).flatMap(segment => segment.jobs);
}

function findHeldSegment(store, jobId) {
    const id = String(jobId || '');
    if (!id) return null;
    for (const [lane, segments] of getHeldLanes(store).entries()) {
        const index = segments.findIndex(segment => segment.blockerId === id);
        if (index !== -1) return { lane, index, segments };
    }
    return null;
}

function findHeldLaneForBlocker(store, jobId) {
    return findHeldSegment(store, jobId)?.lane || '';
}

function markHeld(jobs, blockerId) {
    for (const job of jobs) {
        job.state = 'held';
        job.heldBy = blockerId;
        job.updatedAt = Date.now();
    }
}

/**
 * When a run of a side prompt lane does not complete, pause the later runs of that lane
 * instead of letting them run on top of a missing report.
 * fromIndex is where the run sat in the queue: lane runs queued ahead of it are earlier ranges
 * and stay runnable. A run that was running had no queued runs ahead of it, so it defaults to 0.
 * Queued and running runs of a lane always come before its paused runs, so this pause goes in
 * front of any the lane already has.
 */
function holdLaneAfter(store, job, fromIndex = 0) {
    const lane = getSidePromptLaneKey(job);
    if (!lane || !LANE_HOLD_STATES.has(String(job.state || ''))) return;
    const { held, remaining } = takeLaneJobs(store.queue, lane, fromIndex);
    const segments = getHeldSegments(store, lane);
    // With nothing queued after it and no later pause, there is nothing to keep behind this run.
    if (held.length === 0 && segments.length === 0) return;
    markHeld(held, job.id);
    store.queue = remaining;
    getHeldLanes(store).set(lane, [{ blockerId: job.id, jobs: held }, ...segments]);
}

/**
 * Resolves the pause a blocker caused: cancel its paused runs, or release them (after retryJob, when
 * the blocker is being retried). Released runs go back into the queue only when no earlier pause of
 * the lane is still waiting; otherwise they stay paused behind that earlier blocker.
 * @returns {number} the number of runs canceled
 */
function resolveHeldSegment(store, blockerId, { cancel = false, retryJob = null } = {}) {
    const found = findHeldSegment(store, blockerId);
    if (!found) return 0;
    const { lane, index, segments } = found;
    const [segment] = segments.splice(index, 1);
    let canceled = 0;
    if (cancel) {
        canceled = cancelHeldJobs(store, segment.jobs);
    } else {
        const jobs = retryJob ? [retryJob, ...segment.jobs] : segment.jobs;
        if (index > 0) {
            const earlier = segments[index - 1];
            markHeld(jobs, earlier.blockerId);
            earlier.jobs.push(...jobs);
        } else {
            for (const job of jobs) {
                job.state = 'queued';
                delete job.heldBy;
                job.updatedAt = Date.now();
                store.queue.push(job);
            }
        }
    }
    // A pause with no runs and no later pause behind it keeps nothing back. An empty pause with
    // later ones behind it stays: it keeps them waiting until this earlier run is retried or skipped.
    while (segments.length > 0 && segments[segments.length - 1].jobs.length === 0) segments.pop();
    if (segments.length === 0) getHeldLanes(store).delete(lane);
    return canceled;
}

/** Whether a blocker has paused runs of its own, rather than only keeping later pauses waiting. */
function heldSegmentHasRuns(store, jobId) {
    const found = findHeldSegment(store, jobId);
    return Boolean(found && found.segments[found.index].jobs.length > 0);
}

/**
 * Skip and Cancel paused for a run that pauses its lane. A run with no paused runs of its own
 * only keeps later pauses waiting, so it offers Skip alone, which stops it doing that.
 */
function renderLaneActions(job, hasOwnRuns) {
    const skipHelp = hasOwnRuns
        ? tr('STMemoryBooks_Jobs_SkipLaneHelp', 'Run the paused later runs without retrying this one')
        : tr('STMemoryBooks_Jobs_SkipLaneOrderHelp', 'Stop waiting on this run; later runs paused by other runs stay paused until those are handled');
    const skip = `<button type="button" class="menu_button stmb-jobs-row-action" data-action="skip-lane" data-job-id="${escapeHtml(job.id)}" title="${escapeHtml(skipHelp)}">${escapeHtml(tr('STMemoryBooks_Jobs_SkipLane', 'Skip'))}</button>`;
    if (!hasOwnRuns) return skip;
    return `${skip}
               <button type="button" class="menu_button stmb-jobs-row-action" data-action="cancel-lane" data-job-id="${escapeHtml(job.id)}">${escapeHtml(tr('STMemoryBooks_Jobs_CancelLane', 'Cancel paused'))}</button>`;
}

function cancelHeldJobs(store, jobs) {
    for (const job of jobs) {
        job.cancelled = true;
        job.state = 'canceled';
        delete job.heldBy;
        job.finishedAt = Date.now();
        store.recentHistory.unshift(job);
    }
    return jobs.length;
}

function cancelAllHeldLanes(store) {
    let count = 0;
    for (const segment of getAllHeldSegments(store)) {
        count += cancelHeldJobs(store, segment.jobs);
    }
    getHeldLanes(store).clear();
    return count;
}

function cloneJobForView(job = {}) {
    return {
        id: String(job.id || ''),
        chatKey: String(job.chatKey || ''),
        type: String(job.type || ''),
        state: String(job.state || 'queued'),
        title: String(job.title || ''),
        detail: String(job.detail || ''),
        error: job.error ? { ...job.error } : null,
        result: job.result ? safeClone(job.result) : null,
        createdAt: Number(job.createdAt || 0),
        startedAt: Number(job.startedAt || 0),
        updatedAt: Number(job.updatedAt || 0),
        finishedAt: Number(job.finishedAt || 0),
        chatTitle: String(job.chatTitle || ''),
        characterName: String(job.characterName || ''),
        lorebookName: String(job.lorebookName || job.payload?.lorebookName || ''),
        range: job.range ? { ...job.range } : null,
        approvalRequest: job.approvalRequest ? safeClone(job.approvalRequest) : null,
        parentJobId: String(job.parentJobId || ''),
        parentJobOrder: normalizeParentJobOrder(job.parentJobOrder),
        heldBy: String(job.heldBy || ''),
        laneKey: getSidePromptLaneKey(job),
        restoredAt: Number(job.restoredAt || 0),
        autoRetryAttempt: Number(job.payload?.autoRetryAttempt || 0),
        autoRetryLimit: getAutoRetryLimit(job),
        autoRetried: job.autoRetried === true,
    };
}

function touchStore(store, persist = true) {
    store.lastUpdated = Date.now();
    if (persist) schedulePersistQueue();
    notifyJobListeners();
}

function getQueueStorage() {
    // SillyTavern's IndexedDB wrapper. The tests load this file without its imports.
    return typeof localforage === 'undefined' ? null : localforage;
}

function getQueueOwnerStorage() {
    try {
        return globalThis.localStorage || null;
    } catch {
        return null;
    }
}

function readQueueOwner(storage) {
    try {
        return JSON.parse(storage.getItem(QUEUE_OWNER_KEY) || 'null');
    } catch {
        return null;
    }
}

/** Claims or refreshes this tab's ownership of the saved queue. Returns whether this tab owns it. */
function claimQueueOwnership() {
    const storage = getQueueOwnerStorage();
    if (!storage) return true;
    const now = Date.now();
    const owner = readQueueOwner(storage);
    if (owner && owner.tabId !== queueTabId && now - Number(owner.at || 0) < QUEUE_OWNER_STALE_MS) {
        return false;
    }
    try {
        storage.setItem(QUEUE_OWNER_KEY, JSON.stringify({ tabId: queueTabId, at: now }));
    } catch {
        return true;
    }
    return readQueueOwner(storage)?.tabId === queueTabId;
}

function releaseQueueOwnership() {
    if (!queueOwner) return;
    persistQueueNow();
    const storage = getQueueOwnerStorage();
    if (storage && readQueueOwner(storage)?.tabId === queueTabId) {
        try {
            storage.removeItem(QUEUE_OWNER_KEY);
        } catch {}
    }
    queueOwner = false;
}

function schedulePersistQueue() {
    if (!queueOwner || !queueRestored || queuePersistTimer) return;
    queuePersistTimer = setTimeout(() => {
        queuePersistTimer = null;
        persistQueueNow();
    }, QUEUE_PERSIST_DELAY_MS);
}

/** Whether another tab has taken the saved queue over, by the owner record it wrote. */
function queueTakenByAnotherTab() {
    const storage = getQueueOwnerStorage();
    if (!storage) return false;
    const owner = readQueueOwner(storage);
    return Boolean(owner?.tabId && owner.tabId !== queueTabId);
}

function persistQueueNow() {
    const storage = getQueueStorage();
    if (!storage || !queueOwner || !queueRestored) return;
    if (queuePersistTimer) {
        clearTimeout(queuePersistTimer);
        queuePersistTimer = null;
    }
    // A tab that slept past its heartbeat must not write over the queue another tab now runs.
    if (queueTakenByAnotherTab()) {
        handleQueueOwnershipLost();
        return;
    }
    const saved = buildPersistedQueue([...jobStores.entries()].map(([chatKey, store]) => [chatKey, {
        running: getRunningJobs(store),
        queue: store.queue,
        heldLanes: getHeldLanes(store),
        recentHistory: store.recentHistory,
    }]));
    const ids = new Set(listPersistedJobIds(saved));
    const write = countPersistedJobs(saved) > 0
        ? storage.setItem(QUEUE_STORAGE_KEY, saved)
        : storage.removeItem(QUEUE_STORAGE_KEY);
    return Promise.resolve(write).then(() => {
        if (queueOwner) lastPersistedJobIds = ids;
        else if (queueTakenByAnotherTab()) fenceTransferredJobs(ids);
    }).catch(error => console.warn(`${MODULE_NAME}: saving the job queue failed`, error));
}

function reviveStoredJob(stored, { keepState = false } = {}) {
    const now = Date.now();
    // Restored runs keep their place among runs queued in other chats; new runs are queued after them.
    const savedSequence = Number(stored?.queueSequence || 0);
    if (savedSequence > jobQueueSequence) jobQueueSequence = savedSequence;
    return {
        ...stored,
        queueSequence: savedSequence > 0 ? savedSequence : ++jobQueueSequence,
        state: keepState ? String(stored.state || 'failed') : 'queued',
        startedAt: keepState ? Number(stored.startedAt || 0) || null : null,
        finishedAt: keepState ? Number(stored.finishedAt || now) : null,
        updatedAt: now,
        restoredAt: now,
        result: null,
        approvalRequest: null,
        error: keepState ? stored.error || null : null,
        abortController: new AbortController(),
        cancelled: false,
    };
}

function getAllStoreJobIds(store) {
    return new Set([
        ...getRunningJobs(store),
        ...store.queue,
        ...getHeldJobs(store),
        ...store.recentHistory,
    ].map(job => job.id));
}

/** Puts the saved queue back and starts it. Jobs this tab already has are not added twice. */
async function restorePersistedQueue() {
    const storage = getQueueStorage();
    if (!storage) {
        queueRestored = true;
        return;
    }
    let saved = null;
    try {
        saved = await storage.getItem(QUEUE_STORAGE_KEY);
    } catch (error) {
        console.warn(`${MODULE_NAME}: reading the saved job queue failed`, error);
    }
    if (!queueOwner) return;
    queueRestored = true;
    if (!isReadablePersistedQueue(saved)) return;
    lastPersistedJobIds = new Set(listPersistedJobIds(saved));

    let restored = 0;
    for (const [chatKey, savedStore] of Object.entries(saved.stores)) {
        const store = ensureStore(chatKey);
        const known = getAllStoreJobIds(store);
        for (const stored of savedStore.jobs || []) {
            if (!stored?.id || known.has(stored.id)) continue;
            store.queue.push(reviveStoredJob(stored));
            restored++;
        }
        // Pauses come back per lane in lane order. A lane this tab already pauses is left as it is.
        const restoredLanes = new Map();
        for (const savedLane of savedStore.heldLanes || []) {
            const lane = String(savedLane?.lane || '');
            const jobs = (savedLane?.jobs || [])
                .filter(stored => stored?.id && !known.has(stored.id))
                .map(stored => reviveStoredJob(stored));
            restored += jobs.length;
            const segments = restoredLanes.get(lane) || [];
            const blocker = savedLane?.blocker;
            if (lane && blocker?.id && !known.has(blocker.id) && !getHeldLanes(store).has(lane)) {
                // Keep the lane paused behind the run that paused it, so it can still be retried or skipped.
                store.recentHistory.unshift(reviveStoredJob(blocker, { keepState: true }));
                markHeld(jobs, blocker.id);
                segments.push({ blockerId: blocker.id, jobs });
                restoredLanes.set(lane, segments);
            } else if (segments.length > 0) {
                // Its own blocker is gone; these runs stay paused behind the earlier pause of their lane.
                const earlier = segments[segments.length - 1];
                markHeld(jobs, earlier.blockerId);
                earlier.jobs.push(...jobs);
            } else {
                store.queue.push(...jobs);
            }
        }
        for (const [lane, segments] of restoredLanes.entries()) {
            while (segments.length > 0 && segments[segments.length - 1].jobs.length === 0) segments.pop();
            if (segments.length > 0) getHeldLanes(store).set(lane, segments);
        }
        // An automatic retry still waiting out its delay lost its timer with the old page.
        const now = Date.now();
        for (const job of store.queue) {
            if (job.restoredAt > 0 && Number(job.notBefore || 0) > now) wakeAfterRetryDelay(chatKey, store, job);
        }
        touchStore(store);
        runNextJob(chatKey).catch(error => console.warn(`${MODULE_NAME}: queue runner failed`, error));
    }
    if (restored > 0 && typeof toastr !== 'undefined') {
        toastr.info(
            tr('STMemoryBooks_Jobs_RestoredToast', 'Resumed {{count}} Memory Books side prompt job(s) from before the page was closed.', { count: restored }),
            'STMemoryBooks',
        );
    }
}

function checkQueueOwnership() {
    if (queueOwner && queueTakenByAnotherTab()) handleQueueOwnershipLost();
    const owned = claimQueueOwnership();
    if (!owned && firstOtherHeartbeat === null) {
        firstOtherHeartbeat = readQueueOwner(getQueueOwnerStorage())?.at ?? 0;
    }
    if (owned && !queueOwner) {
        queueOwner = true;
        queueRestored = false;
        restorePersistedQueue()
            .catch(error => console.warn(`${MODULE_NAME}: restoring the job queue failed`, error))
            .finally(() => schedulePersistQueue());
    } else if (!owned && queueOwner) {
        handleQueueOwnershipLost();
    }
}

/**
 * Another tab took over the saved queue and resumes the jobs this tab last saved. Stop writing to
 * the saved queue, and stop those jobs here so the two tabs do not both run and save them.
 */
function handleQueueOwnershipLost() {
    queueOwner = false;
    if (queuePersistTimer) {
        clearTimeout(queuePersistTimer);
        queuePersistTimer = null;
    }
    const moved = fenceTransferredJobs(lastPersistedJobIds);
    lastPersistedJobIds = new Set();
    if (moved > 0 && typeof toastr !== 'undefined') {
        toastr.warning(
            tr('STMemoryBooks_Jobs_MovedToOtherTab', '{{count}} Memory Books side prompt job(s) moved to another open tab, which runs them now.', { count: moved }),
            'STMemoryBooks',
        );
    }
}

/**
 * Takes the given jobs out of this tab: running ones are aborted and do not save, waiting ones
 * leave the queue and their paused lanes. They are not kept in this tab's history, since the tab
 * that took them over shows and runs them. Returns the number of jobs stopped.
 */
function fenceTransferredJobs(ids) {
    if (!ids || ids.size === 0) return 0;
    let moved = 0;
    for (const [chatKey, store] of jobStores.entries()) {
        let changed = 0;
        for (const job of getRunningJobs(store)) {
            if (!ids.has(job.id)) continue;
            job.transferredAway = true;
            job.cancelled = true;
            try {
                job.abortController.abort('stmb-queue-transferred');
            } catch {}
            const approval = pendingApprovals.get(job.id);
            if (approval) {
                pendingApprovals.delete(job.id);
                approval.resolve({ decision: 'cancel' });
            }
            changed++;
        }
        const keep = store.queue.filter(job => !ids.has(job.id));
        changed += store.queue.length - keep.length;
        store.queue = keep;
        for (const [lane, segments] of [...getHeldLanes(store).entries()]) {
            for (const segment of segments) {
                const left = segment.jobs.filter(job => !ids.has(job.id));
                changed += segment.jobs.length - left.length;
                segment.jobs = left;
            }
            while (segments.length > 0 && segments[segments.length - 1].jobs.length === 0) segments.pop();
            if (segments.length === 0) getHeldLanes(store).delete(lane);
        }
        // A saved blocker went with its paused runs; keep it only while it still pauses runs here.
        const blockers = new Set(getAllHeldSegments(store).map(segment => segment.blockerId));
        store.recentHistory = store.recentHistory.filter(job => !ids.has(job.id)
            || blockers.has(job.id)
            || !LANE_HOLD_STATES.has(String(job.state || '')));
        if (changed > 0) {
            moved += changed;
            touchStore(store);
        }
    }
    if (moved > 0) {
        // Runs left here may have been waiting on the moved runs' lanes, in this chat or another.
        for (const [chatKey, store] of jobStores.entries()) {
            if (store.queue.length === 0) continue;
            runNextJob(chatKey).catch(error => console.warn(`${MODULE_NAME}: queue runner failed`, error));
        }
    }
    return moved;
}

function handleBeforeUnload(event) {
    if (!hasActiveStmbJobs()) return undefined;
    // Browsers show their own "Leave site?" text; the message itself is ignored.
    event.preventDefault();
    event.returnValue = '';
    return '';
}

function startQueuePersistence() {
    if (queueOwnerTimer || typeof window === 'undefined') return;
    checkQueueOwnership();
    queueOwnerTimer = setInterval(checkQueueOwnership, QUEUE_OWNER_HEARTBEAT_MS);
    document.addEventListener?.('visibilitychange', () => {
        if (document.hidden) {
            persistQueueNow();
            return;
        }
        checkQueueOwnership();
        for (const [key, store] of jobStores) {
            if (store.queue.length) runNextJob(key).catch(error => console.warn(MODULE_NAME, error));
        }
    });
    window.addEventListener('beforeunload', handleBeforeUnload);
    window.addEventListener('pagehide', event => {
        // A cached page can resume its existing executors. Keep its lease until takeover.
        if (event.persisted) persistQueueNow();
        else releaseQueueOwnership();
    });
    window.addEventListener('pageshow', event => {
        if (!event.persisted) return;
        const storage = getQueueOwnerStorage();
        if (queueOwner && storage && readQueueOwner(storage)?.tabId !== queueTabId) handleQueueOwnershipLost();
        checkQueueOwnership();
    });
}

function notifyJobListeners() {
    for (const listener of jobListeners) {
        try {
            listener();
        } catch (error) {
            console.warn(`${MODULE_NAME}: listener failed`, error);
        }
    }
    renderStmbJobsUi();
}

function finishJob(store, job, state, patch = {}) {
    if (job.transferredAway) {
        // Another tab resumed this run from the saved queue; it finishes there.
        store.runningJobs = getRunningJobs(store).filter(item => item.id !== job.id);
        touchStore(store);
        return;
    }
    job.state = state;
    job.finishedAt = Date.now();
    job.updatedAt = job.finishedAt;
    Object.assign(job, patch);
    store.runningJobs = getRunningJobs(store).filter(item => item.id !== job.id);
    store.recentHistory.unshift(job);
    trimRecentHistory(store);
    if (!queueAutoRetry(store, job)) {
        holdLaneAfter(store, job);
    }
    touchStore(store);
}

/** Puts a failed side prompt run back at the front of its lane, if its side prompt allows it. */
function queueAutoRetry(store, job) {
    const input = buildAutoRetryInput(job, buildRetryJobInput, Date.now());
    if (!input) return false;
    const retryJob = normalizeJobInput({ ...input, chatRef: job.chatRef, chatKey: job.chatKey });
    retryJob.notBefore = input.notBefore;
    job.autoRetried = true;
    store.queue.splice(laneFrontIndex(store.queue, retryJob), 0, retryJob);
    wakeAfterRetryDelay(job.chatKey, store, retryJob);
    return true;
}

/** Starts the queue again once a queued run's automatic retry delay is over. */
function wakeAfterRetryDelay(chatKey, store, retryJob) {
    const delay = Math.max(0, Number(retryJob.notBefore || 0) - Date.now());
    setTimeout(() => {
        runNextJob(chatKey).catch(error => console.warn(`${MODULE_NAME}: queue runner failed`, error));
        // If the retry cannot start yet in its own chat, other chats waiting on the lane may go on.
        // Not when jobs were turned off or the retry was canceled during the delay.
        if (!areStmbJobsEnabled() || !store.queue.includes(retryJob)) return;
        wakeStoresWaitingOnLane(chatKey, getSidePromptLaneKey(retryJob));
    }, delay + 50);
}

function trimRecentHistory(store) {
    if (store.recentHistory.length <= RECENT_LIMIT) return;
    // Keep the run that paused a lane so it can still be retried, skipped, or canceled.
    const blockers = new Set(getAllHeldSegments(store).map(segment => segment.blockerId));
    const kept = store.recentHistory.slice(0, RECENT_LIMIT);
    for (const job of store.recentHistory.slice(RECENT_LIMIT)) {
        if (blockers.has(job.id)) kept.push(job);
    }
    store.recentHistory = kept;
}

function buildContext(store, job) {
    return {
        store,
        job,
        signal: job.abortController.signal,
        isCancelled() {
            if (queueOwner && queueTakenByAnotherTab()) handleQueueOwnershipLost();
            return job.abortController.signal.aborted || job.cancelled === true;
        },
        throwIfCancelled() {
            if (this.isCancelled()) {
                const error = new Error('Cancelled');
                error.name = 'AbortError';
                throw error;
            }
        },
        setState(state, options = {}) {
            if (this.isCancelled()) return;
            job.state = String(state || job.state || 'running');
            if (typeof options.detail === 'string') {
                job.detail = options.detail;
            }
            job.updatedAt = Date.now();
            touchStore(store, false);
        },
        setDetail(detail) {
            if (this.isCancelled()) return;
            job.detail = String(detail || '');
            job.updatedAt = Date.now();
            touchStore(store, false);
        },
        setResult(result) {
            if (this.isCancelled()) return;
            job.result = safeClone(result);
            job.updatedAt = Date.now();
            touchStore(store, false);
        },
        patch(patch = {}) {
            if (this.isCancelled()) return;
            Object.assign(job, patch);
            job.updatedAt = Date.now();
            touchStore(store);
        },
        enqueue(input = {}) {
            return enqueueStmbJob({ ...input, chatRef: safeClone(job.chatRef), chatKey: job.chatKey });
        },
    };
}

function isConcurrentJob(job) {
    return CONCURRENT_JOB_TYPES.has(String(job?.type || ''));
}

function getConcurrentJobLimit(type) {
    return type === 'sidePrompt' ? getSidePromptJobLimit() : 1;
}

async function executeRunningJob(chatKey, store, job, executor) {
    try {
        const context = buildContext(store, job);
        await executor(job, context);
        if (context.isCancelled()) {
            finishJob(store, job, 'canceled', { detail: job.detail || 'Canceled' });
        } else if (!TERMINAL_STATES.has(job.state)) {
            finishJob(store, job, 'completed');
        } else {
            finishJob(store, job, job.state);
        }
    } catch (error) {
        const isAbort = String(error?.name || '') === 'AbortError' || String(error?.message || '').includes('Cancelled');
        const needsReview = String(error?.name || '') === 'StmbJobNeedsReview';
        finishJob(store, job, isAbort ? 'canceled' : needsReview ? 'blocked' : 'failed', {
            error: isAbort ? null : { message: String(error?.message || error) },
            detail: isAbort ? 'Canceled' : needsReview ? 'Needs review' : job.detail,
        });
    } finally {
        // Other chats waiting on this lane go first: a run they queued earlier takes the lane next.
        wakeStoresWaitingOnLane(chatKey, getSidePromptLaneKey(job));
        runNextJob(chatKey).catch(error => console.warn(`${MODULE_NAME}: queue runner failed`, error));
    }
}

/**
 * Lanes this chat must leave to another chat for now. Two chats that share a lorebook write the
 * same tracker entry, so a lane is owned across chats:
 * - a run of the lane is running in another chat;
 * - another chat has a run of the lane queued earlier than this chat's next one (first come, first
 *   served, so one busy chat cannot keep the lane from the others), and that run is either waiting
 *   out an automatic retry delay or could start in its own chat now. An earlier run stuck behind
 *   other work in its own chat does not hold this chat up.
 * A lane paused in another chat does not hold this chat: that pause can only be resolved from the
 * other chat, and this chat's user could not see why its runs were waiting.
 */
function getLanesBusyElsewhere(chatKey, store, now = Date.now(), deferredTo = new Set(), judgeStartable = true) {
    const busy = new Set();
    const firstHere = new Map();
    for (const job of store?.queue || []) {
        const lane = getSidePromptLaneKey(job);
        if (lane && !firstHere.has(lane)) firstHere.set(lane, job);
    }
    const queuedEarlier = (job, mine) => Number(job?.queueSequence || 0) < Number(mine?.queueSequence || 0);
    for (const [key, other] of jobStores.entries()) {
        if (key === chatKey) continue;
        for (const job of getRunningJobs(other)) {
            const lane = getSidePromptLaneKey(job);
            if (lane) busy.add(lane);
        }
        // Runs the other chat could start right now, judged inside that chat alone.
        let startableThere = null;
        for (const job of other.queue || []) {
            const lane = getSidePromptLaneKey(job);
            if (!lane || busy.has(lane)) continue;
            // Only a run queued before this chat's own run of the lane gets to go first.
            const mine = firstHere.get(lane);
            if (!mine || !queuedEarlier(job, mine)) continue;
            if (Number(job?.notBefore || 0) > now) {
                // An earlier run waiting out a retry delay keeps the lane; it wakes this chat when it ends.
                busy.add(lane);
                continue;
            }
            // Judged one level deep: inside that check, any earlier run elsewhere simply counts as busy.
            if (!judgeStartable) {
                busy.add(lane);
                continue;
            }
            startableThere ??= new Set(selectStartableJobs(other.queue, getRunningJobs(other), {
                isConcurrent: isConcurrentJob,
                limitFor: getConcurrentJobLimit,
                now,
                busyLanes: getLanesBusyElsewhere(key, other, now, new Set(), false),
            }).map(item => item.id));
            // An earlier run stuck behind other work in its own chat does not hold this chat up.
            if (startableThere.has(job.id)) {
                busy.add(lane);
                deferredTo.add(key);
            }
        }
    }
    return busy;
}

/**
 * Lanes are owned across chats: two chats that share a lorebook write the same tracker entry.
 * When a run of a lane finishes, start the next waiting run of that lane in the other chats.
 */
function wakeStoresWaitingOnLane(chatKey, lane) {
    if (!lane) return;
    for (const [key, store] of jobStores.entries()) {
        if (key === chatKey) continue;
        if (!store.queue.some(job => getSidePromptLaneKey(job) === lane)) continue;
        runNextJob(key).catch(error => console.warn(`${MODULE_NAME}: queue runner failed`, error));
    }
}

/**
 * After runs leave this chat's queue without running (canceled), another chat may have been
 * leaving a shared lane to them; let those chats start.
 */
function wakeOtherStores(chatKey) {
    for (const [key, store] of jobStores.entries()) {
        if (key === chatKey || store.queue.length === 0) continue;
        runNextJob(key).catch(error => console.warn(`${MODULE_NAME}: queue runner failed`, error));
    }
}

function startQueuedJob(chatKey, store, job) {
    store.queue = store.queue.filter(item => item.id !== job.id);
    getRunningJobs(store).push(job);
    job.state = 'running';
    job.startedAt = Date.now();
    job.updatedAt = job.startedAt;
    touchStore(store);

    const executor = jobExecutors.get(String(job.type || ''));
    if (!executor) {
        finishJob(store, job, 'failed', { error: { message: `No executor registered for ${job.type}` } });
        // The run ended without running: let other chats waiting on its lane go on.
        wakeStoresWaitingOnLane(chatKey, getSidePromptLaneKey(job));
        return;
    }

    executeRunningJob(chatKey, store, job, executor)
        .catch(error => console.warn(`${MODULE_NAME}: queued job failed outside executor wrapper`, error));
}

// Chats already started in the current round of passing shared lanes between chats.
let lanePassRound = null;

async function runNextJob(chatKey) {
    if (queueOwner && queueTakenByAnotherTab()) handleQueueOwnershipLost();
    const store = ensureStore(chatKey);
    if (store.runnerActive || store.queue.length === 0) {
        return;
    }
    store.runnerActive = true;
    // Chats this one left a shared lane to: make sure they get to start it.
    const deferredTo = new Set();
    try {
        const startable = selectStartableJobs(store.queue, getRunningJobs(store), {
            isConcurrent: isConcurrentJob,
            limitFor: getConcurrentJobLimit,
            busyLanes: getLanesBusyElsewhere(String(chatKey || ''), store, Date.now(), deferredTo),
        });
        for (const job of startable) {
            startQueuedJob(chatKey, store, job);
        }
    } finally {
        store.runnerActive = false;
    }
    // Each chat is visited once per round, so two chats that each wait on the other stop here.
    const outerRound = lanePassRound === null;
    if (outerRound) lanePassRound = new Set();
    lanePassRound.add(String(chatKey || ''));
    try {
        for (const key of deferredTo) {
            if (lanePassRound.has(key)) continue;
            runNextJob(key).catch(error => console.warn(`${MODULE_NAME}: queue runner failed`, error));
        }
    } finally {
        if (outerRound) lanePassRound = null;
    }
}

// Order in which jobs were queued, across all chats (createdAt can repeat within a millisecond).
let jobQueueSequence = 0;

function normalizeJobInput(input = {}) {
    const chatRef = safeClone(input.chatRef || getCurrentStmbChatRef());
    const chatKey = String(input.chatKey || getStmbChatKey(chatRef)).trim();
    return {
        id: String(input.id || makeJobId()),
        chatKey,
        chatRef,
        type: String(input.type || 'memory'),
        state: 'queued',
        createdAt: Date.now(),
        // A retry keeps the place of the run it repeats, so it is not sent to the back behind other chats.
        queueSequence: Number(input.queueSequence) > 0 ? Number(input.queueSequence) : ++jobQueueSequence,
        startedAt: null,
        finishedAt: null,
        updatedAt: Date.now(),
        title: String(input.title || ''),
        detail: String(input.detail || ''),
        // The detail a job was queued with; cancel and failure overwrite `detail`, and a retry restores this.
        initialDetail: String(input.initialDetail ?? input.detail ?? ''),
        lorebookName: String(input.lorebookName || input.payload?.lorebookName || ''),
        range: input.range ? safeClone(input.range) : null,
        payload: input.payload ? safeClone(input.payload) : {},
        chatTitle: String(input.chatTitle || chatRef?.fileName || chatRef?.chatId || ''),
        characterName: String(input.characterName || input.payload?.characterName || ''),
        error: null,
        result: null,
        approvalRequest: input.approvalRequest ? safeClone(input.approvalRequest) : null,
        parentJobId: String(input.parentJobId || ''),
        parentJobOrder: normalizeParentJobOrder(input.parentJobOrder),
        abortController: new AbortController(),
        cancelled: false,
    };
}

export function enqueueStmbJob(input = {}) {
    if (!areStmbJobsEnabled()) {
        return null;
    }
    const job = normalizeJobInput(input);
    if (job.type === 'memory' && !job.payload?.resumeSavedMemory && guardPendingProgress(job.chatKey)) return null;
    const store = ensureStore(job.chatKey);
    const heldSegments = getHeldSegments(store, getSidePromptLaneKey(job));
    if (heldSegments.length > 0) {
        // An earlier run of this lane is paused; keep this run behind the last pause.
        const last = heldSegments[heldSegments.length - 1];
        markHeld([job], last.blockerId);
        last.jobs.push(job);
        touchStore(store);
        return cloneJobForView(job);
    }
    store.queue.push(job);
    touchStore(store);
    runNextJob(job.chatKey).catch(error => console.warn(`${MODULE_NAME}: queue kickoff failed`, error));
    return cloneJobForView(job);
}

export function registerStmbJobExecutor(type, executor) {
    if (!type || typeof executor !== 'function') return;
    jobExecutors.set(String(type), executor);
}

export function subscribeToStmbJobs(listener) {
    jobListeners.add(listener);
    return () => jobListeners.delete(listener);
}

/**
 * Running and queued jobs in every chat, reduced to what callers need to see which lorebook entries
 * they will use. Read-only.
 */
/** Whether a consolidation about to be retried shares a source with one queued or running now. */
function consolidationSourcesClaimed(input = {}) {
    if (String(input?.type || '') !== 'consolidation') return false;
    const lorebookName = String(input.lorebookName || input.payload?.lorebookName || '').trim();
    const uids = new Set((Array.isArray(input.payload?.selectedEntries) ? input.payload.selectedEntries : [])
        .map(entry => String(entry?.uid ?? ''))
        .filter(Boolean));
    if (!lorebookName || uids.size === 0) return false;
    return getActiveStmbJobsSnapshot().some(job => (
        job.type === 'consolidation'
        && job.lorebookName.trim() === lorebookName
        && job.selectedEntryUids.some(uid => uids.has(String(uid ?? '')))
    ));
}

export function getActiveStmbJobsSnapshot() {
    const jobs = [];
    for (const [chatKey, store] of jobStores.entries()) {
        for (const job of [...getRunningJobs(store), ...store.queue]) {
            jobs.push({
                id: String(job.id || ''),
                chatKey,
                type: String(job.type || ''),
                state: String(job.state || ''),
                lorebookName: String(job.lorebookName || job.payload?.lorebookName || ''),
                selectedEntryUids: Array.isArray(job.payload?.selectedEntries)
                    ? job.payload.selectedEntries.map(entry => entry?.uid)
                    : [],
            });
        }
    }
    return jobs;
}

/**
 * Whether a side prompt run that writes this lorebook entry is running, queued, or paused in a chat.
 * @param {string} chatKey
 * @param {string} lorebookName
 * @param {string} unifiedTitle
 */
export function hasActiveStmbSidePromptLane(chatKey, lorebookName, unifiedTitle) {
    const store = jobStores.get(String(chatKey || ''));
    if (!store) return false;
    const lane = getSidePromptLaneKey({ type: 'sidePrompt', payload: { lorebookName, unifiedTitle } });
    if (!lane) return false;
    if (getHeldLanes(store).has(lane)) return true;
    return [...getRunningJobs(store), ...store.queue].some(job => getSidePromptLaneKey(job) === lane);
}

export function isStmbQueueRestoring() {
    if (!queueOwnerTimer || queueRestored) return false;
    const storage = getQueueOwnerStorage();
    const owner = storage && readQueueOwner(storage);
    return queueOwner || !owner || owner.at === firstOtherHeartbeat || Date.now() - Number(owner.at || 0) > QUEUE_OWNER_HEARTBEAT_MS * 2;
}

export function didStmbLaneComplete(chatKey, lorebookName, unifiedTitle) {
    const lane = getSidePromptLaneKey({ type: 'sidePrompt', payload: { lorebookName, unifiedTitle } });
    const last = jobStores.get(chatKey)?.recentHistory.find(job => getSidePromptLaneKey(job) === lane);
    return last?.state === 'completed';
}

export function hasActiveStmbJobs(chatKey = null) {
    if (chatKey) {
        const store = jobStores.get(String(chatKey));
        return Boolean(getRunningJobs(store).length || store?.queue?.length);
    }
    for (const store of jobStores.values()) {
        if (getRunningJobs(store).length || store.queue.length > 0) return true;
    }
    return false;
}

function captureCanceledAfterMemoryJobsForRetry(memoryJob, jobs) {
    const canceledAfterMemoryJobs = collectCanceledAfterMemoryJobs(memoryJob, jobs);
    if (canceledAfterMemoryJobs.length === 0) return;
    if (Array.isArray(memoryJob.payload?.retryAfterMemoryJobs)
        && memoryJob.payload.retryAfterMemoryJobs.length > 0) {
        return;
    }
    memoryJob.payload = {
        ...(memoryJob.payload || {}),
        retryAfterMemoryJobs: canceledAfterMemoryJobs.map(buildRetryJobInput),
    };
}

function cancelQueuedAfterMemoryJobs(store, memoryJob) {
    if (String(memoryJob?.type || '') !== 'memory') return;
    const parentJobId = String(memoryJob.id || '');
    const canceledChildren = store.queue.filter(job => (
        String(job?.parentJobId || '') === parentJobId
        && ['sidePrompt', 'sidePromptBatch', 'memoryAssistance'].includes(String(job?.type || ''))
        && String(job?.payload?.trigger || '') === 'onAfterMemory'
    ));
    if (canceledChildren.length === 0) return;

    const canceledIds = new Set(canceledChildren.map(job => job.id));
    for (const child of canceledChildren) {
        child.cancelled = true;
        child.state = 'canceled';
        child.finishedAt = Date.now();
        store.recentHistory.unshift(child);
    }
    captureCanceledAfterMemoryJobsForRetry(memoryJob, canceledChildren);
    // These runs do not pause their lanes: retrying the memory re-runs them as new runs after the
    // memory is saved, so a pause keyed to these canceled runs would have nothing to release it.
    store.queue = store.queue.filter(job => !canceledIds.has(job.id));
}

export function cancelActiveStmbJob(chatKey = null, jobId = null) {
    const key = String(chatKey || getStmbChatKey()).trim();
    const store = jobStores.get(key);
    const runningJobs = getRunningJobs(store);
    const id = String(jobId || '').trim();
    const job = id ? runningJobs.find(item => item.id === id) : runningJobs[0];
    if (!job) return false;
    job.cancelled = true;
    try {
        job.abortController.abort('stmb-job-cancel');
    } catch {}
    cancelQueuedAfterMemoryJobs(store, job);
    wakeOtherStores(key);
    const approval = pendingApprovals.get(job.id);
    if (approval) {
        pendingApprovals.delete(job.id);
        approval.resolve({ decision: 'cancel' });
    }
    touchStore(store);
    return true;
}

export function cancelAllStmbJobs(reason = 'stmb-stop') {
    let count = 0;
    for (const store of jobStores.values()) {
        const runningJobs = getRunningJobs(store);
        for (const job of runningJobs) {
            count++;
            job.cancelled = true;
            try {
                job.abortController.abort(reason);
            } catch {}
        }
        for (const job of store.queue) {
            count++;
            job.cancelled = true;
            job.state = 'canceled';
            job.finishedAt = Date.now();
            store.recentHistory.unshift(job);
        }
        for (const memoryJob of runningJobs.filter(job => String(job.type || '') === 'memory')) {
            captureCanceledAfterMemoryJobsForRetry(memoryJob, store.queue);
        }
        store.queue = [];
        count += cancelAllHeldLanes(store);
        touchStore(store);
    }
    for (const [jobId, approval] of pendingApprovals.entries()) {
        pendingApprovals.delete(jobId);
        approval.resolve({ decision: 'cancel' });
    }
    return count;
}

export function cancelStmbJobsForChat(chatKey = null, reason = 'stmb-chat-rollback') {
    const key = String(chatKey || getStmbChatKey()).trim();
    const store = jobStores.get(key);
    if (!store) return 0;
    const runningJobs = getRunningJobs(store);
    let count = 0;
    for (const job of runningJobs) {
        count++;
        job.cancelled = true;
        try {
            job.abortController.abort(reason);
        } catch {}
        const approval = pendingApprovals.get(job.id);
        if (approval) {
            pendingApprovals.delete(job.id);
            approval.resolve({ decision: 'cancel' });
        }
    }
    for (const job of store.queue) {
        count++;
        job.cancelled = true;
        job.state = 'canceled';
        job.finishedAt = Date.now();
        store.recentHistory.unshift(job);
    }
    for (const memoryJob of runningJobs.filter(job => String(job.type || '') === 'memory')) {
        captureCanceledAfterMemoryJobsForRetry(memoryJob, store.queue);
    }
    store.queue = [];
    count += cancelAllHeldLanes(store);
    touchStore(store);
    wakeOtherStores(key);
    return count;
}

function isCurrentJobChat(job) {
    return isSameChatRef(job?.chatRef, getCurrentStmbChatRef());
}

export async function awaitStmbJobApproval(context, approvalRequest = {}, options = {}) {
    const job = context?.job;
    if (!job?.id) {
        throw new Error('STMB job approval requires a live job.');
    }
    if (context.isCancelled?.()) {
        return { decision: 'cancel' };
    }

    return await new Promise(resolve => {
        const openApproval = async ({ force = false } = {}) => {
            if (!force && !isCurrentJobChat(job)) {
                context.patch({
                    state: 'needs_review',
                    detail: options.detail || tr('STMemoryBooks_Jobs_NeedsReview', 'Needs review'),
                    approvalRequest: safeClone({
                        kind: approvalRequest.kind || 'approval',
                        title: approvalRequest.title || job.title,
                        detail: approvalRequest.detail || job.detail,
                    }),
                });
                return false;
            }
            try {
                context.setState('awaiting_approval', { detail: options.detail || job.detail });
                const result = await approvalRequest.open();
                pendingApprovals.delete(job.id);
                resolve(result || { decision: 'cancel' });
                return true;
            } catch (error) {
                pendingApprovals.delete(job.id);
                resolve({ decision: 'error', error });
                return true;
            }
        };

        pendingApprovals.set(job.id, {
            job,
            resolve,
            openApproval,
        });

        openApproval().catch(error => {
            console.warn(`${MODULE_NAME}: approval open failed`, error);
            pendingApprovals.delete(job.id);
            resolve({ decision: 'error', error });
        });
    });
}

function getJobLabel(job = {}) {
    const title = String(job.title || '').trim();
    if (title) return title;
    switch (String(job.type || '')) {
        case 'consolidation': return tr('STMemoryBooks_Jobs_Consolidation', 'Consolidation');
        case 'sidePrompt':
        case 'sidePromptBatch': return tr('STMemoryBooks_Jobs_SidePrompt', 'Side Prompt');
        case 'memoryAssistance': return tr('STMemoryBooks_ClipReview_Name', 'Memory Assistance');
        case 'memory':
        default: return tr('STMemoryBooks_Jobs_Memory', 'Memory');
    }
}

function getJobStateLabel(job = {}) {
    switch (String(job.state || '')) {
        case 'queued': return tr('STMemoryBooks_Jobs_Queued', 'Queued');
        case 'running': return tr('STMemoryBooks_Jobs_Running', 'Running');
        case 'capturing_scene': return tr('STMemoryBooks_Jobs_CapturingScene', 'Capturing scene');
        case 'assembling_prompt': return tr('STMemoryBooks_Jobs_AssemblingPrompt', 'Assembling prompt');
        case 'generating': return tr('STMemoryBooks_Jobs_Generating', 'Generating');
        case 'awaiting_approval': return tr('STMemoryBooks_Jobs_AwaitingApproval', 'Awaiting approval');
        case 'needs_review': return tr('STMemoryBooks_Jobs_NeedsReview', 'Needs review');
        case 'saving': return tr('STMemoryBooks_Jobs_Saving', 'Saving');
        case 'post_save': return tr('STMemoryBooks_Jobs_PostSave', 'Post-save');
        case 'completed': return tr('STMemoryBooks_Jobs_Completed', 'Completed');
        case 'failed': return tr('STMemoryBooks_Jobs_Failed', 'Failed');
        case 'blocked': return tr('STMemoryBooks_Jobs_Blocked', 'Blocked');
        case 'skipped': return tr('STMemoryBooks_Jobs_Skipped', 'Skipped');
        case 'canceled': return tr('STMemoryBooks_Jobs_Canceled', 'Canceled');
        case 'held': return tr('STMemoryBooks_Jobs_Held', 'Paused');
        default: return String(job.state || 'Queued');
    }
}

function getStateToneClass(job = {}) {
    const state = String(job.state || '');
    if (state === 'completed') return 'stmb-jobs-tone-completed';
    if (state === 'failed' || state === 'blocked' || state === 'canceled') return 'stmb-jobs-tone-failed';
    if (state === 'awaiting_approval' || state === 'needs_review' || state === 'held') return 'stmb-jobs-tone-awaiting';
    if (ACTIVE_STATES.has(state)) return 'stmb-jobs-tone-running';
    return '';
}

function formatElapsed(job = {}) {
    const start = Number(job.startedAt || job.createdAt || 0);
    if (!start) return '';
    const end = TERMINAL_STATES.has(String(job.state || '')) ? Number(job.finishedAt || job.updatedAt || Date.now()) : Date.now();
    const seconds = Math.max(0, Math.round((end - start) / 1000));
    if (seconds < 60) return `${seconds}s`;
    return `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
}

function formatMessageRange(job = {}) {
    const rawStart = job.range?.sceneStart;
    const rawEnd = job.range?.sceneEnd;
    if (rawStart === null || rawStart === undefined || rawStart === ''
        || rawEnd === null || rawEnd === undefined || rawEnd === '') return '';
    const start = Number(rawStart);
    const end = Number(rawEnd);
    if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end < start) return '';
    return tr(
        'STMemoryBooks_Jobs_MessageRange',
        'Messages — Start: {{start}} · End: {{end}}',
        { start, end },
    );
}

function getCurrentStoreRows() {
    const chatKey = getStmbChatKey();
    const store = jobStores.get(chatKey);
    if (!store) return [];
    return [
        ...getRunningJobs(store),
        ...store.queue,
        ...getHeldJobs(store),
        ...store.recentHistory,
    ].map(cloneJobForView);
}

function renderJobRow(job, store) {
    const canReview = job.state === 'needs_review' || job.state === 'awaiting_approval';
    const canCancel = ACTIVE_STATES.has(String(job.state)) && job.state !== 'needs_review';
    // A run that already went back into the queue as an automatic retry is not retried again by hand.
    const canRetry = ['failed', 'blocked', 'canceled'].includes(String(job.state)) && !job.autoRetried;
    const attrs = canReview ? ` data-action="open-approval" data-job-id="${escapeHtml(job.id)}" tabindex="0"` : '';
    const action = canCancel
        ? `<button type="button" class="menu_button stmb-jobs-row-action" data-action="cancel-job" data-job-id="${escapeHtml(job.id)}">${escapeHtml(tr('STMemoryBooks_Jobs_Cancel', 'Cancel'))}</button>`
        : canRetry
            ? String(job.type || '') === 'memory'
                ? `<button type="button" class="menu_button stmb-jobs-row-action" data-action="retry-all" data-job-id="${escapeHtml(job.id)}">${escapeHtml(tr('STMemoryBooks_Jobs_RetryAll', 'Retry All'))}</button>
                   <button type="button" class="menu_button stmb-jobs-row-action" data-action="retry-memory" data-job-id="${escapeHtml(job.id)}">${escapeHtml(tr('STMemoryBooks_Jobs_RetryMemory', 'Retry Memory'))}</button>`
                : `<button type="button" class="menu_button stmb-jobs-row-action" data-action="retry-job" data-job-id="${escapeHtml(job.id)}">${escapeHtml(tr('STMemoryBooks_Jobs_Retry', 'Retry'))}</button>`
            : '';
    const pausesLane = canRetry && Boolean(findHeldLaneForBlocker(store, job.id));
    const laneActions = pausesLane
        ? renderLaneActions(job, heldSegmentHasRuns(store, job.id))
        : '';
    const heldNote = job.state === 'held'
        ? tr('STMemoryBooks_Jobs_HeldNote', 'Waiting until an earlier run of this side prompt is retried, skipped, or canceled.')
        : job.autoRetryAttempt > 0
            ? tr('STMemoryBooks_Jobs_AutoRetryNote', 'Automatic retry {{attempt}} of {{limit}}', { attempt: job.autoRetryAttempt, limit: job.autoRetryLimit })
            : job.restoredAt > 0 && ['queued', 'held'].includes(String(job.state))
                ? tr('STMemoryBooks_Jobs_RestoredNote', 'Resumed after the page was reloaded')
                : '';
    const messageRange = formatMessageRange(job);
    return `
        <div class="stmb-jobs-row ${getStateToneClass(job)}"${attrs}>
            <div class="stmb-jobs-row-main">
                <div class="stmb-jobs-row-header">
                    <span class="stmb-jobs-row-icon"></span>
                    <strong>${escapeHtml(getJobLabel(job))}</strong>
                    <span class="stmb-jobs-row-status">${escapeHtml(getJobStateLabel(job))}</span>
                </div>
                ${job.detail ? `<div class="stmb-jobs-row-detail">${escapeHtml(job.detail)}</div>` : ''}
                ${job.lorebookName ? `<div class="stmb-jobs-row-meta">${escapeHtml(tr('STMemoryBooks_Jobs_Lorebook', 'Lorebook'))}: ${escapeHtml(job.lorebookName)}</div>` : ''}
                ${messageRange ? `<div class="stmb-jobs-row-meta">${escapeHtml(messageRange)}</div>` : ''}
                ${formatElapsed(job) ? `<div class="stmb-jobs-row-meta">${escapeHtml(formatElapsed(job))}</div>` : ''}
                ${heldNote ? `<div class="stmb-jobs-row-meta">${escapeHtml(heldNote)}</div>` : ''}
                ${job.error?.message ? `<div class="stmb-jobs-row-error">${escapeHtml(job.error.message)}</div>` : ''}
            </div>
            ${action || laneActions ? `<div class="stmb-jobs-row-actions">${action}${laneActions}</div>` : ''}
        </div>`;
}

function getJobGroupKey(job = {}) {
    return job.laneKey
        ? `lane:${job.laneKey}`
        : `${String(job.type || '')}\u0000${getJobLabel(job)}`;
}

function needsOwnJobCard(job, store) {
    const state = String(job.state || '');
    if (state === 'needs_review' || state === 'awaiting_approval') return true;
    if (['failed', 'blocked'].includes(state)) return true;
    return state === 'canceled' && Boolean(findHeldLaneForBlocker(store, job.id));
}

function formatJobGroupCounts(counts) {
    const parts = [];
    if (counts.running) parts.push(tr('STMemoryBooks_Jobs_GroupRunning', '{{count}} running', { count: counts.running }));
    if (counts.queued) parts.push(tr('STMemoryBooks_Jobs_GroupQueued', '{{count}} queued', { count: counts.queued }));
    if (counts.held) parts.push(tr('STMemoryBooks_Jobs_GroupHeld', '{{count}} paused', { count: counts.held }));
    if (counts.completed) parts.push(tr('STMemoryBooks_Jobs_GroupCompleted', '{{count}} completed', { count: counts.completed }));
    if (counts.failed) parts.push(tr('STMemoryBooks_Jobs_GroupFailed', '{{count}} failed', { count: counts.failed }));
    if (counts.canceled) parts.push(tr('STMemoryBooks_Jobs_GroupCanceled', '{{count}} canceled or skipped', { count: counts.canceled }));
    return parts.join(' · ');
}

function renderJobGroup(group, store) {
    const { counts, current, total } = summarizeJobGroup(group.jobs);
    const expanded = expandedJobGroups.has(group.key);
    const toneJob = counts.running ? { state: 'running' } : counts.queued ? { state: 'queued' } : current;
    const canCancelWaiting = counts.queued + counts.held > 0;
    const currentLabel = current
        ? `${getJobStateLabel(current)}${current.detail ? ` — ${current.detail}` : ''}`
        : '';
    const messageRange = current ? formatMessageRange(current) : '';
    return `
        <div class="stmb-jobs-group ${getStateToneClass(toneJob)}">
            <div class="stmb-jobs-row stmb-jobs-group-header">
                <div class="stmb-jobs-row-main">
                    <div class="stmb-jobs-row-header">
                        <button type="button" class="menu_button stmb-jobs-group-toggle" data-action="toggle-group" data-group-key="${escapeHtml(encodeURIComponent(group.key))}" aria-expanded="${expanded ? 'true' : 'false'}" title="${escapeHtml(expanded ? tr('STMemoryBooks_Jobs_GroupCollapse', 'Hide runs') : tr('STMemoryBooks_Jobs_GroupExpand', 'Show runs'))}">
                            <i class="fa-solid ${expanded ? 'fa-chevron-down' : 'fa-chevron-right'}"></i>
                        </button>
                        <strong>${escapeHtml(getJobLabel(current || group.jobs[0]))}</strong>
                        <span class="stmb-jobs-row-status">${escapeHtml(tr('STMemoryBooks_Jobs_GroupRuns', '{{count}} runs', { count: total }))}</span>
                    </div>
                    <div class="stmb-jobs-row-detail">${escapeHtml(formatJobGroupCounts(counts))}</div>
                    ${currentLabel ? `<div class="stmb-jobs-row-meta">${escapeHtml(tr('STMemoryBooks_Jobs_GroupNow', 'Now: {{label}}', { label: currentLabel }))}</div>` : ''}
                    ${messageRange && !current?.detail ? `<div class="stmb-jobs-row-meta">${escapeHtml(messageRange)}</div>` : ''}
                </div>
                ${canCancelWaiting ? `<div class="stmb-jobs-row-actions"><button type="button" class="menu_button stmb-jobs-row-action" data-action="cancel-group" data-group-key="${escapeHtml(encodeURIComponent(group.key))}" title="${escapeHtml(tr('STMemoryBooks_Jobs_CancelGroupHelp', 'Cancel the queued and paused runs in this group. A run already in progress keeps going.'))}">${escapeHtml(tr('STMemoryBooks_Jobs_CancelGroup', 'Cancel waiting'))}</button></div>` : ''}
            </div>
            ${expanded ? `<div class="stmb-jobs-group-rows">${group.jobs.map(job => renderJobRow(job, store)).join('')}</div>` : ''}
        </div>`;
}

function renderStmbJobsUi() {
    if (!jobsUiInitialized || !jobsRows || !jobsSummary || !topBarButton || !topBarBadge || !jobsActions) {
        return;
    }
    const rows = getCurrentStoreRows();
    const activeCount = rows.filter(row => ACTIVE_STATES.has(String(row.state))).length;
    const reviewCount = rows.filter(row => row.state === 'needs_review' || row.state === 'awaiting_approval').length;
    const failureCount = rows.filter(row => ['failed', 'blocked'].includes(String(row.state))).length;
    const totalBadge = activeCount + reviewCount + failureCount;
    const summary = activeCount > 0
        ? tr('STMemoryBooks_Jobs_ActiveSummary', '{{count}} active job(s)', { count: activeCount })
        : reviewCount > 0
            ? tr('STMemoryBooks_Jobs_ReviewSummary', '{{count}} need review', { count: reviewCount })
            : tr('STMemoryBooks_Jobs_NoActive', 'No active jobs');

    jobsSummary.textContent = summary;
    topBarButton.title = summary;
    topBarButton.setAttribute('aria-label', `${tr('STMemoryBooks_Jobs_Title', 'Memory Books Jobs')}. ${summary}`);
    topBarBadge.style.display = totalBadge > 0 ? 'inline-flex' : 'none';
    topBarBadge.textContent = totalBadge > 99 ? '99+' : String(totalBadge);
    topBarBadge.classList.toggle('stmb-jobs-badge-failed', activeCount === 0 && failureCount > 0);

    jobsActions.innerHTML = rows.some(row => TERMINAL_STATES.has(String(row.state)))
        ? `<button type="button" class="menu_button stmb-jobs-action-link" data-action="dismiss-terminal">${escapeHtml(tr('STMemoryBooks_Jobs_DismissCompleted', 'Dismiss completed'))}</button>`
        : '';

    if (rows.length === 0) {
        jobsRows.innerHTML = `<div class="stmb-jobs-empty">${escapeHtml(tr('STMemoryBooks_Jobs_Empty', 'No Memory Books jobs.'))}</div>`;
        return;
    }

    const currentRowsStore = jobStores.get(getStmbChatKey());
    const orderedRows = jobsViewSort.order(rows, {
        title: getJobLabel,
        status: getJobStateLabel,
    });
    jobsRows.innerHTML = groupJobRows(orderedRows, {
        keyFor: getJobGroupKey,
        // Runs that need the user's attention stay on their own card where their buttons can be seen.
        canGroup: job => !needsOwnJobCard(job, currentRowsStore),
    }).map(entry => (entry.kind === 'group'
        ? renderJobGroup(entry, currentRowsStore)
        : renderJobRow(entry.job, currentRowsStore))).join('');

    const currentStore = jobStores.get(getStmbChatKey());
    const reviewJob = getRunningJobs(currentStore).find(job => job.state === 'needs_review') || null;
    const approval = reviewJob ? pendingApprovals.get(reviewJob.id) : null;
    if (approval && isCurrentJobChat(reviewJob)) {
        setTimeout(() => {
            approval.openApproval().catch(error => console.warn(`${MODULE_NAME}: approval open failed`, error));
        }, 0);
    }
}

function toggleJobsPanel() {
    if (!jobsPanel || !topBarButton) return;
    const nextOpen = !jobsPanel.classList.contains('visible');
    if (!nextOpen) { jobsViewSort.reset(); updateJobsSortButtons(); }
    jobsPanel.classList.toggle('visible', nextOpen);
    topBarButton.setAttribute('aria-expanded', nextOpen ? 'true' : 'false');
    renderStmbJobsUi();
}

function handleTopBarButtonKeydown(event) {
    if (event.key !== 'Enter' && event.key !== ' ') return;
    event.preventDefault();
    toggleJobsPanel();
}

function findMutableJob(jobId) {
    const id = String(jobId || '').trim();
    if (!id) return null;
    for (const [chatKey, store] of jobStores.entries()) {
        const running = getRunningJobs(store).find(job => job.id === id);
        if (running) return { chatKey, store, job: running };
        const queued = store.queue.find(job => job.id === id);
        if (queued) return { chatKey, store, job: queued };
        const held = getHeldJobs(store).find(job => job.id === id);
        if (held) return { chatKey, store, job: held };
        const recent = store.recentHistory.find(job => job.id === id);
        if (recent) return { chatKey, store, job: recent };
    }
    return null;
}

/** Cancels the queued and paused runs of one job group. Runs in progress are left alone. */
function cancelWaitingJobsInGroup(store, groupKey) {
    const inGroup = job => getJobGroupKey(cloneJobForView(job)) === groupKey;
    const canceled = [];
    store.queue = store.queue.filter(job => {
        if (!inGroup(job)) return true;
        canceled.push(job);
        return false;
    });
    for (const [lane, segments] of [...getHeldLanes(store).entries()]) {
        for (const segment of segments) {
            canceled.push(...segment.jobs.filter(inGroup));
            segment.jobs = segment.jobs.filter(job => !inGroup(job));
        }
        // As in resolveHeldSegment: an empty pause stays only while a later pause waits behind it.
        while (segments.length > 0 && segments[segments.length - 1].jobs.length === 0) segments.pop();
        if (segments.length === 0) getHeldLanes(store).delete(lane);
    }
    for (const job of canceled) {
        job.cancelled = true;
        job.state = 'canceled';
        delete job.heldBy;
        job.finishedAt = Date.now();
        job.updatedAt = job.finishedAt;
        store.recentHistory.unshift(job);
    }
    if (canceled.length > 0) trimRecentHistory(store);
    return canceled.length;
}

function handlePanelClick(event) {
    const target = event.target.closest?.('[data-action]');
    if (!target) return;
    const action = target.dataset.action;
    if (action === 'dismiss-terminal') {
        const store = jobStores.get(getStmbChatKey());
        if (store) {
            store.recentHistory = store.recentHistory.filter(job => (
                !TERMINAL_STATES.has(String(job.state || '')) || Boolean(findHeldLaneForBlocker(store, job.id))
            ));
            touchStore(store);
        }
        return;
    }
    if (action === 'toggle-group' || action === 'cancel-group') {
        let groupKey = '';
        try {
            groupKey = decodeURIComponent(String(target.dataset.groupKey || ''));
        } catch {
            return;
        }
        if (!groupKey) return;
        if (action === 'toggle-group') {
            if (expandedJobGroups.has(groupKey)) expandedJobGroups.delete(groupKey);
            else expandedJobGroups.add(groupKey);
            renderStmbJobsUi();
        } else {
            const chatKey = getStmbChatKey();
            const store = jobStores.get(chatKey);
            if (store && cancelWaitingJobsInGroup(store, groupKey) > 0) {
                touchStore(store);
                runNextJob(chatKey).catch(error => console.warn(`${MODULE_NAME}: queue runner failed`, error));
                // Other chats may have been leaving a shared lane to the canceled runs.
                wakeOtherStores(chatKey);
            }
        }
        return;
    }
    const jobId = target.dataset.jobId || target.closest?.('[data-job-id]')?.dataset?.jobId;
    const record = findMutableJob(jobId);
    if (!record) return;
    if (action === 'cancel-job') {
        if (getRunningJobs(record.store).some(job => job.id === record.job.id)) {
            cancelActiveStmbJob(record.chatKey, record.job.id);
        } else {
            // Only runs queued after this one are its successors; earlier runs of its lane stay runnable.
            const queuePosition = record.store.queue.findIndex(job => job.id === record.job.id);
            // A stale click for a run that already left the queue changes nothing.
            if (queuePosition === -1) return;
            record.store.queue = record.store.queue.filter(job => job.id !== record.job.id);
            record.job.state = 'canceled';
            record.job.finishedAt = Date.now();
            record.store.recentHistory.unshift(record.job);
            holdLaneAfter(record.store, record.job, queuePosition);
            touchStore(record.store);
            runNextJob(record.chatKey).catch(error => console.warn(`${MODULE_NAME}: queue runner failed`, error));
            wakeOtherStores(record.chatKey);
        }
        return;
    }
    if (action === 'skip-lane' || action === 'cancel-lane') {
        // Skip starts runs, so it waits while jobs are off; canceling paused runs never does.
        if (action === 'skip-lane' && !areStmbJobsEnabled()) return;
        if (!findHeldSegment(record.store, record.job.id)) return;
        resolveHeldSegment(record.store, record.job.id, { cancel: action === 'cancel-lane' });
        touchStore(record.store);
        runNextJob(record.chatKey).catch(error => console.warn(`${MODULE_NAME}: queue runner failed`, error));
        return;
    }
    if (action === 'retry-job' || action === 'retry-all' || action === 'retry-memory') {
        if (!areStmbJobsEnabled()) return;
        const retryPlan = action === 'retry-memory'
            ? buildMemoryOnlyRetryPlan(record.job)
            : buildJobRetryPlan(record.job, record.store.recentHistory);
        if (consolidationSourcesClaimed(retryPlan.retryInput)) {
            // Its memories were queued in another consolidation since this one stopped.
            globalThis.toastr?.warning?.(
                tr('STMemoryBooks_Jobs_RetryConsolidationClaimed', 'Some of these memories are already queued in another consolidation, so this one was not retried.'),
                'STMemoryBooks',
            );
            return;
        }
        const consumedIds = new Set(retryPlan.consumedJobIds);
        // A retried run goes back to the front of the runs it paused: it runs first, then they do.
        const pausesLane = Boolean(findHeldSegment(record.store, record.job.id));
        record.store.recentHistory = record.store.recentHistory.filter(job => !consumedIds.has(job.id));
        const retryInput = retryPlan.retryInput;
        if (retryInput.payload?.autoRetryAttempt) {
            // A hand retry starts a fresh set of automatic retries.
            retryInput.payload = { ...retryInput.payload, autoRetryAttempt: 0 };
        }
        delete retryInput.notBefore;
        delete retryInput.autoRetried;
        if (pausesLane) {
            const retryJob = normalizeJobInput({
                ...retryInput,
                chatRef: retryInput.chatRef || record.job.chatRef,
                chatKey: retryInput.chatKey || record.job.chatKey,
                detail: record.job.initialDetail || record.job.detail,
            });
            resolveHeldSegment(record.store, record.job.id, { retryJob });
            runNextJob(record.chatKey).catch(error => console.warn(`${MODULE_NAME}: queue runner failed`, error));
        } else {
            enqueueStmbJob({
                ...retryInput,
                state: 'queued',
                detail: record.job.initialDetail || record.job.detail,
            });
        }
        touchStore(record.store);
        return;
    }
    if (action === 'open-approval') {
        const approval = pendingApprovals.get(record.job.id);
        if (approval) {
            approval.openApproval({ force: true }).catch(error => console.warn(`${MODULE_NAME}: approval open failed`, error));
        }
    }
}

function handlePanelKeydown(event) {
    if (event.key !== 'Enter' && event.key !== ' ') return;
    const row = event.target.closest?.('[data-action="open-approval"]');
    if (!row) return;
    event.preventDefault();
    row.click();
}

function ensureJobsUiElements() {
    const topBar = document.getElementById(TOP_INFO_BAR_ID);
    if (!topBar) return false;

    let wrapper = document.getElementById(JOB_BUTTON_ROOT_ID);
    if (wrapper && wrapper.tagName !== 'I') {
        wrapper.remove();
        wrapper = null;
    }
    if (!wrapper) {
        wrapper = document.createElement('i');
        wrapper.id = JOB_BUTTON_ROOT_ID;
        wrapper.className = 'fa-fw fa-solid fa-book right_menu_button stmb-jobs-topbar';
        wrapper.title = tr('STMemoryBooks_Jobs_NoActive', 'No active jobs');
        wrapper.tabIndex = 0;
        wrapper.setAttribute('role', 'button');
        wrapper.setAttribute('aria-expanded', 'false');
        wrapper.innerHTML = '<span id="stmb-jobs-topbar-badge" class="stmb-jobs-badge" style="display:none;"></span>';
    }
    placeJobsTopBarButton(topBar, wrapper);

    let drawer = document.getElementById(JOB_DRAWER_ID);
    if (!drawer) {
        drawer = document.createElement('div');
        drawer.id = JOB_DRAWER_ID;
        drawer.innerHTML = `
            <div class="stmb-jobs-panel-header">
                <div class="stmb-jobs-drawer-title"><strong>${escapeHtml(tr('STMemoryBooks_Jobs_Title', 'Memory Books Jobs'))}</strong></div>
                <div id="stmb-jobs-summary" class="stmb-jobs-summary">${escapeHtml(tr('STMemoryBooks_Jobs_NoActive', 'No active jobs'))}</div>
            </div>
            <div id="stmb-jobs-actions" class="stmb-jobs-actions"></div>
            <div id="stmb-jobs-rows" class="stmb-jobs-rows"></div>`;
        topBar.insertAdjacentElement('afterend', drawer);
    }

    topBarButton = wrapper;
    topBarBadge = wrapper.querySelector('#stmb-jobs-topbar-badge');
    jobsPanel = drawer;
    jobsSummary = drawer.querySelector('#stmb-jobs-summary');
    jobsRows = drawer.querySelector('#stmb-jobs-rows');
    if (!jobsRows.previousElementSibling?.classList.contains('stmb-sort-bar')) {
        const bar = document.createElement('div');
        bar.className = 'stmb-sort-bar';
        for (const field of ['title', 'status']) {
            const button = document.createElement('button');
            button.type = 'button';
            button.className = 'menu_button stmb-sort-button';
            button.dataset.sortField = field;
            button.addEventListener('click', () => { jobsViewSort.cycle(field); updateJobsSortButtons(); renderStmbJobsUi(); });
            bar.append(button);
        }
        jobsRows.before(bar);
    }
    updateJobsSortButtons();
    jobsActions = drawer.querySelector('#stmb-jobs-actions');
    return Boolean(topBarButton && topBarBadge && jobsPanel && jobsSummary && jobsRows && jobsActions);
}

export function initStmbJobsIfTopInfoBarEnabled() {
    if (jobsUiInitialized) {
        renderStmbJobsUi();
        return jobsEnabled;
    }
    if (!document.getElementById(TOP_INFO_BAR_ID)) {
        jobsEnabled = false;
        showMissingTopInfoBarNotice();
        return false;
    }
    if (!ensureJobsUiElements()) {
        jobsEnabled = false;
        return false;
    }
    if (!topBarButton.dataset.stmbJobsBound) {
        topBarButton.addEventListener('click', toggleJobsPanel);
        topBarButton.addEventListener('keydown', handleTopBarButtonKeydown);
        topBarButton.dataset.stmbJobsBound = '1';
    }
    if (!jobsPanel.dataset.stmbJobsBound) {
        jobsPanel.addEventListener('click', handlePanelClick);
        jobsPanel.addEventListener('keydown', handlePanelKeydown);
        jobsPanel.dataset.stmbJobsBound = '1';
    }
    eventSource.on(event_types.CHAT_CHANGED, renderStmbJobsUi);
    jobsRenderTimer = jobsRenderTimer || setInterval(renderStmbJobsUi, 1000);
    jobsUiInitialized = true;
    jobsEnabled = true;
    startQueuePersistence();
    renderStmbJobsUi();
    return true;
}

export function areStmbJobsEnabled() {
    return jobsEnabled && Boolean(document.getElementById(TOP_INFO_BAR_ID));
}

export async function patchStmbMetadataForChatRef(chatRef, patcher) {
    if (!chatRef || typeof patcher !== 'function') throw new Error('Invalid STMB metadata patch request.');
    return withStmbWriteLane({ type: 'chat-metadata', chatKey: getStmbChatKey(chatRef) }, async () => {
        if (!isProgressChatLoaded(chatRef)) throw new Error('Chat must be loaded before updating metadata.');
        const context = getContext();
        const metadata = context.chatMetadata;
        const previous = metadata.STMemoryBooks;
        const current = previous && typeof previous === 'object' ? { ...previous } : {};
        const patched = await patcher(current);
        if (!isProgressChatLoaded(chatRef) || getContext().chatMetadata !== metadata || metadata.STMemoryBooks !== previous) {
            throw new Error('Chat metadata changed during the update.');
        }
        metadata.STMemoryBooks = patched && typeof patched === 'object' ? patched : current;
        await getContext().saveMetadata();
        return metadata.STMemoryBooks;
    });
}

export async function updateHighestMemoryProcessedForChatRef(chatRef, sceneEnd, options = {}) {
    const completedEnd = Number(sceneEnd);
    if (!Number.isInteger(completedEnd) || completedEnd < 0) return { status: 'conflict', reason: 'invalid' };
    return withStmbWriteLane({ type: 'chat-metadata', chatKey: getStmbChatKey(chatRef) },
        () => updateProgress(chatRef, completedEnd, options));
}

export async function loadLatestLorebookForJob(lorebookName) {
    const name = String(lorebookName || '').trim();
    if (!name) {
        throw new Error('Missing lorebook name.');
    }
    return await withStmbWriteLane({ type: 'lorebook', name }, async () => {
        const data = await loadWorldInfo(name);
        if (!data || typeof data !== 'object') {
            throw new Error(`Lorebook "${name}" could not be loaded.`);
        }
        return data;
    });
}
