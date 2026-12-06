/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 ansonlam23
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

// Stands in for @api/DataStore (IndexedDB) with a Map. Values get cloned like IndexedDB would.
export const stored = new Map<string, any>();
export const writes: string[] = [];

function copy(value: any) {
    if (value === undefined) return undefined;
    return structuredClone(value);
}

export async function get(key: string) {
    return copy(stored.get(key));
}

export async function set(key: string, value: any) {
    writes.push(key);
    stored.set(key, copy(value));
}

export async function getMany(keys: string[]) {
    return keys.map(key => copy(stored.get(key)));
}

export async function del(key: string) {
    stored.delete(key);
}

export async function delMany(keys: string[]) {
    for (const key of keys) stored.delete(key);
}
