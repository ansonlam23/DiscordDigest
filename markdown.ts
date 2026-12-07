/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 ansonlam23
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

// Just enough markdown for what the models send back: bullets, bold, headings, links, tables, and [#4] citations.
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
    | { type: "list"; items: ListItem[]; }
    | TableBlock;

export interface TableBlock {
    type: "table";
    header: Inline[][];
    // Each row has exactly as many cells as the header
    rows: Inline[][][];
}

const LIST_ITEM = /^(\s*)([-*•]|\d+[.)])\s+(.*)$/;
const MAX_DEPTH = 3;
// The |---|:---:| line under a table's header
const TABLE_DIVIDER = /^\|?[\s:|-]*-[\s:|-]*$/;

function isTableRow(line: string) {
    return line.trim().startsWith("|");
}

// Splits "| a | b \| c |" into cells, leaving escaped pipes alone, and pads or cuts it to the header's width
function tableCells(line: string, width?: number): Inline[][] {
    const inner = line.trim().replace(/^\|/, "").replace(/(?<!\\)\|$/, "");
    const cells = inner.split(/(?<!\\)\|/).map(cell => cell.trim().replace(/\\\|/g, "|"));
    if (width !== undefined) {
        while (cells.length < width) cells.push("");
        cells.length = width;
    }
    return cells.map(cell => parseInline(cell));
}

export function parseMarkdown(text: string): Block[] {
    const blocks: Block[] = [];
    const lines = text.split("\n");
    let list: ListItem[] | null = null;
    let table: TableBlock | null = null;

    for (let i = 0; i < lines.length; i++) {
        const line = lines[i].trimEnd();

        if (table && isTableRow(line)) {
            table.rows.push(tableCells(line, table.header.length));
            continue;
        }
        table = null;

        // A table needs its divider line, otherwise a stray "|" is just text
        const next = lines[i + 1] ?? "";
        if (isTableRow(line) && next.includes("|") && TABLE_DIVIDER.test(next.trim())) {
            list = null;
            table = { type: "table", header: tableCells(line), rows: [] };
            blocks.push(table);
            i++;
            continue;
        }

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
