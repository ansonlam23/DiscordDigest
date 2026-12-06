/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 ansonlam23
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

// Just enough markdown for what the models send back: bullets, bold, headings, links, and [#4] citations.
// Parsing is kept separate from rendering so it can be tested without React.

export type Inline =
    | { type: "text"; text: string; }
    | { type: "bold"; children: Inline[]; }
    | { type: "italic"; children: Inline[]; }
    | { type: "code"; text: string; }
    | { type: "cite"; numbers: number[]; }
    | { type: "link"; text: string; url: string; };

export interface ListItem {
    depth: number;
    // "1." for numbered items, empty for bullets
    marker: string;
    children: Inline[];
}

export type Block =
    | { type: "heading"; children: Inline[]; }
    | { type: "paragraph"; children: Inline[]; }
    | { type: "subtext"; children: Inline[]; }
    | { type: "quote"; children: Inline[]; }
    | { type: "list"; items: ListItem[]; };

const LIST_ITEM = /^(\s*)([-*•]|\d+[.)])\s+(.*)$/;
const MAX_DEPTH = 3;

export function parseMarkdown(text: string): Block[] {
    const blocks: Block[] = [];
    let list: ListItem[] | null = null;

    for (const raw of text.split("\n")) {
        const line = raw.trimEnd();

        const item = line.match(LIST_ITEM);
        if (item) {
            const [, indent, bullet, rest] = item;
            let marker = "";
            if (/\d/.test(bullet)) marker = bullet.replace(")", ".");

            if (!list) {
                list = [];
                blocks.push({ type: "list", items: list });
            }
            list.push({ depth: Math.min(MAX_DEPTH, Math.floor(indent.replace(/\t/g, "  ").length / 2)), marker, children: parseInline(rest) });
            continue;
        }

        list = null;
        if (!line.trim()) continue;

        const trimmed = line.trim();
        if (trimmed.startsWith("-# ")) {
            blocks.push({ type: "subtext", children: parseInline(trimmed.slice(3)) });
        } else if (/^#{1,6}\s/.test(trimmed)) {
            blocks.push({ type: "heading", children: parseInline(trimmed.replace(/^#+\s+/, "")) });
        } else if (trimmed.startsWith(">")) {
            blocks.push({ type: "quote", children: parseInline(trimmed.replace(/^>\s?/, "")) });
        } else {
            blocks.push({ type: "paragraph", children: parseInline(trimmed) });
        }
    }

    return blocks;
}

// One alternation, tried left to right. Order matters: code first so nothing inside backticks gets parsed,
// citations before links since both start with "[".
const INLINE = new RegExp([
    /`([^`\n]+)`/.source,
    /\*\*(.+?)\*\*/.source,
    /\[(#\d+(?:\s*,\s*#?\d+)*)\](?!\()/.source,
    /\[([^\]\n]+)\]\((https?:\/\/[^)\s]+)\)/.source,
    /(https?:\/\/[^\s<>()]*[^\s<>().,!?:;'"])/.source,
    /\*([^*\s](?:[^*\n]*[^*\s])?)\*/.source,
    /(?<!\w)_([^_\n]+)_(?!\w)/.source
].join("|"), "g");

export function parseInline(text: string): Inline[] {
    const out: Inline[] = [];
    let last = 0;

    for (const m of text.matchAll(INLINE)) {
        const start = m.index ?? 0;
        if (start > last) out.push({ type: "text", text: text.slice(last, start) });
        last = start + m[0].length;

        const [, code, bold, cite, linkText, linkUrl, bareUrl, starItalic, underItalic] = m;
        if (code !== undefined) out.push({ type: "code", text: code });
        else if (bold !== undefined) out.push({ type: "bold", children: parseInline(bold) });
        else if (cite !== undefined) out.push({ type: "cite", numbers: cite.split(",").map(n => Number(n.replace(/[^\d]/g, ""))) });
        else if (linkText !== undefined) out.push({ type: "link", text: linkText, url: linkUrl });
        else if (bareUrl !== undefined) out.push({ type: "link", text: bareUrl, url: bareUrl });
        else if (starItalic !== undefined) out.push({ type: "italic", children: parseInline(starItalic) });
        else out.push({ type: "italic", children: parseInline(underItalic) });
    }

    if (last < text.length) out.push({ type: "text", text: text.slice(last) });
    return out;
}
