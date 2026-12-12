# Local documentation ranking pilot

Run from the Experience Engine root with a trusted sibling checkout of
`muonroi-docs` at `d0a269fb3871e3f3f4ab388c9a21b44514b8e4bf`. The builder
imports that repo's Node chunker. This lab is separate from both serving paths.
The only downloads are Python wheels and a pinned public Qwen3 embedding model.
Use a new private directory outside Git for each run. Keep documents, generated
questions, vectors, reviews and weights there.

```sh
umask 077
out=$(mktemp -d)
lab=experiments/docs-qkv
bash "$lab/setup.sh" "$out"
node --test "$lab/tests.cjs"
node "$lab/dataset.cjs" ../muonroi-docs "$out/data.json"
export HF_HUB_OFFLINE=1
py="$out/venv/bin/python"
"$py" -B "$lab/encode.py" "$out"
"$py" -B "$lab/encode.py" "$out" --check
"$py" -B "$lab/test_rank.py"
"$py" -B "$lab/rank.py" "$out"
"$py" -B "$lab/rank.py" "$out" --check
```

Setup uses Python 3.12. The encoder uses MPS bfloat16 when available and
CPU float32 otherwise. It embeds both sides locally with no task prefix,
pools the final unpadded token and normalizes each 1,024-dimensional row.
A new encoding can differ across hardware. The rank check reruns deterministic
CPU training against the same frozen vectors and verifies the saved state,
metrics and review artifacts. Rebuild the data if source files change.

## What is being measured

The corpus is the current tracked Markdown snapshot, including files missing
from the previous server index. Search uses exact cosine over local vectors.
This does not measure live Qdrant, MCP, hook outcomes or response time.

File hashes bind targets to chunks. Source paths determine the split. Nine
files with hand-authored questions are reserved for testing. Training sees
train documents only, validation adds validation documents, and final test
uses the complete corpus. All rankers get identical top-16 lists per case.
No target is injected into those lists. Retrieval misses count against top-1
and top-5 but are omitted from supervised training and validation loss.

The linear head sees cosine, gap to the best candidate, average neighbor
similarity, two lexical overlaps and chunk length. QKV adds learned query,
key and value projections of width eight on top of a fixed 24-dimensional
random projection. Keys and values also see the six features. Scaled
dot-product attention pools the values into a query-specific context that
scores both candidate agreement and a null choice. Training uses listwise
cross entropy. Select the epoch by validation loss and the alert threshold
by correct answers under a 10% validation false-alert ceiling.

Use report.json for counts. Divide top1 and top5 by positive for retrieval
quality before abstention. Divide correct by shown for selective precision.
Report coverage and false alerts alongside it. Compare unconditional top-1
at equal coverage first. The manual group tests one exact source anchor per
question. Other passages may also be valid. Heading prompts reuse document
words. Synthetic negatives check topic-string absence only and use repeated
templates. Neither proxy establishes human usefulness. The blind review.md
includes the union of top choices and the anchor, even on misses. It is for
adjudicating labels. review.json lists the original candidate references.
Leave the test set frozen. Use fresh, independently labeled questions before
any rollout or tuning informed by this test.
