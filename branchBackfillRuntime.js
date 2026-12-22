// Copyright (C) 2024–2026 Aiko Hanasaki
// SPDX-License-Identifier: AGPL-3.0-only

import { name1 } from '../../../../script.js';
import { power_user } from '../../../power-user.js';
import { worldInfoCache } from '../../../world-info.js';
import { getRegexScripts } from '../../../extensions/regex/engine.js';
import { createBranchBackfill } from './branchBackfill.js';
import { findStoredBookName } from './storedLorebookLookup.js';
import { compileScene } from './chatcompile.js';
import { createMemory } from './stmemory.js';
import { addMemoryToLorebook } from './addlore.js';
import { branchReportRecipes, generateBranchReport, stageBranchReport } from './sidePrompts.js';
import { getChatProfileSelection, resolveProfileIndex } from './profileSelection.js';
import { CONTEXT_NONE_KEY, getContextSetting, resolveContextSettingEntriesFromRefs } from './contextSettingsManager.js';
import {
    getActiveStmbJobsSnapshot, getStmbChatKey, hasActiveStmbSidePromptLane, isStmbQueueRestoring, requestWithStmbTimeout,
} from './stmbJobs.js';
import { hasPendingProgress } from './stmbProgress.js';
import { clampInt, getCurrentApiInfo, getUIModelSettings } from './utils.js';
import { isRetryableError } from './memoryRetryPolicy.js';
import { autoRetryDelayMs, normalizeAutoRetryLimit } from './sidePromptLanePolicy.js';
import { MEMORY_GENERATION } from './constants.js';

function reject(reason) {
    throw Object.assign(new Error(reason), { backfillReason: reason });
}

// Snapshot the connection used for this preview. Never fall back to another
// profile when a chat's saved selection is missing.
function branchProfile(settings, markers) {
    const index = resolveProfileIndex(settings, markers);
    if (getChatProfileSelection(settings, markers) === 'missing' || !settings.profiles?.[index]) reject('profile');
    const profile = structuredClone(settings.profiles[index]);
    if (profile.connection?.api === 'current_st' || profile.useDynamicSTSettings) {
        const ui = getUIModelSettings();
        profile.effectiveConnection = {
            api: getCurrentApiInfo().completionSource || 'openai',
            model: ui.model || '', temperature: ui.temperature ?? 0.7,
            reverseProxy: !!profile.connection?.reverseProxy,
        };
    } else {
        if (!profile.connection?.api) reject('profile');
        profile.effectiveConnection = { ...profile.connection };
    }
    return { profile, index };
}

function branchUser(chat) {
    const persona = chat.meta.persona;
    if (persona) {
        const name = power_user.personas?.[persona];
        if (typeof name !== 'string' || !name.trim()) reject('profile');
        return name;
    }
    return chat.messages.findLast(m => m.is_user && m.name)?.name || name1;
}

function checkBranchRegex(settings) {
    if (!settings.useRegex) return;
    // The host expands variables in regex substitutions against the open
    // chat. Ordinary text filters and the regex engine's match token are safe.
    const scripts = getRegexScripts({ allowedOnly: false });
    for (const key of [...(settings.selectedRegexOutgoing || []), ...(settings.selectedRegexIncoming || [])]) {
        const script = scripts[Number(String(key).replace(/^idx:/, ''))];
        if (!script) reject('profile');
        const fields = [String(script.replaceString || '').replace(/{{match}}/gi, ''), ...(script.trimStrings || [])];
        if (Number(script.substituteRegex)) fields.push(script.findRegex);
        if (fields.some(value => String(value).includes('{{'))) reject('profile');
    }
}

/** Branch backfill memory retries: 0–5, default 2 like regular memories. */
export function backfillMemoryRetries(settings) {
    return clampInt(settings?.backfillMemoryRetries ?? MEMORY_GENERATION.MAX_RETRIES, 0, 5);
}

/** Branch backfill chats at once: 1 or more, default 3. The provider's rate limits are the only cap. */
export function backfillChatsAtOnce(settings) {
    const value = Math.floor(Number(settings?.backfillChatsAtOnce ?? 3));
    return Number.isFinite(value) && value >= 1 ? value : 3;
}

/** Branch backfill side prompts at once in each chat: 1–10, default 1. Regular side prompts keep their own limit. */
export function backfillSidePromptsAtOnce(settings) {
    const value = Math.floor(Number(settings?.backfillSidePromptsAtOnce ?? 1));
    return Number.isFinite(value) ? clampInt(value, 1, 10) : 1;
}

/** A number typed into a backfill setting. Empty, blank or not a number keeps the stored value. */
export function backfillSettingNumber(value, stored) {
    if (value == null || String(value).trim() === '') return stored;
    const parsed = Math.floor(Number(value));
    return Number.isFinite(parsed) ? parsed : stored;
}

function modelIdentity({ api, model, temperature, connectionProfileId, reverseProxy }) {
    return { api, model, temperature, connectionProfileId, reverseProxy: !!reverseProxy };
}

function branchRenderer(user, character) {
    return (text, macros = {}) => {
        const expanded = String(text ?? '').replace(/\{\{([^{}]+)\}\}/g, (token, name) => {
            if (Object.hasOwn(macros, token)) return macros[token];
            switch (name.trim().toLowerCase()) {
                case 'user': return user;
                case 'char':
                case 'group': return character;
                default: reject('profile');
            }
        });
        if (expanded.includes('{{')) reject('profile');
        return expanded;
    };
}

export function createBackfillRuntime({ io, catchup, task, settings, getPrompt }) {
    const origin = getStmbChatKey(io.ref());
    const compiledAt = new Date().toISOString();
    const defaults = settings.moduleSettings;
    // Cancel pending reads. A checked save that has already started must finish.
    const post = (path, body) => io.post(path, body, task.signal);
    const check = () => {
        task.throwIfStopped();
        if (origin !== getStmbChatKey(io.ref())) reject('changed');
    };

    async function loadContext(key, legacy = []) {
        if (key === CONTEXT_NONE_KEY) return [];
        const refs = key ? (await getContextSetting(key, { readOnly: true }))?.entries : legacy;
        if (!Array.isArray(refs)) reject('profile');
        if (!refs.length) return [];
        const { entries, skipped } = await resolveContextSettingEntriesFromRefs(refs,
            name => post('/api/worldinfo/get', { name }));
        if (skipped.length) reject('profile');
        return entries;
    }

    async function configure(chat, mode) {
        checkBranchRegex(defaults);
        const markers = chat.meta.STMemoryBooks || {};
        const { profile, index } = branchProfile(settings, markers);
        const user = branchUser(chat);
        const expand = branchRenderer(user, chat.ref.characterName);
        // The resolved name is what reaches the prompt. A persona lock alone must not split
        // a shared range: an unlocked chat with the same user name gets the same memory.
        const identity = { index, user };
        let memory = null;
        if (mode !== 'sideprompts') {
            const context = await loadContext(markers.contextSettingKey, profile.additionalContextEntries);
            const prompt = expand(await getPrompt(profile, 'character', { readOnly: true }));
            if (!prompt.trim()) reject('profile');
            const includeHidden = !!defaults.unhideBeforeMemory;
            memory = {
                profile, user, context, prompt, includeHidden,
                previous: clampInt(defaults.defaultMemoryCount ?? 0, 0, 7),
                identity: { ...identity, prompt, includeHidden, context, connection: modelIdentity(profile.effectiveConnection) },
            };
        }
        const { reports, skipped } = mode === 'memories'
            ? { reports: [], skipped: 0 } : await branchReportRecipes(chat, profile, loadContext, expand);
        const profiles = new Set(memory ? [profile.name] : []);
        for (const recipe of reports) {
            recipe.user = user;
            recipe.identity = { ...recipe.identity, ...identity, connection: modelIdentity(recipe.conn) };
            profiles.add(recipe.profileName);
        }
        return { profile: [...profiles].join(' / ') || profile.name, memory, reports, skipped };
    }

    async function generate(chat, op, context) {
        const { recipe, start, end } = op;
        const character = chat.ref.characterName;
        const scene = compileScene({
            sceneStart: start, sceneEnd: end, characterName: character, userName: recipe.user,
            // A shared report must not contain a sibling's file name.
            chatId: op.kind === 'memory' ? chat.file : character,
        }, { sourceMessages: chat.messages, includeHiddenMessages: recipe.includeHidden });
        scene.metadata.compiledAt = compiledAt;
        scene.metadata.stmbPromptTarget = 'character';
        const options = {
            check, signal: task.signal, chatKey: getStmbChatKey(chat.ref),
            tokenWarningThreshold: defaults.tokenWarningThreshold ?? 30000,
            request: work => {
                check();
                return requestWithStmbTimeout(task.signal, work);
            },
        };
        if (op.kind === 'report') return generateBranchReport(recipe, scene, context, options);
        scene.previousSummariesContext = context.previous;
        scene.additionalContextEntries = recipe.context;
        scene.branchSystemPrompt = recipe.prompt;
        try {
            return await createMemory(scene, recipe.profile, options);
        } catch (error) {
            if (error.name === 'TokenWarningError') reject('threshold');
            throw error;
        }
    }

    function stage(chat, op, context, output) {
        if (op.kind === 'report') return stageBranchReport(chat, op, context, output);
        output.metadata.chatId = chat.file;
        return addMemoryToLorebook(output, { valid: true, name: chat.name, data: structuredClone(chat.data) },
            { stageOnly: true, showNotification: false, autoHide: false, refreshEditor: false, updateHighestMemoryProcessed: false });
    }

    return createBranchBackfill({
        ...io, post, read: (ref, file) => catchup.read(ref, file, task.signal),
        attach: catchup.attach, check, configure, generate, stage,
        cached: name => worldInfoCache.get(name),
        limits: () => ({
            chats: backfillChatsAtOnce(defaults),
            sidePrompts: backfillSidePromptsAtOnce(defaults),
        }),
        // Memories use the backfill setting; each side prompt uses its own auto-retry setting.
        retryLimit: op => (op.kind === 'memory'
            ? backfillMemoryRetries(defaults) : normalizeAutoRetryLimit(op.recipe.tpl?.settings?.autoRetryLimit)),
        retryDelay: (op, attempt) => (op.kind === 'memory' ? MEMORY_GENERATION.RETRY_DELAY_MS : autoRetryDelayMs(attempt)),
        retryable: isRetryableError,
        wait: ms => new Promise((resolve, fail) => {
            const signal = task.signal;
            const stop = () => {
                clearTimeout(timer);
                fail(Object.assign(new Error('stopped'), { backfillReason: 'stopped' }));
            };
            const timer = setTimeout(() => {
                signal?.removeEventListener?.('abort', stop);
                resolve();
            }, ms);
            if (signal?.aborted) stop();
            else signal?.addEventListener?.('abort', stop, { once: true });
        }),
        // Off: closed chats bind when opened, so no closed chat file is ever written.
        bindClosed: () => settings?.moduleSettings?.backfillBindClosedChats !== false,
        readChat: (ref, file) => post('/api/chats/get', { avatar_url: ref.avatarUrl, ch_name: ref.characterName, file_name: file }),
        // No force: SillyTavern refuses the save if the file's integrity slug changed.
        saveChat: (ref, file, chat) => post('/api/chats/save', { avatar_url: ref.avatarUrl, ch_name: ref.characterName, file_name: file, chat }),
        async list(ref) {
            const rows = await post('/api/characters/chats', { avatar_url: ref.avatarUrl, metadata: true });
            if (!Array.isArray(rows)) reject('unavailable');
            return rows;
        },
        async bookExists(name) {
            // A missing book and an existing empty book both return { entries: {} } from /get.
            const normalizedName = name.normalize().toLowerCase();
            const exists = await findStoredBookName(async path => {
                check();
                try {
                    const data = await post(path, {});
                    check();
                    return { ok: true, json: async () => data };
                } catch (error) {
                    // Only transport errors with a confirmed HTTP status can select the legacy fallback.
                    if (!Number.isInteger(error?.httpStatus)) throw error;
                    return { ok: false, status: error.httpStatus };
                }
            }, storedName => storedName.normalize().toLowerCase() === normalizedName);
            if (exists === null) reject('unavailable');
            return exists;
        },
        busy(ref, name, titles = []) {
            const key = getStmbChatKey(ref);
            return isStmbQueueRestoring() || hasPendingProgress(key) ||
                titles.some(title => hasActiveStmbSidePromptLane(key, name, title)) ||
                getActiveStmbJobsSnapshot().some(job => job.chatKey === key || job.lorebookName === name);
        },
    });
}
