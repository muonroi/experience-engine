"""Export only weights and the fixed random projection. No corpus or query vectors."""
import base64
import hashlib
import json
import subprocess
import sys
from pathlib import Path

import torch

from rank import DIM, SEED, Rank, build, load


def export(root, mcp, check):
    state = torch.load(root/'qkv.pt', weights_only=True, map_location='cpu')
    digest = hashlib.sha256(Path(__file__).with_name('rank.py').read_bytes() +
                            (root/'vectors.pt').read_bytes()).hexdigest()
    if state['source'] != digest:
        raise ValueError('Checkpoint mismatch')
    model = Rank(True)
    model.load_state_dict(state['weights'])
    model.eval()
    projection = torch.randn(1024,DIM,generator=torch.Generator().manual_seed(SEED))
    weights = {k:v.tolist() for k,v in model.state_dict().items()}
    blob = dict(version=1,encoder='Qwen/Qwen3-Embedding-0.6B',source=digest,
                projection=base64.b64encode(projection.numpy().astype('<f4').tobytes()).decode(),
                weights=weights)
    target = mcp/'src/qkv-model.json'
    if not check:
        target.write_text(json.dumps(blob,allow_nan=False,separators=(',',':'))+'\n')
        return
    if json.loads(target.read_text()) != blob:
        raise ValueError('Export does not match source')
    data,docs,queries = load(root)
    x,_,idx = build(data,docs,queries)
    expected = model(*x).detach()
    # Keep reference inputs in this local pipe, never in the exported model.
    fixtures = dict(queries=queries.tolist(),docs=docs.tolist(),
                    phrases=[r['question'] for r in data['queries']],
                    candidates=idx.tolist(),
                    sources=[dict(text=c['text'],source='/muonroi-docs/docs/'+c['file']+'.md')
                             for c in data['chunks']])
    script = """
    const f=JSON.parse(require('node:fs').readFileSync(0,'utf8'));
    const {predict}=require('./src/qkv');
    console.log(JSON.stringify(f.queries.map((q,i)=>{
      const rows=f.candidates[i].map(j=>({vector:f.docs[j],payload:f.sources[j]}));
      return predict(f.phrases[i],q,rows);
    })));
    """
    output = subprocess.run(['node','-e',script],cwd=mcp,input=json.dumps(fixtures),
                            capture_output=True,text=True,check=True,timeout=90)
    actual = torch.tensor(json.loads(output.stdout))
    torch.testing.assert_close(actual,expected,atol=0.0002,rtol=0.00001)
    if not torch.equal(expected[:,:-1].argmax(1),actual[:,:-1].argmax(1)):
        raise ValueError('Top pick differs')
    print('Verified',len(queries),'rankings, max logit error',float((actual-expected).abs().max()))


if __name__ == '__main__':
    torch.set_num_threads(1)
    export(Path(sys.argv[1]),Path(sys.argv[2]),'--check' in sys.argv)
