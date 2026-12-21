// Copyright (C) 2024–2026 Aiko Hanasaki
// SPDX-License-Identifier: AGPL-3.0-only

import { Popup, POPUP_TYPE, POPUP_RESULT } from '../../../popup.js';
import { tr } from './i18nHelpers.js';
import { markStmbPopup } from './utils.js';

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
    const warning = add(preview, 'p', tr('STMemoryBooks_Backfill_Confirm', 'Selected chats may make paid AI requests, including extra requests for compaction. Each result saves without a separate preview. New books attach when you open the chat.'));
    const rows = add(preview, 'div', '', 'stmb-backfill-rows');
    const details = add(root, 'div');
    const footer = add(root, 'div', '', 'stmb-backfill stmb-backfill-footer');
    const status = add(footer, 'div', '', 'stmb-backfill-status');
    status.setAttribute('role', 'status');
    status.setAttribute('aria-atomic', 'true');
    const progress = add(footer, 'progress');
    progress.setAttribute('aria-label', title);
    progress.hidden = true;
    const actions = add(footer, 'div', '', 'stmb-backfill-actions');
    const start = button(actions, tr('STMemoryBooks_Backfill_Start', 'Start backfill'), run);
    const cancel = button(actions, tr('STMemoryBooks_Cancel', 'Cancel'), () => popup.completeCancelled());
    cancel.autofocus = true;
    let plan;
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
            add(info, 'span', tr('STMemoryBooks_Backfill_Counts', 'Memories ({{memories}}) · Side prompt runs ({{reports}})', {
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
    interval.addEventListener('input', invalidate);
    mode.addEventListener('change', invalidate);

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
        progress.hidden = false;
        cancel.textContent = tr('STMemoryBooks_Backfill_Stop', 'Stop');
        cancel.focus();
        try {
            const result = await engine.run(plan, files, ({ completed, total, file, op }) => {
                progress.max = total;
                progress.value = completed;
                const range = op.kind === 'split' ? '' : ' · ' + op.start + '–' + op.end;
                status.textContent = (completed + 1) + ' / ' + total + ' · ' + file + range;
            });
            progress.value = result.completed;
            status.textContent = tr('STMemoryBooks_Backfill_Result', '{{completed}} of {{total}} saved · {{generated}} generated · {{shared}} reused', result);
            if (result.stopped) add(details, 'p', backfillNotice(result.reason));
            for (const item of result.failed) add(details, 'p', item.file + ' · ' + backfillNotice(item.reason));
            if (result.stopped || result.failed.length || result.deferred) {
                add(details, 'p', tr('STMemoryBooks_Backfill_Resume', 'Reopen the chat and run again to fill remaining gaps. Saved entries are kept.'));
            }
        } catch (error) {
            status.textContent = backfillNotice(error.backfillReason);
        } finally {
            running = false;
            cancel.textContent = tr('STMemoryBooks_Close', 'Close');
            cancel.focus();
        }
    }

    const dismissed = popup.show();
    await scan();
    await dismissed;
}
