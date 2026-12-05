/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 ansonlam23
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import assert from "node:assert/strict";

import { complete, freeRequestsLeft } from "../native";

const ev: any = null;
let passed = 0;
async function test(name: string, fn: () => Promise<void>) {
    try { await fn(); passed++; console.log("ok   " + name); }
    catch (e) { console.log("FAIL " + name); console.log(e); process.exitCode = 1; }
}
function fake(responses: Array<() => Response>) {
    const bodies: any[] = [];
    let i = 0;
    globalThis.fetch = (async (_url: any, init: any) => { bodies.push({ url: _url, init, body: init.body && JSON.parse(init.body) }); return responses[Math.min(i++, responses.length - 1)](); }) as any;
    return bodies;
}
const json = (status: number, body: any, headers: Record<string, string> = {}) => () => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });

await test("first model answers: one request with model field", async () => {
    const calls = fake([json(200, { model: "x:free", choices: [{ message: { content: " hi " } }] })]);
    const r = await complete(ev, "k", ["a:free", "b:free"], "sys", "prompt");
    assert.deepEqual(r, { ok: true, text: "hi", model: "x:free" });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].body.model, "a:free");
    assert.equal(calls[0].body.models, undefined);
    assert.equal(calls[0].init.headers.Authorization, "Bearer k");
    assert.equal(calls[0].url, "https://openrouter.ai/api/v1/chat/completions");
    assert.deepEqual(calls[0].body.messages, [{ role: "system", content: "sys" }, { role: "user", content: "prompt" }]);
});

await test("falls back on 429 / 404 / 503 / empty, in order, no waiting except last", async () => {
    const calls = fake([
        json(429, { error: { code: 429, message: "Provider rate limited" } }, { "retry-after": "5" }),
        json(404, { error: { code: 404, message: "No endpoints found for b:free" } }),
        json(200, { error: { code: 503, message: "Provider returned error" } }),
        json(200, { choices: [{ message: { content: "" } }] }),
        json(200, { choices: [{ message: { content: "finally" } }] })
    ]);
    const t = Date.now();
    const r = await complete(ev, "k", ["a", "b", "c", "d", "e"], "s", "p");
    assert.deepEqual(r, { ok: true, text: "finally", model: "e" });
    assert.deepEqual(calls.map(c => c.body.model), ["a", "b", "c", "d", "e"]);
    assert.ok(Date.now() - t < 1000, "no retry wait when there is a next model");
});

await test("all fail: last error plus list of tried models", async () => {
    fake([json(503, { error: { code: 503, message: "down" } })]);
    const r = await complete(ev, "k", ["a", "b"], "s", "p");
    assert.equal(r.ok, false);
    assert.equal(r.text, "OpenRouter error 503 from b: down\n-# Tried a, b");
});

await test("429 on the last model waits retry-after and retries once", async () => {
    const calls = fake([json(429, { error: { code: 429, message: "Rate limit exceeded: free-models-per-min" } }, { "retry-after": "1" }), json(200, { choices: [{ message: { content: "ok" } }] })]);
    const t = Date.now();
    const r = await complete(ev, "k", ["only"], "s", "p");
    assert.equal(r.ok, true);
    assert.equal(calls.length, 2);
    assert.ok(Date.now() - t >= 900);
});

await test("daily cap is fatal: no fallback attempts", async () => {
    const calls = fake([json(429, { error: { code: 429, message: "Rate limit exceeded: free-models-per-day" } })]);
    const r = await complete(ev, "k", ["a", "b", "c"], "s", "p");
    assert.equal(calls.length, 1);
    assert.match(r.text, /50 a day/);
    assert.match(r.text, /free-models-per-day/);
    assert.doesNotMatch(r.text, /Tried/);
});

await test("401 is fatal, 402 and data policy fall through", async () => {
    let calls = fake([json(401, { error: { code: 401, message: "No auth credentials found" } })]);
    assert.match((await complete(ev, "k", ["a", "b"], "s", "p")).text, /rejected the API key/);
    assert.equal(calls.length, 1);
    calls = fake([json(402, { error: { code: 402, message: "Insufficient credits" } }), json(200, { choices: [{ message: { content: "free one" } }] })]);
    assert.equal((await complete(ev, "k", ["paid", "x:free"], "s", "p")).text, "free one");
    fake([json(404, { error: { code: 404, message: "No endpoints found matching your data policy (Free model publication)" } })]);
    assert.match((await complete(ev, "k", ["a"], "s", "p")).text, /settings\/privacy/);
    fake([() => new Response("<html>oops</html>", { status: 502 })]);
    assert.equal((await complete(ev, "k", ["a"], "s", "p")).text, "OpenRouter error 502 from a");
    fake([json(200, {})]);
    assert.equal((await complete(ev, "k", [], "s", "p")).text, "There are no models set in the plugin settings.");
});

await test("network failure", async () => {
    globalThis.fetch = (async () => { throw new TypeError("fetch failed"); }) as any;
    const r = await complete(ev, "k", ["a", "b"], "s", "p");
    assert.equal(r.ok, false);
    assert.match(r.text, /Couldn't reach OpenRouter: TypeError: fetch failed/);
});

await test("freeRequestsLeft reads the daily counter, null otherwise", async () => {
    const calls = fake([json(200, { data: { label: "x", free_model_daily_requests: { used: 13, limit: 50, remaining: 37 } } })]);
    assert.equal(await freeRequestsLeft(ev, "k"), 37);
    assert.equal(calls[0].url, "https://openrouter.ai/api/v1/key");
    assert.equal(calls[0].init.headers.Authorization, "Bearer k");
    fake([json(200, { data: { label: "x" } })]);
    assert.equal(await freeRequestsLeft(ev, "k"), null);
    fake([json(401, { error: { code: 401 } })]);
    assert.equal(await freeRequestsLeft(ev, "k"), null);
    globalThis.fetch = (async () => { throw new TypeError("offline"); }) as any;
    assert.equal(await freeRequestsLeft(ev, "k"), null);
});

console.log(`\n${passed} passed`);
