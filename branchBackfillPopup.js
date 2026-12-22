// Copyright (C) 2024–2026 Aiko Hanasaki
// SPDX-License-Identifier: AGPL-3.0-only

import { Popup, POPUP_TYPE, POPUP_RESULT } from '../../../popup.js';
import { tr } from './i18nHelpers.js';
import { markStmbPopup } from './utils.js';
import { clearPausedBackfill, recordBackfillRun, pendingBackfillRecord, unselectedBackfillWork } from './branchBackfillResume.js';
import { layoutBackfillTree, combinedState, placeMarks, markPosition } from './branchBackfillTree.js';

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

function stateText(state, reused) {
    switch (state) {
        case 'running': return tr('STMemoryBooks_Jobs_Running', 'Running');
        case 'done': return reused ? tr('STMemoryBooks_Backfill_StateReused', 'Saved, reused') : tr('STMemoryBooks_Backfill_StateDone', 'Saved');
        case 'failed': return tr('STMemoryBooks_Jobs_Failed', 'Failed');
        default: return tr('STMemoryBooks_Jobs_Queued', 'Queued');
    }
}

const SVG = 'http://www.w3.org/2000/svg';
// Pixels per message, the least room between two points, between lanes, and around the board.
const TREE_SCALE = 5;
const TREE_GAP = 46;
const TREE_LANE = 56;
const TREE_PAD = 28;
// The fork wire's run from the parent's lane to its own.
const TREE_FORK = 20;
const ZOOM_MIN = 0.25;
const ZOOM_MAX = 2;

/**
 * The run's jobs as a branch tree, left to right from message 0: one point where work
 * happens, on the lane the chats still share, so a range several branches need appears
 * once. Each point's circle is its memory (dashed with side prompts only) and the dots
 * under it are its side prompts. Selecting a point lists its jobs below the tree; a failed
 * chat there can be tried again. update(index, state) recolours the job's point.
 * describe: { retry(attempt) -> text, retryChat(file) -> whether it starts again,
 * canRetry(file) -> whether to offer the action }.
 */
function backfillTree(parent, chats, jobs, describe) {
    const layout = layoutBackfillTree(chats, jobs);
    const states = jobs.map(() => ({ state: 'pending', reused: false, retry: null }));
    const tools = add(parent, 'div', '', 'stmb-backfill-treetools');
    const wrap = add(parent, 'div', '', 'stmb-backfill-tree');
    wrap.setAttribute('role', 'group');
    wrap.setAttribute('aria-label', tr('STMemoryBooks_Backfill_Timeline', 'Backfill jobs'));
    const board = add(wrap, 'div', '', 'stmb-backfill-board');
    const info = add(parent, 'div', '', 'stmb-backfill-stopinfo');
    info.setAttribute('aria-live', 'polite');

    const xs = placeMarks(layout.marks, { scale: TREE_SCALE, gap: TREE_GAP, start: TREE_PAD });
    const x = at => markPosition(xs, at);
    const y = lane => TREE_PAD + lane * TREE_LANE;
    const width = Math.max(...xs.values(), TREE_PAD) + TREE_PAD + 24;
    const height = TREE_PAD * 2 + Math.max(0, layout.laneCount - 1) * TREE_LANE + 16;
    board.style.width = width + 'px';
    board.style.height = height + 'px';
    // Keep the viewport independent of the current zoom, including on short trees.
    wrap.style.height = height + 'px';

    const svg = document.createElementNS(SVG, 'svg');
    svg.setAttribute('class', 'stmb-backfill-wires');
    svg.setAttribute('width', String(width));
    svg.setAttribute('height', String(height));
    svg.setAttribute('aria-hidden', 'true');
    const line = (x1, y1, x2, y2, className = '') => {
        if (x2 <= x1 && y1 === y2) return;
        const element = document.createElementNS(SVG, 'line');
        element.setAttribute('x1', String(x1));
        element.setAttribute('y1', String(y1));
        element.setAttribute('x2', String(x2));
        element.setAttribute('y2', String(y2));
        if (className) element.setAttribute('class', className);
        svg.append(element);
    };
    // A lane that leaves another starts after its fork wire; history already saved is faint.
    for (const segment of layout.segments) {
        const forked = layout.forks.some(fork => fork.to === segment.lane && fork.at === segment.from);
        const from = x(segment.from) + (forked ? TREE_FORK : 0);
        const work = Math.max(from, x(segment.work));
        const lane = y(segment.lane);
        line(from, lane, work, lane, 'is-saved');
        line(work, lane, x(segment.to), lane);
    }
    for (const fork of layout.forks) {
        const path = document.createElementNS(SVG, 'path');
        const x0 = x(fork.at);
        const y0 = y(fork.from);
        const y1 = y(fork.to);
        path.setAttribute('d', `M ${x0} ${y0} C ${x0 + TREE_FORK / 2} ${y0}, ${x0 + TREE_FORK / 2} ${y1}, ${x0 + TREE_FORK} ${y1}`);
        svg.append(path);
    }
    board.append(svg);
    // Message 0, where every chat starts.
    const origin = add(board, 'span', '', 'stmb-backfill-origin');
    origin.style.left = x(0) + 'px';
    origin.style.top = y(layout.root) + 'px';
    add(origin, 'span', '0', 'stmb-backfill-num');

    const stopOf = new Map();
    const views = new Map();
    let selected = null;
    // Keep the running work in view until the person moves the tree or selects a point.
    let follow = true;
    const stopFollowing = () => { follow = false; };
    for (const type of ['wheel', 'touchstart', 'keydown']) wrap.addEventListener(type, stopFollowing, { passive: true });

    let zoom = 1;
    const fitZoom = () => Math.min(1, wrap.clientWidth / width, wrap.clientHeight / height);
    function setZoom(next, center) {
        const minimum = Math.min(ZOOM_MIN, fitZoom() || ZOOM_MIN);
        const value = Math.min(ZOOM_MAX, Math.max(minimum, next));
        if (value === zoom) return;
        // Keep the point under the pointer, or the middle, where it is.
        const box = wrap.getBoundingClientRect();
        const cx = center ? center.x - box.left : wrap.clientWidth / 2;
        const cy = center ? center.y - box.top : wrap.clientHeight / 2;
        const bx = (wrap.scrollLeft + cx) / zoom;
        const by = (wrap.scrollTop + cy) / zoom;
        zoom = value;
        board.style.zoom = String(zoom);
        wrap.scrollLeft = bx * zoom - cx;
        wrap.scrollTop = by * zoom - cy;
    }
    const fit = () => {
        if (fitZoom() > 0) setZoom(fitZoom());
        wrap.scrollLeft = 0;
        wrap.scrollTop = 0;
    };
    const tool = (icon, label, action) => {
        const element = add(tools, 'button', '', 'menu_button stmb-backfill-tool fa-solid ' + icon);
        element.type = 'button';
        element.title = label;
        element.setAttribute('aria-label', label);
        element.addEventListener('click', action);
        return element;
    };
    // A tall tree starts shrunk to its height, down to 60%, with the first lane in the middle.
    requestAnimationFrame(() => {
        if (!wrap.isConnected || !wrap.clientHeight) return;
        // Reserve the horizontal scrollbar's actual layout space, even when it
        // only appears after zooming. Overlay scrollbars take no space.
        wrap.style.overflowX = 'scroll';
        const scrollbarHeight = wrap.offsetHeight - wrap.clientHeight;
        wrap.style.overflowX = '';
        wrap.style.height = (height + scrollbarHeight) + 'px';
        if (height > wrap.clientHeight) setZoom(Math.max(0.6, wrap.clientHeight / height));
        if (wrap.scrollTop === 0) wrap.scrollTop = y(layout.root) * zoom - wrap.clientHeight / 2;
    });
    tool('fa-magnifying-glass-minus', tr('STMemoryBooks_Backfill_ZoomOut', 'Zoom out'), () => { follow = false; setZoom(zoom / 1.25); });
    tool('fa-magnifying-glass-plus', tr('STMemoryBooks_Backfill_ZoomIn', 'Zoom in'), () => { follow = false; setZoom(zoom * 1.25); });
    tool('fa-expand', tr('STMemoryBooks_Backfill_Fit', 'Show the whole tree'), () => { follow = false; fit(); });
    tool('fa-location-crosshairs', tr('STMemoryBooks_Backfill_ShowRunning', 'Show running jobs'), () => {
        follow = true;
        followRunning(true);
    });
    // Ctrl and the wheel, or a trackpad pinch, zoom; a drag on the board pans.
    wrap.addEventListener('wheel', event => {
        if (!event.ctrlKey && !event.metaKey) return;
        event.preventDefault();
        setZoom(zoom * Math.exp(-event.deltaY / 300), { x: event.clientX, y: event.clientY });
    }, { passive: false });
    let drag = null;
    let dragged = false;
    wrap.addEventListener('pointerdown', event => {
        if (event.button !== 0) return;
        dragged = false;
        if (event.pointerType === 'touch') return;
        drag = { x: event.clientX, y: event.clientY, left: wrap.scrollLeft, top: wrap.scrollTop, id: event.pointerId };
    });
    wrap.addEventListener('pointermove', event => {
        if (!drag || event.pointerId !== drag.id) return;
        if (!(event.buttons & 1)) {
            endDrag(event);
            return;
        }
        const dx = event.clientX - drag.x;
        const dy = event.clientY - drag.y;
        if (!dragged && Math.hypot(dx, dy) < 4) return;
        if (!dragged) {
            dragged = true;
            follow = false;
            wrap.setPointerCapture(drag.id);
            wrap.classList.add('is-dragging');
        }
        wrap.scrollLeft = drag.left - dx;
        wrap.scrollTop = drag.top - dy;
    });
    const endDrag = event => {
        if (!drag || event.pointerId !== drag.id) return;
        const { id } = drag;
        drag = null;
        wrap.classList.remove('is-dragging');
        if (wrap.hasPointerCapture(id)) wrap.releasePointerCapture(id);
    };
    wrap.addEventListener('pointerup', endDrag);
    wrap.addEventListener('pointercancel', endDrag);
    wrap.addEventListener('lostpointercapture', endDrag);

    function followRunning(always = false) {
        const first = layout.stops.find(stop => stop.units.some(unit => unit.jobs.some(i => states[i].state === 'running')));
        if (!first) return;
        const box = wrap.getBoundingClientRect();
        const point = views.get(first).element.getBoundingClientRect();
        // Scroll the tree only, never the dialog, and only when the point is out of view.
        if (always || point.left < box.left || point.right > box.right) wrap.scrollLeft += point.left - box.left - wrap.clientWidth / 3;
        if (always || point.top < box.top || point.bottom > box.bottom) wrap.scrollTop += point.top - box.top - wrap.clientHeight / 2;
    }
    const unitState = unit => combinedState(unit.jobs.map(i => states[i].state));
    const unitLabel = unit => (unit.kind === 'split' ? backfillJobLabel(unit) : backfillJobLabel(unit) + ' · ' + unit.start + '–' + unit.end);
    for (const stop of layout.stops) {
        const element = add(board, 'button', '', 'stmb-backfill-stop');
        element.type = 'button';
        element.style.left = x(stop.at) + 'px';
        element.style.top = y(stop.lane) + 'px';
        add(element, 'span', stop.split ? '⧉' : String(stop.end), 'stmb-backfill-num');
        const memory = stop.units.find(unit => unit.kind !== 'report');
        const orb = add(element, 'span', '', 'stmb-backfill-orb' + (memory ? '' : ' is-none'));
        const pips = add(element, 'span', '', 'stmb-backfill-pips');
        const pipFor = new Map(stop.units.filter(unit => unit !== memory).map(unit => [unit, add(pips, 'span', '', 'stmb-backfill-pip')]));
        views.set(stop, { element, orb, memory, pipFor });
        for (const unit of stop.units) for (const index of unit.jobs) stopOf.set(index, stop);
        element.addEventListener('click', event => {
            // Only suppress the pointer click immediately following a drag;
            // a keyboard activation or a new touch is an independent action.
            const wasDrag = dragged;
            dragged = false;
            if (wasDrag && event.detail && event.pointerType !== 'touch') return;
            follow = false;
            const was = selected;
            selected = was === stop ? null : stop;
            if (was) views.get(was).element.setAttribute('aria-pressed', 'false');
            if (selected) element.setAttribute('aria-pressed', 'true');
            showInfo();
        });
        element.setAttribute('aria-pressed', 'false');
        paint(stop);
    }

    function paint(stop) {
        const { element, orb, memory, pipFor } = views.get(stop);
        const all = combinedState(stop.units.flatMap(unit => unit.jobs.map(i => states[i].state)));
        element.dataset.state = all;
        orb.dataset.state = memory ? unitState(memory) : all;
        const parts = [];
        for (const unit of stop.units) {
            const state = unitState(unit);
            pipFor.get(unit)?.setAttribute('data-state', state);
            const title = unitLabel(unit) + ' · ' + stateText(state === 'partial' ? 'running' : state);
            pipFor.get(unit)?.setAttribute('title', title);
            parts.push(title);
        }
        const label = parts.join('; ') + ' · ' + stop.files.join(', ');
        element.setAttribute('aria-label', label);
        element.title = label;
    }

    // One button per failed chat: it runs that chat's remaining jobs again.
    function retryButton(parentItem, file) {
        const element = add(parentItem, 'button', tr('STMemoryBooks_Jobs_Retry', 'Retry'), 'menu_button stmb-backfill-retry');
        element.type = 'button';
        element.title = tr('STMemoryBooks_Backfill_RetryChatHelp', 'Run the jobs of this chat that are not saved yet again. Saved entries are kept.');
        element.addEventListener('click', () => {
            element.disabled = true;
            if (!describe.retryChat?.(file)) element.disabled = false;
        });
    }

    // With nothing selected, list what runs now: one line per generation, any retry noted.
    function showRunning() {
        const lines = [];
        for (const stop of layout.stops) {
            for (const unit of stop.units) {
                const running = unit.jobs.filter(i => states[i].state === 'running');
                if (!running.length) continue;
                const retry = running.map(i => states[i].retry).find(Boolean);
                lines.push(unitLabel(unit) + ' · ' + running.map(i => jobs[i].file).join(', ') + (retry ? ' · ' + describe.retry(retry) : ''));
            }
        }
        if (!lines.length) return;
        add(info, 'strong', tr('STMemoryBooks_Backfill_RunningNow', 'Running now'));
        const list = add(info, 'ul');
        for (const line of lines) add(list, 'li', line, 'stmb-backfill-job running');
    }

    function showInfo() {
        info.replaceChildren();
        if (!selected) {
            showRunning();
            return;
        }
        add(info, 'strong', selected.split ? backfillJobLabel({ kind: 'split' }) : tr('STMemoryBooks_Backfill_StopTitle', 'Up to message {{end}}', { end: selected.end }));
        const list = add(info, 'ul');
        for (const unit of selected.units) {
            const item = add(list, 'li', unitLabel(unit));
            // Chats with the same state share a line, so a wide family stays short; a failed chat has its own.
            const groups = new Map();
            for (const index of unit.jobs) {
                const { state, reused, retry } = states[index];
                const file = jobs[index].file;
                const text = stateText(state, reused) + (retry ? ' · ' + describe.retry(retry) : '');
                const key = state === 'failed' ? text + '\n' + file : text;
                if (!groups.has(key)) groups.set(key, { text, state, files: [] });
                groups.get(key).files.push(file);
            }
            const chats = add(item, 'ul');
            for (const { text, state, files } of groups.values()) {
                const line = add(chats, 'li', text + ' · ' + files.join(', '), 'stmb-backfill-job ' + state);
                if (state === 'failed' && describe.canRetry?.(files[0])) retryButton(line, files[0]);
            }
        }
    }

    return {
        refreshInfo: showInfo,
        update(index, state, extra = {}) {
            const entry = states[index];
            entry.state = state;
            if ('reused' in extra) entry.reused = !!extra.reused;
            entry.retry = extra.retry || null;
            const stop = stopOf.get(index);
            if (!stop) return;
            paint(stop);
            if (!selected || stop === selected) showInfo();
            if (follow) followRunning();
        },
        /** The job indexes of one chat in a state. */
        indexes(file, state) {
            return jobs.map((job, i) => i).filter(i => jobs[i].file === file && states[i].state === state);
        },
    };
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
        tr('STMemoryBooks_BackfillSidePromptsAtOnceDesc', 'How many different side prompts each chat runs at the same time during a branch backfill, on the part of its history no other chat in the run has. On shared history, and in a backfill of one chat, different side prompts all run together; each side prompt still runs its ranges in order. Regular side prompts keep their own limit.'), 1, 10);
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
    // The run's job tree, drawn when a run starts.
    const timeline = add(root, 'div', '', 'stmb-backfill-timeline');
    timeline.hidden = true;
    const actions = add(footer, 'div', '', 'stmb-backfill-actions');
    const start = button(actions, tr('STMemoryBooks_Backfill_Start', 'Start backfill'), run);
    let pauseRequested = false;
    let tree = null;
    const failureDetails = new Map();
    const pause = button(actions, tr('STMemoryBooks_Jobs_Pause', 'Pause'), () => {
        pauseRequested = true;
        pause.disabled = true;
        pause.textContent = tr('STMemoryBooks_Backfill_PausingJobs', 'Pausing after the running jobs…');
        tree?.refreshInfo();
    });
    pause.title = tr('STMemoryBooks_Backfill_PauseJobsHelp', 'Finish the running jobs, then pause. Resume from the Memory Books jobs list.');
    pause.hidden = true;
    // After a run with failed chats: scan again and run only those, with no preview.
    let retryFailed = null;
    // The same for one failed chat, from its line under the tree.
    let retryOne = null;
    let retryableFiles = new Set();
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
            if (running) {
                tree?.refreshInfo();
                return false;
            }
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
        // Counts carry over, including unfinished chats left out of a single-chat retry.
        const base = resume?.done || 0;
        const covered = resume ? coveredFiles(resume) : [];
        const listed = [...new Set([...files, ...covered])];
        const remaining = scannedWork();
        const planned = [...files].reduce((total, file) => total + remaining[file], 0);
        const other = unselectedBackfillWork(resume, listed, planned, remaining);
        progress.max = base + planned + other.total;
        progress.value = base;
        const jobs = [];
        tree = null;
        // Jobs running now, by index. Several branches and side prompts can run at once.
        const active = new Map();
        let last = { completed: 0, total: planned };
        const retryText = retrying => tr('STMemoryBooks_Backfill_RetryNote', 'retry {{attempt}} of {{limit}}', retrying);
        const label = index => jobText(jobs[index]) + (active.get(index) ? ' · ' + retryText(active.get(index)) : '');
        const showStatus = () => {
            const { completed, total } = last;
            if (active.size === 1) {
                const [index] = active.keys();
                status.textContent = (base + completed + 1) + ' / ' + (base + total + other.total) + ' · ' + label(index);
            } else {
                status.textContent = (base + completed) + ' / ' + (base + total + other.total) +
                    (active.size ? ' · ' + tr('STMemoryBooks_Backfill_Running', 'Running jobs ({{count}})', { count: active.size }) : '');
            }
        };
        const settings = { interval: interval.valueAsNumber || options.interval, mode: mode.value };
        retryOne = null;
        // While the run goes on, a failed chat starts again in it; afterwards, a new scan runs it.
        const retryChat = file => {
            if (!running) {
                if (!retryOne) return false;
                retryOne(file);
                return true;
            }
            if (!control.retry?.(file)) {
                if (!pauseRequested && !task.signal.aborted) {
                    add(details, 'p', file + ' · ' + tr('STMemoryBooks_Backfill_RetryAfterRun', 'Retry it when the run is over; that scans it again.'));
                }
                return false;
            }
            for (const index of tree?.indexes(file, 'failed') || []) tree.update(index, 'pending');
            return true;
        };
        const control = {
            paused: () => pauseRequested,
            onJobs(list) {
                timeline.replaceChildren();
                jobs.push(...list);
                tree = backfillTree(timeline, plan.branches, jobs, {
                    retry: retryText, retryChat,
                    canRetry: file => running ? !pauseRequested && !task.signal.aborted
                        : !!retryOne && !scanning && retryableFiles.has(file),
                });
            },
        };
        let result;
        try {
            result = await engine.run(plan, files, event => {
                last = event;
                const { index, type } = event;
                progress.max = base + event.total + other.total;
                progress.value = base + event.completed;
                // A job is done only when its save completed; a stopped or skipped job goes back to waiting.
                if (type === 'start') {
                    active.set(index, null);
                    tree?.update(index, 'running');
                } else if (type === 'retry') {
                    const retrying = { attempt: event.attempt, limit: event.limit };
                    active.set(index, retrying);
                    tree?.update(index, 'running', { retry: retrying });
                } else {
                    active.delete(index);
                    if (type === 'done') remaining[event.file]--;
                    tree?.update(index, type === 'failed' ? 'failed' : 'done', { reused: event.reused });
                }
                showStatus();
            }, control);
            progress.value = base + result.completed;
            status.textContent = tr('STMemoryBooks_Backfill_Result', '{{completed}} of {{total}} saved · {{generated}} generated · {{shared}} reused',
                { ...result, completed: base + result.completed, total: base + result.total + other.total });
            if (result.paused) add(details, 'p', backfillNotice('paused'));
            else if (result.stopped) add(details, 'p', backfillNotice(result.reason));
        } catch (error) {
            status.textContent = backfillNotice(error.backfillReason);
            // Keep what this run saved before the error.
            // Only a cancelled task is a stop; anything else keeps its own reason.
            const reason = task.signal.aborted ? 'stopped' : error.backfillReason || 'unavailable';
            result = { completed: last.completed || 0, total: last.total || 0, failed: last.failed || [], errors: last.errors || [], stopped: true, reason };
        } finally {
            // Jobs still marked as running were dropped by a stop.
            for (const index of active.keys()) tree?.update(index, 'pending');
            active.clear();
            running = false;
            pause.hidden = true;
            cancel.textContent = tr('STMemoryBooks_Close', 'Close');
            cancel.title = '';
            cancel.focus();
        }
        finishRun(settings, listed, result, remaining);
    }

    // Counts and retry choices belong to the whole paused run, even when its
    // latest attempt only scanned or ran a single failed chat.
    function finishRun(settings, files, result, remaining) {
        for (const file of files) failureDetails.delete(file);
        for (const item of result.failed) {
            const error = result.errors?.find(entry => entry.file === item.file);
            failureDetails.set(item.file, { ...item, error });
            if (error) console.warn('STMemoryBooks: Branch backfill failed at ' + jobText(error.job), error.error);
        }
        const args = { ref: options.ref, ...settings, files, result, resumed: resume, remaining };
        const record = recordBackfillRun(args);
        const carried = pendingBackfillRecord(args);
        resume = null;
        options.onRecord?.();
        if (record) add(details, 'p', tr('STMemoryBooks_Backfill_ResumeLater', 'Listed in the Memory Books jobs as paused. Resume it there; saved entries are kept.'));
        else if (result.deferred) add(details, 'p', tr('STMemoryBooks_Backfill_Resume', 'Reopen the chat and run again to fill remaining gaps. Saved entries are kept.'));
        if (result.unbound?.length) {
            add(details, 'p', tr('STMemoryBooks_Backfill_Unbound', 'Open these chats to bind their new books: {{chats}}', { chats: result.unbound.join(', ') }));
        }
        offerRetries(carried, !result.stopped);
    }

    function offerRetries(carried, allowed) {
        const failed = new Set(carried?.failedFiles || []);
        retryableFiles = failed;
        retryFailed = retryOne = null;
        retry.hidden = true;
        if (failed.size && allowed && !closed && !task.signal.aborted) {
            retryFailed = () => retryChats(failed, carried);
            retryOne = file => { if (failed.has(file)) retryChats(new Set([file]), carried); };
            retry.hidden = false;
        }
        tree?.refreshInfo();
        // Keep retry actions for failed chats omitted from the latest job tree.
        for (const file of failed) {
            const item = failureDetails.get(file);
            const line = add(details, 'p', file + ' · ' + backfillNotice(item?.reason || 'failed'));
            if (retryOne) button(line, tr('STMemoryBooks_Jobs_Retry', 'Retry'), () => retryOne?.(file));
            const error = item?.error;
            if (!error) continue;
            const detail = error.detail.length > 400 ? error.detail.slice(0, 400) + '…' : error.detail;
            add(line, 'small', tr('STMemoryBooks_Backfill_FailedAt', 'Failed at: {{job}}', { job: jobText(error.job) }) +
                (detail ? ' · ' + detail : ''), 'stmb-backfill-error');
        }
    }

    async function retryChats(failed, carried) {
        if (scanning || running || closed) return;
        retryFailed = retryOne = null;
        retry.hidden = true;
        tree?.refreshInfo();
        details.replaceChildren();
        resume = carried;
        await scan();
        if (closed) return;
        if (!plan) {
            // The scan's notice stays, and so does the paused record. Offer every retry again.
            resume = null;
            offerRetries(carried, true);
            return;
        }
        excluded.clear();
        for (const chat of plan.branches) if (!failed.has(chat.file)) excluded.add(chat.file);
        if (selected().length) {
            await run();
            return;
        }
        const covered = coveredFiles(carried);
        if (covered.length === new Set(carried.files).size) {
            status.textContent = tr('STMemoryBooks_Backfill_NothingLeft', 'Nothing left to backfill.');
        } else if (failed.size && [...failed].every(file => covered.includes(file))) {
            const other = unselectedBackfillWork(carried, covered, 0, scannedWork());
            progress.max = carried.done + other.total;
            progress.value = carried.done;
            status.textContent = tr('STMemoryBooks_Backfill_Result', '{{completed}} of {{total}} saved · {{generated}} generated · {{shared}} reused',
                { completed: carried.done, total: carried.done + other.total, generated: 0, shared: 0 });
        } else {
            status.textContent = tr('STMemoryBooks_Backfill_ResumeBlocked', 'Some chats of the paused backfill could not be checked here. It stays in the jobs list.');
        }
        finishRun({ interval: carried.interval, mode: carried.mode }, covered,
            { completed: 0, total: 0, failed: [] }, scannedWork());
    }

    function scannedWork() {
        return Object.fromEntries(plan.branches.filter(chat => !chat.blocked).map(chat => [chat.file, workCount(chat)]));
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
