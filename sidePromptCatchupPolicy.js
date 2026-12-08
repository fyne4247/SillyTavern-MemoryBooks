// Copyright (C) 2024–2026 Aiko Hanasaki
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Side prompt catch-up.
 *
 * An interval side prompt runs once every N visible messages. When it has fallen behind (it was
 * off, the queue was not running, or the chat was imported), /sideprompt-catchup queues one run
 * per interval from its checkpoint, so each run reads the report the run before it saved.
 */

/**
 * Splits [start, end] into chunks that each hold `interval` visible messages.
 *
 * A chunk ends on the message that brings its visible count to `interval`, so it lines up with
 * where the interval trigger itself would have fired. Hidden (system) messages between chunks
 * belong to the chunk after them.
 *
 * @param {Array<{is_system?: boolean}|null>} messages the chat
 * @param {number} start first message index (inclusive)
 * @param {number} end last message index (inclusive)
 * @param {number} interval visible messages per run
 * @param {{ includeRemainder?: boolean }} options include a last, shorter chunk
 * @returns {{ chunks: Array<{start: number, end: number, visible: number}>, remainder: number }}
 *   remainder is the number of visible messages left over when includeRemainder is false
 */
export function buildSidePromptCatchupChunks(messages = [], start = 0, end = -1, interval = 1, { includeRemainder = false } = {}) {
    const size = Math.max(1, Math.floor(Number(interval) || 0));
    const first = Math.max(0, Math.floor(Number(start) || 0));
    const last = Math.min(messages.length - 1, Math.floor(Number(end)));
    const chunks = [];
    let chunkStart = first;
    let visible = 0;
    for (let i = first; i <= last; i++) {
        const message = messages[i];
        if (message && !message.is_system) visible++;
        if (visible === size) {
            chunks.push({ start: chunkStart, end: i, visible });
            chunkStart = i + 1;
            visible = 0;
        }
    }
    if (visible > 0 && includeRemainder) {
        chunks.push({ start: chunkStart, end: last, visible });
        return { chunks, remainder: 0 };
    }
    return { chunks, remainder: visible };
}

/**
 * Reads the name and optional X-Y range from /sideprompt-catchup's text. The name may be quoted
 * or bare; an empty result means "every interval side prompt".
 * @param {string} raw
 * SillyTavern only reads named arguments placed before the unnamed text, so `interval=N` written
 * after it arrives here as text and is read here too.
 * @returns {{ name: string, range: {start: number, end: number}|null, interval: number|null, error: string|null }}
 */
export function parseSidePromptCatchupArgs(raw = '') {
    let text = String(raw || '').trim();
    let range = null;
    let interval = null;
    const intervalPattern = /(?:^|\s)interval\s*=\s*(\S*)/i;
    const intervalMatch = text.match(intervalPattern);
    if (intervalMatch) {
        const value = Number(intervalMatch[1]);
        if (!(Number.isInteger(value) && value >= 1)) return { name: '', range: null, interval: null, error: 'interval' };
        interval = value;
        text = `${text.slice(0, intervalMatch.index)} ${text.slice(intervalMatch.index + intervalMatch[0].length)}`.trim();
    }
    const rangeMatch = text.match(/(?:^|\s)(\d+)\s*[-–—]\s*(\d+)\s*$/);
    if (rangeMatch) {
        const start = Number(rangeMatch[1]);
        const end = Number(rangeMatch[2]);
        if (end < start) return { name: '', range: null, interval: null, error: 'range' };
        range = { start, end };
        text = text.slice(0, rangeMatch.index).trim();
    }
    const quoted = text.match(/^(["'])(.*)\1$/s);
    const name = (quoted ? quoted[2] : text).trim();
    return { name, range, interval, error: null };
}

/**
 * The message ranges of this chat's saved memories that an after-memory side prompt has not yet
 * covered: memories that end at or after `start` and at or before `end`, in chat order. Memories
 * saved from another chat into a shared lorebook are left out.
 * @param {object[]} entries lorebook entries
 * @param {{ chatId?: string, start: number, end: number }} options
 * @returns {Array<{start: number, end: number}>}
 */
export function collectMemoryCatchupRanges(entries = [], { chatId = '', start = 0, end = Infinity } = {}) {
    const seen = new Set();
    const ranges = [];
    for (const entry of entries) {
        if (entry?.stmemorybooks !== true) continue;
        const from = entry.STMB_start;
        const to = entry.STMB_end;
        if (!Number.isInteger(from) || !Number.isInteger(to) || to < from) continue;
        if (chatId && entry.STMB_chatId && String(entry.STMB_chatId) !== String(chatId)) continue;
        if (to < start || to > end) continue;
        const key = `${from}-${to}`;
        if (seen.has(key)) continue;
        seen.add(key);
        ranges.push({ start: from, end: to });
    }
    return ranges.sort((a, b) => (a.start - b.start) || (a.end - b.end));
}
