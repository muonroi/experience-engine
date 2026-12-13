# Learning from a reversed decision

This pilot uses the Shipd eight-column decision ledger in a trusted checkout. It works locally in Claude's main session. It is off until a person reviews specific cases. Existing project slugs, memory imports, confidence and remote ranking remain unchanged.

## Reproduce the review

Run from the checkout with the updated client installed. Use a dedicated worktree per role. Keep blind reviews in a separate checkout with no binding. The adapter skips events marked as subagents or sidechains. It cannot distinguish two unmarked roles sharing one worktree.

```sh
adapter="$HOME/.experience/src/decision-experience.js"
node "$adapter" scan challenges/example
node "$adapter" review challenges/example REVIEWED_KEY_1 REVIEWED_KEY_2
```

Inspect each proposed pair and the measured outputs it cites before selecting its key. The scanner checks for two kinds of links.

* A positive reduced-suite verdict was reversed by a failed base run. The later row cites the original ID, shares a patch identifier and names container evidence.
* A reading left variants unmeasured. A later container report names the expected table. Reconcile IDs before inferring coverage. Equal counts would still leave that check open.

These are claims in the repository. The scanner cannot independently verify container execution. It never runs a logged command. A review enables local advice for the selected cases. It grants no validation credit. New examples require another scan and review.

One binding per physical worktree pins the GitHub origin, task, applicable rule document and the two rows by digest. Renames, other owners, unexpected schemas, symlinked evidence, changed rules and ambiguous IDs fail closed. Appending unrelated rows preserves a reviewed pair. Review expires in 30 days. The 8 MiB cap applies per source file.

## What reaches the agent

Outside a control arm, PreToolUse checks the target of Write, Edit and common literal Bash appends. It can flag an unsupported solve, a reading-only classification, a freeze that skips rechecking changed inputs, or creation of a prepress checklist. These narrow patterns deliberately miss indirect shell scripts and unsupported formats. Guidance cites the earlier reversal or follow-up and the relevant E15 and E16 rules. A reminder records an attempted action only. The original intercept still has its normal telemetry and network behavior.

A pending check can return after compact or resume in the same session for up to 24 hours. The repeat window is 30 minutes per case and five minutes for repeated restores. Rebinding resets continuity. After reviewing the evidence, dismiss that session's pending checks using the ticket in its hint. Dismissal records no outcome. Disable removes the current binding.

```sh
node "$adapter" dismiss TICKET
node "$adapter" disable
```

The client stores private JSON under ~/.experience/decision-cases. It retains task paths, hashes, action categories and timestamps. Expired state files are inert. Source rows and prompts stay out of these files. This pilot does not backfill Qdrant.

## Evaluate

Run `node --test tests/runtime/decision-experience.test.js`. For a historical replay, limit availability to cases documented before the attempted action. Count relevant interventions before the first owner correction separately from later reminders. A replay on sessions used for rule design measures coverage. Only new independent decisions with reviewed evidence can establish impact on repeat errors.

## Recovery without an earlier hint

When a literal Python append to the bound ledger declares an OPEN evidence correction, the client can remember the newest row ID and a fingerprint of its claim for six hours. The supported shape is an array with an X-number, the date variable D, an optional generated time prefix and a statement explicitly identifying an unmeasured correction or E15 gap. The capture is silent. On compact or resume, the client checks the actual ledger again. It requires the same ID and fingerprint, an outstanding measurement field and no later CLOSED row explicitly referencing that ID. The pointer is consumed on delivery. This is a prompt to check later evidence. It cannot infer closure from an unrelated row or a successful command.

## Optional local observation

Add `--observe` after the task in the review command to keep the latest 64 timestamped event categories inside each session's local pending file. The categories are `hint_attempt`, `restore_attempt`, `open_intent` and `owner_signal`. The last is a heuristic for a short Vietnamese or English reminder about evidence or hard rules within 24 hours of a tracked action in that session. It is deduplicated for a minute. An owner signal can be a precaution. Silence does not imply success. No new prompt text is kept in the pilot state. Re-review without the flag to stop observation.

## Native Antigravity CLI and Claude receipts

The local AGY adapter uses the named group in ~/.gemini/config/hooks.json. Register src/agy-decision.js for PostToolUse (run_command, write_file, edit_file), PreInvocation and SessionStart. A matching completed tool queues a check. The next model invocation consumes it as a system message. This leaves permissions and existing hook groups alone. AGY conversation keys are separate from Claude. Only the same reviewed task is eligible. For blind work use a separate checkout. Unmarked roles in the same checkout may be indistinguishable. See [native hook contract](https://antigravity.google/docs/hooks/?tab=cli).

Claude can now use a reviewed local check when a remote intercept fails, subject to remembered experiment controls. From the bound checkout run `node ~/.experience/src/decision-receipts.js` to count actual context attachments in the newest Claude transcript since the current binding started. The pilot count requires both its title and a check ticket. A hook exit, a shell smoke test or an assistant quoting the hint does not count. A receipt does not establish use.

## Claude handoff at compact and resume

For an observed binding, the main Claude session checks the last 8 MiB of its own transcript for a successful Bash tool result paired with a literal printf append to the task ledger. The newest ledger entry must still be OPEN, ACTIVE or NO-BASIS with a nonempty measurement gap. The ID, date, destination and beginning of the claim must match the append within the previous 24 hours. This also recovers work recorded before installation. Dismissal prevents the same older event from restoring again.

The hook names the row, its status, where to check the measured basis and any recognized categories of pending work. A pending check or handoff takes priority over the generic project brief, leaving the separate profile intact. A changed task, missing or unreadable transcript, expired check, unrelated append or closed decision yields no new handoff. The ordinary brief remains the fallback. The receipt tool counts delivered handoffs as a subset of pilot attachments.

The OVH client uses the existing serverHookTimeoutMs override of 2200 ms inside the 2500 ms intercept deadline. The setting also affects other remote hook calls. The default for other clients remains 1200 ms. This gives responses more time and may increase waits when the server is slow. Compare actual successful callbacks and timeouts separately from local recovery.

## Context before selecting a replacement patch

The observed pilot has one additional path for a reviewed base regression. The agent compares two revisions of the same test patch and inspects the proposed revision's results, either together or in two successful tool calls. An explicit request to choose that revision in Vietnamese or English can supply the goal in place of the comparison. Results activity is still required. Only an ACTIVE eight-column printf append to the bound ledger that names the replacement, reports a measured basis and lists solve rate on that revision as pending can trigger this check. The advice separates suite success from solver evidence. The hook makes no judgment about the choice.

Claude looks back up to 15 minutes, 32 completed calls and 8 MiB in its own main transcript, stopping at a new user turn. It checks literal task paths or its own scratchpad. AGY uses task paths from PostToolUse and delivers on the next invocation. A new owner prompt clears cached activity. The optional local state holds revision hashes, timestamps and scope labels. No additional remote query is made. Existing case review, experiment exclusions, cooldown and dismissal apply.

Coverage is deliberately narrow. Different file layouts, unrecognized shell syntax, pending measurements on another revision and missing history can all yield silence. Successful tool completion only shows an inspection attempt. Measure actual hint delivery and subsequent evidence or owner corrections separately.

## Shipd evidence reminders and local audit

The two existing project entrypoints run `src/evidence-rules.js` with an administrator-selected absolute checkout and the SHA-256 of the reviewed decision checker. They pass native JSON on stdin. The signed rules remain authoritative. These project reminders are independent of the learned-hint experiment. No model or network call is added.

Each eligible Claude prompt or first AGY invocation checks each marked ledger with the existing checker. A clean ledger stays quiet. Changed flags interrupt immediately with row identifiers. Unchanged issues and repeated topic reminders have a 30-minute cooldown. Checker failure is visible and never reported as a clean result. Revalidate the pin after changing the checker. One short orientation appears on the first ordinary turn and again after a recognized session resume or Claude compaction. Background XML notifications cannot request advice. AGY requires a single matching workspace. An internal AGY summary without a SessionStart event does not rearm the orientation.

Partner claims, worker behavior and release decisions have separate prompts. The reviewed pilot additionally checks literal publications to the project channel, before a Claude action or on the next AGY invocation. The previous decision and handoff checks retain priority. The local session files use hashed names. They hold timestamps, a digest of current issues and bounded rule labels. A pulse records adapter execution only.

From the checkout, run the following with local session prefixes and a Unix timestamp in seconds.

```sh
python3 ~/.experience/tools/decision-audit.py --since "$START" --claude "$CLAUDE_PREFIX" --agy "$AGY_PREFIX" --profile p0011
```

The audit reads main Claude JSONL attachments and the observed AGY SQLite step format in read-only mode. Messages, tool inputs and output stay on the host. Compare the two agents over the same time window. Timestamps for the latest policy check and AGY adapter call describe current state regardless of the historical cutoff.

* Receipts require a recorded context attachment or injected system step. A pulse alone does not establish delivery.
* The first new receipt within ten minutes after compaction is a timing signal. Inspect the original pending item to establish recovery. Handoffs are counted separately.
* A repeated rule on a different flagged row is a review candidate. Historical backlog and shared ledgers can produce these signals without a new mistake by the current agent.
* The offline command count is deliberately conservative. It looks for successful tool events containing explicit offline container launches and base or new test modes. A command after a hint within 30 minutes and before a detected owner reminder is counted once per hint. A shell exit cannot demonstrate that the test passed, that the input matched, or that the agent verified independently. Check raw measurements and the corresponding ledger rows before claiming prevention.
* Owner reminders use a narrow language heuristic. AGY interactive history can miss scheduled or remote input. Neither a zero count nor replay on design sessions proves effectiveness.

### Resuming AGY with empty workspace metadata

On the OVH CLI 1.5.30 the resumed main conversation supplied an empty cwd and an empty workspacePaths array for both PreInvocation and PostToolUse. The hook's own working directory was outside the project. For that exact shape, the Linux adapter checks the direct parent against the installed AGY executable, its UID, the selected conversation ID and the profile's actual conversation artifact directory. Only then does it take the parent working directory. Conflicting metadata, a mismatched conversation or a missing parent leaves the hook silent. If a CLI self-update replaces the active binary, the fallback needs a fresh process matching the installed file.

The adapter can now record a timestamp for an unexpired observed binding before the first policy turn. Check adapter_last_seen_ms, last_rule_check_ms and actual receipts separately. PreInvocation runs the policy on invocation zero. Later invocations and PostToolUse can move the adapter timestamp even when no policy check is due.

## Codex decision checks on the EE checkout

The thin client reports Codex source platforms as codex-macos, codex-linux, codex-wsl or codex-windows. The outcome classifier still treats Codex Bash text as unknown. PreToolUse places ranked advice and local checks in model context for identified Codex sessions. A generic keyword nudge stays in the UI. The check does not grant or deny tool permissions. Existing experiment controls suppress passive output.

In a main Codex thread at the physical EE repository root, review this document and the outcome pairing section of docs/recall-quality.md. Then run the following commands separately.

~~~sh
node ~/.experience/src/codex-decision.js enable
node ~/.experience/src/codex-decision.js audit
~~~

The local binding pins this checkout, GitHub origin, both documents and the two check texts for 30 days. It does not bind other repositories. A separately reviewed Shipd worktree can use its own decision adapter. Codex never reads a Claude transcript for recovery.

* The delivery check is triggered by the direct audit invocation above. The outcome check is triggered by invoking node tools/exp-pretool-audit.js. Compound commands, mentions in pasted text and unrelated commands do not activate these checks.
* A pending ticket survives compact or resume for one day, with five minutes between recovery attempts. An explicit verdict retires it. The same decision has a 30-minute cooldown. The local window holds up to 32 tickets. The client stores timestamps, rule labels, random tickets and explicit verdicts. It does not store commands, tool output or transcript text in this state.
* The audit streams the current thread's local rollout, joining the exact check and ticket only in developer messages. Output from the tool itself and assistant echoes do not count. A developer message can appear after the triggering tool finishes. Read the audit again before interpreting a missing receipt. A handoff is counted separately.
* After reviewing evidence, run node ~/.experience/src/codex-decision.js applied TICKET or use ignored in place of applied. These are explicit assessments, never automatic labels based on exit status. They require a matching recorded receipt. Neither counts as verified mistake prevention or an update to global confidence.

### Reviewed nested checkouts

For a clone whose origin name differs from the directory, verify the remote owner,
Git root and legacy point provenance first. Add an identical entry to
`projectCheckouts` in the client and serving operator's EE config. For example

```json
{"projectCheckouts":[{"root":"/home/operator/pool/tasks","slug":"task","legacy":"tasks"}]}
```

This allows passive retrieval of consistently tagged legacy points under that
absolute checkout when the request already names the canonical project.
Active recall and strict project queries retain their own contracts. Points
are mapped in memory. Exclusions for either name still apply. Recovered action
matches prove eligibility alone. No historical hits or feedback are rewritten.
Remove the entry on both sides if the checkout moves or changes origin.

Run `node tools/exp-checkout-audit.js task tasks` on the brain to count suppressed
points whose latest reason was wrong_repo. Missing or truncated context cannot
establish a mistake. Other reasons may overlap the context counts.
The report is bounded to fewer than 512 points per project per tier.

AGY publication detection also accepts literal channel assignments and dated
heredocs. Only a complete supported sequence is handled by this additional path.
No shell is run. AGY still queues advice after a tool for its next invocation.

If a Bash command selects the reviewed root but mixes unresolved variables or
outside paths, EE abstains. The hint stays hidden, the pending record ages out
normally, and this interaction contributes neither a hit nor an unused vote.

### Revision evidence and AGY retrieval

With an active observed binding, run the following in its Git root after reviewing
the origin, cases, and task. The optional remote flag requires a matching
`projectCheckouts` entry and the installed remote client.

```sh
node ~/.experience/src/decision-experience.js continuity challenges/<task> --agy-remote
node ~/.experience/src/decision-experience.js continuity challenges/<task> --off
```

The first command enables the pilot. The second disables that extension while
preserving the underlying review. Re-enabling starts fresh. The binding expiry
and the original review keys still apply. A newly reviewed binding is opt-in again.

The extractor reads the most recent two ledger decisions. It looks for a measured
candidate selection with an outstanding solve rate and a measured full check on
that revision with distinct artifact hashes, mixed results and a remaining rate
question. Both must still be active with rollback conditions. This is evidence
recorded in the ledger. It does not establish which run produced which result.
A new row, stale source or changed review invalidates recovery. No point is
created in Qdrant. A scoped comparison may arm a silent check. A matching
decision may receive the two row numbers, revision and check to perform.
Tickets expire after a day. Use the normal dismiss command to retire a ticket.

AGY post-tool observations run after a successful call. The next PreInvocation
can supply context. On this CLI, a new step of type 23 indicates compaction.
Only the step index in the current conversation database is read with a short
read-only query while a check is pending. Missing Python, an unreadable database
or the first observed index cannot prove a new compact. Explicit session resume
still works. The decision audit separately counts revision and project receipts.

Remote AGY retrieval uses the passive intercept endpoint with a fixed selection
or measurement topic, conversation identifier, project, root and ledger path.
No command, ledger prose or user input is sent by this path. A topic expires
after two minutes, with a 30-minute per-session query cooldown and a network budget of at most 2.05 seconds. The client timeout and the remaining time within 2.45 seconds of adapter entry can shorten this budget. The client checks tags and the returned line, and injects at
most one short in-project suggestion. Server exposure accounting precedes
client checks. Use native project receipts to count actual attachments.
