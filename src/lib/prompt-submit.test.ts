import { describe, expect, it } from 'vitest';
import { PromptSubmitError, submitPromptViaWs } from './prompt-submit';
import { RpcError } from '../services/ws-client';

type MockWs = Parameters<typeof submitPromptViaWs>[0];

function mockWs(overrides: Partial<MockWs> = {}): MockWs {
  return {
    ensureConnected: async () => true,
    sendRpc: async () => ({}),
    ...overrides,
  };
}

describe('submitPromptViaWs — 提交结果边界', () => {
  it('预连接失败确定未发送，不调用 prompt.submit', async () => {
    let called = false;
    const ws = mockWs({
      ensureConnected: async () => false,
      sendRpc: async () => {
        called = true;
        return {};
      },
    });
    const pending = submitPromptViaWs(ws, { text: 'hello' });
    await expect(pending).rejects.toMatchObject({
      name: 'PromptSubmitError',
      phase: 'connect',
      serverRejected: false,
    });
    expect(called).toBe(false);
  });

  it('JSON-RPC 错误响应是服务端明确拒绝', async () => {
    const ws = mockWs({
      sendRpc: async () => { throw new RpcError('invalid params', 400); },
    });
    const pending = submitPromptViaWs(ws, { text: 'hello' });
    await expect(pending).rejects.toMatchObject({
      phase: 'submit',
      serverRejected: true,
    });
  });

  it('提交后超时是 unknown，不是服务端拒绝', async () => {
    const ws = mockWs({
      sendRpc: async () => { throw new RpcError('RPC timeout: prompt.submit', -1); },
    });
    const pending = submitPromptViaWs(ws, { text: 'hello' });
    await expect(pending).rejects.toMatchObject({
      phase: 'submit',
      serverRejected: false,
    });
  });

  it('透传同一个发送意图的 client_event_id', async () => {
    let seen = '';
    const ws = mockWs({
      sendRpc: async (method, params) => {
        expect(method).toBe('prompt.submit');
        seen = String(params.client_event_id || '');
        return {};
      },
    });
    await submitPromptViaWs(ws, { text: 'hello', clientEventId: 'intent-1' });
    expect(seen).toBe('intent-1');
  });

  it('错误实例保持 PromptSubmitError 类型供视图分支', async () => {
    const ws = mockWs({ ensureConnected: async () => false });
    const error = await submitPromptViaWs(ws, { text: 'hello' }).catch((e) => e);
    expect(error).toBeInstanceOf(PromptSubmitError);
  });
});
