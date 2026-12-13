# Recall quality measurement

Run these tools on the machine that owns the logs. Keep logs and labels outside
the repository. The commands only read explicit local files and print aggregate
JSON. The examples use synthetic IDs.

## Inspect the window

```sh
node tools/exp-recall-quality.js inventory activity.jsonl.1 activity.jsonl
```

Pass only files that exist, once each. The server rotates its activity log.
Record the time range and revision alongside results. Inventory excludes
`probe:true` and `ee-smoke-` sessions. Other diagnostics may still appear.
Count malformed lines separately. For a damaged source, identify the affected
window and validate a separate input copy before review. Preserve the original.

- `empty` counts all zero-entry calls, including older events and unavailable retrieval.
- `completedEmpty` counts zero-entry calls among completed searches with new telemetry.
  A null rate means there is no denominator.
- `legacy` events lack reliable display order. `surfacedIds` follows API collection
  order. Only `displayedPrimary` gives the final rendered order of primary lessons.
  Graph additions are outside this metric.
- `retrievalMs` covers the server retrieval call. Measure client round trips separately.
  Completed retrieval can still include a degraded search leg.
- The log stores at most 200 query characters. Exclude incomplete or ambiguous
  questions from relevance judgments unless independent evidence resolves them.

## Grade a fixed sample

Separate development and held-out groups by session, intent and time. Deduplicate
near-identical questions within groups. Before inspecting the order returned,
review the question against the authorized corpus available at that time. Verify
a lesson existed and was valid for the task. Keep uncertain labels as unknown.
A positive feedback event or a matching project alone cannot establish relevance.

Use one JSON object per line. Bind a label to the exact timestamp, project and
strict flag. Never include query text or session identifiers in the labels file.
For example, the following two labels describe an answerable question and an
uncertain one.

```jsonl
{"ts":"2026-01-01T00:00:00.001Z","project":"demo","strict":true,"label":"answerable","expected":[{"collection":"experience-selfqa","id":"one"}],"scopes":[{"collection":"experience-selfqa","id":"one","scope":"same"}]}
{"ts":"2026-01-01T00:00:00.002Z","project":null,"strict":false,"label":"unknown","expected":[]}
```

Use `unanswerable` with an empty expected list only after verifying there is
no valid answer. Optional scope labels are same, foreign, global or unknown.
Use full IDs and collection names. Classify scope independently of relevance.

```sh
node tools/exp-recall-quality.js review labels.jsonl activity.jsonl.1 activity.jsonl
```

Review rejects missing, duplicate, failed, smoke, mismatched or legacy joins.
Only selected labels enter the report. Report sample coverage using inventory.
For already assembled cases, use `score cases.jsonl` with the schema at the
top of the script. That mode trusts the supplied result order.

Hit@3 and Hit@5 count answerable cases with at least one target in the first
three or five primary slots. Duplicates consume slots. False empty means that
an answer exists and the result is empty. The no-answer return rate has its
own denominator. Inspect unknown scopes alongside wrong-project rates.
Strict violations are counted across all slots.

## Interpreting diagnostics

`exp-recall-scope.js` compares project tags, including legacy fields, against
a supplied authorized snapshot. Its top five on legacy logs are API positions
only. A different tag can still be relevant in broad mode. Current metadata
cannot prove historical access or relevance.

`exp-recall-shadow.js` compares two injected replay functions on the same cases.
Use a separate process with blocked writes, identical authorization, time filters
and strict post-checks. Report retrieval legs separately. More candidates or a
higher nonempty rate alone cannot justify changing production thresholds.

## Comparing active confidence in shadow mode

For active requests with a project, the server evaluates a second decision
on the same ordered candidates. It records only version, count and the first
five primary identities in `confidenceShadow`. The real list still drives
the HTTP response and all feedback. The trial runs after retrieval and uses
the same format, budget and deduplication rules. It does not expand the graph.

Version 1 retains base confidence if a validated, matching self-QA lesson
falls below the minimum through the hit multiplier alone. It requires at least
one validated hit, no rejection, ignore, unused or negative evidence and
consistent project tags. A dense candidate needs cosine ≥0.60. A lexical-only
candidate needs two distinct whole terms of four or more characters shared
with the trigger or solution, at least one six characters long. Project tokens
are excluded. These are experimental thresholds and need independent validation.

```sh
node tools/exp-recall-quality.js compare labels.jsonl activity.jsonl.1 activity.jsonl
```

Choose labeled events with both lists. Use the same independent labels for
both arms. Include scope judgments for the union of their first five entries.
Comparison limits **both** arms to five slots, including strict scope checks.
Run `review` separately to inspect every visible slot in the control.
Missing or malformed pairs invalidate the comparison. `hit3Changes` and
`hit5Changes` count gains and losses separately among answerable cases.
Inspect no-answer regressions before considering any rollout. The optional
`shadow` section of `inventory` counts paired events and list changes without
labels. An extra answer may be wrong. Exclude operator diagnostics.

## Serving Active Recall V1

The API service reads `EXPERIENCE_ACTIVE_RECALL_CONFIDENCE` from its process
environment. Set it to `v1` and restart the service to serve the evaluated
list for active requests with a project. Unset it or set it to `shadow` and
restart to restore baseline serving. Request bodies cannot select the mode.
Passive hints and active requests without a project keep their prior behavior.

When V1 is served, the activity row has `confidenceServed: "v1"` and the
previous policy's count and first five identities in `confidenceBaseline`.
The displayed primary list and surface counters always reflect what was served.
The HTTP response schema is unchanged. If evaluation fails, the request uses
the original list and is excluded from paired evaluation.

For compatibility, the `compare` output calls the original policy `control`
and V1 `shadow` regardless of which one served the request. The same direction
applies to inventory changes. Use `review` to grade the actual served list.
Separate periods before and after activation when analyzing feedback effects.

### PreToolUse diagnostics

A client risk reminder and a retrieved lesson are separate events. For a successful
empty interception outside the control arm, the hook filters references such as
the recall helper, test filenames and simple documentation searches. It leaves
unrecognised actions eligible for a reminder. Repeating an identical command in
the same session, working directory and tool with the same topic has a five-minute
cooldown, measured from the first reminder. Cross-repo warnings and selected
destructive commands bypass it. The cache contains empty files named by digest
under ~/.experience/tmp/pretool-risk. An unwritable cache allows reminders.
The client debug event named `risk_gate` counts `mention`, `repeat` and `emit`.
An emitted message does not prove the user saw or used it.

For passive tool calls the server adds numeric `preTool` counters to
`intercept/search_done` in the activity log. Compare retrieved candidates with
ranked candidates after scope, source deduplication and probation selection.
Relevance losses are grouped by wrong_repo, wrong_language and wrong_task.
After noise suppression, compare formatInput with confidenceRejected,
scoreRejected and formatted. The remainder includes other integrity and safety
filters. Counts use the first failing check. Budgeted lines are primary lines
only. SessionRemoved counts both deduplication passes after graph expansion.
Use surfacedCount for the final primary results. Exclude smoke sessions and
report the number of distinct sessions alongside event totals. Neither a low
display rate nor a high repeat rate alone measures relevance.

### Pairing PreToolUse with outcomes

Run `node tools/exp-pretool-audit.js ~/.experience/activity.jsonl.1 ~/.experience/activity.jsonl`
on the log owner. Pass just the current file if there is no rotated file.
To isolate a release window, supply complete JSONL records for the interval on stdin with `-`.
The tool outputs aggregates only. Smoke sessions prefixed `ee-smoke-` and
marked probes are excluded. The scope digest comes from the brain's configured
user. Analyze independent installations separately.

Pair on scope, normalized runtime, session and tool-use ID. Require the tool and
input hash to agree. Quarantine contradictory records and collapse identical
retries. Never attribute a result by timestamps or the shared suggestions file.
The session count includes only rows with usable keys.

* uniqueJoinRate divides unambiguous pairs by all keys with both events.
* coverage also includes unmatched pre calls and pre rows with missing keys in
  the denominator. Old logs can dominate this metric after an upgrade.
* strictCoverage counts explicit ok or fail outcomes among unambiguous pairs.
  Text-only results stay unknown. A zero exit code cannot establish hint quality.
* withResult counts paired server search results. Inspect client risk_gate
  decisions separately. A server result cannot prove display or acceptance.

The search log omits read-only shortcuts, holdout control and aborted requests.
The noPre count can therefore include expected skips as well as dropped telemetry.

### Project-scoped PreToolUse baseline

Set EXPERIENCE_PRETOOL_SAMPLE=v1 on the brain to add a bounded candidate
snapshot to eligible search_done records. Unset it to stop recording. This
uses the serving request's existing search scores. It makes no second embedding
call, emits no additional lesson, and does not persist vectors or solution
text in the snapshot. The surrounding activity record still contains its
existing query and session fields. Keep all logs and review files private.

Each sample contains at most 16 primary candidates after scope, relevance,
noise, confidence and integrity checks, before the display-score floor and
budget. The current retrieval allocation is 2 + 3 + 10, so 15 is the practical
maximum with dense search alone. Lexical-only and graph-only candidates are
excluded. Each ref is the first 32 hex digits of SHA-256 of the JSON array
[scope digest, canonical project, collection, full point ID, sanitized solution].
A changed solution invalidates the previous ref. Resolve references only inside
the owning project against authorized data. A ref grants no read access.

Run on the log owner, passing the same immutable input files for each step.

```sh
node tools/exp-pretool-baseline.js activity.jsonl
node tools/exp-pretool-baseline.js --review activity.jsonl
node tools/exp-pretool-baseline.js --labels reviewed.jsonl activity.jsonl
```

The reader counts malformed activity records and skips them. Invalid label files
stop the evaluation. The blind review index is JSONL. Keep caseId and add split (train, validation or
test) and expected (the independently verified ref, NO_HINT or UNKNOWN). Match
a case to its original action by timestamp and session on the owning machine.
Reviewers need the action and authorized source lessons, not just the refs.
Do not show the original decision or scores to reviewers. Use UNKNOWN when
evidence is incomplete. A correct ref absent from the pool is a retrieval miss.
Never assign NO_HINT merely because the pool is empty or an action succeeded.
Use separate sessions and non-overlapping time windows for the three folds.

Observed measures the actual first line. OUT_OF_POOL cases are counted and
excluded from paired metrics. Cosine and effective are diagnostic top-one
rankings on the same frozen pool and abstain on empty pools. They may have
different coverage from observed. Compare them at matched coverage before
making deployment decisions. Precision is correct choices divided by choices
made. Recall is positive cases with the expected ref available divided by all
positive cases. No-hint error is the fraction of independently labeled silent
cases that received a recommendation. Undefined ratios are null. These
measurements cannot establish the causal effect of a recommendation.

### PreToolUse coverage and QKV rollout plan

The first 438 sampled calls came from three sessions and had empty project
pools. This counts calls with tracing enabled, including engineering work on
the engine. It cannot tell us how many actions deserved advice.

1. **Locate losses.** Compare retrieved, ranked, relevance failures,
   noiseRemoved, formatInput and confidenceRejected by project, session and
   tool. In new samples, preToolSample.counts.localCommand and localFile count
   recoveries at the relevance gate only. A direct local test or build command
   or an unresolved file inside the matching checkout can qualify for later
   checks. This evidence alone gives no hit or negative vote. File checks are
   lexical because the caller's filesystem is remote. The remaining counters
   identify integrity rejections and missing or conflicting project tags.
   scoreRejected can overlap those counts. Missing counters mean older data.
2. **Test retrieval offline.** For independently reviewed misses, compare
   today's pool with a dedicated same-project search at depths 8, 16 and 32.
   Keep access, exclusions, safety and noise gates fixed. Measure expected
   lesson recall, empty pools and p95 cost. Separate missing knowledge from
   missed retrieval. Add reviewed lessons only where the corpus lacks one.
3. **Build the evaluation set.** Start with 100–200 reviewed actions from
   at least 20 independent sessions. Include silence and difficult negatives.
   Use public trajectories for offline failure patterns, with unseen tasks
   and repositories held out. Keep production labels and public labels separate.
4. **Rank in shadow.** On identical frozen pools, compare cosine, effective
   score, QK alone and QKV with abstention. Require better precision at matched
   coverage without higher false alerts on silent cases, zero scope leaks
   and a proposed p95 ranking overhead of at most 20 ms. Defer if uncertain.
5. **Measure prevention.** Randomize by session against the current policy
   and a no-hint control after checking power. Track independently confirmed
   repeat failures, retries and completion. Keep unknown outcomes separate.
   Roll back on cross-project exposure or higher noise.

### Project retrieval experiment

When both `EXPERIENCE_PRETOOL_SAMPLE=v1` and `EXPERIENCE_PROJECT_SHADOW=v1` are set,
sampled PreToolUse requests also query T1 and T2 for the exact current project under
the serving user and language filters. Each tier contributes one top-32 query.
The two queries run in parallel with serving search and share a 50 ms search deadline.
A probe bypasses the shared Qdrant health cache and FileStore. Unset the second flag to stop it.

Use only `search_done.projectShadow.status=ok` for coverage and report timeout, cancelled,
unavailable and invalid counts separately. `searchMs` measures the remote work and `rankMs`
measures the additional local work. At each per-tier prefix of 8, 16 and 32, `retrieved`
counts points with consistent project tags, `eligible` counts those passing all gates
except the similarity floor, and `aboveFloor` also requires that floor. `added` and
`addedAboveFloor` count distinct collection and ID pairs absent from the primary
eligible pool before display budgets. The experiment records counts only. It cannot
display a suggestion or credit a hit. Coverage alone does not establish usefulness.

A legacy pre-hook inference is marked by `runtimeEvidence=legacy_tool_id`.
Keep `outcomeEvidence=text_only` unknown for Codex Bash even when stdout looks like JSON.

### Diagnosing empty project pools and comparing attention

Set `EXPERIENCE_PROJECT_DIAGNOSTICS=v1` on the brain alongside the two project
experiment flags. Removing only this flag restores counts-only project probes.
No new search or embedding is needed on a hook. Serving results, budgets and
hit tracking never use either experimental ranking or the relaxed scope pass.

At each tier prefix (8, 16 or 32) `rejectedProject` counts invalid or conflicting
project identities before the measured pool. For the remaining candidates the
first rejection wins. The sum of `losses` and `aboveFloor` must equal `retrieved`.
Losses cover missing action context, scope, explicit exclusions, duplicate
sources, action relevance, noise, formatting, confidence, safety, integrity and
the final score floor. The floor is accounted last so a suppressed entry below
the threshold cannot masquerade as a recoverable low score. `eligible` includes
below-floor candidates that passed all integrity gates. Counts are appearances,
not unique lessons. Do not sum nested depths.

At depth 32, `allowMissing` reruns the same gates on the same candidates. Only
the missing lesson language check may change, for a consistent exact project
without exclusion lists. A missing caller context, explicit mismatches, unsafe
content and learned noise remain blocked. Gains and losses are measured by
collection and point ID in memory. No relaxed candidate enters attention.
The difference between eligible and above-floor counts gives a second
counterfactual for removing the score floor without exposing a hint.

The QKV comparison uses fixed features, not a trained model. Q and K combine
the existing dense similarity and a 64-dimensional signed projection of query
and trigger terms. The logit is sqrt(64) times (0.75 cosine + 0.25 term cosine),
equivalent to scaled dot product for concatenated, rescaled normalized features.
Projected remedy terms form V, scaled by prior validations from 0.5 to 1.
The context is the softmax-weighted sum of V over eligible candidates.
QK adds 0.05 times the logit to the effective score. QKV also adds 0.18 times
the dot product of each V with that context. These coefficients are pilot
choices. Compare against both QK alone and the current project ordering.
`base`, `qk` and `qkv` are zero-based indices in that ordering, masked to the
current floor. `preFloor` is the QKV winner before the floor. Ties use input
order. A -1 means no selection. The baseline is prior to display budgeting and
session deduplication. The new fields contain no raw IDs, text, or vectors.

Run these commands on the brain under the service account, from a source checkout.

```sh
node tools/exp-project-replay.js --scope 289
node tools/exp-project-replay.js --live 1000
```

The first command takes the earliest retained legacy samples for this user. It
compares current scoped payloads against the widest logged count. It skips
failed probes, count drift and pools too large to reconstruct without vectors.
Equal counts cannot prove unchanged membership. The tool reconstructs only the
scope stage. Legacy logs lack exact command inputs, scores and the candidate
order required to replay later decisions. The second command reports recent
live diagnostics, including errors and p95 timings. Its context groups indicate
whether language and an extracted path were available. Neither coverage nor
rank disagreement establishes usefulness. Require independent quality labels
and multiple sessions before changing any serving rule.
