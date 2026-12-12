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
