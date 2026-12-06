import test from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { SandboxRpc } from '../../src/sandbox/rpc.js';

test('private sandbox RPC preserves file-state maps and propagates failures, EOF and deadlines', async () => {
  const left = new PassThrough(), right = new PassThrough();
  const parent = new SandboxRpc(left, right), worker = new SandboxRpc(right, left);
  worker.handle('echo', value => value);
  worker.handle('fail', () => { throw Object.assign(new Error('not dispatched'), { code: 'BLOCKED', requestDispatched: false }); });
  worker.handle('stuck', () => new Promise(() => {}));
  const value = await parent.request('echo', { files: new Map([['a', new Set(['read'])]]), bytes: Buffer.from('bytes') });
  assert.ok(value.files instanceof Map); assert.ok(value.files.get('a') instanceof Set);
  assert.equal(value.bytes.toString(), 'bytes');
  await assert.rejects(parent.request('fail'), { message: 'not dispatched', code: 'BLOCKED', requestDispatched: false });
  await assert.rejects(parent.request('stuck', undefined, 10), /timed out/);
  const pending = parent.request('stuck'); left.end();
  await assert.rejects(pending, /connection closed/);
  parent.close(); worker.close(); left.destroy(); right.destroy();
});
