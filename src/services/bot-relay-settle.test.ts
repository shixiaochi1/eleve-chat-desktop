import { describe, it, expect } from 'vitest';
import { settleRelayDeliveryResult, type RelayDeliverResult } from './bot-relay';

const ID = 'envelope-1';

describe('bot_relay.deliver canonical/legacy 结算', () => {
  it('queued / claimed 保留 pending，不写发送方回执', () => {
    const queued: RelayDeliverResult = {
      status: 'queued',
      delivery_id: ID,
      admission_id: `bot:${ID}`,
    };
    const claimed: RelayDeliverResult = {
      status: 'claimed',
      delivery_id: ID,
      admission_id: `bot:${ID}`,
      retry_admission_id: `bot:${ID}:retry`,
    };
    expect(settleRelayDeliveryResult(queued, ID)).toEqual({ kind: 'retain', status: 'queued' });
    expect(settleRelayDeliveryResult(claimed, ID)).toEqual({ kind: 'retain', status: 'claimed' });
  });

  it('ambiguous 有 admission 身份时保留，不误写成 failed', () => {
    const res: RelayDeliverResult = {
      status: 'ambiguous',
      delivery_id: ID,
      admission_id: `bot:${ID}`,
      reason: 'delivery_timeout',
    };
    expect(settleRelayDeliveryResult(res, ID)).toEqual({ kind: 'retain', status: 'ambiguous' });
  });

  it('settled 有 delivery_id + admission_id 才写回 reply', () => {
    const res: RelayDeliverResult = {
      status: 'settled',
      delivery_id: ID,
      admission_id: `bot:${ID}`,
      reply: 'done',
    };
    expect(settleRelayDeliveryResult(res, ID)).toEqual({
      kind: 'post',
      status: 'settled',
      reply: 'done',
      error: '',
      reason: '',
    });
  });

  it('refused failed 是唯一无 admission 的 canonical 终态', () => {
    const res: RelayDeliverResult = {
      status: 'failed',
      delivery_id: ID,
      admission_id: null,
      refused: true,
      error: 'no profile',
      reason: 'runtime_offline',
    };
    expect(settleRelayDeliveryResult(res, ID)).toEqual({
      kind: 'post',
      status: 'failed',
      reply: '',
      error: 'no profile',
      reason: 'runtime_offline',
    });
  });

  it('identity 不可用的 terminal 不回写，保留等待 recovery', () => {
    const mismatch: RelayDeliverResult = {
      status: 'settled',
      delivery_id: 'other',
      admission_id: 'bot:other',
      reply: 'wrong',
    };
    const missingAdmission: RelayDeliverResult = {
      status: 'failed',
      delivery_id: ID,
      reason: 'provider_server_error',
    };
    expect(settleRelayDeliveryResult(mismatch, ID)).toEqual({
      kind: 'retain_unidentified',
      status: 'settled',
    });
    expect(settleRelayDeliveryResult(missingAdmission, ID)).toEqual({
      kind: 'retain_unidentified',
      status: 'failed',
    });
  });

  it('旧 ELEVE 同步 {reply} 无 identity 仍按 settled 兼容', () => {
    expect(settleRelayDeliveryResult({ reply: 'legacy' }, ID)).toEqual({
      kind: 'post',
      status: 'settled',
      reply: 'legacy',
      error: '',
      reason: '',
    });
  });
});
