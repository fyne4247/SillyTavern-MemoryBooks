// Copyright (C) 2024–2026 Aiko Hanasaki
// SPDX-License-Identifier: AGPL-3.0-only
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { clearPausedBackfill, getPausedBackfill, pendingBackfillRecord, recordBackfillRun, unselectedBackfillWork } from './branchBackfillResume.js';
import { layoutBackfillTree, combinedState, placeMarks, markPosition } from './branchBackfillTree.js';

// Exercise the actual popup with synthetic ST services, following the browser
// adapter test pattern elsewhere in the project.
const source = readFileSync(new URL('./branchBackfillPopup.js', import.meta.url), 'utf8')
    .replace(/^import .*;\r?$/gm, '').replace(/^export /gm, '');

class Element {
    constructor(tag) {
        this.tag = tag;
        this.children = [];
        this.attributes = {};
        this.style = {};
        this.dataset = {};
        this.events = {};
        this.classList = { add() {}, remove() {} };
        this.textContent = '';
    }
    append(...children) {
        for (const child of children) if (child instanceof Element) {
            child.parent = this;
            this.children.push(child);
        }
    }
    after() {}
    before(child) { this.parent.append(child); }
    setAttribute(key, value) { this.attributes[key] = value; }
    addEventListener(type, action) { this.events[type] = action; }
    replaceChildren() { this.children = []; }
    focus() {}
    reportValidity() { return true; }
    get valueAsNumber() { return Number(this.value); }
    click() { if (!this.hidden && !this.disabled) return this.events.click?.({ detail: 0 }); }
    find(predicate) { return this.all(predicate)[0]; }
    all(predicate) { return [...(predicate(this) ? [this] : []), ...this.children.flatMap(child => child.all(predicate))]; }
    getBoundingClientRect() { return { left: 0, top: 0, right: 100, bottom: 100 }; }
}

function fixture(outcome) {
    const state = { popup: null, calls: [], nextRecord: null, tasks: { A: [0, 4, 8], B: [0, 4, 8] } };
    const ref = { avatarUrl: 'test.png', fileName: 'A', characterName: 'Test' };
    const records = new Map();
    const storage = {
        getItem: key => records.get(key),
        setItem: (key, value) => records.set(key, value),
        removeItem: key => records.delete(key),
    };
    class Popup {
        constructor(root, _type, _value, options) {
            this.root = root;
            this.dlg = root;
            this.options = options;
            this.buttonControls = new Element('div');
            root.append(this.buttonControls);
            state.popup = this;
        }
        show() { return new Promise(resolve => { this.dismiss = resolve; }); }
        completeCancelled() { if (this.options.onClosing()) this.dismiss(); }
    }
    const dependencies = {
        Popup, POPUP_TYPE: { CONFIRM: 1 }, POPUP_RESULT: { NEGATIVE: 0 }, markStmbPopup: popup => popup,
        tr: (_key, fallback, params) => fallback.replace(/{{(\w+)}}/g, (_, key) => params?.[key] ?? ''),
        recordBackfillRun: args => recordBackfillRun(args, storage),
        clearPausedBackfill: avatar => clearPausedBackfill(avatar, storage),
        pendingBackfillRecord, unselectedBackfillWork, layoutBackfillTree, combinedState, placeMarks, markPosition,
        document: { createElement: tag => new Element(tag), createElementNS: (_, tag) => new Element(tag) },
        requestAnimationFrame() {},
    };
    const show = Function(...Object.keys(dependencies), source + '\nreturn showBackfillPopup;')(...Object.values(dependencies));
    const task = { signal: { aborted: false }, abort() { this.signal.aborted = true; }, throwIfStopped() {} };
    const root = () => state.popup.root;
    const button = label => root().all(el => el.tag === 'button' && el.textContent === label && !el.hidden).find(el => !el.disabled);
    const record = () => getPausedBackfill(ref.avatarUrl, storage);
    const engine = {
        async scan() {
            const branches = ['A', 'B'].map(file => ({
                file, messages: Array.from({ length: 12 }, (_, i) => ({ mes: file + i, name: 'Speaker', send_date: i })),
                memories: state.tasks[file].map(start => ({ kind: 'memory', start, end: start + 3 })), reports: [], split: false,
            }));
            return { root: branches[0], branches };
        },
        async run(plan, files, progress, control) {
            state.calls.push([...files]);
            const pass = state.calls.length;
            const jobs = plan.branches.filter(chat => files.has(chat.file))
                .flatMap(chat => chat.memories.map(op => ({ ...op, file: chat.file })));
            const result = { total: jobs.length, completed: 0, failed: [], generated: 0, shared: 0, errors: [] };
            control.onJobs(jobs);
            for (const [index, job] of jobs.entries()) {
                if (result.failed.some(item => item.file === job.file)) continue;
                progress({ ...result, type: 'start', index, file: job.file });
                const fail = (pass === 1 && job.start === 4) || (pass === 2 && job.start === 8 && outcome !== 'success');
                if (fail) {
                    result.failed.push({ file: job.file, reason: 'unavailable' });
                    progress({ ...result, type: 'failed', index, file: job.file });
                    if (pass === 2 && outcome === 'pause') {
                        button('Pause').click();
                        result.paused = control.paused();
                    } else if (pass === 2 && outcome === 'stop') {
                        button('Stop').click();
                        result.stopped = task.signal.aborted;
                        result.reason = 'stopped';
                    }
                    continue;
                }
                state.tasks[job.file] = state.tasks[job.file].filter(start => start !== job.start);
                result.completed++;
                result.generated++;
                progress({ ...result, type: 'done', index, file: job.file, reused: false });
            }
            await state.beforeResult?.(control);
            return result;
        },
    };
    const waitRecord = () => new Promise(resolve => { state.nextRecord = resolve; });
    const popup = show(engine, task, { interval: 4, mode: 'memories', ref, settings: {}, onRecord: () => state.nextRecord?.() });
    return { state, root, button, record, waitRecord, popup };
}

for (const outcome of ['success', 'failure', 'pause', 'stop']) {
    test('popup partial retry keeps other failed chats and accurate progress: ' + outcome, async () => {
        const f = fixture(outcome);
        // The preview scan is async; the fake engine returns on the next turn.
        await new Promise(resolve => setImmediate(resolve));
        let recorded = f.waitRecord();
        await f.button('Start backfill').click();
        await recorded;
        assert.deepEqual(f.record().failedFiles, ['A', 'B']);
        assert.equal(f.record().done, 2);
        assert.equal(f.record().total, 6);
        const point = f.root().find(el => el.className === 'stmb-backfill-stop' &&
            el.dataset.state === 'failed' && el.attributes['aria-label'].endsWith(' · A'));
        assert.ok(point);
        point.click();
        const info = f.root().find(el => el.className === 'stmb-backfill-stopinfo');
        recorded = f.waitRecord();
        info.find(el => el.className?.includes('stmb-backfill-retry')).click();
        await recorded;
        assert.deepEqual(f.state.calls, [['A', 'B'], ['A']]);
        const record = f.record();
        assert.deepEqual(record.files, ['A', 'B']);
        assert.equal(record.done, outcome === 'success' ? 4 : 3);
        assert.equal(record.total, 6);
        assert.ok(record.failedFiles.includes('B'));
        assert.equal(f.root().find(el => el.tag === 'progress').max, 6);
        assert.equal(f.root().find(el => el.tag === 'progress').value, record.done);
        const other = f.root().find(el => el.tag === 'p' && el.textContent.startsWith('B ·'));
        assert.ok(other);
        if (outcome === 'pause') assert.equal(record.reason, 'paused');
        if (outcome === 'stop') {
            assert.equal(record.reason, 'stopped');
            assert.equal(f.button('Retry failed'), undefined);
            assert.equal(f.button('Retry'), undefined);
            // A failed point in the final tree must not expose a dead Retry action.
            f.root().find(el => el.className === 'stmb-backfill-stop' && el.dataset.state === 'failed').click();
            assert.equal(f.root().find(el => el.className?.includes('stmb-backfill-retry')), undefined);
        } else {
            const retryOther = other.find(el => el.tag === 'button' && el.textContent === 'Retry');
            assert.ok(retryOther);
            assert.ok(f.button('Retry failed'));
            if (outcome === 'pause') {
                f.root().find(el => el.className === 'stmb-backfill-stop' && el.dataset.state === 'failed').click();
                assert.ok(f.root().find(el => el.className?.includes('stmb-backfill-retry')));
            }
            recorded = f.waitRecord();
            retryOther.click();
            await recorded;
            assert.deepEqual(f.state.calls, [['A', 'B'], ['A'], ['B']]);
            if (outcome === 'success') assert.equal(f.record(), null);
            else assert.deepEqual(f.record().failedFiles, ['A']);
        }
        f.button('Close').click();
        await f.popup;
    });
}

test('a refused retry during final binding gives a generic rescan instruction', async () => {
    const f = fixture('success');
    f.state.beforeResult = control => {
        control.retry = () => false;
        const point = f.root().find(el => el.className === 'stmb-backfill-stop' && el.dataset.state === 'failed');
        point.click();
        f.root().find(el => el.className?.includes('stmb-backfill-retry')).click();
        f.state.notice = f.root().find(el => el.tag === 'p' && el.textContent.includes('Retry it when the run is over'))?.textContent;
    };
    await new Promise(resolve => setImmediate(resolve));
    const recorded = f.waitRecord();
    await f.button('Start backfill').click();
    await recorded;
    assert.ok(f.state.notice);
    assert.ok(!f.state.notice.includes('changed'));
    f.button('Close').click();
    await f.popup;
});

test('a retry scan that finds the chosen chat already covered keeps other failed chats available', async () => {
    const f = fixture('success');
    await new Promise(resolve => setImmediate(resolve));
    let recorded = f.waitRecord();
    await f.button('Start backfill').click();
    await recorded;
    const a = f.root().find(el => el.className === 'stmb-backfill-stop' &&
        el.dataset.state === 'failed' && el.attributes['aria-label'].endsWith(' · A'));
    a.click();
    f.state.tasks.A = [];
    recorded = f.waitRecord();
    f.root().find(el => el.className?.includes('stmb-backfill-retry')).click();
    await recorded;
    assert.deepEqual(f.state.calls, [['A', 'B']]);
    assert.deepEqual(f.record().failedFiles, ['B']);
    assert.equal(f.record().done, 2);
    assert.equal(f.record().total, 4);
    assert.equal(f.root().find(el => el.className?.includes('stmb-backfill-retry')), undefined);
    const b = f.root().find(el => el.tag === 'p' && el.textContent.startsWith('B ·'));
    assert.ok(b.find(el => el.tag === 'button' && el.textContent === 'Retry'));
    f.button('Close').click();
    await f.popup;
});
