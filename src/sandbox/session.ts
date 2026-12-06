import type { AgentSession } from '../agent/session/AgentSession.js';
import type { AgentSteerResult, AgentCancelSteerResult } from '../agent/session/SteerMailbox.js';

/** The gateway owns session lifecycle; execution may live in a child process. */
export type GatewayAgentSession = Pick<AgentSession, 'submit' | 'abort' | 'dispose' | 'snapshot' | 'snapshotForRuntimeReload'> & {
  steer(input: Parameters<AgentSession['steer']>[0]): AgentSteerResult | Promise<AgentSteerResult>;
  cancelSteer(input: Parameters<AgentSession['cancelSteer']>[0]): AgentCancelSteerResult | Promise<AgentCancelSteerResult>;
};
