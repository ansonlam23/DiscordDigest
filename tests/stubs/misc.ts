/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 ansonlam23
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

// Stands in for @utils/misc so retries don't actually wait
export const sleeps: number[] = [];

export async function sleep(ms: number) {
    sleeps.push(ms);
}
