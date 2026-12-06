/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 ansonlam23
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import ErrorBoundary from "@components/ErrorBoundary";
import { createRoot } from "@webpack/common";
import type { Root } from "react-dom/client";

import { Panel } from "./Panel";

let root: Root | null = null;
let container: HTMLDivElement | null = null;

// The panel gets its own spot on the page instead of patching Discord's layout, so Discord redesigns don't break it
export function mountPanel() {
    if (root) return;

    container = document.createElement("div");
    container.id = "vc-digest-root";
    document.body.appendChild(container);

    root = createRoot(container);
    root.render(<ErrorBoundary><Panel /></ErrorBoundary>);
}

export function unmountPanel() {
    root?.unmount();
    container?.remove();
    root = null;
    container = null;
}
