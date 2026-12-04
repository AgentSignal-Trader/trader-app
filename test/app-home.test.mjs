import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, readFileSync, existsSync } from "fs";
import { tmpdir } from "os";
import { resolve } from "path";
import { findHome } from "../electron/home.mjs";

const temp = () => mkdtempSync(resolve(tmpdir(), "app-home-"));
const folderWithEnv = () => { const d = temp(); writeFileSync(resolve(d, ".env"), "A=1\n"); return d; };

test("a new install gets its own folder with an empty .env", () => {
  const userData = temp();
  const { home } = findHome({ userData });
  assert.equal(home, resolve(userData, "trader"));
  assert.equal(readFileSync(resolve(home, ".env"), "utf8"), "");
});

test("a later start does not overwrite the .env", () => {
  const userData = temp();
  const { home } = findHome({ userData });
  writeFileSync(resolve(home, ".env"), "A=1\n");
  findHome({ userData });
  assert.equal(readFileSync(resolve(home, ".env"), "utf8"), "A=1\n");
});

test("the build's folder is used when it holds a .env", () => {
  const buildHome = folderWithEnv();
  assert.deepEqual(findHome({ buildHome, userData: temp() }), { home: buildHome });
});

test("a saved folder wins over the build's folder", () => {
  const savedHome = folderWithEnv();
  assert.deepEqual(findHome({ savedHome, buildHome: folderWithEnv(), userData: temp() }), { home: savedHome });
});

test("a saved folder that lost its .env is reported, not replaced", () => {
  const savedHome = temp(), userData = temp();
  assert.deepEqual(findHome({ savedHome, userData }), { missing: savedHome });
  assert.equal(existsSync(resolve(userData, "trader")), false);
});
