/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 ansonlam23
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import "./setup";

import assert from "node:assert/strict";

import { fetchRecent } from "../history";
import { FoundMessage, readableContent } from "../messages";
import { FetchError, searchGuild } from "../search";
import { digestTask, linkCitations, splitMessage, summarize, SummaryError } from "../summarize";
import { sleeps } from "./stubs/misc";

const g = globalThis as any;
let passed = 0;
async function test(name: string, fn: () => Promise<void> | void) {
    try { await fn(); passed++; console.log("ok   " + name); }
    catch (e) { console.log("FAIL " + name); console.log(e); process.exitCode = 1; }
}

function msg(i: number, extra: any = {}) {
    const ts = new Date(Date.UTC(2026, 0, 1) + i * 3600_000).toISOString();
    return { id: String(1000 + i), channel_id: "555", timestamp: ts, content: `message ${i}`, author: { username: "u" + i }, ...extra };
}

await test("search pages by total_results, dedups, sorts oldest first", async () => {
    const calls: any[] = [];
    g.__restGet = async (req: any) => {
        calls.push(req);
        const off = req.query.offset;
        // 60 total; page 2 deliberately short (docs say pages can be short), page 3 has a dup of page 1
        let items: any[] = [];
        if (off === 0) items = Array.from({ length: 25 }, (_, k) => msg(60 - k));
        if (off === 25) items = Array.from({ length: 20 }, (_, k) => msg(35 - k));
        if (off === 50) items = [msg(60), msg(10), msg(9, { content: "   " })];
        return { status: 200, body: { total_results: 60, messages: items.map(m => [m]) } };
    };
    const res = await searchGuild("1", { content: "sig", channel_id: "", author_id: "42" }, 8);
    assert.equal(calls.length, 3, "should fetch 3 pages (stop at total_results, not on short page)");
    assert.deepEqual(calls[0].query, { content: "sig", author_id: "42", sort_by: "timestamp", sort_order: "desc", offset: 0 });
    assert.equal(calls[0].url, "/guilds/1/messages/search");
    assert.equal(res.totalResults, 60);
    assert.equal(res.messages.length, 25 + 20 + 1, "dup and blank removed");
    const times = res.messages.map(m => Date.parse(m.timestamp));
    assert.deepEqual(times, [...times].sort((a, b) => a - b), "oldest first");
});

await test("search respects maxPages", async () => {
    let n = 0;
    g.__restGet = async () => { n++; return { status: 200, body: { total_results: 1000, messages: Array.from({ length: 25 }, (_, k) => [msg(n * 100 + k)]) } }; };
    const res = await searchGuild("1", { content: "x" }, 2);
    assert.equal(n, 2);
    assert.equal(res.messages.length, 50);
});

await test("search stops on empty page", async () => {
    let n = 0;
    g.__restGet = async () => { n++; return { status: 200, body: { total_results: 500, messages: [] } }; };
    await searchGuild("1", { content: "x" }, 8);
    assert.equal(n, 1);
});

await test("search retries once on 202 then succeeds, using retry_after", async () => {
    sleeps.length = 0;
    let n = 0;
    g.__restGet = async () => {
        n++;
        if (n === 1) return { status: 202, body: { message: "Index not yet available", code: 110000, retry_after: 3 } };
        return { status: 200, body: { total_results: 1, messages: [[msg(1)]] } };
    };
    const res = await searchGuild("1", { content: "x" }, 8);
    assert.equal(n, 2);
    assert.equal(res.messages.length, 1);
    assert.equal(sleeps[0], 3250);
});

await test("search gives readable error on repeated 202", async () => {
    g.__restGet = async () => ({ status: 202, body: { retry_after: 0 } });
    await assert.rejects(searchGuild("1", { content: "x" }, 8), (e: any) => e instanceof FetchError && /still indexing/.test(e.message));
});

await test("search handles 429 rejection then success", async () => {
    let n = 0;
    g.__restGet = async () => {
        n++;
        if (n === 1) throw { status: 429, ok: false, body: { retry_after: 1.5 } };
        return { status: 200, body: { total_results: 1, messages: [[msg(1)]] } };
    };
    const res = await searchGuild("1", { content: "x" }, 8);
    assert.equal(res.messages.length, 1);
});

await test("search gives readable error on repeated 429 and on 403", async () => {
    g.__restGet = async () => { throw { status: 429, body: { retry_after: 1 } }; };
    await assert.rejects(searchGuild("1", { content: "x" }, 8), /rate limiting/);
    g.__restGet = async () => { throw { status: 403, body: {} }; };
    await assert.rejects(searchGuild("1", { content: "x" }, 8), /403/);
    g.__restGet = async () => { throw new TypeError("network down"); };
    await assert.rejects(searchGuild("1", { content: "x" }, 8), (e: any) => e instanceof FetchError && /network down/.test(e.message));
});

await test("readableContent swaps mentions, channels, emoji", () => {
    const out = readableContent({ ...msg(1), content: "hey <@123456789012345678> and <@!123456789012345678> see <#222222222222222222> <#333333333333333333> <:pog:999> <a:dance:888>", mentions: [{ id: "123456789012345678", username: "alice" }] });
    assert.equal(out, "hey @alice and @alice see #recruiting <#333333333333333333> :pog: :dance:");
});

await test("fetchRecent pages with before, filters blanks, returns oldest first", async () => {
    const calls: any[] = [];
    g.__restGet = async (req: any) => {
        calls.push(req);
        // newest first, like the real endpoint
        if (!req.query.before) return { status: 200, body: Array.from({ length: 100 }, (_, k) => msg(250 - k)) };
        if (req.query.before === String(1000 + 151)) return { status: 200, body: Array.from({ length: 30 }, (_, k) => msg(150 - k, k === 0 ? { content: "" } : {})) };
        throw new Error("unexpected " + JSON.stringify(req.query));
    };
    const res = await fetchRecent("555", 250);
    assert.equal(calls.length, 2);
    assert.equal(calls[0].url, "/channels/555/messages");
    assert.deepEqual(calls[0].query, { limit: 100 });
    assert.deepEqual(calls[1].query, { limit: 100, before: "1151" });
    assert.equal(res.length, 129);
    assert.equal(res[0].content, "message 121");
    assert.equal(res[res.length - 1].content, "message 250");
});

await test("fetchRecent asks only for what it needs", async () => {
    const calls: any[] = [];
    g.__restGet = async (req: any) => { calls.push(req.query); return { status: 200, body: Array.from({ length: req.query.limit }, (_, k) => msg(500 - k - calls.length * 100)) }; };
    const res = await fetchRecent("555", 150);
    assert.deepEqual(calls.map(c => c.limit), [100, 50]);
    assert.equal(res.length, 150);
});

function found(n: number): FoundMessage[] {
    return Array.from({ length: n }, (_, i) => ({ id: String(9000 + i), channelId: "777", timestamp: new Date(Date.UTC(2026, 5, 1, 12) + i * 60000).toISOString(), author: "user" + i, content: "line one\nline two " + i }));
}

await test("summarize small set: one call, numbered lines, cite instructions", async () => {
    const calls: any[] = [];
    g.__complete = async (...args: any[]) => { calls.push(args); return { ok: true, text: "- thing [#1]", model: "m:free" }; };
    const res = await summarize(found(3), { source: 'Discord messages matching the search "sig"', task: digestTask(""), apiKey: "k", models: ["a:free", "b:free"], cite: true, onProgress: () => { } });
    assert.equal(calls.length, 1);
    const [key, models, , prompt] = calls[0];
    assert.equal(key, "k");
    assert.deepEqual(models, ["a:free", "b:free"]);
    assert.match(prompt, /\[#1\] \[2026-06-01\] user0: line one \/ line two 0/);
    assert.match(prompt, /\[#3\]/);
    assert.match(prompt, /cite the messages/);
    assert.equal(res.model, "m:free");
});

await test("summarize without cite has no numbers", async () => {
    let prompt = "";
    g.__complete = async (...args: any[]) => { prompt = args[3]; return { ok: true, text: "x" }; };
    await summarize(found(2), { source: "s", task: digestTask("when are invites?"), apiKey: "k", models: ["a"], cite: false, onProgress: () => { } });
    assert.doesNotMatch(prompt, /\[#1\]/);
    assert.match(prompt, /Answer this question: "when are invites\?"/);
});

await test("summarize chunks >200 into 150s with global numbering, then merges", async () => {
    const prompts: string[] = [];
    const progress: string[] = [];
    g.__complete = async (...args: any[]) => { prompts.push(args[3]); return { ok: true, text: "note " + prompts.length, model: "final" }; };
    const res = await summarize(found(320), { source: "src", task: "TASK", apiKey: "k", models: ["a"], cite: true, onProgress: t => progress.push(t) });
    assert.equal(prompts.length, 4, "3 batches + merge");
    assert.match(prompts[0], /batch 1 of 3/);
    assert.match(prompts[1], /\[#151\]/);
    assert.doesNotMatch(prompts[1], /\[#150\] /);
    assert.match(prompts[2], /\[#320\]/);
    assert.match(prompts[3], /### Batch 3\nnote 3/);
    assert.equal(progress.length, 1);
    assert.match(progress[0], /3 batches/);
    assert.equal(res.text, "note 4");
});

await test("summarize at exactly 200 does not chunk", async () => {
    let n = 0;
    g.__complete = async () => { n++; return { ok: true, text: "x" }; };
    await summarize(found(200), { source: "s", task: "t", apiKey: "k", models: ["a"], cite: false, onProgress: () => { } });
    assert.equal(n, 1);
});

await test("summarize surfaces native errors as SummaryError", async () => {
    g.__complete = async () => ({ ok: false, text: "OpenRouter rejected the API key." });
    await assert.rejects(summarize(found(2), { source: "s", task: "t", apiKey: "k", models: ["a"], cite: false, onProgress: () => { } }), (e: any) => e instanceof SummaryError && e.message === "OpenRouter rejected the API key.");
});

await test("long messages get truncated in prompt", async () => {
    let prompt = "";
    g.__complete = async (...args: any[]) => { prompt = args[3]; return { ok: true, text: "x" }; };
    const m = found(1); m[0].content = "a".repeat(5000);
    await summarize(m, { source: "s", task: "t", apiKey: "k", models: ["a"], cite: false, onProgress: () => { } });
    assert.ok(prompt.includes("a".repeat(1500) + "…"));
    assert.ok(!prompt.includes("a".repeat(1501)));
});

await test("linkCitations", () => {
    const ms = found(5);
    const out = linkCitations("- a [#1]\n- b [#2][#5]\n- c [#3, #4]\n- d [#9]\n- e [#2](already)", ms, "G");
    assert.equal(out,
        "- a [#1](https://discord.com/channels/G/777/9000)\n" +
        "- b [#2](https://discord.com/channels/G/777/9001)[#5](https://discord.com/channels/G/777/9004)\n" +
        "- c [#3](https://discord.com/channels/G/777/9002) [#4](https://discord.com/channels/G/777/9003)\n" +
        "- d \n" +
        "- e [#2](already)");
});

await test("splitMessage", () => {
    assert.deepEqual(splitMessage("short"), ["short"]);
    const lines = Array.from({ length: 100 }, (_, i) => `- bullet number ${i} ` + "x".repeat(40));
    const parts = splitMessage(lines.join("\n"));
    assert.ok(parts.length > 1);
    for (const p of parts) assert.ok(p.length <= 1900, "part too long " + p.length);
    assert.equal(parts.join("\n"), lines.join("\n"), "nothing lost, split on newlines");
    const huge = splitMessage("intro\n" + "y".repeat(4000) + "\noutro");
    for (const p of huge) assert.ok(p.length <= 1900);
    assert.ok(huge.join("").replace(/\n/g, "") === "intro" + "y".repeat(4000) + "outro", "huge line content preserved");
});

console.log(`\n${passed} passed`);
