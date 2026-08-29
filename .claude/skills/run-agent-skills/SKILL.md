---
name: run-agent-skills
description: Build, run, validate and drive the agent-skills Claude Code plugin — run the skill validator, exercise the SessionStart / simplify-ignore / sdd-cache hooks with real payloads, and test the plugin marketplace install. Use when asked to run, start, test, validate, smoke-test or verify agent-skills, its hooks, or its plugin manifests.
---

# Running agent-skills

This repo is a **Claude Code plugin**, not an application. There is no server,
no binary, and no UI — so "running it" means running the three things Claude
Code itself runs:

1. `scripts/validate-skills.js` — content validator over `skills/*/SKILL.md`
2. `.claude-plugin/*.json` — manifests read by the `claude plugin` CLI
3. `hooks/*.sh` — **stdin-JSON programs** Claude Code spawns during a session

(3) is the real runtime surface and the part nothing else covers end-to-end.
The hooks read a JSON payload on stdin and signal through **exit codes and
filesystem side effects**, so they are driven by piping payloads at them and
inspecting what changed.

`.claude/skills/run-agent-skills/driver.mjs` does exactly that. **It is the
primary way to run this project.**

All paths below are relative to the repo root.

## Prerequisites

Everything needed is already present on a standard Ubuntu image with Node 20+:

```bash
node --version    # v22.22.2 — needs >= 18 (driver uses ESM + node: imports)
jq --version      # jq-1.7  — REQUIRED by every hook except session-start
curl --version    # needed by sdd-cache-{pre,post}.sh
```

If `jq` is missing:

```bash
apt-get update && apt-get install -y jq
```

`jq` is a hard dependency of `simplify-ignore.sh` (exits 1 without it) and a
soft one of `session-start.sh` (degrades to an INFO message). The plugin
install checks additionally need the `claude` CLI:

```bash
npm install -g @anthropic-ai/claude-code
```

No build step. Nothing to compile, bundle, or install — the plugin is markdown
and shell scripts.

## Run (agent path)

```bash
node .claude/skills/run-agent-skills/driver.mjs hooks
```

Commands:

| Command    | What it does |
|---|---|
| `hooks`    | **default** — drives all four hook scripts through full lifecycles, then runs the repo's own hook tests |
| `validate` | `scripts/validate-skills.js` + `claude plugin validate .` + manifest path checks |
| `install`  | marketplace add → install → uninstall → remove round-trip (mutates `~/.claude`, cleans up after) |
| `all`      | all three |

Flags: `--verbose` echoes every payload and raw hook output; `--keep` leaves the
sandbox project on disk so you can inspect cache state.

Verified output on this container:

```
$ node .claude/skills/run-agent-skills/driver.mjs all
PASSED  51 passed, 0 failed

$ node .claude/skills/run-agent-skills/driver.mjs hooks
PASSED  36 passed, 0 failed

$ node .claude/skills/run-agent-skills/driver.mjs validate
PASSED  10 passed, 0 failed
```

Exit code is 0 only if every check passed. The driver builds its own throwaway
project under `$TMPDIR` for each run, so it never touches your working tree.

### What the driver actually proves

The interesting one is the `simplify-ignore.sh` lifecycle, which no unit test
covers end-to-end. The driver writes a fixture with a guarded block, then:

- fires `PreToolUse Read` → asserts the block is **gone from disk** and replaced
  by a `BLOCK_<hash>` placeholder carrying the ignore reason
- edits the *filtered* file (simulating the model)
- fires `PostToolUse Edit` → asserts the block stays hidden
- fires `Stop` → asserts the block comes back **verbatim** *and* the model's
  edit survives

That last assertion is the whole point of the hook, and it passes.

## Driving a single hook by hand

Each hook is just a program that eats JSON on stdin. To poke one directly:

```bash
# SessionStart — prints the meta-skill injection payload on stdout
bash hooks/session-start.sh | jq -r '.priority, (.message | length)'
# => IMPORTANT
# => 9431

# simplify-ignore — hide a guarded block (REWRITES THE FILE IN PLACE)
printf '{"tool_name":"Read","tool_input":{"file_path":"/abs/path/app.js"}}' \
  | CLAUDE_PROJECT_DIR=/abs/project bash hooks/simplify-ignore.sh

# restore everything (Stop is signalled by OMITTING tool_name)
printf '{}' | CLAUDE_PROJECT_DIR=/abs/project bash hooks/simplify-ignore.sh

# sdd-cache — warm hit exits 2 and writes the cached body to STDERR
printf '{"tool_input":{"url":"https://registry.npmjs.org/left-pad","prompt":"x"}}' \
  | CLAUDE_PROJECT_DIR=/abs/project bash hooks/sdd-cache-pre.sh
echo $?   # 0 = let the fetch through, 2 = served from cache
```

`CLAUDE_PROJECT_DIR` decides where state lives:
`$CLAUDE_PROJECT_DIR/.claude/.simplify-ignore-cache` and
`$CLAUDE_PROJECT_DIR/.claude/sdd-cache`. It defaults to `.` / `$PWD`, so
**always set it explicitly** or you will scatter cache dirs into whatever
directory you happened to be in.

## Repo's own tests

```bash
bash hooks/session-start-test.sh      # => session-start JSON payload OK
bash hooks/simplify-ignore-test.sh    # => Results: 21 passed, 0 failed
```

`simplify-ignore-test.sh` is **not executable** (mode 644) — invoke it with
`bash`, not `./`. It tests `filter_file` in isolation by `eval`-ing the function
out of the hook with `sed`; it never runs the hook as a program, which is why
the driver's lifecycle pass matters.

## Gotchas

- **`claude plugin validate .` only validates the *marketplace* manifest.** It
  prints `Validating marketplace manifest: .claude-plugin/marketplace.json` and
  never reads `.claude-plugin/plugin.json`. A broken `agents[]` path there
  passes CI. The driver's `validate` command checks those paths itself.

- **`claude plugin install` does not test your local changes.** The marketplace
  entry declares `source: {source: "github", repo: "addyosmani/agent-skills"}`,
  so installing pulls *from GitHub* even though the marketplace was added from
  `./`. On this container it installed **v0.6.8 @ `d2c37ef` with 25 skills**
  while local `HEAD` was `d187883` with **24 skills**. The install proves the
  manifests are well-formed; it proves nothing about your working tree.

- **There are two `plugin.json` files.** Root `plugin.json` (version `1.0.0`) is
  vestigial. The one that matters is `.claude-plugin/plugin.json`, which carries
  the `commands` / `skills` / `agents` wiring and has **no version field**.

- **`Stop` is detected by the absence of `tool_name`, not by
  `hook_event_name`.** The dispatch is literally `if [ -z "$TOOL_NAME" ]`. So
  `{}`, `{"hook_event_name":"Stop"}`, and any malformed payload that fails to
  parse a `tool_name` **all trigger a full restore** of every backed-up file.

- **`simplify-ignore.sh` mutates real files in place.** After a `Read` payload
  the guarded block is genuinely gone from disk; the original lives only in
  `$CLAUDE_PROJECT_DIR/.claude/.simplify-ignore-cache/<id>.bak`. If a session
  dies before `Stop` fires, the file stays filtered. Recover with the `Stop`
  payload above, or copy the `.bak` back by hand.

- **The `sdd-cache` hooks are useless against an origin with no validators.**
  There is no TTL by design — an entry without `ETag` or `Last-Modified` is
  never cached, and a warm entry is only served on a real `304`. `example.com`
  is **403 through this container's proxy**; `registry.npmjs.org` serves both
  validators and is what the driver uses. Override with `DRIVER_CACHE_URL`.

- **A cache hit is `exit 2` with the body on *stderr*.** That is the Claude Code
  convention for "block this tool call and give the agent this instead" — not an
  error. Do not treat a non-zero exit from `sdd-cache-pre.sh` as a failure.

- **`jq` is on `/usr/bin`, so trimming `PATH` will not reproduce the jq-less
  fallback.** You need a curated bin dir with `jq` genuinely absent; the driver
  builds one out of symlinks to test that branch.

- **CI runs `node scripts/validate-skills.js` but the repo has no `npm test`.**
  `package.json` does not exist. Don't reach for `npm`.

## Troubleshooting

| Symptom | Cause / fix |
|---|---|
| `error: missing jq` on stderr, exit 1 | `simplify-ignore.sh` hard-requires jq. `apt-get install -y jq`. |
| `session-start.sh` returns `"priority": "INFO"` with a jq message | jq not on `PATH`. Same fix — the hook is degrading on purpose. |
| Guarded block vanished from a source file and never came back | A `Read` payload fired without a matching `Stop`. Run the `printf '{}' \| ... simplify-ignore.sh` restore above with the same `CLAUDE_PROJECT_DIR`. |
| `sdd-cache` checks skipped: "origin sent no ETag/Last-Modified" | Network blocked or the URL sends no validators. Set `DRIVER_CACHE_URL` to a reachable URL that does. |
| `sdd-cache-pre.sh` exits 2 and you expected 0 | That's a cache hit, working as designed. Clear it: `rm -rf $CLAUDE_PROJECT_DIR/.claude/sdd-cache`. |
| Hooks appear to do nothing at all | You piped nothing on stdin. With a TTY on stdin the hooks set `INPUT="{}"` and no-op — and for `simplify-ignore.sh` that empty input is a *restore*, not a no-op. |
| `claude plugin install` fails on git auth | CI works around it with `git config --global url."https://github.com/".insteadOf "git@github.com:"`. |
| Marketplace already exists on re-run | `claude plugin marketplace remove addy-agent-skills`, then re-add. |

To debug the cache hooks, they have a built-in log:

```bash
SDD_CACHE_DEBUG=1 ...    # or: touch $CLAUDE_PROJECT_DIR/.claude/sdd-cache/.debug
cat $CLAUDE_PROJECT_DIR/.claude/sdd-cache/.debug.log
```

## Human path

There isn't a meaningful one. You "run" this plugin by installing it into
Claude Code and starting a session:

```bash
claude plugin marketplace add ./
claude plugin install agent-skills@addy-agent-skills --scope user
```

Then the `SessionStart` hook injects the meta-skill and the 24 skills become
available as `/spec`, `/plan`, `/build`, `/test`, `/review`, `/ship`, etc.
Remember the caveat above: that installs the **published GitHub version**, not
your checkout. To exercise local changes, run the driver.
