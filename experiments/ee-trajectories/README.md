# Public editor failure study

This is an offline test of a preventive judgment for EE. Before a literal
replacement, check whether the latest trustworthy view supports one exact
match. The external verdict comes from the subsequent editor observation.
This tests prediction of a tool rejection. It cannot establish whether a
reminder changes agent behavior.

## Reproduce

Use a private directory outside Git. Fetching downloads about 1 GB of
Parquet files and installs PyArrow in a separate virtual environment.
The scripts require Python 3.12. Source metadata and terms are in the
[SWE-smith trajectory card](https://huggingface.co/datasets/SWE-bench/SWE-smith-trajectories/blob/08e109b4a59eaeebf80e4675cd125d42e7ac99a4/README.md).
Only the eight pinned tool shards are read. Raw third-party code remains
local to the experiment. No patch, tool call or script from a record runs.
No network calls occur during learning or evaluation.

```sh
out=$(mktemp -d)
lab=experiments/ee-trajectories
bash "$lab/fetch.sh" "$out"
"$out/venv/bin/python" -B "$lab/test_learn.py"
"$out/venv/bin/python" -B "$lab/learn.py" "$out"
"$out/venv/bin/python" -B "$lab/learn.py" "$out" --check
```

## Design

Use the repository identity before the commit and the issue instance ID
to partition before fitting. Reserve one fifth of repository hash buckets,
then one fifth of remaining task buckets. The first vote per normalized
anchor and context counts. A retry is a distinct context. A normalized
anchor used in an earlier partition cannot vote in a later one. The study
drops parallel calls, unmatched or duplicate IDs, unstructured turns and
unknown verdicts. File observations are invalidated conservatively. The
issue-level resolved flag, final patch and assistant reasoning are unused.

Six predefined contexts compete for inclusion in a decision table. Learn
only from seed cases with at least 20 labels and a Wilson lower bound of
80% at nominal 95% confidence. The statistic is a selection heuristic.
Same-project cases can be correlated. Evaluate on new tasks and new repos
separately. Each needs 10 or more alerts, precision at least 90% and a
false-positive rate at most 1%. A pass qualifies for further study only.
The alternative alerts on every repeat of a previously rejected anchor.

## Findings at the pinned revision

8,809 of 24,100 trajectories had at least one labeled editor attempt.
Of 57,651 paired replacement attempts, 52,746 succeeded, 3,417 lacked the
target string, 1,406 were ambiguous and 82 had unknown results.

| Separate evaluation | Unique cases | Alerts | True | False | Missed failures |
|---|---:|---:|---:|---:|---:|
| New tasks | 6,635 | 7 | 7 | 0 | 313 |
| New repositories | 11,413 | 14 | 14 | 0 | 616 |

The learned policy selected missing text in a full view and multiple
visible matches. The retry-only baseline caught 61 failures but would
have interrupted 14 successful edits. The selected policy found 21 of
950 failures. Most attempts have no usable prior view. The new-task
group falls below the required alert count. Exploratory metrics include
parser and vote deduplication corrections made during development.
No automatic promotion, Qdrant insertion, hook output or gate credit.
Use a fresh source to confirm performance before enabling any advisory.

## Public trajectory pipeline and offline retry pilot

This study keeps public observations outside the serving brain. It does not
write Qdrant, invoke a model provider, execute recorded commands, change
confidence, or supply feedback. The three source subsets are pinned by
revision, path, byte size and SHA-256 in [sources.json](sources.json).

| Source and attribution | Selection | Sessions | Dataset license |
|---|---|---:|---|
| [Nebius SWE-rebench OpenHands](https://huggingface.co/datasets/nebius/SWE-rebench-openhands-trajectories/tree/35455389ab51bf5e2306bfd436ef72d0f98bf882) | Complete file | 67,074 | [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/) |
| [NVIDIA Open-SWE-Traces](https://huggingface.co/datasets/nvidia/Open-SWE-Traces/tree/ff9795fd83e47a856aacbbe8c3775ba5ec3100c8) | Claude Code, Qwen 3.8 27B, SWE-rebench v2, eight shards | 18,930 | [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/) |
| [Microsoft Orchard](https://huggingface.co/datasets/microsoft/Orchard/tree/70c05ec1f20f823ae6adc60374922e9271bb74e2) | SWE shards 0, 13 and 18 of 19 | 16,924 | [MIT](https://huggingface.co/datasets/microsoft/Orchard/blob/70c05ec1f20f823ae6adc60374922e9271bb74e2/README.md) |

Changes include event classification, hashing, filtering and aggregation.
Retain upstream attribution and applicable source repository terms. Keep the
original files, derived rows and fitted weights private. The 5,077,854,676
bytes of Parquet data can include arbitrary code, instructions and sensitive
content. Use a fresh private directory outside the checkout, with enough room
for a second normalized build during replay. A mismatch stops the run. Check
the offending file locally before downloading again into a clean directory.

### Reproduction

Run from the repository root. The reference CPU run used Python 3.12,
PyArrow 23.0.1 and PyTorch 2.8.0. Numerical reproducibility checks include
the fitted weights and may differ on other platforms or library versions.

```sh
set -eu
umask 077
work=$(mktemp -d)
lab=experiments/ee-trajectories
python3.12 -m venv "$work/venv"
py="$work/venv/bin/python"
"$py" -m pip install --only-binary=:all: pyarrow==23.0.1 torch==2.8.0
"$py" -B -m unittest discover -s "$lab" -p 'test_*.py'
"$py" -B "$lab/check_attention.py"
"$py" -B "$lab/sources.py" "$work"
"$py" -B "$lab/sources.py" "$work" --check
"$py" -B "$lab/normalize.py" "$work"
"$py" -B "$lab/test_normalize.py" "$work/normalized"
"$py" -B "$lab/normalize.py" "$work" --replay
"$py" -B "$lab/retry_attention.py" "$work/normalized"
"$py" -B "$lab/retry_attention.py" "$work/normalized" --check
```

Only the initial fetch requires network access after dependencies are installed.
Normalization uses four workers and publishes a complete directory in manifest
order. A second build requires a fresh destination. Use --check on normalize.py
to verify source code and output hashes or --replay to recompute from all shards.
Run the audit with assertions enabled. The aggregate report contains the raw
counts behind each ratio.

### Evidence contract

- sessions.jsonl contains 102,928 sessions. Each step is a tool category,
  a session-local ordinal for the exact command (0 for unavailable), and
  zero, nonzero or unknown. Raw strings, patches and reasoning are excluded.
  The separate edits list contains normalized anchor hashes, pre-edit context
  and editor outcome. Do not treat either hash as an access token.
- Require a single call and adjacent reply with a unique matching ID. Nebius
  also requires a matching tool name. Read only the anchored exit footer for
  shell labels. NVIDIA has no response ID and contributes no per-call labels.
  An unknown exit includes non-shell actions. It gives no failure signal.
- contrasts.jsonl links one resolved and one unresolved session per mixed
  issue within each source. There are 1,741 Nebius and 308 Orchard pairs.
  The first pair in file order is illustrative. The sign of an individual
  action cannot be inferred from the final patch outcome.
- The frozen SWE-smith editor rules on deduplicated Nebius examples identified
  104 of 8,619 replacement failures with 0 false positives. Recall was 1.21%.
  Outcomes without supported feedback syntax were omitted. The earlier parser
  study already inspected part of this source, so this is exploratory.
- Repository names are normalized before hashing. Nebius and NVIDIA share
  197 repos. Training uses only Nebius. Split by repository hash (60/20/20).
  Exclude every Orchard repo present in either other source from external
  scoring. This leaves 4,073 sessions from 257 repos. Only 49 eligible repeats
  across six of them had both exit labels. Orchard shard selection was
  deliberate and does not represent the complete distribution.

### What the attention experiment measures

The target is a nonzero exit after an exact command repeat whose last recorded
exit was nonzero. All features precede the current result. Q encodes command
class, gap, recent repeats and edits. K and V are projections of up to eight
prior tool events. Padding is masked. QK uses a fixed exit bit as its value.
Cosine is a fixed history similarity baseline. Linear sees the flattened
history. The query sees no task verdict, command text or future observation.
Weights and validation thresholds are in normalized/retry.json.

| Nebius held-out repositories | Correct among 165 highest scores | Precision |
|---|---:|---:|
| Immediate repeat | 89 | 53.94% |
| Cosine | 85 | 51.52% |
| Linear | 133 | 80.61% |
| QK | 122 | 73.94% |
| QKV | 143 | 86.67% |

The comparison selects the top 1% of 16,544 eligible repeats from 364 repos.
Ties are permuted with a fixed seed. For the immediate rule this comparison
fills the remaining budget at random. Its natural cutoff selected 35 repeats
and predicted 33 correctly. Training used 61,985 cases. Validation used 18,039.
The threshold maximizes validation recall with at least ten alerts, precision
at least 90% and false positive rate at most 1%. Abstain if none qualifies.
At the frozen QKV threshold the held-out set gave 219 true and 38 false alerts,
85.21% precision, 3.68% recall and 0.36% false positive rate. One external
alert is insufficient to establish transfer.

**Keep offline.** A command can intentionally return nonzero. No intervention
was tested. This model predicts an exit-code proxy, with no evidence yet of
hint relevance or prevention. A production experiment needs reviewed local
actions with an expected lesson or NO_HINT, a frozen candidate pool, a
comparison with the serving ranker and a controlled outcome study.

## Extracting preventive lessons

Run after normalization, using the same private directory and Python interpreter.
This is an offline review workflow. There is no serving adapter, confidence
update, Qdrant write, or promotion to the production holdout ledger.

```sh
"$py" -B "$lab/repair_events.py" "$work"
"$py" -B "$lab/repair_events.py" "$work" --replay
"$py" -B "$lab/lessons.py" "$work"
"$py" -B "$lab/lessons.py" "$work" --check
```

The first command verifies the Nebius file and recomputes 327,794 labeled
editor events from 67,074 trajectories. It checks each session, target hash,
context and outcome against the normalized index. An existing repair directory
is preserved. Replay rebuilds in a temporary directory and compares hashes.
The miner writes lessons/candidates.json atomically and --check recomputes it.
Check the manifest in this directory for source attribution and revisions.

### Reading the evidence

1. The miner uses pre-action context and prior rejection type to select a
   condition. It never uses the current reply or a future repair to decide
   whether the condition matched. A sample reference contains the hashed
   session ID and zero-based index in that session's labeled edits.
2. The recovery study considers a subsequent replacement of the same path
   directly or after one successfully parsed view. An interruption, ambiguous
   ID, unrelated path, unrecognized outcome or second view breaks the link.
   No raw file path, source snippet, or command is exported. Templates are
   fixed locally. The event stream cannot supply arbitrary advice text.
3. For extension or trimming, exact surrounding context must change on both
   sides of the substitution in the same way. For a spacing change, the old
   strings must match after whitespace splitting and the replacement must be
   identical. This approximates matching intent. Whitespace can be semantically
   meaningful. A single visible match may still be ambiguous in the full file.
4. Keep each normalized anchor in its earliest partition. Count its first vote
   per trigger or per failure, transformation and view context. Reject cross-fold
   follow-ups. Compare observed unchanged retries separately. These observational
   comparisons do not establish that the repair caused a success.
5. Train-only selection requires 20 votes, three repositories and a nominal
   95% Wilson lower bound of at least 80%. The strongest qualifying repair per
   failure family is selected using the lower bound. This evidence is shared
   across conditions for that family and must never be counted twice. Each of
   validation and test requires ten votes across three repositories and at
   least 90% precision. Trigger false positive rate must be at most 1%.
   A wrong rejection family counts against trigger precision.
6. Only review_only can yield an ID from the offline preview. Missing evidence
   forces abstention. A fallback template is a review hypothesis. Shell retries
   are tabulated per session and context only, with no inferred shell lessons.
   NVIDIA has no verifiable per-call replies. Orchard uses a different editor
   response format. Only Nebius contributes editor proposals.

### Results on the pinned corpus

| Candidate condition | Train hits / alerts | Validation | Test | Remaining gap |
|---|---:|---:|---:|---|
| Target absent in complete view | 31/31 | 4/4 | 9/9 | Trigger support |
| Multiple matches visible | 37/37 | 7/7 | 15/15 | Trigger support and repair |
| Same target after missing-target rejection | 39/39 | 12/12 | 18/18 | Repair support |
| Same target after ambiguous-target rejection | 38/38 | 18/18 | 18/18 | Repair support |

The four conditions together caught 60 of 1,534 rejections (3.91%) with
zero false alerts among 40,216 successful controls. Two retry conditions
met the trigger criteria. For missing targets, a fresh view with a single
visible match and a whitespace-only target correction was followed by
acceptance in 34/34 training, 9/9 validation and 10/10 test cases. Validation
falls short by one. For ambiguous targets no repair qualified during training.
All four proposals remain withheld. The measurements assess editor responses
on a previously explored source. Confirm transfer independently before
testing whether a reminder actually prevents a mistake.
