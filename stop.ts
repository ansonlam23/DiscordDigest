/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 ansonlam23
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

// Lets the panel's Cancel button stop a run between requests. A request that's already in flight still finishes.
export interface StopSignal {
    stopped: boolean;
}

export class Cancelled extends Error { }

export function checkStop(signal?: StopSignal) {
    if (signal?.stopped) throw new Cancelled("Cancelled");
}
