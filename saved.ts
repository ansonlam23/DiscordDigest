/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 ansonlam23
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

// Past digests, kept in Vencord's DataStore (IndexedDB inside Discord, on your computer only). Each one is its own
// record so saving a follow-up doesn't rewrite everything, plus a small index with sizes so the total stays capped.

import * as DataStore from "@api/DataStore";

const INDEX_KEY = "DiscordDigest_history";
export const MAX_SAVED = 50;
export const MAX_BYTES = 4 * 1024 * 1024;

export interface Saveable {
    id: number;
    updatedAt: number;
}

interface IndexRow {
    id: number;
    bytes: number;
    updatedAt: number;
}

let index: IndexRow[] = [];
let queue: Promise<unknown> = Promise.resolve();

// One read or write at a time, in order, so a save can't interleave with the load or another save
function inOrder<T>(work: () => Promise<T>): Promise<T> {
    const next = queue.then(work);
    queue = next.catch(() => { });
    return next;
}

function entryKey(id: number) {
    return `DiscordDigest_entry_${id}`;
}

async function writeIndex(rows: IndexRow[]) {
    index = rows;
    await DataStore.set(INDEX_KEY, rows);
}

export function loadSaved<T extends Saveable>(): Promise<T[]> {
    return inOrder(async () => {
        const rows = (await DataStore.get<IndexRow[]>(INDEX_KEY)) ?? [];
        const entries = await DataStore.getMany<T | undefined>(rows.map(row => entryKey(row.id)));

        const found = entries.filter((entry): entry is T => Boolean(entry));
        index = rows.filter(row => found.some(entry => entry.id === row.id));
        if (index.length !== rows.length) await writeIndex(index);

        return found;
    });
}

// Saves one entry, then drops the least recently used ones until it's back under both limits. Returns the dropped ids.
export function saveEntry<T extends Saveable>(entry: T): Promise<number[]> {
    return inOrder(async () => {
        const bytes = JSON.stringify(entry).length;
        const rows = index.filter(row => row.id !== entry.id);
        rows.push({ id: entry.id, bytes, updatedAt: entry.updatedAt });
        rows.sort((a, b) => b.updatedAt - a.updatedAt);

        let total = rows.reduce((sum, row) => sum + row.bytes, 0);
        const dropped: number[] = [];
        while (rows.length > 1 && (rows.length > MAX_SAVED || total > MAX_BYTES)) {
            const row = rows.pop()!;
            total -= row.bytes;
            dropped.push(row.id);
        }

        await DataStore.set(entryKey(entry.id), entry);
        if (dropped.length) await DataStore.delMany(dropped.map(entryKey));
        await writeIndex(rows);
        return dropped;
    });
}

export function deleteSaved(ids: number[]) {
    return inOrder(async () => {
        await DataStore.delMany(ids.map(entryKey));
        await writeIndex(index.filter(row => !ids.includes(row.id)));
    });
}

export function clearSaved() {
    return deleteSaved(index.map(row => row.id));
}

// For the "12 saved · 1.3 MB" line under the history list
export function savedUsage() {
    return {
        count: index.length,
        bytes: index.reduce((sum, row) => sum + row.bytes, 0)
    };
}
