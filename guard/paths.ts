/**
 * Paths as π's tools resolve them, and the key that identifies a file.
 *
 * π does not export its resolver, so `toolPath` mirrors `resolveToCwd` and
 * `readPath` mirrors `resolveReadPath` (π's `core/tools/path-utils.js` and
 * `utils/paths.js`). π 1.11 changed both, and which of them `edit` uses: the
 * guard supports π from before and after, so both sets of rules are here and
 * `pathRules` picks the running π's. test/paths.test.ts runs them against π's
 * own functions and tools, so a change in π fails the test instead of opening
 * a gap between the file the guard checks and the file the tool writes.
 */
import { existsSync, lstatSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const UNICODE_SPACES = /[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g;
const NARROW_NO_BREAK_SPACE = "\u202F";

/**
 * How π reads a path argument. "written" (π 1.11 and later): as given, and `edit` looks its file up like `read`.
 * "cleaned" (before): a leading "@" is dropped and Unicode spaces become plain ones, and only `read` looks further.
 */
export type PathRules = "written" | "cleaned";

export function pathRules(piVersion: string): PathRules {
  const [major, minor = 0] = piVersion.split(".").map(Number);
  return major === 1 && minor < 11 ? "cleaned" : "written";
}

/** Git Bash, MSYS, Cygwin and WSL drive paths in a form native Windows APIs accept (π's normalizeWindowsShellPath). */
function windowsShellPath(p: string): string {
  if (!p.startsWith("/") || p.startsWith("//") || p.includes("\\")) return p;
  const m = p.match(/^\/(?:mnt\/|cygdrive\/)?([a-z])(?:\/(.*))?$/i);
  if (!m) return p;
  return `${m[1]!.toUpperCase()}:\\${m[2]?.replaceAll("/", "\\") ?? ""}`;
}

function normalize(input: string, clean: boolean): string {
  let p = input;
  if (clean) {
    p = p.replace(UNICODE_SPACES, " ");
    if (p.startsWith("@")) p = p.slice(1);
  }
  if (process.platform === "win32") p = windowsShellPath(p);
  const home = homedir();
  if (p === "~") return home;
  if (p.startsWith("~/") || (process.platform === "win32" && p.startsWith("~\\"))) return join(home, p.slice(2));
  if (/^file:\/\//.test(p)) return fileURLToPath(p);
  return p;
}

/** The absolute path `write` operates on for `input` (π's resolveToCwd). */
export function toolPath(input: string, cwd: string, rules: PathRules): string {
  const p = normalize(input, rules === "cleaned");
  return isAbsolute(p) ? resolve(p) : resolve(normalize(cwd, false), p);
}

/** `p`, then the spellings macOS gives names a model types otherwise: a narrow no-break space before AM/PM, NFD accents, a curly apostrophe. */
function variants(p: string): string[] {
  const nfd = p.normalize("NFD");
  return [p, p.replace(/ (AM|PM)\./gi, `${NARROW_NO_BREAK_SPACE}$1.`), nfd, p.replace(/'/g, "\u2019"), nfd.replace(/'/g, "\u2019")];
}

/** The variants of `p`, then those of `p` with plain spaces: the same number for every input, so a URL's names can be varied together. */
function forms(p: string): string[] {
  return [...variants(p), ...variants(p.replace(UNICODE_SPACES, " "))];
}

/** The other spellings of a file URL: its decoded path in each form, name by name, encoded again (π's urlForms). None for an invalid URL. */
function urlForms(href: string): string[] {
  let url: URL;
  let names: string[][];
  try {
    url = new URL(href);
    names = url.pathname.split("/").map((name) => forms(decodeURIComponent(name)));
  } catch {
    return [];
  }
  const out: string[] = [];
  for (let form = 1; form < names[0]!.length; form++) {
    if (names.every((name) => name[form] === name[0])) continue;
    const varied = new URL(url);
    varied.pathname = names.map((name) => encodeURIComponent(name[form]!).replace(/%3A/gi, ":")).join("/");
    out.push(varied.href);
  }
  return out;
}

/** Whether π's lookup stops at `p`: something is there (a dangling link too), or asking failed for another reason than its absence. */
function stopsLookup(p: string): boolean {
  try {
    lstatSync(p);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code !== "ENOENT";
  }
}

/** The absolute path `read` reads for `input`: the first spelling of it that names a file, or the path as toolPath gives it (π's resolveReadPath). */
export function readPath(input: string, cwd: string, rules: PathRules): string {
  const resolved = toolPath(input, cwd, rules);
  if (rules === "cleaned") return variants(resolved).find((p) => existsSync(p)) ?? resolved;
  const spellings = input.startsWith("file://") ? [input, ...urlForms(input)] : forms(input);
  return spellings.map((s) => toolPath(s, cwd, rules)).find(stopsLookup) ?? resolved;
}

/** The absolute path `edit` changes for `input`. */
export function editPath(input: string, cwd: string, rules: PathRules): string {
  return rules === "written" ? readPath(input, cwd, rules) : toolPath(input, cwd, rules);
}

/** One key per file: symlinks resolved, and on case-insensitive file systems the stored case. Throws when the file does not exist. */
export function fileKey(abs: string): string {
  return realpathSync.native(abs);
}

/** Like fileKey for a path that may not exist yet: the nearest existing ancestor is resolved, the rest is kept. */
export function pathKey(abs: string): string {
  try {
    return realpathSync.native(abs);
  } catch {
    const parent = dirname(abs);
    if (parent === abs) return abs;
    return join(pathKey(parent), basename(abs));
  }
}

/** `abs` relative to `root` with forward slashes, or undefined when it is not inside root. */
export function insideRoot(root: string, abs: string): string | undefined {
  const rel = relative(root, abs);
  if (rel === "" || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return undefined;
  return sep === "/" ? rel : rel.split(sep).join("/");
}
