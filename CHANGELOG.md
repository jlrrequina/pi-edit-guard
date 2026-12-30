# Changelog

## Unreleased

## 0.3.5 — 2026-12-30

- **Security: [GHSA-8m4j-239q-fh4c](https://github.com/jlrrequina/pi-edit-guard/security/advisories/GHSA-8m4j-239q-fh4c).** On π 1.11 and later, the freshness rule let a write through to an unread or changed file whose path starts with `@` or holds a Unicode space (`@types/global.d.ts`, `会議　メモ.md`). π 1.11 takes such a path as written. The guard still dropped the `@` and made the space a plain one, as π did before, so it checked another file than the one that `edit` and `write` changed. `/undo` did not restore such a file when it was ignored or outside the root. Also since π 1.11, `edit` finds a file by another spelling of its name, as `read` does (a curly apostrophe, NFD accents, a narrow no-break space before AM/PM), and the guard did not check that file. The guard now follows the rules of the π it runs in. π 1.10 and earlier are not affected.
- Tested with π 1.12.0. The tests now run on `@earendil-works/pi-coding-agent` and `@earendil-works/pi-ai` 1.12.0 (0.3.4 was tested on 1.7.0) and pass, the run inside a real π session included. The oldest supported π is still 1.2.0.

## 0.3.4 — 2026-12-02

- Fixed: a snapshot failed when it ran at the same time as retention of the same store. Retention runs after each run's snapshot and at session start. When it drops a checkpoint (from run `keepRuns` + 1 of a session on, or an expired one), it runs `git repack` and `git prune`, and these remove empty object directories. A snapshot's `git write-tree` or `git commit-tree` that wrote into such a directory at the same moment failed: the run was not covered (`edit-guard: snapshot failed (git write-tree failed (exit 128): error: unable to create temporary file: …); this run cannot be undone.`), or `/undo` failed. Now a snapshot waits until retention of its store in the same π process has finished. When retention in another π process causes the failure, the snapshot writes again, up to two times.

## 0.3.3 — 2026-12-01

- Tested with π 1.7.0. The tests now run on `@earendil-works/pi-coding-agent` and `@earendil-works/pi-ai` 1.7.0 (0.3.2 was tested on 1.5.2) and pass, the run inside a real π session included. The oldest supported π is still 1.2.0. The extension code did not change.

## 0.3.2 — 2026-11-22

- Tested with π 1.5.2. The tests now run on `@earendil-works/pi-coding-agent` and `@earendil-works/pi-ai` 1.5.2 (0.3.1 was tested on 1.5.0) and pass, the run inside a real π session included. The oldest supported π is still 1.2.0. The extension code did not change.

## 0.3.1 — 2026-11-14

- Tested with π 1.5.0. The tests now run on `@earendil-works/pi-coding-agent` and `@earendil-works/pi-ai` 1.5.0 (0.3.0 was tested on 1.3.0) and pass, the run inside a real π session included. The oldest supported π is still 1.2.0. The extension code did not change.

## 0.3.0 — 2026-10-27

- **Checkpoints expire after `storeMaxAgeDays` in every session, and the default is 7 days (was 30).** Before, retention trimmed only the session that took a checkpoint. The checkpoints and journals of earlier sessions stayed as long as their store was in use, so the store of a project you use every day grew without bound. Now a checkpoint older than `storeMaxAgeDays` is deleted with its journal and the objects only it held: at session start in every store, and after each run in the current one. `keepRuns` still caps each session, and stores unused for `storeMaxAgeDays` are still deleted. The first session after the update deletes the checkpoints older than 7 days; set `storeMaxAgeDays` to keep more.
- Fixed: a project that contains π's agent directory (one that versions `~/.pi/agent` in git) snapshotted the stores. Each snapshot copied every store, its own packs included, into its store: one such store reached 1.2 GB with a single checkpoint. An `/undo` in that project could also rewrite or delete store files. Now the stores are never staged, entries an earlier version staged leave the next snapshot, a restore never writes inside the stores, and `stores/.gitignore` keeps them out of the project's git. To get the space back at once, delete that project's store under `~/.pi/agent/pi-edit-guard/stores/` (its `ROOT` file names the project).
- Fixed: a file that an ignore rule matched after a snapshot took it (a new `.gitignore` line, an `exclude` pattern) stayed in every later snapshot, and each change to it was stored again. It now leaves the next snapshot, as the documented domain says. So a new `exclude` pattern shrinks a store once the checkpoints that hold the file expire. `/undo` restores such a file from the checkpoints that hold it, and leaves it alone when it has not changed.
- Fixed: `/undo` of an earlier run did not restore an ignored file that only a later checkpoint held, after a shell deleted it.

## 0.2.0 — 2026-10-22

- **Bundled Agent Skill** `edit-guard` (`/skill:edit-guard`). The model loads it on demand to explain each `edit-guard:` message and what to do, and to point you to `/undo` when you ask it to revert its work, instead of running `git checkout`, `git stash` or `git reset`. It documents every command and configuration key. The `pi` manifest declares it, so the π catalog lists the package as an extension and a skill.
- **OpenSSF.** The README shows the OpenSSF Scorecard badge. `.github/security-insights.yml` gives the project's security facts in the OpenSSF Security Insights 2.2.0 format, validated against the official schema. `.bestpractices.json` holds the evidence for 65 of the 67 OpenSSF Best Practices "passing" criteria and 22 of the 24 Baseline level 1 controls; bestpractices.dev reads it to fill in the badge application.
- **Discoverability.** A landing site at <https://jlrrequina.github.io/pi-edit-guard/> with Open Graph and Twitter cards, `SoftwareApplication`, `SoftwareSourceCode` and `FAQPage` structured data and a sitemap, published by a pinned Pages workflow. `llms.txt` (llmstxt.org format) in the package and on the site. A cover image for the π catalog, the README and link previews. A README tagline, badges, an FAQ and links; more npm keywords; the npm homepage is the site.
- Fixed: the README linked `CONTRIBUTING.md` and `SECURITY.md` relatively. The π catalog resolves relative links against the published package, which does not contain those files, so both links returned 404. They are absolute now, and a test rejects a relative link to a file that is not published.
- Tests guard the metadata: π's loader accepts the skill, and the skill documents every command, message and configuration key; the FAQ is the same in the README, the site and its structured data; the site, the sitemap and the Pages workflow agree; `llms.txt`, the Security Insights file and the Best Practices answers link only to files that exist; the tarball smoke test requires the skill and `llms.txt`.

## 0.1.0 — 2026-10-22

First release.

- **Freshness.** `edit` and `write` (and `lsp_fix` with `write: true`, when installed) are blocked on an existing file unless the agent's last read of it is still in the model's context and the file's content hash still matches: "exists but was not read in this context" or "changed since you read it (call #N)". New files pass. Paths resolve exactly as π's tools resolve them, through symlinks. Observations are stored in the session and rebuilt from π's projection on resume, fork, `/tree`, compaction and context edits.
- **Snapshots and `/undo`.** Before the first call of a run that can change files, the project root is snapshotted into a private git store under `~/.pi/agent/pi-edit-guard/` (never the project's `.git`), with a persistent private index and packed objects. The first snapshot of a root runs in the background from the session's first prompt. Write-tool targets the snapshot does not hold (ignored files, files outside the root) are journaled. `/undo [n | pre-undo-<k>] [--yes]` previews and restores content, executable bits, symlinks and the case of names exactly (also on case-insensitive file systems), deletes files created since, and makes a pre-undo checkpoint first, so an undo can be reversed. `/checkpoints` lists the checkpoints. Retention keeps 20 runs per session; stores unused for 30 days, or whose project was deleted, are removed.
- **Loop breaker.** A third identical call with nothing changed in between is blocked for tools that depend only on the files and flagged for the rest; a command that fails again after changes gets a notice from the second failure. Blocked calls, also those blocked by another extension, do not count as changes.
- **Windows.** Works on Windows with Git for Windows (which "Git Bash only" installs leave off the `PATH`). Symlinks restore with the type of their target; without Developer Mode or administrator rights the `/undo` preview names the symlinks it cannot restore. Files held open by a virus scanner or an indexer are retried, and read-only files are replaced. Directory junctions are not followed into the snapshot.
- `/guard` reports the coverage and switches each part on or off for the session; `~/.pi/agent/pi-edit-guard/config.json` configures the tool classes, limits and retention; `PI_EDIT_GUARD_DEBUG=1` logs every decision.
- Tested on Linux, macOS and Windows with a property test (300 random trees and mutations per run, with and without git, case-only renames included, restore and redo exact), integration tests against π's session manager and tools, a run inside a real π session (SDK, faux model, codemode), a live `pi -p` run, and on nine public repositories (`npm run corpus`).
