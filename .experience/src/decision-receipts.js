'use strict';

// Counts Claude's context attachments, not hook exits, local attempts or echoes.
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const readline = require('node:readline');
const { createHash } = require('node:crypto');

async function receipts(input, since) {
  const counts = { tools: 0, pilot: 0, handoffs: 0, projectBrief: 0, otherEE: 0, otherContext: 0, lastPilot: null };
  for await (const line of readline.createInterface({ input, crlfDelay: Infinity })) {
    let row;
    try { row = JSON.parse(line); } catch { continue; }
    if (!(Date.parse(row.timestamp) >= since) || row.isSidechain) continue;
    if (row.type === 'assistant' && Array.isArray(row.message?.content)) {
      counts.tools += row.message.content.filter(x => x.type === 'tool_use' && ['Edit', 'Write', 'Bash'].includes(x.name)).length;
    }
    const a = row.attachment;
    if (a?.type !== 'hook_additional_context') continue;
    const content = JSON.stringify(a.content || '');
    if (/\[EE · (?:pending checks from an earlier attempt|before this decision|decision handoff)\]/.test(content) &&
        /\[check [0-9a-f]{24}\]/.test(content)) {
      counts.pilot++;
      if (content.includes('[EE · decision handoff]')) counts.handoffs++;
      counts.lastPilot = new Date(row.timestamp).toISOString();
    } else if (content.includes('[Project Brief]')) counts.projectBrief++;
    else if (/exp-recall\.js|experience-(?:behavioral|selfqa|principles)/.test(content)) counts.otherEE++;
    else counts.otherContext++;
  }
  return counts;
}

async function main() {
  const root = fs.realpathSync(process.cwd());
  const key = createHash('sha256').update(root).digest('hex');
  const file = path.join(os.homedir(), '.experience', 'decision-cases', key + '.json');
  const start = JSON.parse(fs.readFileSync(file, 'utf8')).until - 30 * 86400000;
  const dir = path.join(os.homedir(), '.claude', 'projects', root.replace(/[^a-zA-Z0-9]/g, '-'));
  const files = fs.readdirSync(dir).filter(f => /^[0-9a-f-]{36}\.jsonl$/.test(f))
    .map(f => ({ f, ts: fs.lstatSync(path.join(dir, f)).mtimeMs }))
    .sort((a, b) => b.ts - a.ts);
  const latest = files[0]?.f;
  if (!latest || !fs.lstatSync(path.join(dir, latest)).isFile()) throw new Error('No transcript');
  const stats = await receipts(fs.createReadStream(path.join(dir, latest)), start);
  console.log(JSON.stringify({ session: latest.slice(0, 8), since: new Date(start).toISOString(), ...stats }));
}

module.exports = { receipts };
if (require.main === module) main().catch(() => {
  console.error('Run in the bound checkout with a readable Claude transcript.');
  process.exitCode = 1;
});
