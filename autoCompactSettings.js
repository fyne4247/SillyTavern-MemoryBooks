// SPDX-License-Identifier: AGPL-3.0-only
import { CLIP_REVIEW_TEMPLATE_KEY } from './clipReviewPolicy.js';
import { STMB_SUMMARY_TIERS } from './summaryTiers.js';

// Work on detached rules until the dialog is confirmed. A missing template rule
// follows the shared side-prompt row. Other output types are always independent.
export function mountAutoCompactSettings(root, settings, templates, tr) {
    const overrides = structuredClone(settings.queueOverrides || {});
    const initial = { enabled: false, words: 0, tokens: 6000 };
    let shared = { ...initial, ...settings.queueDefaults };
    const rows = new Map();
    function add(parent, tag, text, className) {
        const element = document.createElement(tag);
        if (text) element.textContent = text;
        if (className) element.className = className;
        parent.append(element);
        return element;
    }
    function number(parent, label, max, value) {
        const input = add(parent, 'input', '', 'text_pole');
        Object.assign(input, { type: 'number', min: 0, max, step: 1, value, required: true });
        input.setAttribute('aria-label', label);
        return input;
    }
    let words = tr('STMemoryBooks_Jobs_Words', 'Word ceiling (0 = use prompt)');
    const tokens = tr('STMemoryBooks_Jobs_Tokens', 'Estimated token ceiling (0 = off)');
    const sharedTitle = tr('STMemoryBooks_AutoShared', 'All side prompts');
    function section(title) {
        add(root, 'h4', title);
        const header = add(root, 'div', '', 'stmb-ac-row stmb-ac-head');
        for (const label of [tr('STMemoryBooks_Enabled', 'Enabled'), words, tokens]) add(header, 'small', label);
    }
    function row(key, title) {
        const template = key.startsWith('tpl:');
        const line = add(root, 'div', '', 'stmb-ac-row');
        const first = add(line, 'div');
        const label = add(first, 'label', '', 'checkbox_label');
        const enabled = add(label, 'input');
        enabled.type = 'checkbox';
        add(label, 'span', title);
        const w = number(line, title + ' · ' + words, 100000, 0);
        const t = number(line, title + ' · ' + tokens, 1000000, 0);
        const legacy = !key || template ? add(first, 'small', tr('STMemoryBooks_AutoQueued', 'Queued runs only'), 'opacity70p') : null;
        const status = template && add(first, 'small', '', 'opacity70p');
        const reset = template && add(first, 'button', tr('STMemoryBooks_AutoReset', 'Use shared settings'), 'menu_button');
        function render() {
            const rule = key ? overrides[key] || (template ? shared : initial) : shared;
            enabled.checked = !!rule.enabled;
            if (legacy) legacy.hidden = !enabled.checked || !!rule.allRuns;
            w.value = rule.words ?? 0;
            t.value = rule.tokens ?? (rule.enabled ? 0 : 6000);
            if (template) {
                status.textContent = tr('STMemoryBooks_AutoInherited', 'Uses shared settings');
                status.hidden = !!overrides[key];
                reset.hidden = !overrides[key];
            }
        }
        if (template) {
            reset.type = 'button';
            reset.addEventListener('click', () => {
                delete overrides[key];
                render();
                enabled.focus();
            });
        }
        line.addEventListener('input', () => {
            const rule = { allRuns: true, enabled: enabled.checked, words: Number(w.value), tokens: Number(t.value) };
            if (legacy) legacy.hidden = true;
            if (!key) {
                shared = rule;
                for (const [id, refresh] of rows) if (id.startsWith('tpl:') && !overrides[id]) refresh();
            } else {
                overrides[key] = rule;
                if (template) {
                    status.hidden = true;
                    reset.hidden = false;
                }
            }
        });
        rows.set(key, render);
        render();
    }
    add(root, 'p', tr('STMemoryBooks_AutoHelp', 'An oversized result can use one extra model request. Edit a side prompt to give it its own settings. Zero turns a limit off unless the prompt specifies a word ceiling.'));
    section(tr('STMemoryBooks_SidePrompts_Title', 'Trackers & Side Prompts'));
    row('', sharedTitle);
    for (const tpl of templates) {
        if (tpl.key !== CLIP_REVIEW_TEMPLATE_KEY) row('tpl:' + tpl.key, tpl.name || tpl.key);
    }
    words = tr('STMemoryBooks_AutoWords', 'Word ceiling (0 = off)');
    section(tr('STMemoryBooks_Compaction_TypeMemory', 'Memory'));
    for (const tier of STMB_SUMMARY_TIERS) {
        row('type:' + tier.key, tier.tier ? tier.label : tr('STMemoryBooks_AutoScene', 'Scene memory'));
    }
    row('type:topic', tr('STMemoryBooks_TopicalClip_Title', 'Topical Clip'));
    const timeout = tr('STMemoryBooks_Jobs_Timeout', 'Request timeout in minutes (0 = off)');
    const minutes = number(add(root, 'label', timeout, 'stmb-ac-timeout'), timeout, 1440, settings.queueTimeoutMinutes ?? 0);
    return () => Object.assign(settings, { queueDefaults: shared, queueOverrides: overrides, queueTimeoutMinutes: Number(minutes.value) });
}
