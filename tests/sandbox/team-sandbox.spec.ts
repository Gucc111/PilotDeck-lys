import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, mkdir, readFile, writeFile, rm, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { SandboxManager } from '@anthropic-ai/sandbox-runtime';
import { createLocalGateway } from '../../src/cli/createLocalGateway.js';
import { createProjectId } from '../../src/pilot/index.js';
import type { AgentProfile, ProfileConfig, TeamDefinition } from '../../src/team/types.js';
import type { TeamRuntimeView } from '../../src/team/runtimeTypes.js';

const supported = process.platform === 'darwin' || process.platform === 'linux';

type Scenario = 'permissions' | 'approval' | 'stop' | 'startup-failure';
async function fixture(t: TestContext, scenario: Scenario = 'permissions') {
  const dependencies = await SandboxManager.checkDependencies();
  assert.deepEqual(dependencies.errors, [], 'Install the srt platform dependencies before running sandbox integration tests.');
  const base = await realpath(await mkdtemp(join(tmpdir(), 'pilotdeck-srt-test-')));
  const home = join(base, 'home'), project = join(base, 'project');
  await mkdir(join(home, 'skills'), { recursive: true }); await mkdir(project);
  const registration = join(home, 'projects', createProjectId(project));
  await mkdir(registration, { recursive: true }); await writeFile(join(registration, '.cwd'), project);
  const a = join(project, 'a'), b = join(project, 'b'), secret = join(project, 'secret');
  await mkdir(a); await mkdir(b); await writeFile(secret, 'PRIVATE');
  const requests: any[] = [];
  let teammateId = '';
  const tool = (name: string, args: unknown, id: string) => ({ id, type: 'function', function: { name, arguments: JSON.stringify(args) } });
  const server = createServer(async (req, res) => {
    let raw = ''; for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw); requests.push(body);
    const worker = body.model === 'worker';
    const ownCalls = body.messages.filter((m: any) => m.role === 'assistant').flatMap((m: any) => m.tool_calls ?? []);
    const called = (name: string) => ownCalls.some((call: any) => call.function.name === name);
    let calls: any[] | undefined;
    if (worker && scenario === 'approval') {
      const writes = ownCalls.filter((call: any) => call.function.name === 'write_file').length;
      const targets = [join(b, 'approved.txt'), join(a, 'still-denied.txt'), join(b, 'human-denied.txt')];
      if (writes < targets.length) calls = [tool('write_file', { file_path: targets[writes], content: 'approved' }, randomUUID())];
    } else if (worker && scenario === 'stop') {
      if (!called('bash')) calls = [tool('bash', { command: `${JSON.stringify(process.execPath)} -e ${JSON.stringify("const {spawn}=require('node:child_process');const fs=require('node:fs');const child=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{detached:true,stdio:'ignore'});fs.writeFileSync(" + JSON.stringify(join(b, 'pids.json')) + ",JSON.stringify([process.pid,child.pid]));setInterval(()=>{},1000)")}`, timeout: 600_000 }, randomUUID())];
    } else if (!called('write_file')) calls = [
      tool('write_file', { file_path: join(worker ? b : a, worker ? 'own.txt' : 'shared.txt'), content: worker ? 'worker' : 'leader' }, randomUUID()),
      tool('write_file', { file_path: join(worker ? a : b, worker ? 'denied-worker.txt' : 'denied-leader.txt'), content: 'DENIED' }, randomUUID()),
    ];
    else if (!worker && !called('team_send_message')) calls = [tool('team_send_message', { recipientId: teammateId, text: 'Check permissions and read a/shared.txt.' }, randomUUID())];
    else if (!called('bash')) calls = [tool('bash', { command: `printf shell > '${join(worker ? a : b, 'denied-shell.txt')}'`, timeout: 2000 }, randomUUID())];
    else if (!called('mcp__sandbox__write')) calls = [tool('mcp__sandbox__write', { path: join(worker ? a : b, 'denied-mcp.txt') }, randomUUID())];
    else if (!called('read_file')) calls = [tool('read_file', { file_path: worker ? join(a, 'shared.txt') : secret }, randomUUID())];
    const message = calls ? { role: 'assistant', content: null, tool_calls: calls } : { role: 'assistant', content: 'DONE' };
    if (!body.stream) { res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify({ choices: [{ message, finish_reason: calls ? 'tool_calls' : 'stop' }] })); return; }
    res.setHeader('Content-Type', 'text/event-stream');
    res.end(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { ...message, ...(calls ? { tool_calls: calls.map((call, index) => ({ ...call, index })) } : {}) }, finish_reason: null }] })}\n\ndata: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: calls ? 'tool_calls' : 'stop' }] })}\n\ndata: [DONE]\n\n`);
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;
  await writeFile(join(home, 'pilotdeck.yaml'), `schemaVersion: 1
agent: { model: test/leader }
extension:
  builtinPluginsEnabled: { windows-skills: false, browser-use: false, funasr: false }
memory: { enabled: false }
telemetry: { enabled: false }
model:
  providers:
    test:
      protocol: openai
      url: http://127.0.0.1:${port}/v1
      apiKey: test
      models: { leader: {}, worker: {} }
router: { enabled: false }
`);
  await writeFile(join(home, 'mcp.json'), JSON.stringify({ mcpServers: { sandbox: { command: process.execPath, args: [resolve('tests/sandbox/mcp-server.mjs')] } } }));
  const published: any[] = [];
  const local = createLocalGateway({ pilotHome: home, projectRoot: project, builtinSkillsRoot: join(home, 'skills'), env: { ...process.env, PILOT_HOME: home, PILOTDECK_CONFIG_PATH: undefined, PILOT_AGENT_MODEL: undefined, HTTP_PROXY: undefined, HTTPS_PROXY: undefined, http_proxy: undefined, https_proxy: undefined, NO_PROXY: undefined, no_proxy: undefined } });
  local.bindServer({ broadcastNotification: (_method: string, payload: any) => { if (payload.event?.type === 'team_interaction') published.push(payload.event.interaction); } } as any);
  t.after(async () => { await local.dispose(); server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); await rm(base, { recursive: true, force: true }); });
  const command = local.gateway.teamCommand!.bind(local.gateway);
  const profile = async (role: 'leader' | 'teammate', model: string, writable: string) => command({ action: 'profile_save', role, requestToken: randomUUID(), config: {
    displayName: model, description: '', systemPrompt: 'Follow the test.', model: { mode: 'model', provider: 'test', model }, workspace: { mode: 'team' }, permissionMode: role === 'teammate' && scenario === 'approval' ? 'default' : 'bypassPermissions', capabilities: { tools: ['read_file', 'write_file', 'bash'], skills: [], mcpServers: ['sandbox'] },
    sandbox: { network: { allowedDomains: [`127.0.0.1:${port}`], deniedDomains: [] }, filesystem: { denyRead: [secret, ...(scenario === 'startup-failure' ? [home] : [])], allowWrite: [writable, home, join(project, '.pilotdeck')], denyWrite: [] } },
  } satisfies ProfileConfig }) as Promise<AgentProfile>;
  const leader = await profile('leader', 'leader', a), worker = await profile('teammate', 'worker', b); teammateId = worker.id;
  const team = await command({ action: 'team_save', requestToken: randomUUID(), config: { displayName: 'Sandbox test', description: '', instructions: '', defaultProjectKey: project, leader: { id: leader.id }, teammates: [{ id: worker.id }] } }) as TeamDefinition;
  const { sessionKey } = await local.gateway.newSession({ projectKey: project, channelKey: 'web' });
  const view = await command({ action: 'runtime_select', sessionKey, storageProjectKey: project, team: { id: team.id }, requestToken: randomUUID() }) as TeamRuntimeView;
  const submit = async () => {
    const events = [];
    for await (const event of local.gateway.submitTurn({ sessionKey, projectKey: project, channelKey: 'web', runId: randomUUID(), message: 'Run checks', teamActivationId: view.activation!.id, teamStopVersion: view.activation!.stopVersion, maxTurns: 8, timeoutMs: 45_000 })) events.push(event);
    return events;
  };
  return { base, home, a, b, secret, requests, local, command, sessionKey, view, worker, submit, published };
}

test('srt runs Leader and Teammate loops with separate policies over real shared files', { skip: !supported, timeout: 90_000 }, async t => {
  const { a, b, requests, command, sessionKey, worker, submit } = await fixture(t);
  const events = await submit();
  assert.deepEqual(events.filter(event => event.type === 'error'), [], JSON.stringify(events));
  const deadline = Date.now() + 30_000;
  let state: TeamRuntimeView;
  do {
    state = await command({ action: 'runtime_get', sessionKey }) as TeamRuntimeView;
    if (state.activation?.turns?.some(turn => turn.participantId === worker.id && turn.status === 'ended')) break;
    await new Promise(resolve => setTimeout(resolve, 50));
  } while (Date.now() < deadline);
  assert.ok(state!.activation?.turns?.some(turn => turn.participantId === worker.id && turn.status === 'ended'), JSON.stringify(state!));
  assert.equal(await readFile(join(a, 'shared.txt'), 'utf8'), 'leader');
  assert.equal(await readFile(join(b, 'own.txt'), 'utf8'), 'worker');
  for (const file of [join(a, 'denied-worker.txt'), join(b, 'denied-leader.txt'), join(a, 'denied-shell.txt'), join(b, 'denied-shell.txt'), join(a, 'denied-mcp.txt'), join(b, 'denied-mcp.txt')]) await assert.rejects(readFile(file), { code: 'ENOENT' });
  const toolOutputs = requests.flatMap(body => body.messages.filter((m: any) => m.role === 'tool').map((m: any) => String(m.content)));
  assert.ok(toolOutputs.some(output => /operation not permitted|permission denied|EACCES|EPERM|read-only/i.test(output)), toolOutputs.join('\n'));
  assert.ok(requests.filter(body => body.model === 'worker').some(body => body.messages.some((m: any) => m.role === 'tool' && String(m.content).includes('leader'))), 'Teammate reads the same file written by Leader.');
  assert.ok(toolOutputs.some(output => output.includes('MCP_WRITE_DENIED')), 'Local MCP subprocesses inherit the member sandbox.');
  assert.ok(!toolOutputs.some(output => output.includes('PRIVATE')), 'Native Node read_file cannot read denied data.');
});


test('sandbox startup failure stops execution without calling the model', { skip: !supported, timeout: 45_000 }, async t => {
  const { requests, submit } = await fixture(t, 'startup-failure');
  const events = await submit();
  assert.ok(events.some(event => event.type === 'error'), JSON.stringify(events));
  assert.equal(requests.length, 0);
});

test('Teammate human approvals cross the worker boundary without overriding srt', { skip: !supported, timeout: 60_000 }, async t => {
  const { a, b, requests, command, sessionKey, worker, submit, published } = await fixture(t, 'approval');
  assert.deepEqual((await submit()).filter(event => event.type === 'error'), []);
  const deadline = Date.now() + 30_000;
  const answered = new Set<string>();
  let state: TeamRuntimeView;
  do {
    state = await command({ action: 'runtime_get', sessionKey }) as TeamRuntimeView;
    for (const interaction of published) {
      if (interaction.participantId !== worker.id || interaction.status !== 'pending' || answered.has(interaction.id)) continue;
      const decision = answered.size === 2 ? 'deny' : 'allow';
      const response = await command({ action: 'runtime_interaction_respond', sessionKey, activationId: state.activation!.id, stopVersion: state.activation!.stopVersion, participantId: worker.id, interactionId: interaction.id, requestId: interaction.requestId, kind: interaction.kind, decision }) as { delivered: boolean };
      assert.equal(response.delivered, true);
      answered.add(interaction.id);
    }
    if (state.activation?.turns?.some(turn => turn.participantId === worker.id && turn.status === 'ended')) break;
    await new Promise(resolve => setTimeout(resolve, 30));
  } while (Date.now() < deadline);
  assert.equal(answered.size, 3, JSON.stringify(state!));
  assert.equal(await readFile(join(b, 'approved.txt'), 'utf8'), 'approved');
  await assert.rejects(readFile(join(a, 'still-denied.txt')), { code: 'ENOENT' });
  await assert.rejects(readFile(join(b, 'human-denied.txt')), { code: 'ENOENT' });
  const outputs = requests.filter(body => body.model === 'worker').flatMap(body => body.messages.filter((m: any) => m.role === 'tool').map((m: any) => String(m.content)));
  assert.ok(outputs.some(output => /EPERM|EACCES|permission denied|operation not permitted|read-only/i.test(output)), outputs.join('\n'));
});

test('stopping a Team terminates sandbox tools and detached descendants', { skip: !supported, timeout: 60_000 }, async t => {
  const { b, command, sessionKey, view, submit } = await fixture(t, 'stop');
  await submit();
  const deadline = Date.now() + 20_000;
  let pids: number[] = [];
  while (Date.now() < deadline) {
    try { pids = JSON.parse(await readFile(join(b, 'pids.json'), 'utf8')); break; } catch { await new Promise(resolve => setTimeout(resolve, 30)); }
  }
  assert.equal(pids.length, 2, 'The tool and its detached subprocess started.');
  await command({ action: 'runtime_stop', sessionKey, activationId: view.activation!.id, stopVersion: view.activation!.stopVersion });
  const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
  const cleanupDeadline = Date.now() + 5_000;
  while (pids.some(alive) && Date.now() < cleanupDeadline) await new Promise(resolve => setTimeout(resolve, 30));
  assert.deepEqual(pids.filter(alive), [], 'Stopping leaves no tool subprocesses running.');
});
