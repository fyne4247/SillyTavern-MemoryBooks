// Copyright (C) 2024–2026 Aiko Hanasaki
// SPDX-License-Identifier: AGPL-3.0-only

import { Popup, POPUP_TYPE, POPUP_RESULT } from '../../../popup.js';
import { tr } from './i18nHelpers.js';
import { markStmbPopup } from './utils.js';
import { clearPausedBackfill, recordBackfillRun } from './branchBackfillResume.js';

export function backfillNotice(reason) {
    switch (reason) {
        case 'locked': return tr('STMemoryBooks_Backfill_Locked', 'Open a one-on-one chat without narrator mode or a locked Memory Book.');
        case 'busy': return tr('STMemoryBooks_Backfill_Busy', 'Finish pending work before starting a backfill.');
        case 'changed': return tr('STMemoryBooks_Backfill_Changed', 'A chat or lorebook changed. Save your edits and update the preview.');
        case 'book': return tr('STMemoryBooks_Backfill_Book', 'Could not verify the owner or history of this lorebook.');
        case 'profile': return tr('STMemoryBooks_Backfill_Profile', 'Check the profile, prompt macros, persona and context settings.');
        case 'threshold': return tr('STMemoryBooks_Backfill_Threshold', 'Prompt too long. Reduce the interval or context.');
        case 'interval': return tr('STMemoryBooks_SidePromptCatchup_BadInterval', 'interval must be a whole number of 1 or more.');
        case 'stopped': return tr('STMemoryBooks_Backfill_Stopped', 'Backfill stopped.');
        case 'paused': return tr('STMemoryBooks_Backfill_Paused', 'Backfill paused. Resume it from the Memory Books jobs list.');
        case 'failed': return tr('STMemoryBooks_Backfill_SomeFailed', 'Some chats could not be backfilled.');
        default: return tr('STMemoryBooks_Backfill_Error', 'Could not read, generate or save. Check the connection and try again.');
    }
}

function add(parent, tag, text = '', className = '') {
    const element = document.createElement(tag);
    element.textContent = text;
    element.className = className;
    parent.append(element);
    return element;
}

function button(parent, label, action) {
    const element = add(parent, 'button', label, 'menu_button');
    element.type = 'button';
    element.addEventListener('click', action);
    return element;
}

function escapeHtml(value) {
    return String(value ?? '').replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch]);
}

function modeLabel(mode) {
    if (mode === 'memories') return tr('STMemoryBooks_Backfill_Memories', 'Memories only');
    if (mode === 'sideprompts') return tr('STMemoryBooks_SidePrompts', 'Side Prompts');
    return tr('STMemoryBooks_Backfill_Both', 'Memories and side prompts');
}

/** What one backfill job does, for the status line and the timeline. */
export function backfillJobLabel(job) {
    if (job.kind === 'memory') return tr('STMemoryBooks_Backfill_JobMemory', 'Memory');
    if (job.kind === 'split') return tr('STMemoryBooks_Backfill_Copy', 'Separate copy');
    return job.title || tr('STMemoryBooks_SidePrompts', 'Side Prompts');
}

function jobText(job) {
    const range = job.kind === 'split' ? '' : ' · ' + job.start + '–' + job.end;
    return backfillJobLabel(job) + ' · ' + job.file + range;
}

/** The jobs panel row for a paused backfill. canResume: the open chat belongs to its character. */
export function renderPausedBackfillRow(record, { canResume, active }) {
    const avatar = escapeHtml(encodeURIComponent(record.avatarUrl));
    const progress = tr('STMemoryBooks_Backfill_PausedProgress', '{{done}} of {{total}} saved', { done: record.done, total: record.total });
    const notes = [];
    if (record.reason !== 'paused') notes.push(backfillNotice(record.reason));
    if (record.failed) notes.push(tr('STMemoryBooks_Backfill_PausedFailed', 'Chats that failed ({{count}}) are tried again on resume.', { count: record.failed }));
    if (!canResume) notes.push(tr('STMemoryBooks_Backfill_OpenToResume', 'Open a chat with {{name}} to resume.', { name: record.characterName || record.origin }));
    const resumeLabel = escapeHtml(tr('STMemoryBooks_Jobs_Resume', 'Resume'));
    const discardLabel = escapeHtml(tr('STMemoryBooks_Backfill_Discard', 'Discard'));
    const discardHelp = escapeHtml(tr('STMemoryBooks_Backfill_DiscardHelp', 'Remove this paused backfill. Saved entries are kept.'));
    return `
        <div class="stmb-jobs-row stmb-jobs-tone-awaiting">
            <div class="stmb-jobs-row-main">
                <div class="stmb-jobs-row-header">
                    <span class="stmb-jobs-row-icon"></span>
                    <strong>${escapeHtml(tr('STMemoryBooks_Backfill_Title', 'Branch backfill'))}</strong>
                    <span class="stmb-jobs-row-status">${escapeHtml(tr('STMemoryBooks_Jobs_Held', 'Paused'))}</span>
                </div>
                <div class="stmb-jobs-row-detail">${escapeHtml(progress)}</div>
                <div class="stmb-jobs-row-meta">${escapeHtml([record.characterName, modeLabel(record.mode),
                    record.mode === 'sideprompts' ? '' : tr('STMemoryBooks_Backfill_Interval', 'Messages per memory') + ': ' + record.interval].filter(Boolean).join(' · '))}</div>
                ${notes.map(note => `<div class="stmb-jobs-row-meta">${escapeHtml(note)}</div>`).join('')}
            </div>
            <div class="stmb-jobs-row-actions">
                <button type="button" class="menu_button stmb-jobs-row-action" data-action="backfill-resume" data-avatar="${avatar}"${canResume && !active ? '' : ' disabled'}>${resumeLabel}</button>
                <button type="button" class="menu_button stmb-jobs-row-action" data-action="backfill-discard" data-avatar="${avatar}" title="${discardHelp}"${active ? ' disabled' : ''}>${discardLabel}</button>
            </div>
        </div>`;
}

function warningText(bindClosed) {
    return bindClosed === false
        ? tr('STMemoryBooks_Backfill_ConfirmBindOnOpen', 'Selected chats may make paid AI requests, including extra requests for compaction. Each result saves without a separate preview. The open chat is bound to its new book at the end of the run; other chats are bound when you next open them.')
        : tr('STMemoryBooks_Backfill_Confirm', 'Selected chats may make paid AI requests, including extra requests for compaction. Each result saves without a separate preview. Each chat is bound to its new book at the end of the run unless it changed in the meantime.');
}

/**
 * The backfill settings, folded under the preview controls. Each change is saved at once
 * through onSettings, which returns the stored values, and applies from the next run.
 */
function settingsPanel(parent, options, onChange) {
    let current = { ...options.settings };
    const panel = add(parent, 'details', '', 'marginTop10');
    add(panel, 'summary', tr('STMemoryBooks_Backfill_Settings', 'Backfill settings'));
    const save = patch => {
        current = options.onSettings ? options.onSettings(patch) : { ...current, ...patch };
        show();
        onChange(current);
    };
    const bindLabel = add(panel, 'label', '', 'checkbox_label');
    const bind = add(bindLabel, 'input');
    bind.type = 'checkbox';
    add(bindLabel, 'span', tr('STMemoryBooks_BackfillBindClosedChats', 'Bind closed chats at the end of a branch backfill'));
    add(panel, 'small', tr('STMemoryBooks_BackfillBindClosedChatsDesc', 'Saves each closed chat with its new book. Turn this off if you use SillyTavern in more than one tab or device at once: a message sent to that chat elsewhere at the same moment could be overwritten. When off, closed chats are bound when you next open them.'), 'opacity50p');
    bind.addEventListener('change', () => save({ bindClosed: bind.checked }));
    const number = (key, text, help, min, max) => {
        const label = add(panel, 'label');
        add(label, 'span', text);
        const input = add(label, 'input', '', 'text_pole');
        Object.assign(input, { type: 'number', min, step: 1 });
        if (max) input.max = max;
        add(panel, 'small', help, 'opacity50p');
        input.addEventListener('change', () => save({ [key]: input.value }));
        return input;
    };
    const retries = number('memoryRetries', tr('STMemoryBooks_BackfillMemoryRetries', 'Branch backfill memory retries'),
        tr('STMemoryBooks_BackfillMemoryRetriesDesc', 'How many times a branch backfill memory is tried again after a connection error or a cut-off or invalid response, 2 seconds apart. Each retry is another paid request. Side prompts use their own auto-retry setting.'), 0, 5);
    const chats = number('chatsAtOnce', tr('STMemoryBooks_BackfillChatsAtOnce', 'Branch backfill chats at once'),
        tr('STMemoryBooks_BackfillChatsAtOnceDesc', "How many chats a branch backfill works on at the same time. Higher is faster but sends more requests at once: your provider's rate limits are the only cap. The total cost is the same."), 1);
    const sidePrompts = number('sidePromptsAtOnce', tr('STMemoryBooks_BackfillSidePromptsAtOnce', 'Branch backfill side prompts at once per chat'),
        tr('STMemoryBooks_BackfillSidePromptsAtOnceDesc', 'How many different side prompts each chat runs at the same time during a branch backfill. Each chat also runs one memory at a time, so up to chats at once × (this + 1) requests run together. Regular side prompts keep their own limit.'), 1, 10);
    // Shows the stored values, so an out-of-range entry snaps back to what was saved.
    function show() {
        bind.checked = current.bindClosed !== false;
        retries.value = current.memoryRetries;
        chats.value = current.chatsAtOnce;
        sidePrompts.value = current.sidePromptsAtOnce;
    }
    show();
    return panel;
}

function workCount(chat) {
    if (chat.blocked) return 0;
    return chat.memories.length + chat.reports.length || Number(chat.split);
}

export async function showBackfillPopup(engine, task, options) {
    const root = document.createElement('div');
    root.className = 'stmb-backfill';
    const title = tr('STMemoryBooks_Backfill_Title', 'Branch backfill');
    add(root, 'h2', title);
    const preview = add(root, 'div');
    const controls = add(preview, 'div', '', 'stmb-backfill-controls');
    const interval = add(add(controls, 'label', tr('STMemoryBooks_Backfill_Interval', 'Messages per memory')), 'input', '', 'text_pole');
    Object.assign(interval, { type: 'number', min: 1, step: 1, required: true, value: options.interval });
    const mode = add(add(controls, 'label', tr('STMemoryBooks_TopicalClip_Mode', 'Mode')), 'select', '', 'text_pole');
    add(mode, 'option', tr('STMemoryBooks_Backfill_Both', 'Memories and side prompts')).value = 'both';
    add(mode, 'option', tr('STMemoryBooks_Backfill_Memories', 'Memories only')).value = 'memories';
    add(mode, 'option', tr('STMemoryBooks_SidePrompts', 'Side Prompts')).value = 'sideprompts';
    mode.value = options.mode;
    const update = button(controls, tr('STMemoryBooks_Backfill_Update', 'Update preview'), scan);
    // The preview is hidden while a run goes, so settings change only between runs.
    settingsPanel(preview, options, current => { warning.textContent = warningText(current.bindClosed); });
    const warning = add(preview, 'p', warningText(options.settings?.bindClosed));
    const rows = add(preview, 'div', '', 'stmb-backfill-rows');
    const details = add(root, 'div');
    const footer = add(root, 'div', '', 'stmb-backfill stmb-backfill-footer');
    const status = add(footer, 'div', '', 'stmb-backfill-status');
    status.setAttribute('role', 'status');
    status.setAttribute('aria-atomic', 'true');
    const progress = add(footer, 'progress');
    progress.setAttribute('aria-label', title);
    progress.hidden = true;
    const timeline = add(root, 'ol', '', 'stmb-backfill-timeline');
    timeline.hidden = true;
    timeline.setAttribute('aria-label', tr('STMemoryBooks_Backfill_Timeline', 'Backfill jobs'));
    const actions = add(footer, 'div', '', 'stmb-backfill-actions');
    const start = button(actions, tr('STMemoryBooks_Backfill_Start', 'Start backfill'), run);
    let pauseRequested = false;
    const pause = button(actions, tr('STMemoryBooks_Jobs_Pause', 'Pause'), () => {
        pauseRequested = true;
        pause.disabled = true;
        pause.textContent = tr('STMemoryBooks_Backfill_PausingJobs', 'Pausing after the running jobs…');
    });
    pause.title = tr('STMemoryBooks_Backfill_PauseJobsHelp', 'Finish the running jobs, then pause. Resume from the Memory Books jobs list.');
    pause.hidden = true;
    // After a run with failed chats: scan again and run only those, with no preview.
    let retryFailed = null;
    const retry = button(actions, tr('STMemoryBooks_Backfill_RetryFailed', 'Retry failed'), () => retryFailed?.());
    retry.title = tr('STMemoryBooks_Backfill_RetryFailedHelp', 'Scan again and run only the chats that failed. Saved entries are kept.');
    retry.hidden = true;
    const cancel = button(actions, tr('STMemoryBooks_Cancel', 'Cancel'), () => popup.completeCancelled());
    cancel.autofocus = true;
    let plan;
    let resume = options.resume || null;
    let running = false;
    let scanning = false;
    let closed = false;
    const excluded = new Set();
    const popup = markStmbPopup(new Popup(root, POPUP_TYPE.CONFIRM, '', {
        wide: true, allowVerticalScrolling: true, leftAlign: true,
        okButton: false, cancelButton: false, defaultResult: POPUP_RESULT.NEGATIVE,
        onClosing() {
            if (scanning || running) task.abort();
            if (running) return false;
            closed = true;
            return true;
        },
    }));
    popup.dlg.setAttribute('aria-label', title);
    popup.dlg.classList.add('stmb-backfill-dialog');
    // Keep Stop and the selection count in reach even in a short viewport.
    popup.buttonControls.before(footer);

    const selected = () => plan?.branches.filter(chat => workCount(chat) && !excluded.has(chat.file)) || [];
    function count() {
        const chats = selected();
        start.disabled = !chats.length;
        status.textContent = tr('STMemoryBooks_Backfill_Total', 'Selected chats ({{chats}}) · Planned saves ({{count}})', {
            chats: chats.length, count: chats.reduce((n, chat) => n + workCount(chat), 0),
        });
    }

    function render() {
        const eligible = plan.branches.filter(workCount);
        const all = add(add(rows, 'label', '', 'checkbox_label'), 'input');
        all.type = 'checkbox';
        all.disabled = !eligible.length;
        all.after(tr('STMemoryBooks_SelectAll', 'Select All'));
        const boxes = [];
        function refreshSelection() {
            const n = selected().length;
            all.checked = n > 0 && n === boxes.length;
            all.indeterminate = n > 0 && n < boxes.length;
            count();
        }
        all.addEventListener('change', () => {
            for (const { box, file } of boxes) {
                box.checked = all.checked;
                if (box.checked) excluded.delete(file);
                else excluded.add(file);
            }
            refreshSelection();
        });
        for (const chat of plan.branches) {
            const row = add(rows, 'label', '', 'stmb-backfill-row');
            const box = add(row, 'input');
            box.type = 'checkbox';
            box.disabled = !workCount(chat);
            box.checked = !box.disabled && !excluded.has(chat.file);
            if (!box.disabled) boxes.push({ box, file: chat.file });
            box.addEventListener('change', () => {
                if (box.checked) excluded.delete(chat.file);
                else excluded.add(chat.file);
                refreshSelection();
            });
            const info = add(row, 'span');
            const name = add(info, 'strong', chat.file);
            if (chat.file === plan.root?.file) name.append(' ' + tr('STMemoryBooks_Backfill_ThisChat', '(this chat)'));
            if (chat.blocked) {
                add(info, 'span', backfillNotice(chat.blocked));
                continue;
            }
            add(info, 'small', [chat.profile, chat.name, chat.source && tr('STMemoryBooks_Backfill_Copy', 'Separate copy')].filter(Boolean).join(' · '));
            // Nothing to plan: say so instead of zero counts.
            if (!workCount(chat)) add(info, 'span', tr('STMemoryBooks_Backfill_UpToDate', 'Memory Book is complete and up to date.'));
            else add(info, 'span', tr('STMemoryBooks_Backfill_Counts', 'Memories ({{memories}}) · Side prompt runs ({{reports}})', {
                memories: chat.memories.length, reports: chat.reports.length,
            }));
            if (chat.hidden || chat.protectedReports) {
                add(info, 'small', tr('STMemoryBooks_Backfill_Skipped', 'Skipped hidden ranges ({{hidden}}) and protected or unavailable side prompts ({{reports}}).', {
                    hidden: chat.hidden, reports: chat.protectedReports,
                }));
            }
        }
        refreshSelection();
    }

    function invalidate() {
        plan = null;
        rows.replaceChildren();
        start.disabled = true;
        warning.hidden = true;
        interval.disabled = mode.value === 'sideprompts';
        status.textContent = update.textContent;
    }
    // New settings start a new backfill instead of continuing the paused one.
    const restart = () => {
        if (resume) excluded.clear();
        resume = null;
        invalidate();
    };
    interval.addEventListener('input', restart);
    mode.addEventListener('change', restart);

    async function scan() {
        if (scanning || running) return;
        invalidate();
        if (!interval.disabled && !interval.reportValidity()) return;
        scanning = true;
        update.disabled = mode.disabled = interval.disabled = true;
        status.textContent = tr('STMemoryBooks_Backfill_Scan', 'Scanning related chats…');
        try {
            plan = await engine.scan({ interval: mode.value === 'sideprompts' ? 1 : interval.valueAsNumber, mode: mode.value });
            if (closed) return;
            task.throwIfStopped();
            if (resume) {
                // Pick up the chats the paused run had selected.
                const files = new Set(resume.files);
                for (const chat of plan.branches) if (!files.has(chat.file)) excluded.add(chat.file);
            }
            render();
            warning.hidden = false;
        } catch (error) {
            plan = null;
            status.textContent = backfillNotice(task.signal.aborted ? 'stopped' : error.backfillReason);
        } finally {
            scanning = update.disabled = mode.disabled = false;
            interval.disabled = mode.value === 'sideprompts';
        }
    }

    async function run() {
        const files = new Set(selected().map(chat => chat.file));
        if (!files.size || scanning || running || closed) return;
        running = true;
        pauseRequested = false;
        start.hidden = preview.hidden = retry.hidden = true;
        progress.hidden = timeline.hidden = pause.hidden = false;
        pause.disabled = false;
        pause.textContent = tr('STMemoryBooks_Jobs_Pause', 'Pause');
        details.replaceChildren();
        cancel.textContent = tr('STMemoryBooks_Backfill_Stop', 'Stop');
        cancel.title = tr('STMemoryBooks_Backfill_StopAllHelp', 'Stop now. Running requests are dropped; saved entries are kept and you can resume from the jobs list.');
        cancel.focus();
        // Counts carry over from the run this one resumes or retries.
        const base = resume?.done || 0;
        // Chats the paused run listed that the scan verified as complete count as covered.
        const covered = resume ? coveredFiles(resume) : [];
        const items = [];
        const jobs = [];
        // Jobs running now, by index. Several branches and side prompts can run at once.
        const active = new Map();
        let last = { completed: 0, total: 0 };
        const label = index => {
            const job = jobs[index];
            const retrying = active.get(index);
            items[index].textContent = jobText(job) + (retrying ? ' · ' + tr('STMemoryBooks_Backfill_RetryNote', 'retry {{attempt}} of {{limit}}', retrying) : '');
        };
        // A job is done only when its save completed; a stopped or skipped job stays unmarked.
        const mark = (index, state) => {
            items[index].className = 'stmb-backfill-job' + (state ? ' ' + state : '');
            if (state === 'current') items[index].setAttribute('aria-current', 'step');
            else items[index].removeAttribute('aria-current');
        };
        const showStatus = () => {
            const { completed, total } = last;
            if (active.size === 1) {
                const [index] = active.keys();
                status.textContent = (base + completed + 1) + ' / ' + (base + total) + ' · ' + items[index].textContent;
            } else {
                status.textContent = (base + completed) + ' / ' + (base + total) +
                    (active.size ? ' · ' + tr('STMemoryBooks_Backfill_Running', 'Running jobs ({{count}})', { count: active.size }) : '');
            }
        };
        const settings = { interval: interval.valueAsNumber || options.interval, mode: mode.value };
        let result;
        try {
            result = await engine.run(plan, files, event => {
                last = event;
                const { index, type } = event;
                progress.max = base + event.total;
                progress.value = base + event.completed;
                if (type === 'start') {
                    active.set(index, null);
                    mark(index, 'current');
                    items[index].scrollIntoView?.({ block: 'nearest' });
                } else if (type === 'retry') {
                    active.set(index, { attempt: event.attempt, limit: event.limit });
                } else {
                    active.delete(index);
                    mark(index, type === 'failed' ? 'failed' : 'done');
                }
                label(index);
                showStatus();
            }, {
                paused: () => pauseRequested,
                onJobs(list) {
                    timeline.replaceChildren();
                    for (const job of list) {
                        jobs.push(job);
                        items.push(add(timeline, 'li', jobText(job), 'stmb-backfill-job'));
                    }
                },
            });
            progress.value = base + result.completed;
            status.textContent = tr('STMemoryBooks_Backfill_Result', '{{completed}} of {{total}} saved · {{generated}} generated · {{shared}} reused',
                { ...result, completed: base + result.completed, total: base + result.total });
            if (result.paused) add(details, 'p', backfillNotice('paused'));
            else if (result.stopped) add(details, 'p', backfillNotice(result.reason));
            for (const item of result.failed) {
                const line = add(details, 'p', item.file + ' · ' + backfillNotice(item.reason));
                const error = result.errors?.find(entry => entry.file === item.file);
                if (!error) continue;
                console.warn('STMemoryBooks: Branch backfill failed at ' + jobText(error.job), error.error);
                const detail = error.detail.length > 400 ? error.detail.slice(0, 400) + '…' : error.detail;
                add(line, 'small', tr('STMemoryBooks_Backfill_FailedAt', 'Failed at: {{job}}', { job: jobText(error.job) }) +
                    (detail ? ' · ' + detail : ''), 'stmb-backfill-error');
            }
        } catch (error) {
            status.textContent = backfillNotice(error.backfillReason);
            // Keep what this run saved before the error.
            // Only a cancelled task is a stop; anything else keeps its own reason.
            const reason = task.signal.aborted ? 'stopped' : error.backfillReason || 'unavailable';
            result = { completed: last.completed || 0, total: last.total || 0, failed: [], stopped: true, reason };
        } finally {
            // Jobs still marked as running were dropped by a stop.
            for (const index of active.keys()) {
                mark(index, '');
                active.set(index, null);
                label(index);
            }
            active.clear();
            running = false;
            pause.hidden = true;
            cancel.textContent = tr('STMemoryBooks_Close', 'Close');
            cancel.title = '';
            cancel.focus();
        }
        const listed = [...new Set([...files, ...covered])];
        const record = recordBackfillRun({ ref: options.ref, ...settings, files: listed, result, resumed: resume });
        resume = null;
        options.onRecord?.();
        if (record) add(details, 'p', tr('STMemoryBooks_Backfill_ResumeLater', 'Listed in the Memory Books jobs as paused. Resume it there; saved entries are kept.'));
        else if (result.deferred) add(details, 'p', tr('STMemoryBooks_Backfill_Resume', 'Reopen the chat and run again to fill remaining gaps. Saved entries are kept.'));
        if (result.unbound?.length) {
            add(details, 'p', tr('STMemoryBooks_Backfill_Unbound', 'Open these chats to bind their new books: {{chats}}', { chats: result.unbound.join(', ') }));
        }
        const failed = new Set(result.failed.map(item => item.file));
        if (failed.size && !result.stopped && !closed) {
            // The retry continues this run: same settings, same listed chats, counts carried on.
            const carried = { ...(record || {}), avatarUrl: options.ref?.avatarUrl, ...settings, files: listed, done: base + result.completed };
            retryFailed = () => retryChats(failed, carried);
            retry.hidden = false;
        }
    }

    async function retryChats(failed, carried) {
        if (scanning || running || closed) return;
        retryFailed = null;
        retry.hidden = true;
        details.replaceChildren();
        resume = carried;
        await scan();
        if (closed) return;
        if (!plan) {
            // The scan's notice stays, and so does the paused record. Offer the retry again.
            resume = null;
            retryFailed = () => retryChats(failed, carried);
            retry.hidden = false;
            return;
        }
        excluded.clear();
        for (const chat of plan.branches) if (!failed.has(chat.file)) excluded.add(chat.file);
        if (selected().length) {
            await run();
            return;
        }
        if (coveredFiles(carried).length === new Set(carried.files).size) {
            // Everything the run listed is already saved.
            clearPausedBackfill(carried.avatarUrl);
            options.onRecord?.();
            status.textContent = tr('STMemoryBooks_Backfill_NothingLeft', 'Nothing left to backfill.');
        } else {
            status.textContent = tr('STMemoryBooks_Backfill_ResumeBlocked', 'Some chats of the paused backfill could not be checked here. It stays in the jobs list.');
        }
        resume = null;
    }

    // The listed chats the scan found, could read and has nothing left to do in.
    function coveredFiles(record) {
        const files = new Set(record.files);
        return plan.branches.filter(chat => files.has(chat.file) && !chat.blocked && !workCount(chat)).map(chat => chat.file);
    }

    const dismissed = popup.show();
    await scan();
    // A scan that failed keeps the paused record for another try. Only the jobs
    // list's Resume starts at once; otherwise the preview waits for Start.
    if (resume && plan && !closed && options.autoStart) {
        if (selected().length) await run();
        else if (coveredFiles(resume).length === new Set(resume.files).size) {
            // Everything the paused run listed is already saved.
            clearPausedBackfill(resume.avatarUrl);
            resume = null;
            options.onRecord?.();
            status.textContent = tr('STMemoryBooks_Backfill_NothingLeft', 'Nothing left to backfill.');
        } else {
            // Some listed chats are missing or blocked here. Keep the record for another try.
            status.textContent = tr('STMemoryBooks_Backfill_ResumeBlocked', 'Some chats of the paused backfill could not be checked here. It stays in the jobs list.');
        }
    }
    await dismissed;
}
