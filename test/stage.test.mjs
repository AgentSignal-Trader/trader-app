import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, existsSync } from "fs";
import { resolve, dirname } from "path";
import { fileURLToPath } from "url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

// The desktop app only contains the files scripts/stage-app.mjs lists. A new
// module that is imported but not listed works from source and fails in the
// built app (the Review page did exactly that: "Cannot find module review-page.mjs").
test("every module the desktop app imports is staged into it", () => {
  const stage = readFileSync(resolve(ROOT, "scripts/stage-app.mjs"), "utf8");
  const list = body => [...body.matchAll(/"([^"]+)"/g)].map(m => m[1]);
  const files = list(stage.match(/const SOURCE_FILES = \[([\s\S]*?)\];/)[1]);
  const dirs = list(stage.match(/const SOURCE_DIRS = \[([\s\S]*?)\];/)[1]);
  assert.ok(files.includes("dashboard.mjs") && dirs.includes("electron"));

  const staged = new Set(files.map(f => resolve(ROOT, f)));
  const inStagedDir = p => dirs.some(d => p.startsWith(resolve(ROOT, d) + "/"));
  const sources = [
    ...files.filter(f => f.endsWith(".mjs")).map(f => resolve(ROOT, f)),
    ...dirs.flatMap(d => readdirSync(resolve(ROOT, d)).filter(f => f.endsWith(".mjs")).map(f => resolve(ROOT, d, f))),
  ];

  const missing = [];
  for (const file of sources) {
    const src = readFileSync(file, "utf8");
    // static `from "./x.mjs"` and dynamic `import("./x.mjs")`, relative paths only
    for (const m of src.matchAll(/(?:from\s+|import\s*\(\s*)["'](\.{1,2}\/[^"']+\.mjs)["']/g)) {
      const target = resolve(dirname(file), m[1]);
      if (!existsSync(target)) continue;                 // optional module not in this repo
      if (!staged.has(target) && !inStagedDir(target)) missing.push(`${file.replace(ROOT + "/", "")} imports ${target.replace(ROOT + "/", "")}`);
    }
  }
  assert.deepEqual(missing, []);
});
