/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 ansonlam23
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

// Bundles each test with the Discord bits stubbed out and runs it in plain Node.
// Run from anywhere once the plugin sits in Vencord/src/userplugins: node tests/run.mjs

import { execFileSync } from "child_process";
import { build } from "esbuild";
import { mkdtempSync } from "fs";
import { tmpdir } from "os";
import { dirname, join } from "path";
import { fileURLToPath } from "url";

const here = dirname(fileURLToPath(import.meta.url));
const outDir = mkdtempSync(join(tmpdir(), "discord-digest-tests-"));

const stubs = {
    name: "stubs",
    setup(b) {
        b.onResolve({ filter: /^@utils\/misc$/ }, () => ({ path: join(here, "stubs/misc.ts") }));
        b.onResolve({ filter: /^@webpack\/common$/ }, () => ({ path: join(here, "stubs/common.ts") }));
        b.onResolve({ filter: /^@api\/DataStore$/ }, () => ({ path: join(here, "stubs/datastore.ts") }));
        b.onResolve({ filter: /^@api\/Settings$/ }, () => ({ path: join(here, "stubs/settings.ts") }));
    }
};

let failed = false;
for (const name of ["plugin.test.ts", "native.test.ts"]) {
    const outfile = join(outDir, name.replace(/\.ts$/, ".mjs"));
    await build({
        entryPoints: [join(here, name)],
        bundle: true,
        platform: "node",
        format: "esm",
        outfile,
        logLevel: "warning",
        external: ["electron"],
        plugins: [stubs]
    });

    console.log(`\n# ${name}`);
    try {
        execFileSync(process.execPath, [outfile], { stdio: "inherit" });
    } catch {
        failed = true;
    }
}

if (failed) process.exit(1);
