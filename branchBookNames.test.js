// Copyright (C) 2024–2026 Aiko Hanasaki
// SPDX-License-Identifier: AGPL-3.0-only
import test from 'node:test';
import assert from 'node:assert/strict';
import {
    branchBookMarker, branchBookOwner, legacyBranchBookName, readableBranchBookName, resolveBranchBookName,
} from './branchCatchup.js';

test('branch books follow the name template, drop a repeated character name and keep the end', () => {
    assert.equal(readableBranchBookName('{{char}} - {{chat}}', 'Mister Herriman', 'Mister Herriman - 2026-12-19@21h47m02s313ms - Branch #3'),
        'Mister Herriman - 2026-12-19@21h47m02s313ms - Branch #3');
    assert.equal(readableBranchBookName('', 'Ann', 'Ann - 2026-01-01@00h00m00s000ms'), 'LTM - Ann - 2026-01-01@00h00m00s000ms');
    // {{user}} is left out; a template without {{chat}} still names each branch.
    assert.equal(readableBranchBookName('LTM - {{user}} - {{char}}', 'Bob', 'Bob - x - Branch #12'), 'LTM - Bob - x - Branch #12');
    const long = readableBranchBookName('{{char}} {{chat}}', 'A Very Long Character Name Indeed', 'Some Other Chat Name That Is Quite Long - Branch #7');
    assert.ok(long.length <= 60);
    assert.ok(long.startsWith('…') && long.endsWith('Branch #7'));
    assert.equal(readableBranchBookName('x/y:{{chat}}', 'C', 'a?b'), 'x_y_a_b');
});

test('a branch keeps a book it already owns, and falls back to the legacy name when the readable one is taken', async () => {
    const ref = { type: 'character', avatarUrl: 'c.png', characterName: 'Cat' };
    const readable = readableBranchBookName('', 'Cat', 'Cat - one');
    const legacy = await legacyBranchBookName(ref, 'Cat - one');
    const mine = { entries: {}, [branchBookMarker]: { owner: branchBookOwner(ref, 'Cat - one') } };
    const resolve = (books) => resolveBranchBookName(ref, 'Cat - one', {
        template: '', names: Object.keys(books), load: async name => books[name],
    });
    assert.equal(await resolve({}), readable);
    assert.equal(await resolve({ [legacy]: mine }), legacy);
    assert.equal(await resolve({ [readable]: mine, [legacy]: mine }), readable);
    assert.equal(await resolve({ [readable]: { entries: {} } }), legacy);
    assert.equal(await resolve({ [readable]: { entries: {} }, [legacy]: { entries: {} } }), null);
});

test('a book made under an earlier name template is still found by its owner', async () => {
    const ref = { type: 'character', avatarUrl: 'c.png', characterName: 'Cat' };
    const file = 'Cat - 2026-12-19@21h47m02s313ms - Branch #3';
    const older = readableBranchBookName('Old {{char}} {{chat}}', 'Cat', file);
    const mine = { entries: {}, [branchBookMarker]: { owner: branchBookOwner(ref, file) } };
    const other = { entries: {}, [branchBookMarker]: { owner: branchBookOwner(ref, 'Cat - other') } };
    const resolve = (books) => resolveBranchBookName(ref, file, {
        template: 'New - {{char}} - {{chat}}', names: Object.keys(books), load: async name => books[name],
    });
    assert.equal(await resolve({ [older]: mine }), older);
    // A book with a matching name that another chat owns is not taken.
    assert.equal(await resolve({ [older]: other }), readableBranchBookName('New - {{char}} - {{chat}}', 'Cat', file));
});
