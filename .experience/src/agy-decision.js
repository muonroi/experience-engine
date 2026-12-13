'use strict';

// Native Antigravity CLI uses camelCase and injectSteps. Only explicitly
// enabled fixed topics and optional session brief metadata may leave the machine.
// Tool arguments and prompt text stay local.
const fs = require('node:fs');
const { guidance } = require('./decision-experience');

async function projectBrief(cwd, session) {
  try {
    const client = require('../remote-client');
    const config = client.loadConfig();
    if (!client.isRemoteEnabled(config)) return '';
    const project = require('../source-meta-enrich').detectProjectSlug(cwd);
    if (!project) return '';
    const res = await client.postJsonForHook('/api/project-brief', {
      project, limit: 5, sourceSession: session, sourceRuntime: 'antigravity',
    }, { config, timeoutMs: 1800 });
    if (res?.experiment?.arm) {
      client.rememberExperimentArm(session, res.experiment);
      if (res.experiment.arm === 'control') return '';
    }
    return typeof res?.text === 'string' ? res.text : '';
  } catch { return ''; }
}

function handle(data, arm, brief = false) {
  const started = Date.now();
  const { conversationId: id, hookEventName: event, toolCall, lastUserInput } = data;
  const cwd = require('./evidence-rules').agyWorkspace(data);
  if (typeof id !== 'string' || !id || !cwd || data.agentId || data.agentType ||
      data.agent_id || data.agent_type || data.parentConversationId || data.isSidechain || data.isSubagent ||
      /\bblind (?:review|judge|auditor)|đánh giá mù/i.test(lastUserInput || '')) return {};
  const session = 'agy:' + id;
  if (arm(id) === 'control' || arm(session) === 'control') return {};
  const meta = { cwd, session_id: session, started };
  try {
    const store = require('node:path').join(require('node:os').homedir(), '.experience/decision-cases');
    require('./evidence-rules').pulse(fs.realpathSync(cwd), store, session, event);
  } catch { /* Optional observation must never interrupt delivery. */ }
  if (event === 'PostToolUse' && !data.error && toolCall?.args) {
    const a = toolCall.args;
    const tool = { write_file: 'Write', edit_file: 'Edit', run_command: 'Bash' }[toolCall.name];
    if (!tool || a.IsDaemon || a.Cwd && fs.realpathSync(a.Cwd) !== fs.realpathSync(cwd)) return {};
    const input = tool === 'Bash' ? { command: a.CommandLine } :
      { file_path: a.Path, content: a.Content, new_string: a.Replacement };
    guidance({ ...meta, hook_event_name: 'PreToolUse' }, tool, input, 'defer');
    return {};
  }
  if (event !== 'PreInvocation' && event !== 'SessionStart') return {};
  if (event === 'PreInvocation' && data.invocationNum === 0 && lastUserInput) {
    guidance({ ...meta, hook_event_name: 'UserPromptSubmit' }, null, lastUserInput);
  }
  const msg = guidance({ ...meta, hook_event_name: 'SessionStart', source: 'resume' },
    null, null, event === 'SessionStart' ? '' : 'consume');
  const inject = text => text ? { injectSteps: [{ systemMessage: { systemMessage: text } }] } : {};
  if (brief && event === 'SessionStart') {
    return Promise.resolve(msg).then(text => text || projectBrief(cwd, session)).then(inject);
  }
  return msg instanceof Promise ? msg.then(inject) : inject(msg);
}

function armFor(id) {
  const client = require('../remote-client');
  if (client.isRemoteEnabled(client.loadConfig())) return client.recallExperimentArm(id);
  return require('./experiment').holdoutArm(id)?.arm;
}

if (require.main === module) {
  try {
    const event = JSON.parse(fs.readFileSync(0, 'utf8'));
    Promise.resolve(handle(event, armFor, process.argv.includes('--project-brief'))).then(result=>process.stdout.write(JSON.stringify(result)),
      ()=>process.stdout.write('{}'));
  } catch { process.stdout.write('{}'); }
}

module.exports = { handle };
