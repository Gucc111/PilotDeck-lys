import type { AgentEvent } from '../agent/protocol/events.js';
import type { AgentInput, AgentSubmitOptions } from '../agent/protocol/input.js';
import type { AgentSessionRuntimeReloadSnapshot } from '../agent/session/AgentSession.js';
import type { GatewayAgentSession } from './session.js';
import type { launchSandbox } from './launcher.js';

export class SandboxedAgentSession implements GatewayAgentSession {
  private reload!: AgentSessionRuntimeReloadSnapshot;
  private active = false;
  private disposed = false;
  private readonly fences = new Map<string, () => void>();
  constructor(private readonly process: Awaited<ReturnType<typeof launchSandbox>>) {}
  setSnapshot(snapshot: AgentSessionRuntimeReloadSnapshot): void {
    this.reload = snapshot;
    this.reload.state.abortController = new AbortController();
  }
  snapshot() { return { ...this.reload.state, abortController: new AbortController() }; }
  snapshotForRuntimeReload() {
    if (this.active) throw new Error('Cannot reload an active sandbox session.');
    return this.reload;
  }
  async *submit(input: AgentInput, options: AgentSubmitOptions = {}): AsyncGenerator<AgentEvent, void, unknown> {
    if (this.active || this.disposed) throw new Error('Sandbox session is busy or closed.');
    this.active = true;
    this.reload.state.status = 'running'; this.reload.state.currentTurnId = options.turnId;
    const queue: Array<{ event: AgentEvent; acknowledge: () => void }> = [];
    let wake: (() => void) | undefined;
    let done = false;
    let failure: unknown;
    const remove = this.process.rpc.handle('agent_event', event => new Promise<void>(acknowledge => { queue.push({ event, acknowledge }); wake?.(); }));
    const abort = () => this.abort('aborted');
    options.abortSignal?.addEventListener('abort', abort, { once: true });
    const { abortSignal: _signal, ...serializable } = options;
    if (options.abortSignal?.aborted) abort();
    const running = this.process.rpc.request<AgentSessionRuntimeReloadSnapshot>('submit', { input, options: serializable })
      .then(snapshot => this.setSnapshot(snapshot), error => { failure = error; })
      .finally(() => { done = true; wake?.(); });
    try {
      while (!done || queue.length) {
        if (queue.length) {
          const item = queue.shift()!;
          try { yield item.event; } finally { item.acknowledge(); }
        }
        else await new Promise<void>(resolve => { wake = resolve; });
      }
      if (failure) throw failure;
    } finally {
      remove(); options.abortSignal?.removeEventListener('abort', abort);
      this.active = false;
      for (const remove of this.fences.values()) remove(); this.fences.clear();
      if (!done || failure) await this.dispose();
      await running;
    }
  }
  abort(_reason?: string): void {
    // Hard cancellation also prevents a stuck tool/hook from keeping execution alive.
    this.reload.state.status = 'aborted';
    void this.dispose();
  }
  async steer(input: Parameters<GatewayAgentSession['steer']>[0]) {
    const { beforeApply, ...wire } = input;
    const method = `steer_fence:${input.itemId}`;
    if (beforeApply && !this.fences.has(method)) this.fences.set(method, this.process.rpc.handle(method, beforeApply));
    try { return await this.process.rpc.request<Awaited<ReturnType<GatewayAgentSession['steer']>>>('steer', { ...wire, fence: beforeApply ? method : undefined }); }
    catch (error) { if (!this.active) return { accepted: false, reason: 'no_active_turn' as const }; throw error; }
  }
  cancelSteer(input: Parameters<GatewayAgentSession['cancelSteer']>[0]) {
    return this.process.rpc.request<Awaited<ReturnType<GatewayAgentSession['cancelSteer']>>>('cancel_steer', input);
  }
  isDisposed(): boolean { return this.disposed; }
  async dispose(): Promise<void> { this.disposed = true; await this.process.dispose(); }
}
