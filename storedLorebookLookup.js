// Copyright (C) 2024–2026 Aiko Hanasaki
// SPDX-License-Identifier: AGPL-3.0-only

/** Return true for a matching stored name, false for a confirmed absence,
 * or null if the storage listing cannot establish absence.
 * The settings response lists lorebook filenames from one directory read. The
 * world-info list opens and parses every lorebook, which can take a minute with
 * many large books, so it is only the fallback. */
export async function findStoredBookName(read, matches) {
    const settings = await read('/api/settings/get');
    if (settings.ok) {
        const names = (await settings.json())?.world_names;
        if (Array.isArray(names) && names.every(name => typeof name === 'string')) return names.some(matches);
    }
    const listing = await read('/api/worldinfo/list');
    if (!listing.ok) return null;
    const books = await listing.json();
    if (!Array.isArray(books)) return null;
    if (books.some(book => typeof book?.file_id === 'string' && matches(book.file_id))) return true;
    return books.every(book => typeof book?.file_id === 'string') ? false : null;
}
