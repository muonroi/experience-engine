#!/bin/bash
set -euo pipefail
umask 077
root=${1:?Provide a private output directory}
model="$root/qwen3"
py="$root/venv/bin/python"
rev=97b0c614be4d77ee51c0cef4e5f07c00f9eb65b3
if [[ ${2:-} != --check ]]; then
  mkdir -p "$model"
  python3.12 -m venv "$root/venv"
  "$py" -m pip install --disable-pip-version-check --only-binary=:all: -r "$(dirname "$0")/requirements.txt"
  for f in config.json tokenizer.json tokenizer_config.json model.safetensors; do
    if [[ ! -s "$model/$f" ]]; then
      curl --fail --silent --show-error --retry 3 -L "https://huggingface.co/Qwen/Qwen3-Embedding-0.6B/resolve/$rev/$f" -o "$model/$f.part"
      mv "$model/$f.part" "$model/$f"
    fi
  done
fi
(cd "$model" && echo "0437e45c94563b09e13cb7a64478fc406947a93cb34a7e05870fc8dcd48e23fd  model.safetensors" | shasum -a 256 -c -)
HF_HUB_OFFLINE=1 "$py" - "$model" <<'PY'
import sys, torch
from transformers import AutoTokenizer, AutoModel
args = dict(local_files_only=True, trust_remote_code=False)
t = AutoTokenizer.from_pretrained(sys.argv[1], **args)
m = AutoModel.from_pretrained(sys.argv[1], dtype=torch.float16, **args)
assert m.config.hidden_size == 1024 and t("query").input_ids
print("Qwen3 offline OK, MPS", torch.backends.mps.is_available())
PY
