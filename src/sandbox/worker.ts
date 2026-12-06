import { processTree, signalProcesses } from './processTree.js';
import { Console } from 'node:console';
import { SandboxRpc } from './rpc.js';
import type { GatewayAgentSession as AgentSession } from './session.js';
import type { TeamRuntime } from '../team/TeamRuntime.js';
import type { ProjectRuntimeRegistry } from '../cli/createLocalGateway.js';

if (process.env.PILOTDECK_SANDBOX_WORKER !== '1') throw new Error('Sandbox Worker must be started through srt.');
// Reserve stdout for the private protocol before loading any application module.
globalThis.console = new Console(process.stderr, process.stderr);
let session: AgentSession | undefined;
let registry: ProjectRuntimeRegistry | undefined;
let submitting = false;
let initialized = false;
const permission = await import('../gateway/permission/GatewayPermissionBus.js');
const elicitation = await import('../gateway/elicitation/GatewayElicitationBus.js');
const permissionBus = new permission.GatewayPermissionBus();
const elicitationBus = new elicitation.GatewayElicitationBus();
const rpc = new SandboxRpc(process.stdin, process.stdout);

rpc.handle('init', async input => {
  if (initialized) throw new Error('Sandbox Worker has already been initialized.');
  initialized = true;
  const { EnvHttpProxyAgent, setGlobalDispatcher } = await import('undici');
  // srt's NO_PROXY includes loopback, but direct sockets are blocked by the sandbox.
  // Send every model request through the policy-enforcing proxy, including local providers.
  setGlobalDispatcher(new EnvHttpProxyAgent({ noProxy: '' }));
  const { ProjectRuntimeRegistry } = await import('../cli/createLocalGateway.js');
  const { createTelemetryCollector } = await import('../telemetry/collector.js');
  registry = new ProjectRuntimeRegistry({ fallbackProjectRoot: input.role.participant.projectKey, pilotHome: input.pilotHome, builtinSkillsRoot: input.builtinSkillsRoot, env: process.env, permissionMode: input.role.participant.profile.config.permissionMode, now: () => new Date(), additionalWorkingDirectories: input.additionalWorkingDirectories, autoElicitation: input.autoElicitation, telemetry: createTelemetryCollector({ env: process.env, pilotHome: input.pilotHome, enabled: false }), workerRpc: rpc });
  const call = (method: string) => (...args: any[]) => rpc.request(method, args[1]);
  const runtime: Pick<TeamRuntime, 'get' | 'assertActivation' | 'roster' | 'send' | 'messages' | 'turns' | 'pendingMessages' | 'dispatchMessages' | 'createInteraction' | 'invalidateInteraction'> = {
    get: () => rpc.request('team_get'), assertActivation: () => rpc.request('team_assert'), roster: () => rpc.request('team_roster'),
    send: call('team_send'), messages: call('team_messages'), turns: call('team_turns'), pendingMessages: call('team_pending'),
    dispatchMessages: async () => { throw new Error('Use the sandbox dispatch handshake.'); },
    createInteraction: async () => { throw new Error('Approvals belong to Gateway.'); }, invalidateInteraction: async () => { throw new Error('Approvals belong to Gateway.'); },
  };
  registry.setTeamRuntime(runtime, (_session, _project, event) => { void rpc.request('gateway_event', event).catch(() => {}); });
  registry.setGateway({
    getPermissionBus: () => permissionBus, getElicitationBus: () => elicitationBus,
    emitForSession: (_key, event) => { void rpc.request('gateway_event', event).catch(() => {}); return true; },
    registerTeamPrompt: () => {}, hasTeamPrompt: () => false, cancelTeamPrompt: () => {}, clearTeamPrompts: key => { permissionBus.rejectSession(key, 'session_closed'); elicitationBus.rejectSession(key, 'session_closed'); }, rejectTeamPrompt: () => {},
    broadcastRetryProgress: detail => { void rpc.request('gateway_event', { type: 'agent_status', event: 'router_retry_progress', detail }).catch(() => {}); },
  });
  registry.configureSandboxWorker(input.context, input.role, input.specs);
  session = (input.role.participant.role === 'leader'
    ? await registry.createSession(input.context)
    : await registry.createParticipantSession(input.context, input.role.activation, input.role.participant));
  return session.snapshotForRuntimeReload();
});
rpc.handle('submit', async input => {
  if (!session || submitting) throw new Error('Sandbox session is unavailable or busy.');
  submitting = true;
  try {
    for await (const event of session.submit(input.input, input.options)) await rpc.request('agent_event', event);
    return session.snapshotForRuntimeReload();
  } finally { submitting = false; }
});
rpc.handle('approval', input => {
  if (!session) throw new Error('Sandbox session is unavailable.');
  const bus = input.type === 'permission_request' ? permissionBus : elicitationBus;
  const entry = bus.consume(session.snapshot().sessionId, input.requestId);
  if (input.error) entry?.reject(new Error(input.error));
  else entry?.resolve(input.value);
});
rpc.handle('steer', input => {
  const { fence, ...wire } = input;
  return session?.steer({ ...wire, ...(fence ? { beforeApply: () => rpc.request(fence) } : {}) }) ?? { accepted: false, reason: 'no_active_turn' };
});
rpc.handle('cancel_steer', input => session?.cancelSteer(input) ?? { cancelled: false, reason: 'no_active_turn' });
process.stdin.on('end', () => {
  session?.abort('gateway_disconnected');
  signalProcesses(processTree(process.pid).filter(pid => pid !== process.pid), 'SIGKILL');
  process.exit(1);
});
