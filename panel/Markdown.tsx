/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 ansonlam23
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { useMemo } from "@webpack/common";

import { Block, Inline, parseMarkdown } from "../markdown";

interface Citations {
    // Text for the hover tooltip, or "" when the model made the number up
    describe(n: number): string;
    jump(n: number): void;
}

function renderInline(nodes: Inline[], cites: Citations): React.ReactNode[] {
    return nodes.map((node, i) => {
        switch (node.type) {
            case "text":
                return node.text;
            case "bold":
                return <strong key={i}>{renderInline(node.children, cites)}</strong>;
            case "italic":
                return <em key={i}>{renderInline(node.children, cites)}</em>;
            case "code":
                return <code key={i} className="vc-digest-code">{node.text}</code>;
            case "link":
                return <a key={i} href={node.url} target="_blank" rel="noreferrer noopener">{node.text}</a>;
            case "cite":
                return (
                    <span key={i} className="vc-digest-cites">
                        {node.numbers.filter(n => cites.describe(n)).map(n => (
                            // The hidden brackets make selected text copy as "[#4][#9]" instead of "49"
                            <button key={n} type="button" className="vc-digest-cite" title={cites.describe(n)} onClick={() => cites.jump(n)}>
                                <span className="vc-digest-copy-only">[#</span>{n}<span className="vc-digest-copy-only">]</span>
                            </button>
                        ))}
                    </span>
                );
        }
    });
}

function renderBlock(block: Block, i: number, cites: Citations) {
    switch (block.type) {
        case "heading":
            return <div key={i} className="vc-digest-md-heading">{renderInline(block.children, cites)}</div>;
        case "subtext":
            return <div key={i} className="vc-digest-md-subtext">{renderInline(block.children, cites)}</div>;
        case "quote":
            return <blockquote key={i} className="vc-digest-md-quote">{renderInline(block.children, cites)}</blockquote>;
        case "paragraph":
            return <p key={i} className="vc-digest-md-p">{renderInline(block.children, cites)}</p>;
        case "table":
            // Wrapped so a wide table scrolls sideways instead of stretching the panel
            return (
                <div key={i} className="vc-digest-md-table-wrap">
                    <table className="vc-digest-md-table">
                        <thead>
                            <tr>{block.header.map((cell, j) => <th key={j}>{renderInline(cell, cites)}</th>)}</tr>
                        </thead>
                        <tbody>
                            {block.rows.map((row, j) => (
                                <tr key={j}>{row.map((cell, k) => <td key={k}>{renderInline(cell, cites)}</td>)}</tr>
                            ))}
                        </tbody>
                    </table>
                </div>
            );
        case "list":
            return (
                <ul key={i} className="vc-digest-md-list">
                    {block.items.map((item, j) => {
                        let marker = "•";
                        if (item.marker) marker = item.marker;
                        return (
                            <li key={j} style={{ marginLeft: item.depth * 16 }}>
                                <span className="vc-digest-md-marker">{marker}</span>
                                <span>{renderInline(item.children, cites)}</span>
                            </li>
                        );
                    })}
                </ul>
            );
    }
}

export function Markdown({ text, cites }: { text: string; cites: Citations; }) {
    const blocks = useMemo(() => parseMarkdown(text), [text]);
    return <div className="vc-digest-md">{blocks.map((block, i) => renderBlock(block, i, cites))}</div>;
}
