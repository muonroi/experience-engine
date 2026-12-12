"""Private offline embedding stage. Requires the pinned setup.sh model."""
import hashlib
import json
import os
import sys
import time
from pathlib import Path

import torch
import torch.nn.functional as F


def fingerprint(root):
    digest = hashlib.sha256()
    for path in [Path(__file__), root/'data.json', *sorted((root/'qwen3').glob('*.json'))]:
        digest.update(path.read_bytes())
    return digest.hexdigest()


def load(root):
    data = json.loads((root/'data.json').read_text())
    state = torch.load(root/'vectors.pt', weights_only=True, map_location='cpu')
    vectors = state['vectors']
    n = len(data['chunks'])
    if state['source'] != fingerprint(root):
        raise ValueError('Snapshot or encoder changed')
    if vectors.shape != (n+len(data['queries']), 1024) or not torch.allclose(
            vectors.norm(dim=1), torch.ones(len(vectors)), atol=1e-4):
        raise ValueError('Invalid embedding shape, nonfinite or not normalized')
    return data, vectors[:n], vectors[n:]


@torch.inference_mode()
def encode(root):
    from transformers import AutoModel, AutoTokenizer
    start = time.monotonic()
    source = fingerprint(root)
    data = json.loads((root/'data.json').read_text())
    strings = [c['text'] for c in data['chunks']] + [q['question'] for q in data['queries']]
    device = 'mps' if torch.backends.mps.is_available() else 'cpu'
    opts = dict(local_files_only=True, trust_remote_code=False)
    tok = AutoTokenizer.from_pretrained(root/'qwen3', padding_side='right', **opts)
    dtype = torch.bfloat16 if device == 'mps' else torch.float32
    model = AutoModel.from_pretrained(root/'qwen3', dtype=dtype, **opts).to(device).eval()
    tokens = tok(strings, padding=False, truncation=False)['input_ids']
    order = sorted(range(len(tokens)), key=lambda i: len(tokens[i]), reverse=True)
    v = torch.empty((len(order), 1024))
    print('device',device,'items',len(order),'longest',len(tokens[order[0]]),flush=True)
    for i in range(0, len(order), 16):
        indices = order[i:i+16]
        batch = tok.pad({'input_ids':[tokens[j] for j in indices]}, padding=True,
                        pad_to_multiple_of=32, return_tensors='pt').to(device)
        h = model(**batch, use_cache=False).last_hidden_state
        h = h[torch.arange(len(indices), device=device),batch['attention_mask'].sum(1)-1]
        rows = F.normalize(h.float().cpu(), dim=-1)
        if not torch.isfinite(rows).all():
            raise ValueError('Non-finite embeddings')
        v[indices] = rows
        if i % 160 == 0:
            print(i+len(indices),round(time.monotonic()-start,1),'seconds',flush=True)
    if fingerprint(root) != source:
        raise ValueError('Concurrent source change')
    torch.save(dict(source=source, vectors=v), root/'vectors.tmp')
    (root/'vectors.tmp').replace(root/'vectors.pt')


if __name__ == '__main__':
    os.umask(0o077)
    directory = Path(sys.argv[1])
    if '--check' not in sys.argv:
        encode(directory)
    _, documents, questions = load(directory)
    print('Verified embeddings',len(documents),len(questions))
