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
    const warning = add(preview, 'p', options.bindClosed === false
        ? tr('STMemoryBooks_Backfill_ConfirmBindOnOpen', 'Selected chats may make paid AI requests, including extra requests for compaction. Each result saves without a separate preview. The open chat is bound to its new book at the end of the run; other chats are bound when you next open them.')
        : tr('STMemoryBooks_Backfill_Confirm', 'Selected chats may make paid AI requests, including extra requests for compaction. Each result saves without a separate preview. Each chat is bound to its new book at the end of the run unless it changed in the meantime.'));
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
        pause.textContent = tr('STMemoryBooks_Backfill_Pausing', 'Pausing after this job…');
    });
    pause.title = tr('STMemoryBooks_Backfill_PauseHelp', 'Finish the current job, then pause. Resume from the Memory Books jobs list.');
    pause.hidden = true;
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
            add(info, 'strong', chat.file);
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
        start.hidden = preview.hidden = true;
        progress.hidden = timeline.hidden = pause.hidden = false;
        cancel.textContent = tr('STMemoryBooks_Backfill_Stop', 'Stop');
        cancel.title = tr('STMemoryBooks_Backfill_StopHelp', 'Stop now. The current request is dropped; saved entries are kept and you can resume from the jobs list.');
        cancel.focus();
        // Counts carry over from the run this one resumes.
        const base = resume?.done || 0;
        // Chats the paused run listed that the scan verified as complete count as covered.
        const covered = resume ? coveredFiles(resume) : [];
        const items = [];
        let current = -1;
        let failures = 0;
        let saved = 0;
        let last = { completed: 0, total: 0 };
        // A job is done only when its save completed; a stopped job stays unmarked.
        const settle = result => {
            if (current < 0) return;
            const failed = result.failed.length > failures;
            const done = result.completed > saved;
            failures = result.failed.length;
            saved = result.completed;
            items[current].className = 'stmb-backfill-job' + (failed ? ' failed' : done ? ' done' : '');
            items[current].removeAttribute('aria-current');
            current = -1;
        };
        const settings = { interval: interval.valueAsNumber || options.interval, mode: mode.value };
        let result;
        try {
            result = await engine.run(plan, files, report => {
                settle(report);
                last = report;
                const { completed, total, index, op } = report;
                progress.max = base + total;
                progress.value = base + completed;
                current = index;
                items[index].className = 'stmb-backfill-job current';
                items[index].setAttribute('aria-current', 'step');
                items[index].scrollIntoView?.({ block: 'nearest' });
                status.textContent = (base + completed + 1) + ' / ' + (base + total) + ' · ' + jobText(op);
            }, {
                paused: () => pauseRequested,
                onJobs(jobs) {
                    timeline.replaceChildren();
                    for (const job of jobs) items.push(add(timeline, 'li', jobText(job), 'stmb-backfill-job'));
                },
            });
            settle(result);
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
            if (current >= 0) {
                items[current].className = 'stmb-backfill-job';
                items[current].removeAttribute('aria-current');
            }
            status.textContent = backfillNotice(error.backfillReason);
            // Keep what this run saved before the error.
            // Only a cancelled task is a stop; anything else keeps its own reason.
            const reason = task.signal.aborted ? 'stopped' : error.backfillReason || 'unavailable';
            result = { completed: last.completed || 0, total: last.total || 0, failed: [], stopped: true, reason };
        } finally {
            running = false;
            pause.hidden = true;
            cancel.textContent = tr('STMemoryBooks_Close', 'Close');
            cancel.title = '';
            cancel.focus();
        }
        const record = recordBackfillRun({ ref: options.ref, ...settings, files: [...new Set([...files, ...covered])], result, resumed: resume });
        resume = null;
        options.onRecord?.();
        if (record) add(details, 'p', tr('STMemoryBooks_Backfill_ResumeLater', 'Listed in the Memory Books jobs as paused. Resume it there; saved entries are kept.'));
        else if (result.deferred) add(details, 'p', tr('STMemoryBooks_Backfill_Resume', 'Reopen the chat and run again to fill remaining gaps. Saved entries are kept.'));
        if (result.unbound?.length) {
            add(details, 'p', tr('STMemoryBooks_Backfill_Unbound', 'Open these chats to bind their new books: {{chats}}', { chats: result.unbound.join(', ') }));
        }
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
