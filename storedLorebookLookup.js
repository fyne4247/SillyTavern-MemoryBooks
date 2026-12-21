// Copyright (C) 2024–2026 Aiko Hanasaki
// SPDX-License-Identifier: AGPL-3.0-only

/** Return true for a matching stored name, false for a confirmed absence,
 * or null if the storage listing cannot establish absence. */
export async function findStoredBookName(read, matches) {
    const listing = await read('/api/worldinfo/list');
    if (listing.ok) {
        const books = await listing.json();
        if (!Array.isArray(books)) return null;
        if (books.some(book => typeof book?.file_id === 'string' && matches(book.file_id))) return true;
        return books.every(book => typeof book?.file_id === 'string') ? false : null;
    }

    // SillyTavern 1.14 lists filenames in settings instead of the world-info API.
    if (listing.status !== 404 && listing.status !== 405) return null;
    const settings = await read('/api/settings/get');
    const names = settings.ok ? (await settings.json())?.world_names : null;
    return Array.isArray(names) && names.every(name => typeof name === 'string') ? names.some(matches) : null;
}
