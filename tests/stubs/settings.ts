/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 ansonlam23
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

// Stands in for @api/Settings: keeps the definitions and fills the store with their defaults
export function definePluginSettings(def: Record<string, any>) {
    const store: Record<string, any> = {};
    for (const key in def) store[key] = def[key].default;
    return { def, store };
}
