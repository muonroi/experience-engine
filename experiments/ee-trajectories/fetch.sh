#!/usr/bin/env bash
set -euo pipefail
umask 077
dir=${1:?private scratch directory}
rev=08e109b4a59eaeebf80e4675cd125d42e7ac99a4
manifest="$(cd "$(dirname "$0")" && pwd)/tool.sha256"
mkdir -p "$dir"
cd "$dir"
if [[ ${2:-} != --check ]]; then
  python3.12 -m venv venv
  venv/bin/python -m pip install --only-binary=:all: --disable-pip-version-check pyarrow==23.0.1
  while read -r digest file; do
    [[ "$file" =~ ^tool-0000[0-7]-of-00008\.parquet$ ]]
    if ! [[ -f "$file" ]]; then
      curl -fsSL --retry 3 --max-time 240 "https://huggingface.co/datasets/SWE-bench/SWE-smith-trajectories/resolve/$rev/data/$file" -o "$file.part"
      echo "$digest  $file.part" | shasum -a 256 -c -
      mv "$file.part" "$file"
    fi
  done < "$manifest"
fi
shasum -a 256 -c "$manifest"
venv/bin/python -I - "$manifest" <<'PY'
import sys
from pathlib import Path
import pyarrow.parquet as pq
files = [line.split()[1] for line in Path(sys.argv[1]).read_text().splitlines()]
count = 0
for name in files:
    pf = pq.ParquetFile(name)
    assert {'instance_id','messages','resolved','traj_id'} <= set(pf.schema_arrow.names)
    count += pf.metadata.num_rows
assert len(set(files)) == 8 and count == 24100
print(count, 'tool records verified')
PY
