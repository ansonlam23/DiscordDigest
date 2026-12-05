/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 ansonlam23
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

// Has to run before summarize.ts grabs VencordNative at import time
(globalThis as any).VencordNative = {
    pluginHelpers: {
        DiscordDigest: {
            complete: (...args: any[]) => (globalThis as any).__complete(...args)
        }
    }
};
