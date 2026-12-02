/**
 * INV2 Reversibility: a private git object store per project root, never the
 * project's own `.git`.
 *
 *   store   <base>/stores/<sha256(root)[0:16]>/   bare repository, ROOT, LAST_USED
 *           <base>/stores/.gitignore            "*": a project that contains the stores
 *                                                   (one that versions π's agent directory) never sees them
 *   index   <store>/index                           private, persistent (stat cache)
 *   refs    refs/runs/<session>/<n>                 state before run n
 *           refs/pre-undo/<session>/<k>             state before undo k
 *   journal <store>/journal/<session>/<checkpoint>/ files a write tool changed that
 *                                                   the checkpoint's tree does not hold
 *
 * The snapshot domain of a checkpoint is its tree: git's view of the root
 * (tracked + untracked, not ignored; at a git root also the files the project
 * tracks even though they match an ignore rule). Write-tool targets outside
 * that tree (ignored files such as .env, paths outside the root) are copied to
 * the journal before the first write of the checkpoint. Restoring a
 * checkpoint applies its tree and, for every journaled path not in that tree,
 * the earliest journal record at or after it.
 */
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import type { Stats } from "node:fs";
import { chmod, copyFile, lstat, mkdir, mkdtemp, readdir, readFile, readlink, rename, rm, rmdir, stat, symlink, unlink, utimes, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join, parse as parsePath, resolve, sep, win32 } from "node:path";
import { DEFAULT_EXCLUDES } from "../config.ts";
import type { Config } from "../config.ts";
import { insideRoot } from "./paths.ts";

// ---------------------------------------------------------------------------
// git

export type Store = { dir: string; root: string; git: boolean };

export type GitOutput = { code: number; stdout: Buffer; stderr: string };

class GitError extends Error {
  readonly code: number;
  readonly stderr: string;
  constructor(command: string, out: GitOutput) {
    const first = out.stderr.split("\n").find((l) => l.startsWith("fatal:") || l.startsWith("error:")) ?? out.stderr.split("\n")[0] ?? "";
    super(`git ${command} failed (exit ${out.code})${first ? `: ${first.trim()}` : ""}`);
    this.code = out.code;
    this.stderr = out.stderr;
  }
}

/** Content stays byte-exact in the store whatever the project's attributes and the user's config say. */
const STORE_CONFIG = [
  ["core.autocrlf", "false"],
  ["core.safecrlf", "false"],
  ["core.fsmonitor", "false"],
  ["core.untrackedCache", "true"],
  ["core.quotePath", "false"],
  ["core.symlinks", "true"],
  ["core.fileMode", "true"],
  ["core.longpaths", "true"],
  // On a case-insensitive file system git would keep a renamed file's old case (Foo.ts for foo.ts);
  // with this off it stages both spellings, and dropCaseGhosts keeps the one on disk.
  ["core.ignoreCase", "false"],
  // Stream every blob into a pack instead of one loose file per object: measured 2-4x faster first
  // snapshots and up to 7x smaller stores (10,000-file tree: 6.6 s → 1.5 s, 45 MB → 6.3 MB).
  ["core.bigFileThreshold", "1"],
  ["gc.auto", "0"],
  ["maintenance.auto", "false"],
  ["commit.gpgSign", "false"],
  ["advice.addEmbeddedRepo", "false"],
].flatMap(([k, v]) => ["-c", `${k}=${v}`]);

const IDENTITY = {
  GIT_AUTHOR_NAME: "pi-edit-guard",
  GIT_AUTHOR_EMAIL: "pi-edit-guard@localhost",
  GIT_COMMITTER_NAME: "pi-edit-guard",
  GIT_COMMITTER_EMAIL: "pi-edit-guard@localhost",
};

/** The caller's environment without GIT_* variables: GIT_DIR, GIT_INDEX_FILE or GIT_WORK_TREE from a hook must never redirect a call to the project's repository. */
function gitEnv(extra: Record<string, string>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) if (!k.startsWith("GIT_")) env[k] = v;
  return { ...env, GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0", LC_ALL: "C", ...extra };
}

/**
 * The git executable. π needs Git for Windows for its bash tool, but the installer's "Git Bash
 * only" choice leaves git off the PATH: then use the git.exe of that installation.
 */
export function gitExecutable(platform: string = process.platform, env: NodeJS.ProcessEnv = process.env, exists: (path: string) => boolean = existsSync): string {
  if (platform !== "win32") return "git";
  const path = env.PATH ?? env.Path ?? "";
  if (path.split(";").some((d) => d && exists(win32.join(d, "git.exe")))) return "git";
  for (const base of [env.ProgramFiles, env["ProgramFiles(x86)"], env.LOCALAPPDATA && win32.join(env.LOCALAPPDATA, "Programs")]) {
    for (const sub of ["cmd", "bin"]) {
      const candidate = base && win32.join(base, "Git", sub, "git.exe");
      if (candidate && exists(candidate)) return candidate;
    }
  }
  return "git";
}

let git: string | undefined;

const windows = process.platform === "win32";

/** Recursive deletes. Windows refuses to delete a file another process holds open for a moment; rm retries those. */
const RM = { recursive: true, force: true, maxRetries: windows ? 5 : 0 } as const;

/**
 * Windows refuses to rename or delete a file that another process holds open, such as a virus
 * scanner or a search indexer reading a file that was just written: retry for up to about 3 s.
 */
export async function retryLocked<T>(fn: () => Promise<T>, platform: string = process.platform): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await fn();
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (platform !== "win32" || attempt >= 7 || (code !== "EBUSY" && code !== "EPERM" && code !== "EACCES")) throw err;
      await sleep(25 * 2 ** attempt);
    }
  }
}

function spawnGit(args: readonly string[], cwd: string, env: NodeJS.ProcessEnv, input: string | Buffer | undefined, ok: readonly number[]): Promise<GitOutput> {
  return new Promise((resolvePromise, reject) => {
    const child = spawn((git ??= gitExecutable()), args, { cwd, env, stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    child.stdout.on("data", (d: Buffer) => out.push(d));
    child.stderr.on("data", (d: Buffer) => err.push(d));
    child.on("error", reject);
    child.on("close", (code) => {
      const result = { code: code ?? -1, stdout: Buffer.concat(out), stderr: Buffer.concat(err).toString("utf8") };
      const sub = args.find((a, i) => !a.startsWith("-") && args[i - 1] !== "-c") ?? "";
      if (ok.includes(result.code)) resolvePromise(result);
      else reject(new GitError(sub, result));
    });
    child.stdin.on("error", () => {});
    child.stdin.end(input ?? "");
  });
}

/** Every git call on a store: `git --git-dir=<store> --work-tree=<root>` with the private index. */
export function runGit(store: Pick<Store, "dir" | "root">, args: readonly string[], opts: { input?: string | Buffer; ok?: readonly number[] } = {}): Promise<GitOutput> {
  return spawnGit([`--git-dir=${store.dir}`, `--work-tree=${store.root}`, ...STORE_CONFIG, ...args], store.root, gitEnv({ GIT_INDEX_FILE: join(store.dir, "index"), ...IDENTITY }), opts.input, opts.ok ?? [0]);
}

/** Read-only calls on the project's repository (rev-parse, ls-files): never writes its index. */
function projectGit(cwd: string, args: readonly string[], ok: readonly number[] = [0]): Promise<GitOutput> {
  return spawnGit(["-c", "core.fsmonitor=false", ...args], cwd, gitEnv({}), undefined, ok);
}

const text = (b: Buffer) => b.toString("utf8").trim();
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** A lock this old in a private store was left by a git that crashed: no snapshot runs for minutes. */
const STALE_LOCK_MS = 10 * 60_000;

/**
 * Retry while another session holds the store's index.lock (5 times, 100 ms backoff); then remove the lock only if it is stale.
 * Retry twice when git could not create the file of a loose object: retention in another process removed the empty
 * object directory between git creating it and writing into it.
 */
async function withRetry<T>(store: Store, fn: () => Promise<T>): Promise<T> {
  let cleared = false;
  let locked = 0;
  let unwritten = 0;
  for (;;) {
    try {
      return await fn();
    } catch (err) {
      if (!(err instanceof GitError)) throw err;
      if (err.stderr.includes("unable to create temporary file") && unwritten < 2) {
        unwritten += 1;
        await sleep(50 * unwritten);
        continue;
      }
      if (!err.stderr.includes("index.lock")) throw err;
      locked += 1;
      if (locked <= 5) {
        await sleep(100 * locked);
        continue;
      }
      const lock = join(store.dir, "index.lock");
      const age = await stat(lock).then((s) => Date.now() - s.mtimeMs, () => 0);
      if (cleared || age < STALE_LOCK_MS) throw err;
      await rm(lock, { force: true });
      cleared = true;
    }
  }
}

/**
 * One snapshot or retention of a store at a time in this process. Retention's `repack -d` and `prune` remove the
 * empty object directories that a concurrent `write-tree` or `commit-tree` writes into, and that snapshot fails.
 */
const pending = new Map<string, Promise<void>>();

function exclusive<T>(store: Pick<Store, "dir">, fn: () => Promise<T>): Promise<T> {
  const result = (pending.get(store.dir) ?? Promise.resolve()).then(fn);
  const settled = result.then(
    () => {},
    () => {},
  );
  pending.set(store.dir, settled);
  void settled.then(() => {
    if (pending.get(store.dir) === settled) pending.delete(store.dir);
  });
  return result;
}

// ---------------------------------------------------------------------------
// root and store

export type Root = { root: string; git: boolean };

/** The project root: the git top level when cwd is inside a work tree (not one rooted at the home directory), else cwd. */
export async function findRoot(cwd: string): Promise<Root> {
  const real = realpathSync.native(cwd);
  try {
    const out = await projectGit(real, ["rev-parse", "--show-toplevel"]);
    const top = realpathSync.native(text(out.stdout));
    if (top && top !== realpathSync.native(homedir())) return { root: top, git: true };
  } catch {
    // not a git work tree, or git is missing: a plain directory
  }
  return { root: real, git: false };
}

/** Refuse roots whose snapshot would copy far more than a project: the home directory, a file-system root, or a large directory outside git. */
const NON_GIT_LIMITS = { files: 20_000, bytes: 500 * 1024 * 1024 };

export async function refuseRoot(root: Root, exclude: readonly string[]): Promise<string | undefined> {
  if (root.root === parsePath(root.root).root) return `${root.root} is a file-system root`;
  if (root.git) return undefined;
  if (root.root === realpathSync.native(homedir())) return `${root.root} is the home directory`;
  const skip = new Set([...DEFAULT_EXCLUDES, ...exclude]);
  let files = 0;
  let bytes = 0;
  const stack = [root.root];
  while (stack.length) {
    const dir = stack.pop()!;
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      if (skip.has(e.name)) continue;
      const p = join(dir, e.name);
      if (e.isDirectory()) {
        if (existsSync(join(p, ".git"))) continue; // nested repository: recorded as a gitlink only
        stack.push(p);
      } else {
        files++;
        if (e.isFile()) bytes += (await lstat(p).catch(() => ({ size: 0 }))).size;
        if (files > NON_GIT_LIMITS.files) return `${root.root} is not a git repository and has more than ${NON_GIT_LIMITS.files} files`;
        if (bytes > NON_GIT_LIMITS.bytes) return `${root.root} is not a git repository and holds more than ${NON_GIT_LIMITS.bytes / 1024 / 1024} MB`;
      }
    }
  }
  return undefined;
}

export function storeDir(base: string, root: string): string {
  return join(base, "stores", createHash("sha256").update(root).digest("hex").slice(0, 16));
}

/** Open (and on first use create) the store for a root. Rewrites the excludes and attributes each time, so config changes apply. */
export async function openStore(base: string, root: Root, exclude: readonly string[]): Promise<Store> {
  const dir = storeDir(base, root.root);
  const store: Store = { dir, root: root.root, git: root.git };
  if (!existsSync(join(dir, "HEAD"))) {
    await mkdir(dir, { recursive: true, mode: 0o700 });
    await spawnGit(["init", "--bare", "--quiet", dir], dir, gitEnv({}), undefined, [0]);
  }
  await writeFile(join(base, "stores", ".gitignore"), "# pi-edit-guard: private snapshot stores, never part of a project\n*\n");
  await writeFile(join(dir, "ROOT"), `${root.root}\n`);
  await mkdir(join(dir, "info"), { recursive: true });
  // A git root keeps the project's own notion of content (.gitignore files, its info/exclude);
  // the default list only protects roots that are not git work trees.
  let projectExclude = "";
  if (root.git) {
    const common = await projectGit(root.root, ["rev-parse", "--git-common-dir"]).then((o) => resolve(root.root, text(o.stdout)), () => undefined);
    if (common) projectExclude = readFileIfExists(join(common, "info", "exclude"));
  }
  const patterns = [".git", ...(root.git ? [] : DEFAULT_EXCLUDES.filter((p) => p !== ".git")), ...exclude];
  await writeFile(join(dir, "info", "exclude"), `${patterns.join("\n")}\n${projectExclude}`);
  await writeFile(join(dir, "info", "attributes"), "* -text -filter -ident -working-tree-encoding !eol\n");
  await touch(join(dir, "LAST_USED"));
  return store;
}

function readFileIfExists(path: string): string {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return "";
  }
}

async function touch(path: string): Promise<void> {
  const now = new Date();
  await utimes(path, now, now).catch(() => writeFile(path, ""));
}

// ---------------------------------------------------------------------------
// checkpoints

export type CheckpointId = { kind: "run"; n: number } | { kind: "pre-undo"; k: number; afterRun: number };
export type Checkpoint = CheckpointId & { commit?: string; created?: number };

export const checkpointName = (c: CheckpointId) => (c.kind === "run" ? `run-${c.n}` : `pre-undo-${c.k}`);
export const refName = (session: string, c: CheckpointId) => (c.kind === "run" ? `refs/runs/${session}/${c.n}` : `refs/pre-undo/${session}/${c.k}`);
const orderOf = (c: CheckpointId): [number, number] => (c.kind === "run" ? [c.n, 0] : [c.afterRun, c.k]);
/** Checkpoints of a session in time order: run n, then the undos made after run n, then run n+1. */
function compareCheckpoints(a: CheckpointId, b: CheckpointId): number {
  const [x1, y1] = orderOf(a);
  const [x2, y2] = orderOf(b);
  return x1 - x2 || y1 - y2;
}

/** Session ids become ref and directory names; anything unusual is hashed. */
export function safeSession(id: string): string {
  const plain =
    /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(id) &&
    !id.includes("..") &&
    !id.endsWith(".lock") &&
    // Windows drops a trailing dot from a file name and reserves device names
    !id.endsWith(".") &&
    !/^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(id);
  return plain ? id : createHash("sha256").update(id).digest("hex").slice(0, 32);
}

export type TreeResult = { tree: string; unreadable: string[] };

const under = (dir: string, rel: string) => rel === dir || rel.startsWith(`${dir}/`);

/**
 * The stores directory relative to the root, when the root contains it: a project that versions π's
 * agent directory. A snapshot that held it would copy every store, its own included, at each run.
 */
function storesIn(store: Store): string | undefined {
  try {
    return insideRoot(store.root, realpathSync.native(dirname(store.dir)));
  } catch {
    return undefined;
  }
}

/** Stage the root in the private index and write its tree. Paths git cannot read are skipped and reported. */
export function snapshotTree(store: Store): Promise<TreeResult> {
  return exclusive(store, () => stageTree(store));
}

function stageTree(store: Store): Promise<TreeResult> {
  return withRetry(store, async () => {
    const links = await linkedDirectories(store);
    // The private index entries an ignore rule matches, and the files the project tracks although one matches them.
    const [ignored, tracked] = await Promise.all([
      runGit(store, ["ls-files", "-z", "-c", "-i", "--exclude-standard"]).then((o) => o.stdout),
      store.git ? projectGit(store.root, ["ls-files", "-z", "-c", "-i", "--exclude-standard"]).then((o) => o.stdout) : Buffer.alloc(0),
    ]);
    // git applies ignore rules only to files outside the index, and the private index keeps what a snapshot took: a
    // file ignored since (a new .gitignore line, an `exclude` pattern) would stay in every later snapshot. It leaves
    // before staging, so it is not hashed again; the project's own files stay.
    const projects = new Set(tracked.toString("utf8").split("\0"));
    const stale = ignored.toString("utf8").split("\0").filter((rel) => rel && !projects.has(rel));
    if (stale.length) await runGit(store, ["update-index", "-z", "--force-remove", "--stdin"], { input: stale.join("\0") });
    // The stores are never staged, so never hashed; entries an older version staged are dropped below.
    const stores = storesIn(store);
    const add = await runGit(store, ["add", "-A", "--ignore-errors", ...(stores === undefined ? [] : ["--", `:(exclude,literal)${stores}`])], { ok: [0, 1] });
    const unreadable = [...add.stderr.matchAll(/^error: unable to index file '(.*)'$/gm)].map((m) => m[1]!);
    if (add.code === 1 && unreadable.length === 0) throw new GitError("add", add);
    // Files the project tracks although an ignore rule matches them are part of its content.
    // Their names are paths, not patterns: a tracked "*.log" must not stage every ignored .log file.
    if (tracked.length) await runGit(store, ["--literal-pathspecs", "add", "-f", "--ignore-errors", "--pathspec-from-file=-", "--pathspec-file-nul"], { input: tracked, ok: [0, 1] });
    const names: string[] = [];
    const own: string[] = [];
    for (const rel of (await runGit(store, ["ls-files", "-z"])).stdout.toString("utf8").split("\0")) {
      if (rel) (stores !== undefined && under(stores, rel) ? own : names).push(rel);
    }
    if (own.length) await runGit(store, ["update-index", "-z", "--force-remove", "--stdin"], { input: own.join("\0") });
    await dropCaseGhosts(store, names);
    await dropFollowedLinks(store, names, links);
    const tree = text((await runGit(store, ["write-tree"])).stdout);
    return { tree, unreadable };
  });
}

// Git for Windows follows a directory junction as if it were a directory: the files behind it, often
// outside the project, would enter the snapshot, an unbounded domain. Git elsewhere records a link and
// never follows it. So a directory reached through a link stays out, like a nested repository: git's
// walk excludes it, and entries found under it are dropped. A write tool's edit through it resolves
// outside the domain and is journaled.

const LINKS_MARK = "# pi-edit-guard: linked directories (Windows junctions), not followed";
const linksFile = (store: Store) => join(store.dir, "linked-directories.json");

/** The linked directories recorded for the store that are still links; the exclude file follows. */
export async function linkedDirectories(store: Store): Promise<string[]> {
  const recorded = await readFile(linksFile(store), "utf8").then((t) => JSON.parse(t) as string[], () => [] as string[]);
  const still: string[] = [];
  for (const rel of recorded) if ((await lstat(join(store.root, ...rel.split("/"))).catch(() => undefined))?.isSymbolicLink()) still.push(rel);
  await saveLinkedDirectories(store, still);
  return still;
}

async function saveLinkedDirectories(store: Store, links: readonly string[]): Promise<void> {
  const json = JSON.stringify(links);
  if (json !== (readFileIfExists(linksFile(store)) || "[]")) await writeFile(linksFile(store), json);
  const path = join(store.dir, "info", "exclude");
  const current = readFileIfExists(path);
  let base = current.split(`${LINKS_MARK}\n`)[0]!;
  if (base && !base.endsWith("\n")) base += "\n";
  const pattern = (rel: string) => `/${rel.replace(/[\\*?[\]]/g, "\\$&").replace(/ $/, "\\ ")}/`;
  const next = base + (links.length ? `${LINKS_MARK}\n${links.map(pattern).join("\n")}\n` : "");
  if (next !== current) await writeFile(path, next);
}

export async function dropFollowedLinks(store: Store, names: readonly string[], known: readonly string[]): Promise<void> {
  // Every snapshot checks every directory again: a restore or a shell can put a link where a directory
  // was, and git keeps an entry it cannot lstat (a loop, or on a case-insensitive file system an old
  // spelling that now leads through the link). Level by level, so nothing below a link is looked at.
  const levels: Set<string>[] = [];
  for (const rel of names) {
    let level = 0;
    for (let i = rel.indexOf("/"); i !== -1; i = rel.indexOf("/", i + 1)) (levels[level++] ??= new Set()).add(rel.slice(0, i));
  }
  const found: string[] = [];
  const below = new Set<string>(); // the links found so far and the directories under them
  for (const level of levels) {
    const dirs: string[] = [];
    for (const dir of level) {
      const slash = dir.lastIndexOf("/");
      if (slash !== -1 && below.has(dir.slice(0, slash))) below.add(dir);
      else dirs.push(dir);
    }
    const stats = await Promise.all(dirs.map((dir) => lstat(join(store.root, ...dir.split("/"))).catch(() => undefined)));
    dirs.forEach((dir, i) => {
      if (!stats[i]?.isSymbolicLink()) return;
      found.push(dir);
      below.add(dir);
    });
  }
  if (!found.length) return;
  const under = names.filter((rel) => found.some((dir) => rel.startsWith(`${dir}/`)));
  await runGit(store, ["update-index", "-z", "--force-remove", "--stdin"], { input: under.join("\0") });
  await saveLinkedDirectories(store, [...new Set([...known, ...found])].sort());
}

/** Names that a case-insensitive file system (Windows, macOS by default) treats as one. */
const foldName = (name: string) => name.normalize("NFC").toLowerCase();

/**
 * After a case-only rename (Foo.ts to foo.ts, Dir to dir) a case-insensitive file system still
 * finds the file under its old spelling, so the private index holds both. Keep the spelling the
 * directory lists: the tree records names as they are, and a restore can bring the case back.
 */
async function dropCaseGhosts(store: Store, names: readonly string[]): Promise<void> {
  const groups = new Map<string, string[]>();
  for (const rel of names) {
    const group = groups.get(foldName(rel));
    if (group) group.push(rel);
    else groups.set(foldName(rel), [rel]);
  }
  const onDisk = spelledAs(store.root);
  const ghosts: string[] = [];
  for (const group of groups.values()) {
    if (group.length < 2) continue;
    const real = await Promise.all(group.map(onDisk));
    if (!real.includes(true)) continue; // no spelling is listed as it is: keep them all
    group.forEach((rel, i) => !real[i] && ghosts.push(rel));
  }
  if (ghosts.length) await runGit(store, ["update-index", "-z", "--force-remove", "--stdin"], { input: ghosts.join("\0") });
}

/**
 * Whether a path under `root` is listed with this exact spelling: where case does not matter, lstat
 * finds Foo.ts as foo.ts too, the directory listing does not. Each directory is read once.
 */
function spelledAs(root: string): (rel: string) => Promise<boolean> {
  const listings = new Map<string, Promise<Set<string>>>();
  const listed = (dirRel: string) => {
    let names = listings.get(dirRel);
    if (!names) {
      names = readdir(join(root, ...dirRel.split("/"))).then((n) => new Set(n.map((x) => x.normalize("NFC"))), () => new Set<string>());
      listings.set(dirRel, names);
    }
    return names;
  };
  return async (rel) => {
    const parts = rel.split("/");
    for (let i = 0; i < parts.length; i++) if (!(await listed(parts.slice(0, i).join("/"))).has(parts[i]!.normalize("NFC"))) return false;
    return true;
  };
}

/** Snapshot the root and keep it under the checkpoint's ref. */
export function createCheckpoint(store: Store, session: string, c: CheckpointId): Promise<{ commit: string; unreadable: string[] }> {
  return exclusive(store, async () => {
    const { tree, unreadable } = await stageTree(store);
    const subject = c.kind === "run" ? `pi-edit-guard session ${session} run ${c.n}` : `pi-edit-guard session ${session} pre-undo ${c.k} after run ${c.afterRun}`;
    const commit = text((await withRetry(store, () => runGit(store, ["commit-tree", "--no-gpg-sign", tree, "-m", subject]))).stdout);
    await runGit(store, ["update-ref", refName(session, c), commit]);
    await touch(join(store.dir, "LAST_USED"));
    return { commit, unreadable };
  });
}

/**
 * Checkpoints by session, of one session or of all: refs, plus runs whose snapshot failed but that
 * journaled files (dated by their journal).
 */
async function checkpointsBySession(store: Pick<Store, "dir" | "root">, session?: string): Promise<Map<string, Checkpoint[]>> {
  const patterns = session === undefined ? ["refs/runs/", "refs/pre-undo/"] : [`refs/runs/${session}/`, `refs/pre-undo/${session}/`];
  const out = await runGit(store, ["for-each-ref", "--format=%(refname)%00%(objectname)%00%(creatordate:unix)%00%(subject)", ...patterns]);
  const sessions = new Map<string, Map<string, Checkpoint>>();
  const add = (s: string, c: Checkpoint) => {
    const found = sessions.get(s) ?? new Map<string, Checkpoint>();
    sessions.set(s, found);
    if (!found.has(checkpointName(c))) found.set(checkpointName(c), c);
  };
  for (const line of text(out.stdout).split("\n")) {
    if (!line) continue;
    const [ref, commit, created, subject] = line.split("\0");
    const run = subject?.match(/ run (\d+)$/);
    const undo = subject?.match(/ pre-undo (\d+) after run (\d+)$/);
    const c: CheckpointId | undefined = undo ? { kind: "pre-undo", k: Number(undo[1]), afterRun: Number(undo[2]) } : run ? { kind: "run", n: Number(run[1]) } : undefined;
    if (c) add(ref!.split("/")[2]!, { ...c, commit, created: Number(created) * 1000 });
  }
  const journaled = session === undefined ? await readdir(join(store.dir, "journal")).catch(() => [] as string[]) : [session];
  for (const s of journaled) for (const m of await readManifests(store, s)) add(s, { ...m.checkpoint, created: m.modified });
  return new Map([...sessions].map(([s, found]) => [s, [...found.values()].sort(compareCheckpoints)]));
}

/** Checkpoints of a session: refs, plus runs whose snapshot failed but that journaled files. */
export async function listCheckpoints(store: Pick<Store, "dir" | "root">, session: string): Promise<Checkpoint[]> {
  return (await checkpointsBySession(store, session)).get(session) ?? [];
}

/** The paths among `rels` that are a file or symlink in the checkpoint's tree. */
async function treeHas(store: Store, commit: string, rels: readonly string[]): Promise<Set<string>> {
  const asked = rels.filter((r) => !r.includes("\n")); // the batch protocol is line-based; such a path counts as absent, so it is journaled
  if (!asked.length) return new Set();
  const out = await runGit(store, ["cat-file", "--batch-check=%(objecttype)"], { input: asked.map((r) => `${commit}:${r}\n`).join("") });
  const lines = out.stdout.toString("utf8").split("\n");
  return new Set(asked.filter((_, i) => lines[i] === "blob"));
}

// ---------------------------------------------------------------------------
// journal

export type JournalEntry =
  | { path: string; kind: "absent" }
  | { path: string; kind: "file"; mode: number; file: string }
  | { path: string; kind: "symlink"; target: string };

export type Manifest = { checkpoint: CheckpointId; entries: JournalEntry[] };

const journalDir = (store: Pick<Store, "dir">, session: string, c: CheckpointId) => join(store.dir, "journal", session, checkpointName(c));

async function readManifests(store: Pick<Store, "dir">, session: string): Promise<(Manifest & { modified: number })[]> {
  const base = join(store.dir, "journal", session);
  let names: string[];
  try {
    names = await readdir(base);
  } catch {
    return [];
  }
  const out: (Manifest & { modified: number })[] = [];
  for (const name of names) {
    try {
      const path = join(base, name, "manifest.json");
      const [raw, st] = await Promise.all([readFile(path, "utf8"), stat(path)]);
      out.push({ ...(JSON.parse(raw) as Manifest), modified: st.mtimeMs });
    } catch {
      // an unreadable manifest is a missing journal: its paths are not restored
    }
  }
  return out;
}

/** Whether the target of a write is in the checkpoint's tree; when it is not, journal it. */
export async function needsJournal(store: Store, commit: string | undefined, abs: string): Promise<boolean> {
  const rel = insideRoot(store.root, abs);
  if (!rel || !commit) return true;
  return !(await treeHas(store, commit, [rel])).has(rel);
}

/**
 * lstat of `path` as a checkpoint's tree sees it. git never follows a symlink inside the root, so
 * there a path below a symlink or a file does not exist: following the link could loop or reach a
 * file outside the project. undefined when the path does not exist, and when it cannot be read;
 * `strict` throws that error instead.
 */
async function lstatAsTree(root: string, path: string, strict = false): Promise<Stats | undefined> {
  const missing = (err: NodeJS.ErrnoException) => {
    if (!strict || err.code === "ENOENT" || err.code === "ENOTDIR") return undefined;
    throw err;
  };
  let dir = root;
  for (const part of insideRoot(root, path)?.split("/").slice(0, -1) ?? []) {
    dir = join(dir, part);
    if (!(await lstat(dir).catch(missing))?.isDirectory()) return undefined;
  }
  return lstat(path).catch(missing);
}

/** Whether `path` exists as a checkpoint's tree sees it; an unreadable path counts as absent. */
function existsAsTree(root: string, path: string): Promise<boolean> {
  return lstatAsTree(root, path).then(Boolean);
}

/**
 * Record the current state of `abs` in the checkpoint's journal, once per
 * checkpoint and path. Callers serialize calls per checkpoint.
 */
export async function journal(store: Store, session: string, c: CheckpointId, abs: string): Promise<void> {
  const dir = journalDir(store, session, c);
  const manifestPath = join(dir, "manifest.json");
  let manifest: Manifest;
  try {
    manifest = JSON.parse(await readFile(manifestPath, "utf8")) as Manifest;
  } catch {
    manifest = { checkpoint: c, entries: [] };
  }
  if (manifest.entries.some((e) => e.path === abs)) return;
  await mkdir(dir, { recursive: true, mode: 0o700 });
  let entry: JournalEntry;
  try {
    const st = await lstatAsTree(store.root, abs, true);
    if (!st) entry = { path: abs, kind: "absent" };
    else if (st.isSymbolicLink()) entry = { path: abs, kind: "symlink", target: await readlink(abs) };
    else if (st.isFile()) {
      const file = `${manifest.entries.length}.bin`;
      await copyFile(abs, join(dir, file));
      entry = { path: abs, kind: "file", mode: st.mode & 0o7777, file };
    } else return; // a directory: the write tool cannot replace it
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== "ENOENT" && code !== "ENOTDIR") throw err;
    entry = { path: abs, kind: "absent" };
  }
  manifest.entries.push(entry);
  const tmp = `${manifestPath}.${randomBytes(4).toString("hex")}`;
  await writeFile(tmp, JSON.stringify(manifest));
  await retryLocked(() => rename(tmp, manifestPath));
}

// ---------------------------------------------------------------------------
// restore

export type Change =
  | { op: "delete"; path: string }
  | { op: "blob"; path: string; oid: string; mode: string }
  | { op: "copy"; path: string; src: string; mode: number }
  | { op: "link"; path: string; target: string };

export type Plan = {
  changes: Change[];
  /** Paths added since the checkpoint that its ignore rules matched: their state then is unknown, so they stay. */
  kept: string[];
  /** Nested repositories (gitlinks): not covered. */
  skipped: string[];
  /** Paths the restore changes that the pre-undo tree does not hold, to journal before applying. */
  outsideTree: string[];
  /** Symlinks among the changes that this system cannot create (Windows without Developer Mode or administrator rights). */
  unsupportedLinks: number;
};

const isLink = (c: Change) => c.op === "link" || (c.op === "blob" && c.mode === "120000");

const WINDOWS_SYMLINKS = "Windows creates symlinks only with Developer Mode on or with administrator rights";

let symlinkProbe: Promise<boolean> | undefined;

/** Whether this process can create symlinks (Windows needs a privilege for it), measured once. */
function canSymlink(dir: string): Promise<boolean> {
  return (symlinkProbe ??= (async () => {
    const probe = join(dir, `symlink-probe-${randomBytes(4).toString("hex")}`);
    try {
      await symlink("target", probe);
      await unlink(probe);
      return true;
    } catch {
      return false;
    }
  })());
}

type RawDiff = { srcMode: string; dstMode: string; srcOid: string; status: string; rel: string };

function parseRawDiff(out: Buffer): RawDiff[] {
  const parts = out.toString("utf8").split("\0");
  const items: RawDiff[] = [];
  for (let i = 0; i + 1 < parts.length; i += 2) {
    const meta = parts[i]!;
    if (!meta.startsWith(":")) continue;
    const [srcMode, dstMode, srcOid, , status] = meta.slice(1).split(" ");
    items.push({ srcMode: srcMode!, dstMode: dstMode!, srcOid: srcOid!, status: status!, rel: parts[i + 1]! });
  }
  return items;
}

/**
 * Paths among `rels` (inside the root, not in the checkpoint's tree) that
 * were outside the checkpoint's domain: under one of its nested repositories,
 * or matched by its ignore rules (its .gitignore files, the store excludes,
 * the user's excludes file). Any other such path did not exist then.
 */
async function outsideDomain(store: Store, commit: string, rels: readonly string[]): Promise<Set<string>> {
  if (!rels.length) return new Set();
  const gitlinks: string[] = [];
  const ignoreFiles: { oid: string; rel: string }[] = [];
  for (const rec of (await runGit(store, ["ls-tree", "-r", "-z", "--full-tree", commit])).stdout.toString("utf8").split("\0")) {
    const m = rec.match(/^(\d+) (\w+) ([0-9a-f]+)\t(.*)$/s);
    if (!m) continue;
    if (m[1] === "160000") gitlinks.push(m[4]!);
    else if (m[2] === "blob" && (m[4] === ".gitignore" || m[4]!.endsWith("/.gitignore"))) ignoreFiles.push({ oid: m[3]!, rel: m[4]! });
  }
  const outside = new Set(rels.filter((r) => gitlinks.some((g) => r.startsWith(`${g}/`))));
  const rest = rels.filter((r) => !outside.has(r));
  if (!rest.length) return outside;
  const shadow = await mkdtemp(join(tmpdir(), "pi-edit-guard-ignore-"));
  try {
    const blobs = await readBlobs(store, ignoreFiles.map((f) => f.oid));
    for (const f of ignoreFiles) {
      await mkdir(dirname(join(shadow, f.rel)), { recursive: true });
      await writeFile(join(shadow, f.rel), blobs.get(f.oid)!);
    }
    const out = await runGit({ ...store, root: shadow }, ["check-ignore", "--no-index", "-z", "--stdin"], { input: rest.join("\0"), ok: [0, 1] });
    for (const r of out.stdout.toString("utf8").split("\0")) if (r) outside.add(r);
  } finally {
    await rm(shadow, { recursive: true, force: true });
  }
  return outside;
}

const exists = (path: string) => lstat(path).then(() => true, () => false);

/** The change a journal record asks for, or undefined when the path is already in that state. */
async function fromRecord(root: string, path: string, entry: JournalEntry, dir: string): Promise<Change | undefined> {
  const st = await lstatAsTree(root, path);
  if (entry.kind === "absent") return st ? { op: "delete", path } : undefined;
  if (entry.kind === "symlink") return st?.isSymbolicLink() && (await readlink(path).catch(() => undefined)) === entry.target ? undefined : { op: "link", path, target: entry.target };
  const src = join(dir, entry.file);
  try {
    if (st?.isFile() && (st.mode & 0o7777) === entry.mode && (await readFile(path)).equals(await readFile(src))) return undefined;
  } catch {
    // missing or unreadable: restore it
  }
  return { op: "copy", path, src, mode: entry.mode };
}

/** The entries whose path holds them already: the same spelling, type, content and (where the system has one) executable bit. */
async function heldOnDisk(store: Store, entries: readonly { rel: string; mode: string; oid: string }[]): Promise<Set<string>> {
  const spelled = spelledAs(store.root);
  const present: { rel: string; mode: string; oid: string; path: string; st: Stats }[] = [];
  for (const e of entries) {
    const path = join(store.root, e.rel);
    const st = await lstatAsTree(store.root, path);
    if (st && (await spelled(e.rel))) present.push({ ...e, path, st });
  }
  const held = new Set<string>();
  const blobs = await readBlobs(store, present.map((e) => e.oid));
  for (const { rel, mode, oid, path, st } of present) {
    const blob = blobs.get(oid)!;
    const same =
      mode === "120000"
        ? st.isSymbolicLink() && (await readlink(path).catch(() => undefined)) === blob.toString("utf8")
        : st.isFile() && st.size === blob.length && (windows || ((st.mode & 0o100) !== 0) === (mode === "100755")) && (await readFile(path).catch(() => undefined))?.equals(blob) === true;
    if (same) held.add(rel);
  }
  return held;
}

/** rel \u2192 { mode, oid } of every entry of a checkpoint's tree. */
async function listTree(store: Store, commit: string): Promise<Map<string, { mode: string; oid: string }>> {
  const out = new Map<string, { mode: string; oid: string }>();
  for (const rec of (await runGit(store, ["ls-tree", "-r", "-z", "--full-tree", commit])).stdout.toString("utf8").split("\0")) {
    const m = rec.match(/^(\d+) \w+ ([0-9a-f]+)\t(.*)$/s);
    if (m) out.set(m[3]!, { mode: m[1]!, oid: m[2]! });
  }
  return out;
}

/**
 * The changes that bring the files back to checkpoint `target`, given `cur`,
 * a checkpoint of the state now.
 *
 *   in the target's tree                     the tree is the record
 *   inside the root, in the target's domain  not in its tree: it did not exist then
 *   inside the root, outside its domain      the earliest record at or after the target:
 *                                            a journal entry, or a later checkpoint's
 *                                            tree once the path entered the domain
 *   outside the root                         the earliest journal entry, if any
 *
 * The paths to look at: those that differ between the two trees, the journaled
 * ones, and those a later checkpoint's tree held (a file leaves the snapshots
 * when an ignore rule matches it since, and can stay on disk). Where no tree
 * of the state now holds a path, the disk tells whether it changed.
 */
async function planRestore(store: Store, session: string, target: Checkpoint, cur: string): Promise<Plan> {
  if (!target.commit) throw new Error(`${checkpointName(target)} has no snapshot`);
  // A checkpoint taken before the stores were kept out of snapshots can hold them: a restore never writes there.
  const stores = storesIn(store);
  const diffTrees = async (from: string, to: string, ...filter: string[]) =>
    parseRawDiff((await runGit(store, ["diff-tree", "-r", "-z", "--no-renames", "--no-abbrev", "--raw", ...filter, from, to])).stdout).filter((d) => stores === undefined || !under(stores, d.rel));
  const diff = await diffTrees(target.commit, cur);
  const later = (await listCheckpoints(store, session)).filter((c) => c.commit && compareCheckpoints(c, target) > 0);

  const records = new Map<string, { entry: JournalEntry; dir: string; checkpoint: CheckpointId }>();
  const manifests = (await readManifests(store, session)).filter((m) => compareCheckpoints(m.checkpoint, target) >= 0).sort((a, b) => compareCheckpoints(a.checkpoint, b.checkpoint));
  for (const m of manifests) for (const entry of m.entries) if (!records.has(entry.path)) records.set(entry.path, { entry, dir: journalDir(store, session, m.checkpoint), checkpoint: m.checkpoint });
  const recordRel = new Map<string, string>();
  for (const p of records.keys()) {
    const rel = insideRoot(store.root, p);
    if (rel !== undefined) recordRel.set(p, rel);
  }
  const inTarget = await treeHas(store, target.commit, [...recordRel.values()]);

  const changes: Change[] = [];
  const skipped: string[] = [];
  const outsideTree: string[] = [];
  const kept: string[] = [];
  const candidates = new Set<string>();
  /** Tree entries to restore at paths no tree of the state now holds: unless the disk holds them already. */
  const unlessOnDisk: { rel: string; mode: string; oid: string; candidate: boolean }[] = [];
  for (const d of diff) {
    if (d.srcMode === "160000" || d.dstMode === "160000") skipped.push(d.rel);
    else if (d.status === "A") candidates.add(d.rel);
    else if (d.status === "D") unlessOnDisk.push({ rel: d.rel, mode: d.srcMode, oid: d.srcOid, candidate: false });
    else changes.push({ op: "blob", path: join(store.root, d.rel), oid: d.srcOid, mode: d.srcMode });
  }
  for (const rel of recordRel.values()) if (!inTarget.has(rel)) candidates.add(rel);
  for (const c of later) {
    if (c.commit === cur) continue;
    for (const d of await diffTrees(target.commit, c.commit!, "--diff-filter=A")) if (d.dstMode !== "160000") candidates.add(d.rel);
  }
  const outside = await outsideDomain(store, target.commit, [...candidates]);
  const inCur = await treeHas(store, cur, [...candidates]);

  // The first later checkpoint whose tree holds an out-of-domain path recorded its state then.
  const treeRecord = new Map<string, Checkpoint>();
  let open = [...candidates].filter((r) => outside.has(r));
  for (const c of later) {
    if (!open.length) break;
    const has = await treeHas(store, c.commit!, open);
    for (const r of has) treeRecord.set(r, c);
    open = open.filter((r) => !has.has(r));
  }
  const listings = new Map<string, Promise<Map<string, { mode: string; oid: string }>>>();
  const treeOf = (commit: string) => {
    if (!listings.has(commit)) listings.set(commit, listTree(store, commit));
    return listings.get(commit)!;
  };
  const entryIn = async (commit: string, rel: string) => (await treeOf(commit)).get(rel);
  // Where case does not matter, another spelling of a path in the target's tree is that same file, not one created since.
  let folded: Promise<Map<string, string[]>> | undefined;
  const sameFileInTarget = async (rel: string, path: string) => {
    folded ??= treeOf(target.commit!).then((tree) => {
      const byFold = new Map<string, string[]>();
      for (const r of tree.keys()) byFold.set(foldName(r), [...(byFold.get(foldName(r)) ?? []), r]);
      return byFold;
    });
    const st = await lstatAsTree(store.root, path);
    for (const r of (await folded).get(foldName(rel)) ?? []) {
      const other = r === rel ? undefined : await lstatAsTree(store.root, join(store.root, r));
      if (st && other && other.ino === st.ino && other.dev === st.dev) return true;
    }
    return false;
  };

  for (const rel of candidates) {
    const path = join(store.root, rel);
    let change: Change | undefined;
    if (!outside.has(rel)) change = (await existsAsTree(store.root, path)) && !(await sameFileInTarget(rel, path)) ? { op: "delete", path } : undefined;
    else {
      const record = records.get(path);
      const tree = treeRecord.get(rel);
      if (record && (!tree || compareCheckpoints(record.checkpoint, tree) < 0)) change = await fromRecord(store.root, path, record.entry, record.dir);
      else if (tree) {
        const then = (await entryIn(tree.commit!, rel))!;
        if (!inCur.has(rel)) {
          unlessOnDisk.push({ rel, ...then, candidate: true });
          continue;
        }
        const now = (await entryIn(cur, rel))!;
        if (now.oid !== then.oid || now.mode !== then.mode) change = { op: "blob", path, oid: then.oid, mode: then.mode };
      }
      if (!change && (await existsAsTree(store.root, path))) kept.push(rel);
    }
    if (!change) continue;
    changes.push(change);
    if (!inCur.has(rel)) outsideTree.push(path);
  }
  const held = await heldOnDisk(store, unlessOnDisk);
  for (const u of unlessOnDisk) {
    if (held.has(u.rel)) {
      if (u.candidate) kept.push(u.rel);
      continue;
    }
    const path = join(store.root, u.rel);
    changes.push({ op: "blob", path, oid: u.oid, mode: u.mode });
    outsideTree.push(path);
  }
  for (const [path, record] of records) {
    if (recordRel.has(path)) continue;
    const change = await fromRecord(store.root, path, record.entry, record.dir);
    if (!change) continue;
    changes.push(change);
    outsideTree.push(path);
  }
  changes.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const links = changes.filter(isLink).length;
  const unsupportedLinks = links && !(await canSymlink(store.dir)) ? links : 0;
  return { changes, kept, skipped, outsideTree, unsupportedLinks };
}

/**
 * A restore is itself a mutation: snapshot the state now as pre-undo
 * checkpoint `pre`, plan the restore against it, and journal what the plan
 * changes outside that snapshot's tree, so `/undo pre-undo-<k>` reverses it
 * exactly.
 */
export async function prepareRestore(store: Store, session: string, target: Checkpoint, pre: CheckpointId): Promise<{ plan: Plan; preUndo: Checkpoint }> {
  const { commit } = await createCheckpoint(store, session, pre);
  try {
    const plan = await planRestore(store, session, target, commit);
    for (const path of plan.outsideTree) await journal(store, session, pre, path);
    return { plan, preUndo: { ...pre, commit } };
  } catch (err) {
    await dropCheckpoint(store, session, pre);
    throw err;
  }
}

async function readBlobs(store: Store, oids: readonly string[]): Promise<Map<string, Buffer>> {
  const unique = [...new Set(oids)];
  const blobs = new Map<string, Buffer>();
  if (!unique.length) return blobs;
  const out = (await runGit(store, ["cat-file", "--batch"], { input: unique.map((o) => `${o}\n`).join("") })).stdout;
  let pos = 0;
  for (const oid of unique) {
    const nl = out.indexOf(10, pos);
    const header = out.subarray(pos, nl).toString("utf8").split(" ");
    if (header[1] !== "blob") throw new Error(`object ${oid} is missing from the store`);
    const size = Number(header[2]);
    blobs.set(oid, out.subarray(nl + 1, nl + 1 + size));
    pos = nl + 1 + size + 1;
  }
  return blobs;
}

/**
 * On a case-insensitive file system `path` can exist under another case (dir for Dir): rename it
 * to the case of `path`. On a case-sensitive file system another spelling is another file, and
 * lstat(path) finds nothing, so nothing is renamed.
 */
async function matchCase(path: string): Promise<void> {
  if (!(await exists(path))) return;
  const parent = dirname(path);
  const name = basename(path).normalize("NFC");
  const names = await readdir(parent).catch(() => [] as string[]);
  if (names.some((n) => n.normalize("NFC") === name)) return;
  const other = names.find((n) => foldName(n) === foldName(name));
  if (other !== undefined) await retryLocked(() => rename(join(parent, other), path));
}

/** Make the parent directories of `path` real directories with the case of its names, never following a symlink inside the root. */
async function ensureParent(root: string, path: string, checked: Set<string>): Promise<void> {
  const rel = insideRoot(root, path);
  if (rel === undefined) {
    await mkdir(dirname(path), { recursive: true });
    return;
  }
  let dir = root;
  for (const part of rel.split("/").slice(0, -1)) {
    dir = join(dir, part);
    if (checked.has(dir)) continue;
    const st = await lstat(dir).catch(() => undefined);
    if (st?.isDirectory()) await matchCase(dir);
    else {
      if (st) await retryLocked(() => unlink(dir));
      await mkdir(dir);
    }
    checked.add(dir);
  }
}

/** A directory in the way is removed when it holds only empty directories (git records no directories); one with other content is an error. */
async function clearDirectory(path: string): Promise<void> {
  const st = await lstat(path).catch(() => undefined);
  if (st?.isDirectory() && !(await removeEmptyDirectories(path))) throw new Error("a directory with other content is in the way");
}

/** Remove `dir` when it holds nothing but directories that hold nothing else; true when it is gone. Never removes a file or a symlink. */
async function removeEmptyDirectories(dir: string): Promise<boolean> {
  for (const e of await readdir(dir, { withFileTypes: true })) {
    if (!e.isDirectory() || !(await removeEmptyDirectories(join(dir, e.name)))) return false;
  }
  try {
    await retryLocked(() => rmdir(dir));
    return true;
  } catch {
    return false;
  }
}

async function replaceFile(path: string, data: Buffer | { copyFrom: string }, mode: (current: number) => number): Promise<void> {
  await clearDirectory(path);
  await matchCase(path);
  const tmp = join(dirname(path), `.${parsePath(path).base}.pi-edit-guard-${randomBytes(4).toString("hex")}`);
  try {
    if (Buffer.isBuffer(data)) await writeFile(tmp, data);
    else {
      await copyFile(data.copyFrom, tmp);
      // Windows' CopyFile keeps the source's modification time: at the same size the private index would take the file for unchanged
      const now = new Date();
      await utimes(tmp, now, now);
    }
    const prev = await lstat(path).catch(() => undefined);
    const base = prev?.isFile() ? prev.mode & 0o777 : (await stat(tmp)).mode & 0o777;
    await chmod(tmp, mode(base));
    // Windows cannot replace a read-only file; the replacement takes the mode computed above
    if (windows && prev?.isFile() && !(prev.mode & 0o200)) await chmod(path, 0o666);
    await retryLocked(() => rename(tmp, path));
  } catch (err) {
    await rm(tmp, { force: true });
    throw err;
  }
}

export type Applied = { deleted: number; written: number; errors: string[] };

/**
 * Apply a plan: deletions first (and the directories they leave empty), then files, then symlinks:
 * Windows gives a symlink the type (file or directory) of its target, which must exist by then.
 */
export async function applyRestore(store: Store, plan: Plan): Promise<Applied> {
  const blobs = await readBlobs(store, plan.changes.flatMap((c) => (c.op === "blob" ? [c.oid] : [])));
  for (const c of plan.changes) if (c.op === "copy" && !existsSync(c.src)) throw new Error(`journal file ${c.src} is missing`);
  const errors: string[] = [];
  let deleted = 0;
  let written = 0;
  // Deepest first, pruning the directories a deletion leaves empty, so a path that became a directory is gone before its turn.
  const deletions = plan.changes.filter((c) => c.op === "delete").sort((a, b) => b.path.split(sep).length - a.path.split(sep).length || (a.path < b.path ? 1 : -1));
  for (const c of deletions) {
    try {
      const st = await lstatAsTree(store.root, c.path);
      if (!st) continue;
      if (st.isDirectory()) await clearDirectory(c.path);
      else await retryLocked(() => unlink(c.path));
      deleted++;
      for (let dir = dirname(c.path); insideRoot(store.root, dir); dir = dirname(dir)) {
        if (!(await rmdir(dir).then(() => true, () => false))) break;
      }
    } catch (err) {
      errors.push(`${c.path}: ${(err as Error).message}`);
    }
  }
  const writes = plan.changes.filter((c) => c.op !== "delete");
  const checked = new Set<string>();
  for (const c of [...writes.filter((w) => !isLink(w)), ...writes.filter(isLink)]) {
    try {
      await ensureParent(store.root, c.path, checked);
      if (c.op === "blob" && c.mode === "120000") await replaceLink(c.path, blobs.get(c.oid)!.toString("utf8"));
      else if (c.op === "blob") {
        const exec = c.mode === "100755";
        await replaceFile(c.path, blobs.get(c.oid)!, (base) => (exec ? base | ((base & 0o444) >> 2) : base & ~0o111));
      } else if (c.op === "copy") await replaceFile(c.path, { copyFrom: c.src }, () => c.mode);
      else await replaceLink(c.path, c.target);
      written++;
    } catch (err) {
      errors.push(`${c.path}: ${(err as Error).message}`);
    }
  }
  return { deleted, written, errors };
}

async function replaceLink(path: string, target: string): Promise<void> {
  await clearDirectory(path);
  if (await exists(path)) await retryLocked(() => unlink(path));
  try {
    await symlink(target, path);
  } catch (err) {
    if (windows && (err as NodeJS.ErrnoException).code === "EPERM") throw new Error(WINDOWS_SYMLINKS);
    throw err;
  }
}

/** Drop a checkpoint: its ref and its journal. */
export async function dropCheckpoint(store: Store, session: string, c: CheckpointId): Promise<void> {
  await runGit(store, ["update-ref", "-d", refName(session, c)], { ok: [0, 1] });
  await rm(journalDir(store, session, c), RM);
}

// ---------------------------------------------------------------------------
// retention

export type Retention = Pick<Config, "keepRuns" | "storeMaxAgeDays">;

const DAY = 86_400_000;

/**
 * In every session of the store, keep the newest `keepRuns` run checkpoints
 * and the newest `keepRuns` pre-undo checkpoints, none older than
 * `storeMaxAgeDays`. The refs of the rest go in one transaction that expects
 * their values: when several sessions retain at once, one drops them and frees
 * the objects, the others fail and change nothing. Then their journals: a
 * dropped checkpoint's journal stays while a kept checkpoint is older than it
 * (restoring that one needs the records made after it). Then the objects:
 * `repack -a -d` rewrites the packs without unreachable objects (objects in
 * the private index, which another session may have just written, count as
 * reachable), and `prune` removes unreachable loose objects older than an hour
 * (a commit another session has written but not yet referenced is younger).
 * Packs are also consolidated once there are many: every snapshot that adds
 * content writes one. A snapshot in this process waits until retention has
 * finished (`exclusive`).
 */
export function retain(store: Pick<Store, "dir" | "root">, { keepRuns, storeMaxAgeDays }: Retention, now = Date.now()): Promise<number> {
  return exclusive(store, async () => {
    const cutoff = now - storeMaxAgeDays * DAY;
    const refs: string[] = [];
    const journals: string[] = [];
    const emptied: string[] = [];
    for (const [session, all] of await checkpointsBySession(store)) {
      const newest = (kind: CheckpointId["kind"]) => all.filter((c) => c.kind === kind).slice(-keepRuns);
      const kept = new Set([...newest("run"), ...newest("pre-undo")].filter((c) => c.created === undefined || c.created >= cutoff));
      const oldestKept = all.find((c) => kept.has(c));
      for (const c of all) {
        if (kept.has(c)) continue;
        if (c.commit) refs.push(`delete ${refName(session, c)} ${c.commit}\n`);
        if (!oldestKept || compareCheckpoints(c, oldestKept) < 0) journals.push(journalDir(store, session, c));
      }
      if (!oldestKept) emptied.push(join(store.dir, "journal", session));
    }
    if (refs.length) await runGit(store, ["update-ref", "--stdin"], { input: refs.join("") });
    for (const dir of journals) await rm(dir, RM);
    for (const dir of emptied) await rmdir(dir).catch(() => {}); // a run that journals meanwhile keeps it
    const packs = (await readdir(join(store.dir, "objects", "pack")).catch(() => [] as string[])).filter((f) => f.endsWith(".pack")).length;
    if (refs.length || packs > 25) {
      await runGit(store, ["repack", "-a", "-d", "-q"]);
      await runGit(store, ["prune", "--expire=1.hour.ago"]);
    }
    return refs.length;
  });
}

/**
 * Delete stores not used for `storeMaxAgeDays`, and stores whose root was
 * deleted (its parent still exists, so an unmounted volume does not count).
 * Retain in the others, so checkpoints also expire in stores that stay in use.
 */
export async function sweepStores(base: string, retention: Retention, keepDir: string, now = Date.now()): Promise<string[]> {
  const dir = join(base, "stores");
  let names: string[];
  try {
    names = await readdir(dir);
  } catch {
    return [];
  }
  const removed: string[] = [];
  for (const name of names) {
    const store = join(dir, name);
    try {
      if (TRASH.test(name)) {
        await rm(store, RM); // a delete that an exit interrupted
        removed.push(store);
        continue;
      }
      if (!/^[0-9a-f]{16}$/.test(name)) continue;
      const used = await stat(join(store, "LAST_USED")).then((s) => s.mtimeMs, () => undefined);
      const root = readFileIfExists(join(store, "ROOT")).trim();
      const gone = root !== "" && !existsSync(root) && existsSync(dirname(root));
      if (store !== keepDir && ((used !== undefined && now - used > retention.storeMaxAgeDays * DAY) || gone)) {
        // One rename takes the store out of use. An exit during the slow delete then leaves a trash
        // directory for the next sweep, never a store without ROOT and LAST_USED that no sweep removes.
        const trash = `${store}.trash-${randomBytes(4).toString("hex")}`;
        await rename(store, trash);
        removed.push(store);
        await rm(trash, RM);
      } else if (root !== "" && existsSync(root)) await retain({ dir: store, root }, retention, now);
    } catch {
      // in use (Windows refuses to rename a store that another git holds open), or taken or retained by another sweep: the next sweep retries
    }
  }
  return removed;
}

const TRASH = /^[0-9a-f]{16}\.trash-[0-9a-f]{8}$/;

/** For display: a path relative to the root when inside it. */
function shown(store: Store, path: string): string {
  return insideRoot(store.root, path) ?? path;
}

/** The restore preview: counts and the first `max` paths. */
export function describePlan(store: Store, plan: Plan, max = 20): string {
  const deletes = plan.changes.filter((c) => c.op === "delete").length;
  const lines = [`${plan.changes.length} paths change: ${plan.changes.length - deletes} restored, ${deletes} deleted.`];
  for (const c of plan.changes.slice(0, max)) lines.push(`  ${c.op === "delete" ? "delete " : "restore"} ${shown(store, c.path)}`);
  if (plan.changes.length > max) lines.push(`  … ${plan.changes.length - max} more`);
  if (plan.kept.length) lines.push(`${plan.kept.length} paths created since then match an ignore rule of that state and stay.`);
  if (plan.skipped.length) lines.push(`${plan.skipped.length} nested repositories are not covered and stay.`);
  if (plan.unsupportedLinks) lines.push(`${plan.unsupportedLinks} symlinks cannot be restored: ${WINDOWS_SYMLINKS}.`);
  return lines.join("\n");
}

/** How many paths differ between a checkpoint and a tree of the state now. */
export async function countDiff(store: Store, commit: string, tree: string): Promise<number> {
  const out = await runGit(store, ["diff-tree", "-r", "-z", "--no-renames", "--name-only", commit, tree]);
  return out.stdout.toString("utf8").split("\0").filter(Boolean).length;
}
