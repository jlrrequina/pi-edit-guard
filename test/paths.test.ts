/**
 * The guard must check the file the tool will touch. π does not export its
 * resolver, so guard/paths.ts mirrors it; these tests run both on the same
 * inputs, against the installed π: the development version, and in CI also the
 * oldest supported one, which has the other set of rules.
 */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { createEditToolDefinition, createReadToolDefinition, createWriteToolDefinition, VERSION } from "@earendil-works/pi-coding-agent";
import * as fc from "fast-check";
import { editPath, fileKey, insideRoot, pathKey, pathRules, readPath, toolPath } from "../guard/paths.ts";
import { cleanup, readTree, tempDir, writeFile } from "./helpers.ts";

const piTools = await import(pathToFileURL(resolve(import.meta.dirname, "../node_modules/@earendil-works/pi-coding-agent/dist/core/tools/path-utils.js")).href);
const rules = pathRules(VERSION);

test("pathRules: π takes paths as written from 1.11 on", () => {
  for (const v of ["1.2.0", "1.10.0"]) assert.equal(pathRules(v), "cleaned", v);
  for (const v of ["1.11.0", "1.12.0", "2.0.0"]) assert.equal(pathRules(v), "written", v);
});

test("toolPath equals π's resolveToCwd (property)", async () => {
  const cwd = tempDir();
  try {
    const piece = fc.constantFrom("a", "b c", "..", ".", "~", "@x", "\u00A0", "\u202F", "\u3000", "file://", "/", "src", "é", "e\u0301", "'", "AM.", " PM.png");
    const input = fc.array(piece, { minLength: 1, maxLength: 6 }).map((parts) => parts.join(""));
    await fc.assert(
      fc.property(input, fc.constantFrom("", "@", "~/", "/tmp/", "./"), (s, prefix) => {
        const p = prefix + s;
        let expected: string;
        try {
          expected = piTools.resolveToCwd(p, cwd);
        } catch {
          return true; // π throws (an invalid file:// URL): the tool fails too
        }
        assert.equal(toolPath(p, cwd, rules), expected, JSON.stringify(p));
        return true;
      }),
      { numRuns: 1000 },
    );
    assert.equal(toolPath("~", cwd, rules), homedir());
    assert.equal(toolPath(`file://${cwd}/x`, "/elsewhere", rules), join(cwd, "x"));
  } finally {
    cleanup(cwd);
  }
});

/** File names that π's rules treat specially: some pairs differ only in what π drops, replaces or tries. */
const NAMES = [
  "plain.txt",
  "@types/g.d.ts",
  "types/g.d.ts",
  "both\u3000spaces.md",
  "both spaces.md",
  "only\u00A0nbsp.txt",
  "only plain.txt",
  "at 9.41.07\u202FAM.txt",
  "d\u2019accord.txt",
  "d\u2019\u00e9cran.txt".normalize("NFD"),
  "caf\u00e9.txt".normalize("NFD"),
  "100%25 #1.txt",
  // asked for "d'dir/in.txt", π stops at the file "d'dir" and does not go on to the folder
  "d'dir",
  "d\u2019dir/in.txt",
];

/** Ways a model may write the name of one of those files. */
const SPELLINGS: Record<string, (name: string) => string> = {
  "as stored": (n) => n,
  "plain spaces": (n) => n.replace(/[\u00A0\u202F\u3000]/g, " "),
  "a no-break space": (n) => n.replace(/ /g, "\u00A0"),
  "a straight apostrophe": (n) => n.replace(/\u2019/g, "'"),
  NFC: (n) => n.normalize("NFC"),
  "NFC, a straight apostrophe, plain spaces": (n) => n.normalize("NFC").replace(/\u2019/g, "'").replace(/[\u00A0\u202F\u3000]/g, " "),
};

const PLACES: Record<string, (path: string, cwd: string) => string> = {
  relative: (p) => p,
  "after @": (p) => `@${p}`,
  "after ./": (p) => `./${p}`,
  absolute: (p, cwd) => join(cwd, p),
  "file URL": (p, cwd) => pathToFileURL(join(cwd, p)).href,
  "file URL, not encoded": (p, cwd) => `file://${cwd.replaceAll("\\", "/")}/${p}`,
};

test("readPath equals π's resolveReadPath, including the spellings it tries (property)", async () => {
  const cwd = tempDir();
  try {
    for (const n of NAMES) writeFile(cwd, n, "x");
    symlinkSync("nowhere", join(cwd, "dangling link.txt"));
    const name = fc.constantFrom(...NAMES, "missing.txt", "plain.txt/below a file.txt", "dangling link.txt");
    await fc.assert(
      fc.property(name, fc.constantFrom(...Object.keys(SPELLINGS)), fc.constantFrom(...Object.keys(PLACES)), (n, spelling, place) => {
        const p = PLACES[place]!(SPELLINGS[spelling]!(n), cwd);
        let expected: string;
        try {
          expected = piTools.resolveReadPath(p, cwd);
        } catch {
          return; // π throws (an invalid file:// URL): the tool fails too
        }
        assert.equal(readPath(p, cwd, rules), expected, JSON.stringify(p));
      }),
      { numRuns: 1000 },
    );
  } finally {
    cleanup(cwd);
  }
});

test("π's read, edit and write tools touch the file that readPath, editPath and toolPath name", async () => {
  const base = tempDir();
  try {
    const content = (n: string) => `${n}\nold\n`;
    let dirs = 0;
    const project = () => {
      const cwd = join(base, String(++dirs));
      for (const n of NAMES) writeFile(cwd, n, content(n));
      return cwd;
    };
    const keyOf = (p: string) => (existsSync(p) ? [fileKey(p)] : []);
    /** The files a call changed or made. A tool that finds no file rejects, and changes none. */
    const changedBy = async (cwd: string, call: Promise<unknown>) => {
      await call.catch(() => {});
      return [...readTree(cwd)].flatMap(([n, node]) => (node.kind === "file" && Buffer.from(node.content, "base64").toString() !== content(n) ? [fileKey(join(cwd, n))] : []));
    };
    const spelled = [...NAMES, "missing.txt"].flatMap((n) => Object.values(SPELLINGS).map((spell) => spell(n)));
    for (const path of new Set([...spelled, ...NAMES.map((n) => `@${n}`)])) {
      const label = JSON.stringify(path);
      let cwd = project();
      const found = readPath(path, cwd, rules);
      const text = await createReadToolDefinition(cwd)
        .execute("r", { path }, undefined, undefined, undefined as never)
        .then(
          (r) => r.content.map((c) => (c.type === "text" ? c.text : "")).join(""),
          () => undefined,
        );
      assert.equal(text, existsSync(found) ? readFileSync(found, "utf8") : undefined, `read ${label}`);

      const editable = keyOf(editPath(path, cwd, rules));
      const edits = [{ oldText: "old", newText: "new" }];
      assert.deepEqual(await changedBy(cwd, createEditToolDefinition(cwd).execute("e", { path, edits }, undefined, undefined, undefined as never)), editable, `edit ${label}`);

      cwd = project();
      const written = await changedBy(cwd, createWriteToolDefinition(cwd).execute("w", { path, content: "new\n" }, undefined, undefined, undefined as never));
      assert.deepEqual(written, keyOf(toolPath(path, cwd, rules)), `write ${label}`);
    }
  } finally {
    cleanup(base);
  }
});

test("fileKey: a symlink and its target are one key; so are two spellings on a case-insensitive file system", () => {
  const dir = tempDir();
  try {
    mkdirSync(join(dir, "real"));
    writeFileSync(join(dir, "real", "File.ts"), "x");
    symlinkSync(join(dir, "real"), join(dir, "link"));
    assert.equal(fileKey(join(dir, "link", "File.ts")), fileKey(join(dir, "real", "File.ts")));
    let caseInsensitive = false;
    try {
      fileKey(join(dir, "real", "file.ts"));
      caseInsensitive = true;
    } catch {
      // case-sensitive file system: different spellings are different files
    }
    if (caseInsensitive) assert.equal(fileKey(join(dir, "real", "file.ts")), fileKey(join(dir, "real", "File.ts")));
    assert.equal(pathKey(join(dir, "link", "new", "x.ts")), join(dir, "real", "new", "x.ts"));
  } finally {
    cleanup(dir);
  }
});

test("insideRoot", () => {
  assert.equal(insideRoot("/r", "/r/a/b"), "a/b");
  assert.equal(insideRoot("/r", "/r"), undefined);
  assert.equal(insideRoot("/r", "/rx/a"), undefined);
  assert.equal(insideRoot("/r", "/a"), undefined);
});
