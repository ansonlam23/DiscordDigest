/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 ansonlam23
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

// Stands in for @webpack/common. Tests swap globalThis.__restGet to fake Discord's API.
export const RestAPI = {
    get: (req: any) => (globalThis as any).__restGet(req)
};

export const ChannelStore = {
    getChannel(id: string) {
        if (id === "222222222222222222") return { name: "recruiting" };
        return undefined;
    }
};

export const UserStore = {
    getUser(id: string) {
        if (id === "42") return { username: "priya" };
        return undefined;
    },
    getCurrentUser() {
        return { username: "me" };
    }
};

// Real snowflakes encode the time; the tests only need something that sorts and round trips
export const SnowflakeUtils = {
    fromTimestamp(ms: number) {
        return String(ms);
    }
};
