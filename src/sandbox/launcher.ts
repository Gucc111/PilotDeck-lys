import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createRequire } from 'node:module';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import type { SandboxRuntimeConfig } from '@anthropic-ai/sandbox-runtime';
import { SandboxRpc } from './rpc.js';
import { processTree, signalProcesses } from './processTree.js';

export async function launchSandbox(policy: SandboxRuntimeConfig, cwd: string, env: NodeJS.ProcessEnv) {
  if (process.platform !== 'darwin' && process.platform !== 'linux') throw new Error('Team sandbox requires macOS or Linux.');
  const directory = await mkdtemp(join(tmpdir(), 'pilotdeck-sandbox-'));
  let child: ChildProcessWithoutNullStreams;
  try {
    const settings = join(directory, 'settings.json');
    await writeFile(settings, JSON.stringify(policy), { mode: 0o600 });
    const require = createRequire(import.meta.url);
    const cli = join(dirname(require.resolve('@anthropic-ai/sandbox-runtime')), 'cli.js');
    const source = import.meta.url.endsWith('.ts');
    const worker = fileURLToPath(new URL(source ? './worker.ts' : './worker.js', import.meta.url));
    child = spawn(process.execPath, [cli, '--settings', settings, process.execPath, ...(source ? ['--import', require.resolve('tsx/esm')] : []), worker], {
      cwd, env: { ...env, PILOTDECK_SANDBOX_WORKER: '1' }, shell: false, detached: true, stdio: ['pipe', 'pipe', 'pipe'],
    });
  } catch (error) { await rm(directory, { recursive: true, force: true }); throw error; }
  const rpc = new SandboxRpc(child.stdout, child.stdin, { closeOnEnd: false });
  let diagnostics = '';
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', text => { diagnostics = (diagnostics + text).slice(-16_384); });
  const exited = new Promise<void>(resolve => {
    child.once('error', error => { rpc.close(new Error(`Cannot start Team sandbox: ${error.message}`)); resolve(); });
    child.once('exit', (code, signal) => {
      rpc.close(new Error(`Team sandbox exited (code ${code}, signal ${signal ?? 'none'}). ${diagnostics.trim()}`)); resolve();
    });
  });
  let disposed: Promise<void> | undefined;
  const dispose = () => disposed ??= (async () => {
    // bwrap and tool shells can have separate process groups. Include descendants.
    const descendants = child.pid ? processTree(child.pid) : [];
    const kill = (signal: NodeJS.Signals) => {
      signalProcesses(descendants, signal);
      if (child.pid) try { process.kill(-child.pid, signal); } catch { /* already exited */ }
    };
    kill('SIGTERM');
    const timeout = setTimeout(() => kill('SIGKILL'), 1500);
    try { await exited; } finally { clearTimeout(timeout); kill('SIGKILL'); rpc.close(); await rm(directory, { recursive: true, force: true }); }
  })();
  return { rpc, dispose, diagnostics: () => diagnostics };
}
