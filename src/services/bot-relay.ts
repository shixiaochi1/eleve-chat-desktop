/**
 * Bot Mode cross-connection relay — Desktop-as-router（stage-3）。
 *
 * 🔴 2026-09-04 对齐 Hermes apps/desktop/src/plugins/hermes-bots/relay.ts：
 * connections ARE the peer set——Desktop 持有的每条网关连接（本地 + 远程）
 * 都是持久线路；Desktop 是 relay，拥有全部 socket，做所有跨连接 I/O。
 * 两个循环：
 *  - roster loop：把"其它连接"的 agent 联合名册推给每个网关
 *    （bot_relay.roster.sync），message_agent 据此解析跨网关目标；
 *  - drain loop：收集每个网关 outbox 的信封（bot_relay.outbox.drain），
 *    在目标连接自己的 socket 上投递（bot_relay.deliver），把回信写回
 *    发送方网关（bot_relay.reply）——waiter 唤醒发送 agent。
 * 旧后端缺 RPC 时逐调用失败并跳过——relay 降级到连接子集支持的范围。
 *
 * 文件管道语义（网关侧）见根仓 crates/eleve-app/src/bot_relay.rs。
 */
import { requestForBot, listRemoteConnections } from './connections';
import type { RemoteConnection } from './connections';
import { getWsClient } from './ws-client';
import { fetchBotsRoster, type BotRosterEntry } from '../utils/api';
// 🔴 round-104：行级 attention 徽标（对齐 Hermes `$botAttention`）——
// 独立模块：`plugins/bots/state.ts` 反向依赖本文件（fetchUnionRoster），
// 两处不能共用同一个 store 文件（会成环）。
import { attentionKey, clearBotAttention, noteBotAttention } from '../hooks/useBotAttention';
import {
  clearPeerApproval,
  clearPeerApprovalRequest,
  notePeerApproval,
} from '../plugins/bots/peerApprovals';

// ── 节奏常量（对齐 relay.ts）──
const RELAY_ROSTER_INTERVAL_MS = 60_000;
/** backstop 节奏：push 信号（bot_relay.outbox.pending，v2）承载信封延迟，
 *  30s 轮询兜旧后端/丢事件（对齐 #93594 注释） */
const RELAY_DRAIN_INTERVAL_MS = 30_000;
/** deliver 客户端预算：`TURN_WAIT_SECONDS`（lock wait 120s，ELEVE 无锁=
 *  跨厂商兼容余量）+ 单轮 `TURN_ATTEMPT_TIMEOUT_SECONDS`（600s）× 最多
 *  `TURN_MAX_ATTEMPTS`（2 次：首次 + 一次策略性重试）+ 结算余量 180s。
 *
 *  🔴 round-111：此前写死 1_500_000ms（1500s），**小于后端最坏 1800s** ——
 *  于是在"首次 attempt 超时 → 自动重试"的那条路径上，Desktop 会在目标仍在
 *  跑的轮上先放弃、写回一条"投递失败"；几秒后真实回信写好却已无收件人
 *  （发送侧 waiter 的超时回执也已发出）。数字必须与 `eleve_core::bot` 的
 *  `DELIVER_WORST_CASE_SECONDS` 同源。
 *
 *  🔴 r119（botmode 审查 P1-2）：预算口径与 Hermes `tools/bot_relay.py:44-61`
 *  逐值对齐——120 + 600×2 + 180 = **1500s**（与 Hermes 前端的
 *  `relay-budget.ts RELAY_DELIVER_TIMEOUT_MS` 同值）。此前 ELEVE 取
 *  900×2+60 = 1860s，与 Hermes 的 1500s 分叉：Hermes Desktop 调 ELEVE
 *  gateway 时会在 1500s 先放弃而 ELEVE handler 还在跑。混搭组网下两端
 *  必须同预算，这是本轮回填的主要动因。
 *
 *  🔴 round-111b（自查修复）：**导出 + 由测试钉住具体数值**（`bot-relay-timeouts.test.ts`）
 *  ——此前它是模块内字面量，后端改 `TURN_MAX_ATTEMPTS`/单轮预算时前端会**静默**
 *  不同步（无编译期、无测试信号）。现在漂移会响亮失败，与后端
 *  `assert_eq!(TURN_ATTEMPT_TIMEOUT_SECONDS, 600)` 同一手法。 */
export const RELAY_DELIVER_TIMEOUT_MS = (120 + 600 * 2 + 180) * 1000;

/** canonical `bot_relay.deliver` 结果（Hermes Desktop 同形状）。
 *
 * 新目标网关可能返回 `queued` / `claimed` 而不立即给终态；Desktop 必须保留
 * 信封并在后续 drain 里用同一 `id` 重拨，直到读到持久 terminal。旧 ELEVE
 * 网关仍返回 `{reply}`（无 status），必须继续按 settled 兼容。 */
export interface RelayDeliverResult {
  status?: string;
  delivery_id?: string;
  admission_id?: string | null;
  retry_admission_id?: string | null;
  refused?: boolean | null;
  reply?: string;
  error?: string;
  reason?: string;
}

export type RelaySettleAction =
  | { kind: 'post'; status: 'settled' | 'failed'; reply: string; error: string; reason: string }
  | { kind: 'retain'; status?: 'ambiguous' | 'queued' | 'claimed' | 'canonical' }
  | { kind: 'retain_unidentified'; status?: string };

/**
 * 归一 canonical/legacy deliver 结果。
 *
 * - canonical terminal 必须有本信封的 `delivery_id` + `admission_id`；
 *   `refused=true` 的 failed 是唯一允许没有 admission 的终态；
 * - `queued` / `claimed` / `ambiguous` 只保留，不写发送方回执；
 * - legacy `{reply}` 缺 identity，但仍按 settled 兼容，避免旧网关降级。
 */
export function settleRelayDeliveryResult(
  res: RelayDeliverResult | null | undefined,
  envelopeId: string,
): RelaySettleAction {
  if (!res) return { kind: 'retain_unidentified' };

  const status = typeof res.status === 'string' ? res.status : (res.reply !== undefined ? 'settled' : '');
  const deliveryId = String(res.delivery_id || '');
  const admissionId = String(res.admission_id || '');
  const refused = res.refused === true;
  const identityOk =
    (!deliveryId && status === 'settled' && res.reply !== undefined) ||
    (deliveryId === envelopeId && (Boolean(admissionId) || refused));
  if (!identityOk) return { kind: 'retain_unidentified', status: status || undefined };

  if (status === 'settled') {
    return {
      kind: 'post',
      status: 'settled',
      reply: String(res.reply || ''),
      error: String(res.error || ''),
      reason: String(res.reason || ''),
    };
  }
  if (status === 'failed') {
    return {
      kind: 'post',
      status: 'failed',
      reply: String(res.reply || ''),
      error: String(res.error || res.reply || 'delivery failed'),
      reason: String(res.reason || ''),
    };
  }
  if (status === 'ambiguous' || status === 'queued' || status === 'claimed' || status === 'canonical') {
    return { kind: 'retain', status };
  }
  return { kind: 'retain', status: undefined };
}

/** 每个 sender 的 pending envelope：canonical queued 后目标网关不回终态，
 *  后续 drain 用同一 id 重拨；只有 postReply 成功才从 pending 移除。 */
const pendingRelays = new Map<string, Map<string, RelayEnvelope>>();

/** 已向目标网关发起过 deliver 的 envelope。即使响应丢失，目标侧可能已经
 *  committed admission / terminal；此后 sender/target 断连只是 transport
 *  状态未知，不能再写 `runtime_offline` terminal 顶掉真实回执。 */
const attemptedRelays = new Set<string>();

function relayAttemptKey(senderId: string, envelopeId: string): string {
  return `${senderId}::${envelopeId}`;
}

function pendingRelaysFor(senderId: string): Map<string, RelayEnvelope> {
  const pending = pendingRelays.get(senderId) || new Map<string, RelayEnvelope>();
  pendingRelays.set(senderId, pending);
  return pending;
}

/** 本地（主）连接的稳定 id */
export const LOCAL_CONNECTION_ID = 'local';

interface RelayAgentRow {
  profile: string;
  handle: string;
  connection_id: string;
  connection_label: string;
  title?: string;
  description?: string;
}

interface RelayEnvelope {
  id: string;
  created_at: number;
  from_profile: string;
  from_handle: string;
  target_connection: string;
  target_profile: string;
  target_handle: string;
  message: string;
}

/** Desktop 当前可达的全部连接（本地 + 远程注册表）。 */
function relayConnections(): Array<{ id: string; label: string; remote: RemoteConnection | null }> {
  const conns: Array<{ id: string; label: string; remote: RemoteConnection | null }> = [
    { id: LOCAL_CONNECTION_ID, label: '本机', remote: null },
  ];
  for (const c of listRemoteConnections()) {
    conns.push({ id: c.id, label: c.name, remote: c });
  }
  return conns;
}

function routeOf(conn: { id: string; remote: RemoteConnection | null }) {
  return conn.remote ? { connectionId: conn.remote.id, profile: 'default' } : null;
}

// ── 每连接的 last-good agent rows：拉取闪断复用上次数据，防止把"活着
// 的机器"误推成缺席（网关侧 liveness 把新鲜 roster 的缺席读作确定离线
// → 假 runtime_offline 拒绝，对齐 relay.ts relayAgentsCache 注释）──
const relayAgentsCache = new Map<string, RelayAgentRow[]>();
const RELAY_AGENTS_CACHE_MAX = 32;

/** 拉一个连接上的 agents（失败返回 null ≠ 真空列表，两者语义不同）。 */
async function relayAgentsOn(
  conn: { id: string; label: string; remote: RemoteConnection | null },
): Promise<RelayAgentRow[] | null> {
  try {
    // 🔴 round-78d P0（契约断点修复）：后端 bots.roster 恒返回信封对象
    // {bots:[...]}（rpc_bots.rs:469）——此前按裸数组判 Array.isArray 恒 false
    // → relayAgentsOn 恒空（且空数组≠null 绕过 last-good 兜底）→ roster.sync
    // 向各网关推空名册 → 跨网关目标解析全体"确定离线"拒绝
    const roster = await requestForBot<{ bots?: BotRosterEntry[] }>(routeOf(conn), 'bots.roster', {});
    const rows = Array.isArray(roster?.bots) ? roster.bots : [];
    return rows.map(e => ({
      profile: String(e.profile || ''),
      handle: String(e.handle || e.profile || ''),
      connection_id: conn.id,
      connection_label: conn.label,
      title: String(e.display_name || ''),
    })).filter(r => r.profile);
  } catch {
    return null;
  }
}

/** roster loop 单步：每连接推"其它连接"的 agents 联合名册（防重入包装）。 */
async function syncRelayRosters(): Promise<void> {
  if (rosterBusy) {
    rosterRerun = true; // 在飞期间有新信号 → 收口后补一轮（对齐 drain 框架）
    return;
  }
  rosterBusy = true;
  try {
    await syncRelayRostersUnlocked();
  } finally {
    rosterBusy = false;
    if (rosterRerun && !relayStopped) {
      rosterRerun = false;
      void syncRelayRosters();
    } else {
      rosterRerun = false;
    }
  }
}

async function syncRelayRostersUnlocked(): Promise<void> {
  const connections = relayConnections();
  if (connections.length < 2) return;

  const agentsByConnection = new Map<string, RelayAgentRow[]>();
  await Promise.all(
    connections.map(async conn => {
      const agents = await relayAgentsOn(conn);
      if (agents === null) {
        // 瞬时失败：复用该连接的 last-good（没有则本轮贡献空——绝不把
        // 失败读成"这台机器的 agent 都没了"）
        agentsByConnection.set(conn.id, relayAgentsCache.get(conn.id) || []);
      } else {
        // 🔴 round-78：超限按插入序淘汰最旧（此前全表 clear 会把其他连接
        // 的 last-good 一并抹掉，下一轮失败读空）；断连清理仍是权威回收
        while (relayAgentsCache.size >= RELAY_AGENTS_CACHE_MAX) {
          const oldest = relayAgentsCache.keys().next().value;
          if (oldest === undefined) break;
          relayAgentsCache.delete(oldest);
        }
        relayAgentsCache.set(conn.id, agents);
        agentsByConnection.set(conn.id, agents);
      }
    }),
  );

  // 从注册表消失的连接是真断连——清缓存，重连后从活数据开始
  const liveIds = new Set(connections.map(c => c.id));
  for (const id of [...relayAgentsCache.keys()]) {
    if (!liveIds.has(id)) relayAgentsCache.delete(id);
  }

  await Promise.all(
    connections.map(async conn => {
      const others: RelayAgentRow[] = [];
      for (const [id, agents] of agentsByConnection) {
        if (id !== conn.id) others.push(...agents);
      }
      try {
        await requestForBot(routeOf(conn), 'bot_relay.roster.sync', { agents: others });
      } catch {
        // 旧后端没有 relay RPC——跳过该连接
      }
    }),
  );
}

/** drain loop 单步：收每个网关的 outbox → 目标连接投递 → 回信写回发送方。 */
async function drainRelayOutboxes(): Promise<void> {
  if (drainBusy) {
    // push 信号与在飞 drain 竞态：网关签名单调（每个新信封只广播一次），
    // 不重跑就会等满轮询间隔——记住并排一次跟进
    drainRerun = true;
    return;
  }
  drainBusy = true;
  try {
    const connections = relayConnections();
    if (connections.length < 2) {
      // 单连接也要跑房间卡裁决 outbox（本地权威 + 已回连的 target 场景）。
      void drainPeerApprovalOutbox();
      return;
    }
    const byId = new Map(connections.map(c => [c.id, c]));

    for (const sender of connections) {
      let envelopes: RelayEnvelope[] = [];
      try {
        const res = await requestForBot<{ envelopes?: RelayEnvelope[] }>(
          routeOf(sender), 'bot_relay.outbox.drain', {},
        );
        envelopes = Array.isArray(res?.envelopes) ? res.envelopes : [];
      } catch {
        continue;
      }

      // 先把本拍 claim 到的信封并入 pending；canonical queued/claimed 的信封
      // 已被发送方 claim，下一拍 drain 不会再从 outbox 返回。
      const pending = pendingRelaysFor(sender.id);
      for (const envelope of envelopes) {
        const envelopeId = String(envelope?.id || '');
        if (envelopeId && !pending.has(envelopeId)) {
          pending.set(envelopeId, structuredClone(envelope));
        }
      }

      // claimed-but-unACKed 的信封每拍重拨；同 ID 目标网关按持久 admission
      // 幂等，不会二次注入。
      for (const envelope of pending.values()) {
        const envelopeId = String(envelope?.id || '');
        if (!envelopeId) continue;
        const target = byId.get(String(envelope?.target_connection || ''));
        // 🔴 round-104：attention 锚行 = `${connectionId}::${profile}`
        // （对齐 Hermes `${target.id}::${target_profile}`）
        const attentionTarget = attentionKey(
          String(envelope?.target_connection || ''),
          String(envelope?.target_profile || ''),
        );

        const postReply = async (payload: { error?: string; reason?: string; reply?: string }) => {
          try {
            await requestForBot(routeOf(sender), 'bot_relay.reply', { id: envelopeId, ...payload });
            pending.delete(envelopeId);
            attemptedRelays.delete(relayAttemptKey(sender.id, envelopeId));
          } catch {
            // 发送方网关不可达——保留 pending，下一拍重试回执
          }
        };

        if (!target) {
          // 一旦已向目标发起过 deliver，断连不能被判成 runtime_offline：
          // 目标可能已经 queued/terminal，只是结果还没回来。
          if (attemptedRelays.has(relayAttemptKey(sender.id, envelopeId))) continue;
          await postReply({
            error: `connection '${envelope?.target_connection}' is not connected to this Desktop right now`,
            reason: 'runtime_offline',
          });
          continue;
        }

        try {
          const fromProfile = String(envelope?.from_profile || '');
          const fromHandle = String(envelope?.from_handle || '');
          // canonical author 同时保留 from_*：新网关据此走 queued/claimed
          // admission 协议；旧 ELEVE 网关忽略 author 但仍能读 from_*。
          const author = fromProfile
            ? {
                id: `bot:${sender.id}/${fromProfile}`,
                name: fromHandle || fromProfile,
                is_bot: true,
                origin: sender.id,
              }
            : undefined;
          attemptedRelays.add(relayAttemptKey(sender.id, envelopeId));
          const res = await requestForBot<RelayDeliverResult>(
            routeOf(target),
            'bot_relay.deliver',
            {
              // 稳定投递身份：目标网关按同 ID 做持久 admission；重试不新开一轮。
              id: envelopeId,
              profile: String(envelope?.target_profile || ''),
              message: String(envelope?.message || ''),
              // 🔴 round-113：relayed DM 的作者一律带 origin（**本机 "local" 也带**）
              // ——对齐 Hermes bot_relay.deliver 的 from_connection
              //（*"a relayed DM always crosses gateways"*）。目标网关据此把归属
              // 前缀改写成 `@handle@connection`，收件方回信不再错投给本机同名 agent。
              from_profile: fromProfile,
              from_handle: fromHandle,
              from_connection: sender.id,
              ...(author ? { author } : {}),
            },
            RELAY_DELIVER_TIMEOUT_MS,
          );
          const settle = settleRelayDeliveryResult(res, envelopeId);
          if (settle.kind === 'retain' || settle.kind === 'retain_unidentified') {
            if (settle.status === 'ambiguous') {
              noteBotAttention(attentionTarget, 'unknown_execution', 'unknown delivery execution; retained for recovery');
            } else if (settle.kind === 'retain_unidentified') {
              noteBotAttention(attentionTarget, 'unknown', 'Delivery identity unavailable; retained for recovery');
            }
            continue;
          }
          if (settle.status === 'failed') {
            noteBotAttention(attentionTarget, settle.reason || 'delivery failed', settle.error || settle.reason || 'delivery failed');
          } else {
            // 🔴 round-104：一次成功交互清除该行的 attention 徽标（对齐 Hermes）
            clearBotAttention(attentionTarget);
          }
          await postReply({
            ...(settle.status === 'settled' ? { reply: settle.reply } : {}),
            ...(settle.status === 'failed' ? { error: settle.error } : {}),
            ...(settle.reason ? { reason: settle.reason } : {}),
          });
        } catch (error) {
          // typed reason 编码在后端错误文本 `[reason=xxx]` 后缀里——解析出来
          // 转成结构化 reason（发送 agent 按类分支：auth/rate limit/offline）
          const msg = error instanceof Error ? error.message : String(error);
          const m = /\[reason=([a-z_]+)\]/.exec(msg);
          const reason = m?.[1] || '';
          // transport exception 可能发生在 committed admission 之后；无 reason
          // 或 runtime_unavailable 时保留信封等待 recovery，不写终态 failed。
          if (!reason || reason === 'runtime_unavailable') {
            noteBotAttention(attentionTarget, reason || 'unknown', msg || String(error));
            continue;
          }
          await postReply({ error: msg, reason });
          // 🔴 round-104：只对"需要用户介入"的类别置位行级告警
          // （agent_blocked / provider_auth_or_access / provider_quota_limit /
          //  missing_config）；transient（rate_limit / server_error /
          //  delivery_timeout / runtime_offline）由 noteBotAttention 内部白名单
          //  静默忽略——对齐 Hermes `BOT_ATTENTION_CLASSES`。
          noteBotAttention(attentionTarget, reason, msg);
        }
      }
    }

    // 🔴 stage-5 P1-b：authority 的 remote 成员轮投递队列（hosted rooms）
    void drainPeerDispatches();
    // 🔴 2026-10-25：房间卡裁决 outbox → target approve（remote approval 闭环）
    void drainPeerApprovalOutbox();
    // 🔴 round-94：投递之前先确保**票已就位**（无票 authority 直接
    // turn.failed，根本不会产出 dispatch 行——补票只能前置）
    void syncRoomGrants();
  } finally {
    drainBusy = false;
    if (drainRerun) {
      drainRerun = false;
      scheduleRelayPushDrain();
    }
  }
}

// ══════════════════════════════════════════════════════════════════
// 🔴 stage-5 P1-b：跨网关群聊成员轮骑行投递（authority-as-dispatcher）
// authority 网关的讨论驱动遇 remote 成员 → 签发 grant 入队 → 本循环拉取
// → 按 UNION roster 找目标连接 → 骑 route 调 bot.rooms.peer.dispatch →
// 轮询目标 status → 回写 bot.rooms.peer_result（authority 驱动收口）。
// Desktop 只持有 socket 中转，grant 由 authority 签好（Desktop 无 secret）。
// ══════════════════════════════════════════════════════════════════

interface PendingDispatch {
  id: string;
  room_id: string;
  room_name: string;
  turn_id: string;
  member_id: string;
  member_profile: string;
  grant_token: string;
  /** 🔴 round-78e 版本双兼容：新后端 serde 键 `dispatch`；未更新的远端网关
   * 仍是 `dispatch_json`（round-78d 曾因此整体死路）——读取处必须二选一 */
  dispatch?: Record<string, unknown>;
  dispatch_json?: Record<string, unknown>;
  prompt: string;
}

/** 取 dispatch 载荷（新旧键双兼容） */
function dispatchPayloadOf(d: PendingDispatch): Record<string, unknown> | undefined {
  return d.dispatch ?? d.dispatch_json;
}

interface PeerTurnStatus {
  state: 'running' | 'completed' | 'cancelled';
  reply?: string | null;
  /** 🔴 2026-10-25：成员会话的外部写入快照（target 在收口帧附带；authority
   *  据此把远端成员的 CLI/工具写入回填进房间日志，对齐 Hermes
   *  group-external-writes 的跨机分支）。 */
  external?: {
    session_id: string;
    max_id: number;
    rows: Array<{ id: number; text: string }>;
  };
  /** 🔴 2026-10-25：target 成员轮的待决审批（running 帧；Desktop 展示后
   *  调 target `bot.rooms.peer.approve` 转发裁决）。 */
  pending_approval?: {
    request_id: string;
    command: string;
    description: string;
    pattern_key: string;
    allow_session: boolean;
    allow_permanent: boolean;
  };
}

/** 在飞轮询防重入（dispatchId → true） */
const dispatchPollers = new Map<string, boolean>();
/** 已向 authority 镜像过的远端审批（`dispatch:request`；防每 tick 重报） */
const notedPeerApprovals = new Set<string>();
/** dispatch → 最近一次已镜像的 request_id（target 审批消失时用于清房间卡）。 */
const notedApprovalRequests = new Map<string, string>();
/** 正在转发的房间卡裁决（`room:request`；防 take/ack 并发重入） */
const forwardingApprovals = new Set<string>();
export const PEER_POLL_INTERVAL_MS = 5_000;
/** 366 × 5s = 1830s = 后端 **`ROOM_TURN_TIMEOUT_SECONDS`**（hosted room
 *  单成员轮预算，对齐 Hermes `hosted_room_driver.py:107 turn_timeout_seconds`）。
 *
 *  🔴 r119（botmode 审查 P1-2）：此前这里跟的是 relay 的
 *  `TURN_ATTEMPT_TIMEOUT_SECONDS`（900s）——两个预算被混用一个常量。Hermes
 *  侧群成员轮（1830s）本来就比 relay attempt（600s）宽：成员轮跑隐藏 room
 *  session、可含工具多轮、超时走 deferred 不中断。后端拆常量后这里跟
 *  `ROOM_TURN_TIMEOUT_SECONDS`。
 *
 *  🔴 round-111b（自查修复）：原注释写"与后端 REPLY_WAIT_SECONDS 对齐"——
 *  round-111 之后 `REPLY_WAIT_SECONDS` 已是**发送侧 relay waiter** 预算，
 *  不再是单轮值。若有人照那条注释把 ticks 提到"对齐"，peer 轮询会多等一倍。 */
export const PEER_POLL_MAX_TICKS = 366;
/** 轮询总预算（ms）——数值由测试钉住（见 `bot-relay-timeouts.test.ts`）。 */
export const PEER_POLL_BUDGET_MS = PEER_POLL_INTERVAL_MS * PEER_POLL_MAX_TICKS;

/** 按 profile 找归属连接（返回 null=不可达，返回 ambiguous=跨连接同名歧义）。
 * 🔴 2026-09-05 P1-3 修复：路由解析不能只依赖 UI 层填充的 unionLastGood
 * （仅 BotsPane/BotsView 挂载时 fetchUnionRoster 写入——用户不开 Bots
 * 面板则恒空，跨网关成员投递全部 "no connected machine hosts profile"
 * 静默失败）。relayAgentsCache 由 roster 循环常驻填充（与 UI 无关），
 * 作为等价数据源的 fallback。
 * 🔴 2026-09-05 round-48：同名 profile 出现在多个连接 → 返回 ambiguous
 * （对齐 Hermes 跨连接 @name-device 消歧的保守面——两台机器都跑 "dixie"
 * 时盲选第一台会把投递送错机器；诚实失败优于错误路由）。 */
function findConnectionForProfile(profile: string): { conn?: { id: string; remote: RemoteConnection | null }; ambiguous: boolean } {
  const matchedConnIds = new Set<string>();
  const sources: Array<Map<string, Array<{ profile: string }>>> = [unionLastGood, relayAgentsCache];
  for (const source of sources) {
    for (const [connId, entries] of source) {
      if (entries.some(e => e.profile === profile)) matchedConnIds.add(connId);
    }
  }
  const connections = relayConnections().filter(c => matchedConnIds.has(c.id));
  return { conn: connections[0], ambiguous: connections.length > 1 };
}

/** 拉各 authority 的 pending 队列（drain 循环每 tick 调用） */
async function drainPeerDispatches(): Promise<void> {
  for (const conn of relayConnections()) {
    let items: PendingDispatch[] = [];
    try {
      const res = await requestForBot<{ dispatches?: PendingDispatch[] }>(
        routeOf(conn), 'bot.rooms.peer_dispatches.pending', {},
        // 🔴 round-87：15s → 60s——满额 4×15MB 附件的 dispatch 载荷 ~80MB，
        // 拉取即认领（pending→sent）：15s 超时后行已 sent、投递循环不再启动
        // → authority 只能等 900s 轮预算超时（大附件场景隐性失败放大）。
        60_000,
      );
      items = Array.isArray(res?.dispatches) ? res.dispatches : [];
    } catch {
      continue; // 旧后端/离线——跳过
    }
    for (const d of items) {
      // 🔴 round-78e：dispatch 载荷新旧键双兼容（dispatchPayloadOf）
      if (d?.id && d?.grant_token && dispatchPayloadOf(d)) void deliverPeerDispatch(conn, d);
    }
  }
}

// ── 🔴 stage-5 P2.5：replica 维护循环（参与者网关持权威日志副本——
// authority 死亡后可显式接管）──

interface ReplicaTarget {
  authorityId: string;
  roomId: string;
  targetConnId: string;
}

/** peer dispatch 投递成功的房间 → 副本维护三元组 */
const replicaTargets = new Map<string, ReplicaTarget>(); // key: `${authorityId}:${roomId}`

/** 同步各副本：从 authority 拉房间 + 全量日志（讨论线程 ≤10 条发言，全量
 *  幂等最简单），骑行写 target 的 replica（ingest 幂等跳过已有序列）。
 *  🔴 P2-7：防重入包装（与 syncRelayRosters 同框架）。 */
async function syncReplicas(): Promise<void> {
  if (replicaBusy) {
    replicaRerun = true;
    return;
  }
  replicaBusy = true;
  try {
    await syncReplicasUnlocked();
  } finally {
    replicaBusy = false;
    if (replicaRerun && !relayStopped) {
      replicaRerun = false;
      void syncReplicas();
    } else {
      replicaRerun = false;
    }
  }
}

async function syncReplicasUnlocked(): Promise<void> {
  const connections = relayConnections();
  for (const [key, t] of replicaTargets) {
    const authority = connections.find(c => c.id === t.authorityId);
    const target = connections.find(c => c.id === t.targetConnId);
    if (!authority || !target) {
      // 🔴 round-78：调度条目随连接消失清理（此前只增不清——连接移除后
      // 条目慢性残留）。下次投递成功会重新登记；临时掉线同删，重建成本
      // 低（一次 dispatch）。服务器侧副本数据不受影响（那是网关侧持久层）
      replicaTargets.delete(key);
      continue;
    }
    try {
      const roomRes = await requestForBot<{
        rooms?: Array<{
          room_id: string;
          name: string;
          members?: unknown[];
          authority_epoch?: number;
          authority_gateway_id?: string;
        }>;
      }>(routeOf(authority), 'bot.rooms.list', {}, 15_000);
      const room = roomRes?.rooms?.find(r => r.room_id === t.roomId);
      if (!room) continue; // authority 侧房间已散（disband/接管转移）——副本保留
      const meta = {
        room_id: t.roomId,
        room_name: room.name,
        members_json: JSON.stringify(room.members ?? []),
        // 🔴 2026-10-25：副本不是恒 epoch 1——必须带 authority 的真实
        // epoch/gateway id，否则 promote 后的 fencing 代次与 authority 分叉。
        authority_gateway_id: room.authority_gateway_id ?? t.authorityId,
        authority_epoch: Number(room.authority_epoch ?? 1),
      };
      // 🔴 2026-10-25：不再只拉第一页。先问 target 已到哪一 seq，再按
      // `has_more` 逐页补齐——此前恒 since_seq=0/limit=500，500 条后的
      // 事件永远不会进副本，promote 后日志出洞。
      let since = 0;
      try {
        const st = await requestForBot<{ last_seq?: number }>(
          routeOf(target),
          'groups.replica_state',
          { room_id: t.roomId },
          10_000,
        );
        since = Number(st?.last_seq ?? 0);
      } catch {
        // 新副本/旧 target：从头拉
      }
      let pages = 0;
      let firstPage = true;
      while (pages < 40) {
        const evRes = await requestForBot<{ events?: unknown[]; has_more?: boolean }>(
          routeOf(authority),
          'bot.rooms.events',
          { room_id: t.roomId, since_seq: since, limit: 500 },
          15_000,
        );
        const events = evRes?.events ?? [];
        // 空房间也要 ingest 一次 meta（否则 target 不知道怎么 promote 空房）。
        if (!events.length && !firstPage) break;
        await requestForBot(
          routeOf(target),
          'bot.rooms.replica.ingest',
          { meta, events },
          15_000,
        );
        firstPage = false;
        if (!events.length || !evRes?.has_more) break;
        const last = events[events.length - 1] as { seq?: number } | undefined;
        const next = Number(last?.seq ?? since);
        if (!Number.isFinite(next) || next <= since) break;
        since = next;
        pages += 1;
      }
    } catch {
      // authority/target 暂不可达——下轮重试
    }
  }
}

// ══════════════════════════════════════════════════════════════════
// 🔴 round-94：跨机授权握手（Desktop 作 courier）
// 对齐 Hermes `groups.peer.invite/revoke/register`：**票由 target 自签自验**。
// 此前 authority 用自己的 home 密钥签发、target 用自己的密钥验签（per-home
// 随机）→ 跨机恒 SignatureMismatch。修法不是同步密钥，而是让签发方与验签方
// 同为 target——两机之间不共享任何密钥。
//
// 闭环：
//   ① authority: bot.rooms.grant.pending   → 谁缺票 + invite 所需 fencing 坐标
//   ② target:    bot.rooms.grant.invite    → target 用自己的密钥签一张票
//   ③ target:    bot.rooms.grant.capabilities → target 自验并回显全部坐标（probe）
//   ④ authority: bot.rooms.grant.register  → 三重比对（probe↔room↔票面）后落库
//
// 为什么必须**前置**：无票时 authority 的远端成员轮直接 turn.failed，压根不
// 产出 dispatch 行——"投递失败再补票"这条兜底路径不存在。
// ══════════════════════════════════════════════════════════════════

interface GrantNeed {
  room_id: string;
  member_id: string;
  member_profile: string;
  home_install_id: string;
  authority_gateway_id: string;
  authority_epoch: number;
  expires_at: number | null;
}

/** 握手失败退避（目标离线时不要每 tick 打三趟 RPC） */
const grantRetryAfter = new Map<string, number>();
const GRANT_RETRY_BACKOFF_MS = 60_000;
/** 在飞握手防重入 */
const grantHandshakes = new Set<string>();
/** 票寿命（秒）——提前 5 分钟续（pending 判据里的 refresh_margin_secs） */
const GRANT_TTL_SECONDS = 86_400;
const GRANT_REFRESH_MARGIN_SECS = 300;

/** 问各 authority「谁缺票」，按回执跑三步闭环 */
async function syncRoomGrants(): Promise<void> {
  for (const authority of relayConnections()) {
    let needs: GrantNeed[] = [];
    try {
      const res = await requestForBot<{ needs?: GrantNeed[] }>(
        routeOf(authority),
        'bot.rooms.grant.pending',
        { refresh_margin_secs: GRANT_REFRESH_MARGIN_SECS },
        15_000,
      );
      needs = Array.isArray(res?.needs) ? res.needs : [];
    } catch {
      continue; // 旧后端（无该 RPC）/ 离线——跳过
    }
    for (const n of needs) {
      if (!n?.room_id || !n?.member_id || !n?.member_profile) continue;
      const key = `${authority.id}:${n.room_id}:${n.member_id}`;
      if (grantHandshakes.has(key)) continue;
      if (Date.now() < (grantRetryAfter.get(key) || 0)) continue;
      void runGrantHandshake(authority, n, key);
    }
  }
}

async function runGrantHandshake(
  authority: { id: string; remote: RemoteConnection | null },
  n: GrantNeed,
  key: string,
): Promise<void> {
  grantHandshakes.add(key);
  try {
    const { conn: target, ambiguous } = findConnectionForProfile(n.member_profile);
    if (!target || ambiguous) {
      // 目标不在线 / 跨连接同名歧义——退避重试（名册变化后可能可达；歧义不盲
      // 选路由，与 deliverPeerDispatch 同一保守面）
      grantRetryAfter.set(key, Date.now() + GRANT_RETRY_BACKOFF_MS);
      return;
    }
    // ② target 自签
    const inv = await requestForBot<{ grant?: string }>(
      routeOf(target),
      'bot.rooms.grant.invite',
      {
        room_id: n.room_id,
        member_id: n.member_id,
        home_install_id: n.home_install_id,
        authority_gateway_id: n.authority_gateway_id,
        authority_epoch: n.authority_epoch,
        target_profile: n.member_profile,
        ttl_seconds: GRANT_TTL_SECONDS,
      },
      15_000,
    );
    const grant = String(inv?.grant || '');
    if (!grant) throw new Error('target issued an empty grant');
    // ③ target 自验回显——authority 没有 target 的密钥，票面不可信，probe 是
    // 唯一可交叉校验的坐标来源
    const probe = await requestForBot<Record<string, unknown>>(
      routeOf(target), 'bot.rooms.grant.capabilities', { grant }, 15_000,
    );
    // ④ authority 落库（Hermes: "Persistence is the publication boundary."）
    await requestForBot(
      routeOf(authority),
      'bot.rooms.grant.register',
      { room_id: n.room_id, member_id: n.member_id, grant, probe, target_url: target.id },
      15_000,
    );
    grantRetryAfter.delete(key);
  } catch (e) {
    grantRetryAfter.set(key, Date.now() + GRANT_RETRY_BACKOFF_MS);
    console.warn('[bot-relay] grant handshake failed:', key, e);
  } finally {
    grantHandshakes.delete(key);
  }
}

/** 单条投递：目标连接 dispatch → 轮询 status → peer_result 回写 */
async function deliverPeerDispatch(authority: { id: string; remote: RemoteConnection | null }, d: PendingDispatch): Promise<void> {
  if (dispatchPollers.has(d.id)) return;
  dispatchPollers.set(d.id, true);
  try {
    const postResult = async (payload: {
      reply?: string;
      error?: string;
      external?: PeerTurnStatus['external'];
    }) => {
      try {
        await requestForBot(routeOf(authority), 'bot.rooms.peer_result', { id: d.id, ...payload });
      } catch {
        // authority 暂不可达——轮询照跑，authority 超时兜底
      }
    };

    const { conn: target, ambiguous } = findConnectionForProfile(d.member_profile);
    if (!target) {
      await postResult({ error: `no connected machine hosts profile '${d.member_profile}'` });
      return;
    }
    if (ambiguous) {
      // 🔴 round-48：跨连接同名——不盲选路由（诚实失败，authority 侧
      // turn.failed 可见；对齐 Hermes name-device 消歧前的保守面）
      await postResult({
        error: `profile '${d.member_profile}' is ambiguous across multiple connections`,
      });
      return;
    }

    try {
      await requestForBot(
        routeOf(target),
        'bot.rooms.peer.dispatch',
        { grant_token: d.grant_token, dispatch: dispatchPayloadOf(d), prompt: d.prompt },
      );
      // 🔴 stage-5 P2.5：本目标网关成为该房间的 replica 持有者——纳入副本
      // 维护循环（authority 日志增量 → target ingest），authority 死后可接管
      replicaTargets.set(`${authority.id}:${d.room_id}`, {
        authorityId: authority.id,
        roomId: d.room_id,
        targetConnId: target.id,
      });
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      const m = /\[reason=([a-z_]+)\]/.exec(msg);
      await postResult({ error: msg, ...(m ? { reason: m[1] } : {}) });
      return;
    }

    // 轮询目标侧成员轮收口（预算内；🔴 round-78：不再回喂 cursor——peer
    // status 已改无状态窗口扫描（自含"落库认领→TurnEnd 收口"完整状态机），
    // 回喂 cursor 会让我们的消息滑出增量窗口 → TurnEnd 永不收口 → 900s
    // 空转。since_seq 恒定传 0（后端 wire 兼容参数，不参与窗口计算））
    for (let _tick = 0; _tick < PEER_POLL_MAX_TICKS; _tick++) {
      // 🔴 P2-6：插件禁用/重载时终止在飞轮询（此前僵尸循环对远程网关
      // 继续打 status RPC 最长 900s）
      if (relayStopped) return;
      await sleep(PEER_POLL_INTERVAL_MS);
      if (relayStopped) return;
      // 🔴 P2-3 传播链（每 ~30s 感知一次 authority 侧 stop/disband 取消）：
      // authority 行已 cancelled → 调目标网关 peer.cancel（stop permission
      // 围栏 cancelled_set，对齐 Hermes "persist stop intent → peer ack"
      // 两段式）→ authority stop 分支已自行收口，无需回写。
      if (_tick % 6 === 5) {
        try {
          const st = await requestForBot<{ status?: string | null }>(
            routeOf(authority), 'bot.rooms.peer_dispatches.state', { id: d.id }, 10_000,
          );
          if (st?.status === 'cancelled') {
            try {
              await requestForBot(
                routeOf(target), 'bot.rooms.peer.cancel',
                { grant_token: d.grant_token, dispatch: dispatchPayloadOf(d) }, 10_000,
              );
            } catch { /* 目标不可达——围栏丢失可接受（authority 已收口） */ }
            return;
          }
        } catch { /* authority 暂不可达——下个窗口再查 */ }
      }
      try {
        const res = await requestForBot<{ status?: PeerTurnStatus }>(
          routeOf(target),
          'bot.rooms.peer.status',
          { grant_token: d.grant_token, dispatch: dispatchPayloadOf(d), since_seq: 0 },
        );
        const st = res?.status;
        if (st?.state === 'running') {
          // 🔴 2026-10-25：target 成员轮抛出的审批 → 登记到 Desktop 的
          // 待决集合（App 级 Modal）。没有审批 = 清掉该 dispatch 的旧卡。
          const pa = st.pending_approval;
          const payload = dispatchPayloadOf(d);
          if (pa && payload) {
            const taskId = String(payload.task_id ?? d.turn_id ?? '');
            const generation = Number(payload.execution_generation ?? 1);
            notePeerApproval({
              dispatchId: d.id,
              targetConnId: target.id,
              authorityConnId: authority.id,
              grantToken: d.grant_token,
              dispatch: payload,
              prompt: d.prompt,
              requestId: pa.request_id,
              command: pa.command,
              description: pa.description,
              memberId: d.member_id,
              memberProfile: d.member_profile,
              roomId: d.room_id,
              taskId,
              executionGeneration: generation,
            });
            // 🔴 2026-10-25：把远端审批镜像到 authority 房间时间线（幂等；
            // 同一 request 只报一次）。authority 落 interaction.request 卡，
            // 用户也可在房间内裁决。
            const noteKey = `${d.id}:${pa.request_id}`;
            const previousRequest = notedApprovalRequests.get(d.id);
            if (previousRequest && previousRequest !== pa.request_id) {
              // target 换了审批：旧的房间卡先清掉，避免两卡并存点到已失效的那张。
              await clearAuthorityApproval(d.room_id, authority, d.id);
            }
            if (!notedPeerApprovals.has(noteKey)) {
              notedPeerApprovals.add(noteKey);
              notedApprovalRequests.set(d.id, pa.request_id);
              void requestForBot(
                routeOf(authority),
                'bot.rooms.peer.approval.note',
                {
                  room_id: d.room_id,
                  dispatch_id: d.id,
                  request_id: pa.request_id,
                  target_conn_id: target.id,
                  member_id: d.member_id,
                  task_id: taskId,
                  execution_generation: generation,
                  command: pa.command,
                  description: pa.description,
                },
                10_000,
              ).catch(() => {
                // authority 暂不可达——下一轮 target status 会再次触发（清 key）
                notedPeerApprovals.delete(noteKey);
                notedApprovalRequests.delete(d.id);
              });
            }
          } else {
            await clearAuthorityApproval(d.room_id, authority, d.id);
            clearPeerApproval(d.id);
          }
          continue;
        }
        if (st?.state === 'completed') {
          await clearAuthorityApproval(d.room_id, authority, d.id);
          clearPeerApproval(d.id);
          // 🔴 2026-10-25：把 target 采的外部写入快照一并转回 authority
          // （远端成员会话只在 target 可读——这是唯一能跨机回填的通道）。
          await postResult({ reply: String(st.reply || ''), external: st.external });
          return;
        }
        if (st?.state === 'cancelled') {
          await clearAuthorityApproval(d.room_id, authority, d.id);
          clearPeerApproval(d.id);
          await postResult({ error: 'cancelled by authority stop fence' });
          return;
        }
      } catch {
        // 目标暂不可达——预算内继续重试
      }
    }
    await clearAuthorityApproval(d.room_id, authority, d.id);
    clearPeerApproval(d.id);
    await postResult({ error: 'member turn did not finish within budget' });
  } finally {
    dispatchPollers.delete(d.id);
  }
}

interface RemoteApprovalOutboxItem {
  room_id: string;
  request_id: string;
  choice: 'once' | 'deny';
  target_conn_id: string;
  dispatch_id: string;
  member_id: string;
  member_profile: string;
  grant_token: string;
  dispatch: Record<string, unknown>;
  prompt: string;
}

/** 🔴 2026-10-25：房间卡裁决 → target approve → authority ack 的单步转发。 */
/** target 审批消失（完成/取消/另一客户端已裁决）→ 清 authority 房间卡。 */
async function clearAuthorityApproval(
  roomId: string,
  authority: { id: string; remote: RemoteConnection | null },
  dispatchId: string,
): Promise<void> {
  const requestId = notedApprovalRequests.get(dispatchId);
  if (!requestId) return;
  try {
    await requestForBot(
      routeOf(authority),
      'bot.rooms.peer.approval.clear',
      { room_id: roomId, request_id: requestId },
      10_000,
    );
    notedApprovalRequests.delete(dispatchId);
    notedPeerApprovals.delete(`${dispatchId}:${requestId}`);
  } catch {
    /* authority 暂不可达：保留映射，下一轮 continue 前还会重试 */
  }
}

async function drainPeerApprovalOutbox(): Promise<void> {
  for (const authority of relayConnections()) {
    let items: RemoteApprovalOutboxItem[] = [];
    try {
      const res = await requestForBot<{ items?: RemoteApprovalOutboxItem[] }>(
        routeOf(authority), 'bot.rooms.peer.approval.take', { limit: 20 }, 10_000,
      );
      items = Array.isArray(res?.items) ? res.items : [];
    } catch {
      continue; // 旧后端/离线
    }
    for (const item of items) {
      const key = `${item.room_id}:${item.request_id}`;
      if (!item?.dispatch_id || !item?.request_id || forwardingApprovals.has(key)) continue;
      forwardingApprovals.add(key);
      try {
        let target: { id: string; remote: RemoteConnection | null } | null =
          relayConnections().find(c => c.id === item.target_conn_id) || null;
        if (!target) {
          target = findConnectionForProfile(item.member_profile).conn ?? null;
        }
        if (!target) {
          forwardingApprovals.delete(key);
          continue;
        }
        let forwarded = false;
        try {
          await requestForBot(
            routeOf(target),
            'bot.rooms.peer.approve',
            {
              grant_token: item.grant_token,
              dispatch: item.dispatch,
              prompt: item.prompt,
              request_id: item.request_id,
              choice: item.choice,
            },
            30_000,
          );
          forwarded = true;
        } catch (e) {
          // target 已收口/已裁决 = 视为成功（幂等重试）；其他错误留给下轮。
          const msg = e instanceof Error ? e.message : String(e);
          if (/no longer pending|not pending|已过期|resolved/i.test(msg)) forwarded = true;
        }
        if (!forwarded) continue;
        await requestForBot(
          routeOf(authority),
          'bot.rooms.peer.approval.ack',
          { room_id: item.room_id, request_id: item.request_id },
          10_000,
        ).catch(() => {});
        // 房间卡已裁决 → Desktop Modal 同步清卡（用户可能在房间内点的）。
        clearPeerApprovalRequest(item.dispatch_id, item.request_id);
        notedPeerApprovals.delete(`${item.dispatch_id}:${item.request_id}`);
        notedApprovalRequests.delete(item.dispatch_id);
      } finally {
        forwardingApprovals.delete(key);
      }
    }
  }
}

const RELAY_PUSH_DEBOUNCE_MS = 250;
const sleep = (ms: number) => new Promise<void>(r => setTimeout(r, ms));

// ── 循环生命周期（模块级：relay 无 UI 消费者；对齐 relay.ts lifecycle record）──
let rosterTimer: ReturnType<typeof setInterval> | null = null;
let drainTimer: ReturnType<typeof setInterval> | null = null;
let drainBusy = false;
let drainRerun = false;
/** 🔴 P2-6：插件禁用标志——在飞 peer 轮询每 tick 检查，禁用即终止 */
let relayStopped = false;
/** 🔴 P2-7：roster/replica 同步在飞防重入（对齐 drain 的 busy/rerun 框架——
 * WS 断连时 requestForBot 排队最长 60s，interval 触发的并发轮会堆积） */
let rosterBusy = false;
let rosterRerun = false;
let replicaBusy = false;
let replicaRerun = false;

export function startBotRelay(): void {
  relayStopped = false;
  if (rosterTimer === null) {
    // 🔴 stage-5 P2.5：副本维护随 roster 循环节奏（60s）——权威日志增量同步
    rosterTimer = setInterval(() => {
      void syncRelayRosters();
      void syncReplicas();
    }, RELAY_ROSTER_INTERVAL_MS);
    void syncRelayRosters();
    void syncReplicas();
  }
  if (drainTimer === null) {
    drainTimer = setInterval(() => void drainRelayOutboxes(), RELAY_DRAIN_INTERVAL_MS);
  }
  // 🔴 2026-09-05 对齐 Hermes #93091 push-drain：gateway 在 envelope 落盘时
  // 广播 `bot_relay.outbox.pending`——防抖合并 burst 为一次 drain（30s 轮询
  // 保持为 backstop）。主连接信号等价（drain 本身遍历全部 outbox）。
  if (pushUnsub === null) {
    const ws = getWsClient();
    pushUnsub = ws.addEventListener((method: string) => {
      if (method === 'bot_relay.outbox.pending') scheduleRelayPushDrain();
    });
  }
}

let pushUnsub: (() => void) | null = null;
let pushDebounceTimer: ReturnType<typeof setTimeout> | null = null;

/** push 信号防抖：burst 合并为一次 drain（对齐 relay.ts scheduleRelayPushDrain）*/
function scheduleRelayPushDrain(): void {
  if (pushDebounceTimer !== null) return;
  pushDebounceTimer = setTimeout(() => {
    pushDebounceTimer = null;
    void drainRelayOutboxes();
  }, RELAY_PUSH_DEBOUNCE_MS);
}

export function stopBotRelay(): void {
  relayStopped = true;
  drainRerun = false;
  if (pushUnsub !== null) {
    try { pushUnsub(); } catch { /* already gone */ }
    pushUnsub = null;
  }
  if (pushDebounceTimer !== null) { clearTimeout(pushDebounceTimer); pushDebounceTimer = null; }
  if (rosterTimer !== null) { clearInterval(rosterTimer); rosterTimer = null; }
  if (drainTimer !== null) { clearInterval(drainTimer); drainTimer = null; }
}

// ══════════════════════════════════════════════════════════════════
// 花名册 UNION（BotsView 消费）：本地 bots.roster + 每个远程连接的
// bots.roster → 行带来源/可达性（对齐 Hermes useRoster 全连接 union，
// mergeMultiSourceRoster + annotateBotSource）。
// ══════════════════════════════════════════════════════════════════

export interface UnionRosterRow {
  entry: BotRosterEntry;
  /** LOCAL_CONNECTION_ID 或远程连接 id */
  connectionId: string;
  /** 连接展示名（远端行标记用） */
  connectionLabel: string;
  isRemote: boolean;
  /** false = 该连接拉取失败 → 行降级 ghost（可读不可点开聊天） */
  reachable: boolean;
}

/** union 拉取的 last-good（远端闪断时行保留 + reachable=false，不消失） */
const unionLastGood = new Map<string, BotRosterEntry[]>();

/** 拉全连接联合花名册。本地失败抛错（主连接都没了 UI 自会报错）；
 *  远端失败行降级 ghost。 */
export async function fetchUnionRoster(): Promise<UnionRosterRow[]> {
  const rows: UnionRosterRow[] = [];

  // 本地（主连接）
  const local = await fetchBotsRoster();
  rows.push(...local.map(entry => ({
    entry, connectionId: LOCAL_CONNECTION_ID, connectionLabel: '本机', isRemote: false, reachable: true,
  })));

  // 远程连接（并发拉取；失败 → last-good + ghost）
  await Promise.all(
    listRemoteConnections().map(async conn => {
      try {
        // 🔴 round-78d P0：同上——信封形状修复（此前远端花名册恒空 → 远端行
        // 不渲染 + 远端未读死路）
        const roster = await requestForBot<{ bots?: BotRosterEntry[] }>(
          { connectionId: conn.id, profile: 'default' }, 'bots.roster', {}, 15_000,
        );
        const entries = Array.isArray(roster?.bots) ? roster.bots : [];
        unionLastGood.set(conn.id, entries);
        rows.push(...entries.map(entry => ({
          entry, connectionId: conn.id, connectionLabel: conn.name, isRemote: true, reachable: true,
        })));
      } catch {
        const last = unionLastGood.get(conn.id) || [];
        rows.push(...last.map(entry => ({
          entry, connectionId: conn.id, connectionLabel: conn.name, isRemote: true, reachable: false,
        })));
      }
    }),
  );
  return rows;
}
