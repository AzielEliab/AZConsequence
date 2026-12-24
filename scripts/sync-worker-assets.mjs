#!/usr/bin/env node
// Copy the standalone UI, portable engine modules and fixtures into worker/public (Worker static assets).
import { cpSync, mkdirSync, rmSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const PUB = join(ROOT, "worker", "public");
rmSync(PUB, { recursive: true, force: true });
mkdirSync(PUB, { recursive: true });
for (const f of readdirSync(join(ROOT, "ui"))) cpSync(join(ROOT, "ui", f), join(PUB, f));
cpSync(join(ROOT, "src"), join(PUB, "src"), { recursive: true, filter: (s) => !/(cli|server)\.mjs$/.test(s) });
cpSync(join(ROOT, "fixtures"), join(PUB, "fixtures"), { recursive: true });
console.log("worker/public synced");
