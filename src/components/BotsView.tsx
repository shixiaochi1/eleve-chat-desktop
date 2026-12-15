/**
 * BotsView — Bot Mode 主区视图。
 *
 * 🔴 2026-09-05 round-42 布局 1:1 对齐 Hermes Desktop（推翻 round-12 判定）：
 * Bots 不是主区 tab，而是左栏 sidebar pane（与 Sessions 并列的 tab strip，
 * 260px）——花名册/群聊列表在 components/BotsPane.tsx；本文件只承载
 * 主区房间视图（BotsRoomMainView，点群聊行后进入）与 BotRosterRow。
 *
 * 数据流：命令 → utils/api.ts（bots 命令层）；事件 → ws-client 监听器。
 */
import { WsEvent } from '../types/ws-contract.generated';
import { Fragment, useCallback, useEffect, useMemo, useRef, useState, type ClipboardEvent as ReactClipboardEvent } from 'react';
import { cn } from '@/lib/utils';
import { ArrowLeft, Bot, ChevronDown, ChevronRight, Copy, History, Loader, PauseCircle, Paperclip, Reply, Send, Settings2, Square, Trash2, UserPlus, UserMinus, Users, WifiOff, X } from 'lucide-react';
import {
  approveBotRoomTask, changeBotRoomMembers, disbandBotRoom, fetchBotRoomEvents,
  fetchBotRoomPendingInteractionIds, fetchBotRoomPendingTask, renameBotRoom, respondBotRoomInteraction, retryBotRoomTask,
  setBotRoomImage,
  setBotRoomHoldDetection,
  compressBotRoomMember,
  setBotRoomHolds,
  sendBotRoomMessage, stopBotRoom, sweepBotRoomExternal,
  type BotRoom, type BotRoomEvent, type PendingRoomTask, type RoomAttachmentDraft,
} from '../utils/api';
import { formatRowAge } from '../utils/time';
import {
  ROOM_MEMBER_MAX, ROOM_MEMBER_MIN,
  findMemberRoster, memberAvailability, memberPickLabel, mentionTagForms, pickableMembers,
} from '../lib/bot-members';
// 🔴 round-120：线程**布局**（到达顺序 + 每线程收尾位置；见 lib/bot-threads.ts）
import { LEGACY_THREAD, threadLayout } from '../lib/bot-threads';
// 🔴 round-99：轮终态词表（唯一真值；档位对齐 Hermes groupActivityTone）
// 🔴 2026-09-14：另引 `turnIdOf`——轮事件 id 形态的唯一解析点（审查 F1/F2）
import {
  inflightTurnsOf,
  isRoomBoundedActivity,
  turnIdOf,
  turnStatusOf,
  turnToneClass,
  type TurnTone,
} from '../lib/bot-turn-status';
// 🔴 round-107：房间级草稿（模块级 Map——切房重挂不丢草稿，对齐 Hermes group-panes.ts）
import {
  botRoomDraftSnapshot,
  clearBotRoomDraft,
  patchBotRoomDraft,
  restoreBotRoomDraft,
} from '../lib/bot-room-drafts';
// 🔴 2026-09-15：消息区**渲染窗口**与**粘底**判据的唯一真值（此前两条内联在本文件，
// 且各有真实缺陷：窗口恒切尾部 ⇒ "加载更早消息"永不渲染；滚底无粘底判定 ⇒ 上翻读历史
// 被新事件拽回底部。见 lib/bot-message-window.ts 头注与 Hermes group-chat-view.tsx:525-559）
import {
  MESSAGE_WINDOW_PAGE,
  isNearBottom,
  renderWindow,
} from '../lib/bot-message-window';
// 🔴 2026-09-15：事件集维护（合并去重/排序 + 有界保留）的唯一真值——见头注，
// 对齐 Hermes 的"有界本地记录"哲学（`trimGroupChatLog`，`group-chat.ts:1259-1284`）
import { RETAINED_EVENTS, loadMissingPendingInteractionEvents, mergeRoomEvents, retainLoadedEvents } from '../lib/bot-room-events';
// 🔴 round-97：图片工具上提到 lib（房间图/附件缩略图/头像共用一份 canvas 实现）
import { makeImageThumb, readImageFile } from '../lib/image-file';
import { getWsClient } from '../services/ws-client';
import { formatMessageTime } from '../utils/time';
import { notifyError, notifyInfo, notifySuccess } from '../utils/notifications';
import { GROUP_SLASH_UNSUPPORTED, isGroupSlashCommand } from '../lib/group-slash';
import {
  clearRoomNeedsYou, closeRemoteChat, isUnionFresh, refreshRooms,
  refreshUnionRoster, seedRoomClarify, selectRoom, useRemoteChat, useRooms, useRoomsError, useRoomsLoaded,
  useSelectedRoomId, useUnionRoster,
  type UnionRosterRow,
} from '../plugins/bots/state';
import RemoteBotChatView from './RemoteBotChatView';
import { setActiveRoomId } from '../plugins/bots/active-room';
import RoomImageControls from './RoomImageControls';
import MessageRow from './MessageRow';
import ClarifyCard from './ClarifyCard';
// 🔴 2026-10-24：@提及 accent 内联渲染（对齐 Hermes group-mention-text.tsx）
import RoomMentionDecorate from './bots/RoomMentionDecorate';

/** 🔴 2026-09-05 stage-5：本机持有的房间副本元数据（bot.rooms.replicas.list）。
 *  🔴 2026-09-05 round-48：主区无 replica UI（接管面在 BotsPane 待接管区块）
 *  ——接口与 requestForBot 导入随之移除（此前为未使用死代码）。 */

const KIND_USER = 'message.user';
const KIND_MEMBER = 'message.member';

/**
 * 🔴 2026-09-05 round-42：BotsRoomMainView — 主区群聊房间容器（布局 1:1
 * 对齐 Hermes Desktop：Bots 是左栏 pane [SESSIONS | BOTS tab strip]，
 * 主区只承载点开的群聊房间视图；花名册/群聊列表已迁 components/BotsPane.tsx）。
 *
 * 选中房间 = plugins/bots/state.ts 插件内 store（侧栏 BotsPane 与本组件
 * 跨贡献共享）。未选中/房间已解散 → 引导空态。
 */
export default function BotsRoomMainView() {
  const selectedRoomId = useSelectedRoomId();
  // 🔴 2026-09-07 round-75：房间数据改由 plugin store 单一权威派生——
  // 自持 fetch/本地副本/WS 订阅全部删除（三处 fetch 合并，详见 state.ts）。
  const rooms = useRooms();
  const roomsLoaded = useRoomsLoaded();
  const roomsError = useRoomsError();
  // 🔴 2026-09-06 round-68：用户显式关闭（onBack/解散回列表）→ 空态不被
  // 自动选房劫持；组件重挂（切走再切回群聊视图/重开应用）ref 重置 →
  // 自动选恢复（"进入群聊界面即见最近群聊"语义只对"进入"生效）。
  const userClosedRef = useRef(false);

  // 🔴 round-75：房间对象 = store 派生（单一权威）。改名/改成员/解散由
  // store 的模块级 WS 订阅驱动刷新（组件级订阅删除）。
  const room = useMemo(
    () => rooms.find((r) => r.room_id === selectedRoomId) ?? null,
    [rooms, selectedRoomId],
  );

  // 🔴 round-78：本地花名册 = union store 派生（此前挂载 effect 直拉
  // fetchUnionRoster——为本地列表打穿全部远端连接 + 第二份本地副本）。
  // 拉取者唯一（useBotUnread 轮询 + 此处 stale 补拉），消费一律读 store。
  const unionRows = useUnionRoster();
  useEffect(() => {
    // 🔴 2026-10-23 审计 B6：union 拉取失败此前是裸 void（unhandled rejection，
    // 远端 roster 失败也无 UI）——吞掉即可，ghost 行由 last-good 兜底。
    if (!isUnionFresh(5_000)) void refreshUnionRoster().catch(() => undefined);
  }, []);

  // 🔴 round-75：首拉 + 自动选房 + 解散回退——全部数据驱动（store 变化
  // 触发本 effect 重评估），组件不再自己打 RPC。
  useEffect(() => {
    if (!roomsLoaded) {
      void refreshRooms().catch(() => undefined); // 首拉：store 更新 → 重渲染回到本 effect
      return;
    }
    if (userClosedRef.current) return; // 显式关闭 → 尊重空态
    const live = rooms.filter((r) => !r.disbanded_at);
    if (selectedRoomId) {
      // round-69：持久化选中 id 已失效（解散）→ 回退最新创建房间；
      // 回退后 selectRoom 触发重评估，新 id 必在列表 → 收敛无循环。
      if (!live.some((r) => r.room_id === selectedRoomId) && live.length) {
        selectRoom(live[live.length - 1].room_id);
      }
      return;
    }
    // round-68：未选中 → 自动选最近创建房间（无房间才空态）。
    if (live.length) selectRoom(live[live.length - 1].room_id);
  }, [roomsLoaded, rooms, selectedRoomId]);

  // 🔴 事件流刷新：房间事件由 WS 推送增量（BotsRoomView 内部订阅），但
  // 选中切换时需要重置内部状态——BotsRoomView 以 room 对象为 key 重挂。
  // 🔴 round-68：显式关闭打标（自动选房不劫持用户返回空态的意图）。
  const handleClose = useCallback(() => {
    userClosedRef.current = true;
    selectRoom(null);
  }, []);

  // 🔴 2026-09-08 round-76：远端 bot 的 canonical 会话视图（对齐 Hermes
  // "点远端 bot 行 = 打开远端 chat"）——BotsPane.openRemoteBotChat 置位。
  // 此分支在全部 hooks 之后、任何条件 return 之前（hooks 顺序恒定）。
  const remoteChat = useRemoteChat();
  // 🔴 2026-10-25：房间视图真正可见时，远端审批由房间卡承载；Desktop
  // Modal 只在该房间不可见时出现（避免同一 decision 两张卡）。远端私聊
  // 分支不显示房间卡 → 视为房间不可见，让 Modal 接管。
  useEffect(() => {
    setActiveRoomId(remoteChat ? null : selectedRoomId);
    return () => setActiveRoomId(null);
  }, [remoteChat, selectedRoomId]);
  if (remoteChat) {
    return (
      <RemoteBotChatView
        key={`${remoteChat.connId}:${remoteChat.sessionId}`}
        chat={remoteChat}
        onBack={closeRemoteChat}
      />
    );
  }

  // 🔴 round-75：加载态 = store 首拉未完成（roomsLoaded 响应式）。
  // 🔴 2026-10-22：首拉失败不能再永远转圈——错误态 + 重试（与侧栏群聊分组一致）。
  if (!roomsLoaded) {
    if (roomsError) {
      return (
        <div className="flex-1 flex flex-col items-center justify-center text-muted-foreground gap-2 px-6 text-center">
          <div className="text-sm text-destructive">群聊加载失败</div>
          <div className="text-xs text-muted-foreground/70 max-w-sm break-words">{roomsError}</div>
          <button
            className="text-xs text-primary hover:underline"
            onClick={() => void refreshRooms().catch(() => undefined)}
          >
            重试
          </button>
        </div>
      );
    }
    return (
      <div className="flex-1 flex flex-col items-center justify-center text-muted-foreground gap-2">
        <Loader size={22} className="animate-spin opacity-60" />
        <div className="text-sm">加载群聊…</div>
      </div>
    );
  }

  if (!room) {
    return (
      <div className="flex-1 flex flex-col items-center justify-center text-muted-foreground gap-2 px-6 text-center">
        <Bot size={28} className="opacity-40" />
        <div className="text-sm">从左侧「群聊」面板选择群聊进入房间，或点击 Agent 打开 Bot Chat 私聊</div>
        <div className="text-xs text-muted-foreground/70 max-w-sm">
          群聊里输入 @ 可唤起成员列表；Agent 之间的私信在各自 Bot Chat 里收发（message_agent 工具）。
        </div>
      </div>
    );
  }

  return (
    <BotsRoomView
      key={room.room_id}
      room={room}
      roster={unionRows}
      onBack={handleClose}
    />
  );
}

// ── 花名册单行已迁移 ──
// 🔴 round-116 P5：`BotRosterRow` 定义实体化在 `./bots/PrivateChatRow`（Agent 面板
// 私聊分组使用）；旧左栏面板（BotsPane）已删除，本文件只保留主区房间视图。
// 此处不再对外再导出该行组件。

// ══════════════════════════════════════════════════════════════════
// 房间视图 — 事件流 + 发言 + 停止/解散
// ══════════════════════════════════════════════════════════════════

function BotsRoomView({ room, roster, onBack }: {
  room: BotRoom;
  /** union 花名册（**含远端**）——成员选择/可达性/归属显示的唯一真值。
   *  🔴 round-95：此前只传本地 `BotRosterEntry[]`，远端 bot 既进不了成员
   *  选择器，也无法在房间头判定可达性。 */
  roster: UnionRosterRow[];
  onBack: () => void;
}) {
  const [events, setEvents] = useState<BotRoomEvent[]>([]);
  // 🔴 round-107：草稿初值从模块级库来（切房回来草稿还在）。
  // 本组件以 key={room.room_id} 重挂 ⇒ initializer 每次切房都重跑。
  const [draft, setDraft] = useState(() => botRoomDraftSnapshot(room.room_id).main);
  // 🔴 round-97：线程草稿（按线程 id 分桶——对齐 Hermes replyDrafts[thread]）
  const [threadDrafts, setThreadDrafts] = useState<Record<string, string>>(
    () => botRoomDraftSnapshot(room.room_id).replies,
  );
  // 🔴 2026-10-25：线程回复的待发附件（按 thread 分桶，与草稿同库、切房不丢）。
  const [threadAttachments, setThreadAttachments] = useState<
    Record<string, RoomAttachmentDraft[]>
  >(() => botRoomDraftSnapshot(room.room_id).threadAttachments);
  // 🔴 round-120：**线程折叠已退役**——Hermes 明确"线程 id 只限定回复与 prompt 的
  // 作用域，**不限定可见性**"（`group-chat-view.tsx:1044-1046`："a newer topic must
  // never hide a member's completed answer or move it ahead of intervening messages"）。
  // 消息区改为**到达顺序**渲染，线程 id 只用来决定线程尾"回复"入口插在哪
  // （`threadLayout.ends`）。
  // 🔴 round-119：正在"回复中"的线程（**单值**，对齐 Hermes
  // `GroupComposerDraft.activeReplyThread`，`group-panes.ts:22`）。null = 各线程只
  // 显示"回复"链接；点链接才把该线程变成输入框，且全局同时只有一个。
  // 此前"每个展开线程各有一个输入框 + 最近活跃线程恒展开" ⇒ 一发消息就冒出输入框。
  const [activeReplyThread, setActiveReplyThread] = useState<string | null>(
    () => botRoomDraftSnapshot(room.room_id).activeReplyThread,
  );
  const [sending, setSending] = useState(false);
  const [busy, setBusy] = useState(false);
  const [showEdit, setShowEdit] = useState(false);
  const [editName, setEditName] = useState(room.name);
  // 🔴 round-97：房间图（编辑中态，随 Save 一起提交——对齐 Hermes
  // group-chat-view.tsx:389 setGroupChatImage(finalName, image)）
  const [editImage, setEditImage] = useState<string | null>(room.image ?? null);
  const [editError, setEditError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [historyLoading, setHistoryLoading] = useState(true);
  const [historyError, setHistoryError] = useState<string | null>(null);
  const latestSeq = useRef(0);
  const bottomRef = useRef<HTMLDivElement>(null);
  /** 🔴 2026-09-15：滚动容器（粘底判定读它）+ 是否"粘在底部"（对齐 Hermes
   *  `group-chat-view.tsx:529-530` 的 `bottomSentinelRef` / `stickToBottomRef`）。 */
  const scrollRef = useRef<HTMLDivElement>(null);
  const stickToBottomRef = useRef(true);
  const roomRef = useRef(room);
  roomRef.current = room;
  // 🔴 2026-09-08 round-76：向上分页状态（tail 首屏之后是否还有更早历史）
  const [hasOlder, setHasOlder] = useState(false);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const loadingOlderRef = useRef(false);
  const oldestSeq = useRef<number | null>(null);
  /** 🔴 2026-09-15：是否**已展开历史**（用户点过"加载更早消息"）。
   *  默认只渲染最新一页（长房间 DOM 有界，round-48/120 的意图）；一旦用户显式
   *  要历史，就渲染**全部已载入**——此前渲染恒为 `events.slice(-200)`，而分页只往
   *  `events` 里并更早事件 ⇒ 窗口从尾部算，**加载到的历史永远不渲染**。 */
  const [historyExpanded, setHistoryExpanded] = useState(false);
  /** 上面两个 state 的 ref 镜像：`mergeEvents` 在 setState updater 内读它们，
   *  若放进 deps 则身份随翻转变化（房间 effect 依赖 `mergeEvents` ⇒ 整房重载）。 */
  const historyExpandedRef = useRef(false);
  const hasOlderRef = useRef(false);
  useEffect(() => { historyExpandedRef.current = historyExpanded; }, [historyExpanded]);
  useEffect(() => { hasOlderRef.current = hasOlder; }, [hasOlder]);
  /** 最早已载入事件的 seq = **唯一派生点**：合并、前向裁剪、加载更早页都会改变它，
   *  而 `loadOlder` 用它做 `before_seq` ⇒ 裁剪后必须同步，否则会从"已被裁掉的
   *  位置"之前拉页（拉到空页 → `hasOlder` 变假 → 历史再也翻不回去）。 */
  useEffect(() => {
    oldestSeq.current = events.length ? events[0].seq : null;
  }, [events]);

  const memberByHandle = useMemo(() => {
    const map: Record<string, string> = {};
    for (const m of room.members) map[m.handle] = m.display_name || m.handle;
    return map;
  }, [room.members]);

  // 🔴 round-78d：成员轮交互镜像（对齐 Hermes GroupClarifyCard）——从事件流
  // 推导未决交互（request 未 resolved 的最新一条），渲染房间内响应卡
  const [pendingInteractions, setPendingInteractions] = useState<Map<string, {
    memberId: string; kind: string; question: string; choices: string[]; multiSelect: boolean;
    command: string; description: string; allowSession: boolean; allowPermanent: boolean;
    sessionId?: string;
    // 🔴 round-94：裁决坐标（随 interaction.request 下发，approve 原样回传，
    // 后端 task_id + execution_generation + request_id 三者全等才受理）
    roomId: string; taskId: string; executionGeneration: number;
  }>>(new Map());
  // 🔴 round-78e：已响应集合（防双击 + 防 effect 重扫把乐观清掉的卡加回——
  // resolved 事件到达后彻底退役；expired 同理由轮收口事件驱动）
  const [respondedInteractions, setRespondedInteractions] = useState<Set<string>>(new Set());
  useEffect(() => {
    // 🔴 round-111b（自查修复）：把**本房间**从事件日志推导出的未决集回灌进
    // 徽标 store —— 房间内的卡与左栏房间行的徽标从此同源。
    //
    // 没有这一步就丢了一项能力：WS 监听只覆盖"运行期间新到达"的事件，进程重启 /
    // 桌面重连期间错过的 `interaction.request` 永不补 → 卡（打开房间时从日志重建）
    // 在、徽标不亮，两处说法不一致（Hermes `ad08688bc6` 修的正是这一类）。
    // 替换语义（非合并）：传进去的就是卡片渲染所用的同一份 events，故"卡在 = 徽标亮"
    // 由构造保证（窗口内已 resolved 的不会残留成假徽标）。
    const live = new Set<string>();
    for (const ev of events) {
      if (ev.kind === 'interaction.request') {
        const rid = String(ev.payload.request_id || '');
        if (rid) live.add(rid);
      } else if (ev.kind === 'interaction.resolved') {
        const rid = String(ev.payload.request_id || '');
        if (rid) live.delete(rid);
      }
    }
    for (const rid of respondedInteractions) live.delete(rid);
    // 🔴 2026-10-23 复审修复：首屏 events 尚未加载时**不要** seed——`seedRoomClarify`
    // 是替换语义，会把 WS 侧已 note 的徽标一把抹掉（点徽标进房 → 徽标瞬间灭；若 request
    // 又早于 200 条窗口，卡片重建不出来 = 徽标灭 + 无卡可答 = 房间永久卡住）。
    if (events.length > 0) seedRoomClarify(room.room_id, live);

    // 🔴 round-78e：updater 必须纯函数——先纯收集 additions/resolutions，
    // 再分离提交两个 setState（此前在 updater 内嵌套 setRespondedInteractions，
    // React 严格模式双重执行会误清响应集）
    const additions: Array<[string, {
      memberId: string; kind: string; question: string; choices: string[]; multiSelect: boolean;
      command: string; description: string; allowSession: boolean; allowPermanent: boolean;
      sessionId?: string;
      // 🔴 round-94：裁决坐标（随 interaction.request 下发，approve 原样回传，
      // 后端 task_id + execution_generation + request_id 三者全等才受理）
      roomId: string; taskId: string; executionGeneration: number;
    }]> = [];
    const resolutions: string[] = [];
    for (const ev of events) {
      if (ev.kind === 'interaction.request') {
        const rid = String(ev.payload.request_id || '');
        if (!rid || pendingInteractions.has(rid) || respondedInteractions.has(rid)) continue;
        additions.push([rid, {
          memberId: String(ev.payload.member_id || ''),
          kind: String(ev.payload.kind || 'clarify'),
          question: String(ev.payload.question ?? ''),
          choices: Array.isArray(ev.payload.choices) ? (ev.payload.choices as string[]) : [],
          multiSelect: ev.payload.multi_select === true,
          command: String(ev.payload.command ?? ''),
          description: String(ev.payload.description ?? ''),
          allowSession: ev.payload.allow_session !== false,
          allowPermanent: ev.payload.allow_permanent === true,
          sessionId: ev.payload.session_id ? String(ev.payload.session_id) : undefined,
          roomId: String(ev.payload.room_id || room.room_id),
          taskId: String(ev.payload.task_id || ''),
          executionGeneration: Number(ev.payload.execution_generation ?? 0),
        }]);
      } else if (ev.kind === 'interaction.resolved') {
        const rid = String(ev.payload.request_id || '');
        if (rid) resolutions.push(rid);
      }
    }
    const resolvedSet = new Set(resolutions);
    if (resolvedSet.size) {
      setRespondedInteractions((s) => {
        const ns = new Set(s);
        // 🔴 2026-10-23 复审修复：resolved 必须**永久加入**退役集。
        // 此前是 delete → 下一轮 effect 里 request 事件仍在、pending/responded 都不含
        // rid ⇒ 卡片被重新加回（"已裁决的卡复活、可二次作答"，后端只会回 no pending）。
        for (const rid of resolvedSet) ns.add(rid);
        return ns;
      });
      setPendingInteractions((cur) => {
        const next = new Map(cur);
        for (const rid of resolvedSet) next.delete(rid);
        return next;
      });
    }
    if (additions.length) {
      setPendingInteractions((cur) => {
        const next = new Map(cur);
        for (const [rid, item] of additions) {
          // 同批里的 resolved 优先（request 与 resolved 落在不同页时同屏出现）
          if (resolvedSet.has(rid)) continue;
          if (!next.has(rid) && !respondedInteractions.has(rid)) next.set(rid, item);
        }
        return next;
      });
    }
  }, [events, respondedInteractions, pendingInteractions]);

  // 🔴 阶段2 统一：卡片退役清卡（responded 集合 + pending 槽移除）——
  // ClarifyCard onDone/onExpired 与 approval fallback 共用
  const settleInteraction = useCallback((requestId: string) => {
    setRespondedInteractions((s) => new Set(s).add(requestId));
    setPendingInteractions((cur) => {
      const next = new Map(cur);
      next.delete(requestId);
      return next;
    });
  }, []);

  // 🔴 round-111：**此处的 needs-you 写路径已删除**（原 round-94 G1 的
  // `pendingInteractions.size > 0 ? mark : clear`）。它把 clarify/approval
  // 注意力写进了与"成员 @ 了你"共用的那个可写标志，于是两边互相抹信号
  // （用户发言清掉仍在等澄清的徽标 / 回答澄清清掉 @ 提及的徽标）。
  // 现在由模块级 `bot.room.event` 监听维护 `pendingClarifyByRoom`，
  // 渲染处取并集（对齐 Hermes `ad08688bc6`：从 `$groupClarify` 派生，
  // 不再复制进 `$groupNeedsYou`）。本组件的 `pendingInteractions`
  // 只负责**渲染房间内的响应卡**，不再兼职徽标。

  // 增量合并：去重（seq 单调）+ 有界保留（两条判据都在 lib/bot-room-events.ts）
  const mergeEvents = useCallback((incoming: BotRoomEvent[]) => {
    if (!incoming.length) return;
    setEvents((cur) => {
      const merged = mergeRoomEvents(cur, incoming);
      if (merged === cur) return cur;
      // 🔴 2026-09-15（D3）：`events` 是"**已载入集**"，此前只增不减——
      // 长时间开着的房间每次都要在 `runActivity` / `inflightTurnsOf` 上重扫全量。
      // 裁剪的三道门（缺一不可）：
      //  ① 用户**没展开历史**——展开态渲染"全部已载入"，裁了就是 F1 那个 bug 的反面；
      //  ② 当前**不在加载更早页**——否则刚拉回来（并已并入）的那页会被立刻丢掉；
      //  ③ 服务端**还有更早历史**——`hasOlder` 为假 = 已全量载入，裁掉就再也拿不回来。
      // 在飞轮的开轮事件由 `retainLoadedEvents` 内部锚定，裁不到它（r115f 的教训：
      // 忙态配对丢开边 = 发送键永久停在停止态）。
      if (historyExpandedRef.current || loadingOlderRef.current || !hasOlderRef.current) {
        return merged;
      }
      return retainLoadedEvents(merged, RETAINED_EVENTS).events;
    });
  }, []);

  const refresh = useCallback(async () => {
    const PAGE = 200;
    const startedRoomId = roomRef.current.room_id;
    const isCurrentRoom = () => roomRef.current.room_id === startedRoomId;
    const initial = latestSeq.current === 0;
    if (initial) {
      setHistoryLoading(true);
      setHistoryError(null);
    }
    try {
      if (initial) {
        // 🔴 2026-09-08 round-76：首屏走 **tail**（后端倒序窗口）——一次 RPC
        // 拿到**最新**一页。聊天视图的语义是"看最新"，而 forward 接口只能从
        // 最旧往前搬：长房间要么逐页补齐（几十次串行请求），要么把游标推到
        // 全局 MAX 造成中间段永久不可达。
        const { events: page, latest_seq, has_more } = await fetchBotRoomEvents(
          startedRoomId,
          { beforeSeq: 0, limit: PAGE },
        );
        if (!isCurrentRoom()) return;
        if (page.length) {
          // 🔴 2026-09-15：`oldestSeq` 由 `events[0].seq` 统一派生（见上方 effect），
          // 这里不再各自写一次（裁剪/合并路径也都要同步它，只有一个写者才不漂移）
          mergeEvents(page);
        }
        // tail 页本身即最新一页 → 游标直接对齐全局 latest，**无缺口**
        latestSeq.current = Math.max(latestSeq.current, latest_seq);
        setHasOlder(has_more);

        // tail 窗口不是完整的未决交互真值；后台用 driver_status.pending_actions
        // 找回窗口外的 request。不能阻塞首屏，且回捞结果只允许写回本房间。
        void (async () => {
          try {
            const pendingIds = await fetchBotRoomPendingInteractionIds(startedRoomId);
            const recovered = await loadMissingPendingInteractionEvents({
              requestIds: pendingIds,
              initialEvents: page,
              fetchPage: (beforeSeq) => fetchBotRoomEvents(startedRoomId, {
                beforeSeq,
                limit: PAGE,
              }),
            });
            if (recovered.length && isCurrentRoom()) mergeEvents(recovered);
          } catch {
            // 老后端/状态读取失败不阻断已取得的房间历史；实时 request 仍会入流。
          }
        })();
        return;
      }
      // 增量：只拉游标之后的新事件，逐页追平（正常情况下 0~几条，一次即止）
      for (let page = 0; page < 20; page++) {
        const before = latestSeq.current;
        const { events: fresh, has_more } = await fetchBotRoomEvents(startedRoomId, {
          sinceSeq: before,
          limit: PAGE,
        });
        if (!isCurrentRoom()) return;
        const maxSeq = fresh.reduce((m, e) => Math.max(m, e.seq), before);
        latestSeq.current = maxSeq;
        if (fresh.length) mergeEvents(fresh);
        // 🔴 2026-10-25：后端对单页加了 2MiB 字节上限——"页未满"不再等于
        // "已追平"。有 has_more 就继续；旧后端不返回该键时退回 length<PAGE
        // 的旧判据（兼容）。游标未前进 = 防死循环。
        if ((!has_more && fresh.length < PAGE) || maxSeq <= before) break;
      }
    } catch (e) {
      if (initial && isCurrentRoom()) {
        setHistoryError(`群聊消息加载失败：${e instanceof Error ? e.message : String(e)}`);
      }
    } finally {
      if (initial && isCurrentRoom()) setHistoryLoading(false);
    }
  }, [mergeEvents]);

  /** 向上翻历史：以"当前最早 seq"为 before_seq 再取一页更早的 */
  const loadOlder = useCallback(async () => {
    if (loadingOlderRef.current || !oldestSeq.current) return;
    loadingOlderRef.current = true;
    setLoadingOlder(true);
    try {
      const { events: page, has_more } = await fetchBotRoomEvents(roomRef.current.room_id, {
        beforeSeq: oldestSeq.current,
        limit: MESSAGE_WINDOW_PAGE,
      });
      if (page.length) {
        mergeEvents(page); // mergeEvents 按 seq 去重 + 排序，prepend 结果一致
        // 🔴 2026-09-15：展开历史渲染——否则新并进来的更早事件落在
        // `events.slice(-200)` 之外，用户点了"加载更早消息"却什么都看不到
        // （旧实现的固定 200 窗口正是如此）。DOM 仍只增长用户**显式**加载的量。
        setHistoryExpanded(true);
      }
      setHasOlder(has_more && page.length > 0);
    } catch { /* 静默（下次点击重试） */ } finally {
      loadingOlderRef.current = false;
      setLoadingOlder(false);
    }
  }, [mergeEvents]);

  // 初次全量 + 实时推送订阅 + 慢轮询兜底
  useEffect(() => {
    latestSeq.current = 0;
    // 换房间 = 分页状态整体复位（否则上一房间的最早游标/还有更早标志会串味）
    oldestSeq.current = null;
    setHasOlder(false);
    // 🔴 2026-09-15：历史展开态一并复位（否则在长房间里展开过历史后切到新房间，
    // 新房间会直接无窗口渲染）
    setHistoryExpanded(false);
    // 🔴 2026-09-15：新房间重新粘底（对齐 Hermes `group-chat-view.tsx:525-528`
    // "rooms used to open at scroll position 0 and stay there"）
    stickToBottomRef.current = true;
    setEvents([]);
    // 🔴 r119/r120：换房间清活动投影 + 坐标锚（上房间的"第 N 步"/sid 不属于新房）
    setMemberActivity({});
    activitySidRef.current = {};
    refresh();
    // 🔴 2026-10-24（对齐 Hermes group-external-writes.ts #93813「打开房间时」
    // sweep）：fire-and-forget 触发外部写入回填——镜像行落库后由
    // `bot.room.event` 推送流入本视图（上方订阅已并入事件流）；失败静默
    // （best-effort，对齐 Hermes "unreachable or gone: nothing to mirror"）。
    void sweepBotRoomExternal(roomRef.current.room_id).catch(() => {});

    const ws = getWsClient();
    const unsubscribe = ws.addEventListener((eventName, data) => {
      if (eventName === 'bot.room.member_activity') {
        // 🔴 r119（P2-1）/r120：成员轮活动帧（runtime-only 旁路，不落库）
        const p = data as {
          room_id?: string; member_id?: string; sid?: string; kind?: string;
          iteration?: number; tools?: string[];
        };
        if (p?.room_id !== roomRef.current.room_id || !p.member_id) return;
        const mid = p.member_id;
        // 🔴 r120：坐标锚——sid → member 映射（delta 裸帧的归属键）
        if (p.sid) {
          activitySidRef.current[p.sid] = mid;
          if (p.kind !== 'turn.begun') {
            // Step 帧也带 sid，补一次（幂等）
            const next = { ...activitySidRef.current };
            activitySidRef.current = next;
          }
        }
        const iteration = typeof p.iteration === 'number' ? p.iteration : 0;
        const tools = Array.isArray(p.tools) ? p.tools.filter(t => typeof t === 'string') : [];
        setMemberActivity(prev => (
          prev[mid]?.iteration === iteration && prev[mid]?.tools.join() === tools.join()
            ? prev
            : { ...prev, [mid]: { iteration, tools } }
        ));
        return;
      }
      // 🔴 r120：成员轮 delta 裸帧——只带 sid（`build_ws_event` 把 session_id
      // 注入 params 顶层），靠 activitySidRef 的坐标锚归属到房间成员。
      // 对齐 Hermes KIND_BY_FRAME_TYPE 的 message.delta / reasoning.delta
      // 投影（thinking.delta = Hermes thinking_callback 的 ELEVE 对应物）。
      if (
        eventName === WsEvent.MESSAGE_DELTA || eventName === WsEvent.REASONING_DELTA
        || eventName === WsEvent.THINKING_DELTA
      ) {
        const p = data as {
          session_id?: string; payload?: { delta?: string; text?: string };
        };
        const sid = String(p?.session_id || '');
        if (!sid) return;
        const mid = activitySidRef.current[sid];
        if (!mid) return; // 非本房间成员会话（如 1:1 聊天）→ 不归房间
        const payload = p.payload || {};
        const text = String(
          eventName === WsEvent.MESSAGE_DELTA ? (payload.delta ?? '') : (payload.text ?? ''),
        );
        setMemberActivity(prev => {
          const base = prev[mid] || { iteration: 0, tools: [] };
          if (eventName === WsEvent.MESSAGE_DELTA) {
            // 尾句窗口（覆盖式，≤48 字）——呈现"正在说"，落库文本由终态发言承担
            const merged = (base.speaking || '') + text;
            const tail = merged.length > 48 ? merged.slice(-48) : merged;
            return { ...prev, [mid]: { ...base, speaking: tail, thinking: false } };
          }
          return { ...prev, [mid]: { ...base, thinking: true } };
        });
        return;
      }
      if (eventName !== 'bot.room.event') return;
      const payload = data as { room_id?: string; event?: BotRoomEvent };
      if (payload?.room_id !== roomRef.current.room_id || !payload.event) return;
      const ev = payload.event;
      // 🔴 r119（P2-1）：成员轮终态 → 清该成员的活动状态（覆盖式呈现的
      // 自然生命周期终点；不清则"第 N 步"悬挂在已收口的成员名下）。
      if (
        ev.kind === 'turn.settled' || ev.kind === 'turn.failed'
        || ev.kind === 'turn.cancelled' || ev.kind === 'turn.deferred'
        || ev.kind === 'turn.held'
      ) {
        const mid = ev.payload?.member_id;
        if (typeof mid === 'string') {
          // 🔴 r120：连坐标锚一起清——映射表随轮增长，残留 sid 会让**下一轮**
          // 的 delta 短暂归属到已收口的成员（轮切换瞬间的重叠窗口）。
          activitySidRef.current = Object.fromEntries(
            Object.entries(activitySidRef.current).filter(([, v]) => v !== mid),
          );
          setMemberActivity(prev => {
            if (!(mid in prev)) return prev;
            const next = { ...prev };
            delete next[mid];
            return next;
          });
        }
      }
      // 🔴 2026-09-08 round-76：WS 推送**不推进游标**。推送到的永远是最新事件，
      // 若在分页补齐途中把游标顶到该 seq，中间段就被永久跳过——与"首屏把游标
      // 推到全局 MAX"是同一个病根。游标只由 refresh 的分页补齐单调推进，
      // 重复拉取由 mergeEvents 按 seq 去重（幂等）。
      mergeEvents([ev]);
    });
    // 🔴 轮询治理（frontend-chat-unification-2026-09-09）：15s 固定轮询退役
    // ——事件丢失的唯一现实窗口是 **WS 断线期间**（连接中投递由后端 ws_clients
    // 保证），治理对齐 session-status.ts/useBotUnread 先例：重连恢复对账一次
    // （断线窗口内的事件经 refresh 增量游标补齐——mergeEvents 幂等去重）。
    // 连接稳定时零轮询（15s interval 对长会话是纯 IO 放大）；首次 connect 的
    // onStateChange 与 effect 开头 refresh 重叠无害（幂等）。
    const unsubState = ws.onStateChange((s) => {
      if (s === 'connected') void refresh();
    });
    return () => { unsubscribe(); unsubState(); };
  }, [room.room_id, refresh, mergeEvents]);

  // 🔴 2026-09-15：**粘底**判定——滚动时记录"用户是否已接近底部"（判据单点 =
  // `lib/bot-message-window.ts::isNearBottom`，阈值 80px 与 Hermes 同值）。
  const handleScroll = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    stickToBottomRef.current = isNearBottom(el);
  }, []);

  // 自动滚底——**只在用户已粘底时**（对齐 Hermes #89835：*"Scroll the bottom
  // sentinel into view on mount and whenever the log grows — but only when the
  // user is already near the bottom, so reading history is never yanked away."*）。
  // 此前无条件滚底 ⇒ 用户上翻读历史时每个新事件都把他拽回底部；顺带也修掉
  // "加载更早消息"把 scroll 拉到底（加载会改变 events.length 触发本效果）。
  useEffect(() => {
    if (!stickToBottomRef.current) return;
    bottomRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' });
  }, [events.length]);

  // 🔴 2026-09-05 round-50：附件（对齐 Hermes group-attachments.ts——
  // picked/pasted/dropped → dataURL，图片另生成降采样 thumb；15MB/4 个上限）
  const [attachments, setAttachments] = useState<RoomAttachmentDraft[]>([]);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  /** 文件 → 附件草稿（主输入框与线程回复共用同一套校验/缩略图逻辑）。 */
  const readAttachmentDrafts = useCallback(async (
    files: FileList | File[] | null,
    existing: number,
  ): Promise<RoomAttachmentDraft[]> => {
    if (!files || !files.length) return [];
    const picked: RoomAttachmentDraft[] = [];
    for (const f of Array.from(files)) {
      if (picked.length + existing >= 4) {
        setError('最多 4 个附件');
        break;
      }
      // 🔴 2026-10-23（第四轮 P1）：与后端 `15 * 1024 * 1024` 同源——此前前端
      // 15_000_000 会把 15.0–15.7MB 的文件放进来、后端再拒（用户白等一次上传）。
      if (f.size > 15 * 1024 * 1024) {
        setError(`${f.name || '附件'}：超过 15MB 上限`);
        continue;
      }
      const data = await readImageFile(f);
      if (!data) continue;
      // 🔴 2026-09-05 round-60：kind 判定兜底——Windows 部分拖拽/粘贴场景
      // file.type 为空，此前图片会误判为 "file"（降级为名字引用，成员看不到图）
      const looksImage = /^image\//.test(f.type || '') || /\.(png|jpe?g|gif|webp|bmp)$/i.test(f.name || '');
      const kind: RoomAttachmentDraft['kind'] = looksImage
        ? 'image'
        : (f.type === 'application/pdf' || /\.pdf$/i.test(f.name || '')) ? 'pdf' : 'file';
      let thumb: string | undefined;
      if (kind === 'image') thumb = await makeImageThumb(data);
      picked.push({ name: f.name || 'file', kind, thumb, data });
    }
    return picked;
  }, []);

  const addFiles = useCallback(async (files: FileList | File[] | null) => {
    const picked = await readAttachmentDrafts(files, attachments.length);
    if (!picked.length) return;
    setAttachments((cur) => {
      const next = [...cur, ...picked].slice(0, 4);
      patchBotRoomDraft(room.room_id, { attachments: next });
      return next;
    });
  }, [attachments.length, readAttachmentDrafts, room.room_id]);

  /** 线程回复框加附件（对齐 Hermes `group-chat-view.tsx:1452` 的 per-thread 目标）。 */
  const addThreadFiles = useCallback(async (
    thread: string,
    files: FileList | File[] | null,
  ) => {
    const existing = threadAttachments[thread]?.length ?? 0;
    const picked = await readAttachmentDrafts(files, existing);
    if (!picked.length) return;
    setThreadAttachments((cur) => {
      const next = {
        ...cur,
        [thread]: [...(cur[thread] ?? []), ...picked].slice(0, 4),
      };
      patchBotRoomDraft(room.room_id, { threadAttachments: next });
      return next;
    });
  }, [threadAttachments, readAttachmentDrafts, room.room_id]);

  const removeThreadAttachment = useCallback((thread: string, index: number) => {
    setThreadAttachments((cur) => {
      const next = {
        ...cur,
        [thread]: (cur[thread] ?? []).filter((_, i) => i !== index),
      };
      patchBotRoomDraft(room.room_id, { threadAttachments: next });
      return next;
    });
  }, [room.room_id]);

  const send = async () => {
    const text = draft.trim();
    if ((!text && !attachments.length) || sending) return;
    // 🔴 2026-10-24（对齐 Hermes `group-slash.ts:5-18`）：群聊不能派发斜杠命令——
    // 命令形状的输入会原样进成员 prompt，直接拦下并指路单聊；`/etc/hosts`
    // 这类路径不受影响（判据是"命令形状"不是"以 / 开头"）。
    if (text && isGroupSlashCommand(text)) {
      notifyInfo(GROUP_SLASH_UNSUPPORTED);
      return;
    }
    // 🔴 2026-09-15（前端审查 F3）：**允许在轮进行中发言**（插话）——对齐 Hermes
    // 两侧引擎：桌面（renderer-owned）主输入框**没有**忙态闸，新发送只 bump epoch，
    // 旧轮记 `cancelled` 退出（`group-rounds.ts:427/452-460`，测试
    // "新发送中断旧 run 并在当前 epoch 记 cancelled"）；process-owned 的
    // `HostedRoomService.send`（`tui_gateway/hosted_room_service.py:446-458`）同样
    // **零忙态闸**：validate → append `message.user` → `prepare_room` → `wakeup`。
    // 在飞轮的陈旧回信由「同线程有更新用户事件」判据丢弃（ELEVE 后端
    // `driver.rs::superseded_by_newer_user_event`，与 Hermes `plan_publication` /
    // 桌面 #93127 `shouldCommitMemberTurn` 同款），所以"消息被塞进在飞讨论"这一
    // round-76 的顾虑在后端语义下已不成立（新消息开新锚，旧回复作废而非混入）。
    // 停止仍是**独立控件**（房间头 `Square`，忙态才可点）——与 Hermes 把 stop 放在
    // 活动条（`group-chat-view.tsx:747/774`）而非发送键同构。
    setSending(true);
    const snapshotAtts = attachments;
    // 🔴 round-76：幂等键（后端 event_id = "user:sha256(room:client_event_id)"）。
    // 此前恒传 undefined → 后端用随机 UUID 兜底，重发/重试必然产生重复用户消息
    // （= 重复开一轮讨论）。同一次发送固定一个 id。
    const clientEventId = `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
    const beforeDraft = botRoomDraftSnapshot(room.room_id);
    const cleared = patchBotRoomDraft(room.room_id, { main: '', attachments: [] });
    setDraft('');
    setAttachments([]);
    try {
      const receipt = await sendBotRoomMessage(
        room.room_id,
        text || '（附件）',
        clientEventId,
        snapshotAtts,
      );
      // 🔴 2026-09-15（前端审查 D2）：**即时回显**——`bot.rooms.send` 的回执是
      // **完整事件行**（`rpc_bots.rs::send_event_wire`：RoomEvent 全字段 + `room_id`
      // + `idempotent`，其注释本就写着"客户端…无法把回执直接并入本地日志"），
      // 直接并入即可：用户的消息**立刻**出现，不再白等 `refresh()` 的第二个往返。
      // 紧随的 refresh 只做对账；重复由 `mergeRoomEvents` 按 `seq` 幂等吸收
      // （WS 推送同一条事件也不会渲染两次）。
      //
      // 与 Hermes 的形态差异：桌面侧是**本地 append**（`appendGroupChatEntry`，
      // `group-chat.ts:1423`，故它需要 `isDuplicateGroupAppend` 给双 append 兜底）。
      // ELEVE 并入的是**服务端已落库的事实**（幂等重放时 `idempotent:true`，同样
      // 由 seq 去重吸收），比乐观猜测更强，不需要临时 id。
      mergeEvents([receipt]);
      // 用户已回应 → needs-you 撤标（Hermes：用户发言清除 $groupNeedsYou）
      clearRoomNeedsYou(room.room_id);
      setError(null); // 清掉"讨论进行中"等一次性提示
      await refresh();
    } catch (e) {
      // 🔴 2026-09-04 发送失败必须可见（此前静默吞错——用户"发消息没反应"）
      setError(`发送失败：${(e as Error).message}`);
      // 🔴 round-107：乐观恢复带 revision 守卫（对齐 Hermes
      // `restoreGroupComposerDraft(key, cleared.revision, before)`）——
      // 发送到失败这段空窗里用户可能已敲了新内容，无守卫的恢复会把它覆盖掉。
      // 恢复失败（null）就保持用户的新输入。
      const restored = restoreBotRoomDraft(room.room_id, cleared.revision, beforeDraft);
      if (restored) {
        setDraft(restored.main);
        setAttachments(restored.attachments);
      }
    } finally {
      setSending(false);
    }
  };

  /** 🔴 round-97：线程内回复——**继续**该线程（主输入框 = 开新线程，二者不同）。
   *  与主 send 同款：忙态拦截、幂等键、失败恢复草稿。 */
  const sendInThread = async (thread: string) => {
    const text = (threadDrafts[thread] ?? '').trim();
    const atts = threadAttachments[thread] ?? [];
    if ((!text && !atts.length) || sending) return;
    // 🔴 2026-10-24：线程回复同样不能派发斜杠命令（与主输入框同一判据）
    if (isGroupSlashCommand(text)) {
      notifyInfo(GROUP_SLASH_UNSUPPORTED);
      return;
    }
    // 🔴 2026-09-15（前端审查 F3）：与主 send 同款——线程内回复同样允许插话
    // （Hermes 主/线程两个 composer 都没有忙态闸）。同线程插话正是后端 superseded
    // 判据的主场景：在飞轮按"同线程出现更新用户事件"作废，新消息重新驱动本轮。
    setSending(true);
    const clientEventId = `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
    const beforeThread = botRoomDraftSnapshot(room.room_id);
    const clearedThread = patchBotRoomDraft(room.room_id, {
      replies: { ...threadDrafts, [thread]: '' },
      threadAttachments: { ...threadAttachments, [thread]: [] },
    });
    setThreadDrafts((cur) => ({ ...cur, [thread]: '' }));
    setThreadAttachments((cur) => ({ ...cur, [thread]: [] }));
    try {
      // 只有附件时用占位文本（与主输入框 `（附件）` 同款，后端拒绝空正文）。
      const receipt = await sendBotRoomMessage(
        room.room_id,
        text || '（附件）',
        clientEventId,
        atts,
        thread,
      );
      // 🔴 2026-09-15（D2）：与主 send 同款——回执（完整事件行）直接并入事件流做即时回显
      mergeEvents([receipt]);
      clearRoomNeedsYou(room.room_id);
      setError(null);
      await refresh();
    } catch (e) {
      setError(`发送失败：${(e as Error).message}`);
      const restoredThread = restoreBotRoomDraft(
        room.room_id,
        clearedThread.revision,
        beforeThread,
      );
      if (restoredThread) {
        setThreadDrafts(restoredThread.replies);
        setThreadAttachments(restoredThread.threadAttachments);
      } else {
        setThreadDrafts((cur) => ({ ...cur, [thread]: text }));
        setThreadAttachments((cur) => ({ ...cur, [thread]: atts }));
      }
    } finally {
      setSending(false);
    }
  };

  /** 🔴 2026-10-24（对齐 Hermes `replyToMember`，group-chat-view.tsx:1198-1218 +
   *  `group-rounds.ts:147-168`）：hover 成员消息的 Reply——把 `@handle ` 种子进
   *  **该条所属线程**的回复框（线程回复 = 只路由到该成员）；主时间线/LEGACY 落
   *  主 composer（开新线程）。已带该 tag 前缀时幂等（重复点击不叠 N 个 @）。 */
  const replyToMember = (handle: string, thread: string) => {
    const tag = `@${handle} `;
    if (thread && thread !== LEGACY_THREAD) {
      setActiveReplyThread(thread);
      setThreadDrafts((cur) => {
        const existing = cur[thread] ?? '';
        const next = { ...cur, [thread]: existing.startsWith(tag) ? existing : `${tag}${existing}` };
        patchBotRoomDraft(room.room_id, { replies: next, activeReplyThread: thread });
        return next;
      });
    } else {
      const next = draft.startsWith(tag) ? draft : `${tag}${draft}`;
      setDraft(next);
      patchBotRoomDraft(room.room_id, { main: next });
    }
  };

  // 🔴 2026-09-08 round-76：**在飞轮集合**判定（此前只看事件流末条 turn.*，
  // 一旦末尾是某个成员的 settled 而另一个成员的轮仍在跑，忙态就被误判为
  // false → 发送键错切成发送态，消息被塞进在飞讨论）。
  // 配对规则严格对齐后端 policy 的终态语义（service.rs 终态四分 + held）：
  //   turn.started 开轮；settled / failed / cancelled / deferred / held 收口；
  //   msg 是**中间产物**（发言先落库、收口随后到），不参与配对。
  // 事件日志是唯一事实源——不引入任何前端本地计时器。
  const inflightTurns = useMemo(() => {
    // 🔴 round-94 G2：顺带把 **谁** 在飞解出来（对齐 Hermes 单行
    // `room.turn` → `memberThinking(groupSpeakerLabel(room.turn))`）。
    // 此前只有 bool，"成员讨论中…" 无归属；用户看不出在等谁、也看不出
    // 是不是卡在某个成员上。成员 id 取自 turn.started 的 payload
    // （事件日志自带，无需后端加字段）。
    // 🔴 2026-09-14（F1）：配对走 `lib/bot-turn-status.ts::inflightTurnsOf` 单点。
    // 此前内联正则只认 `:settled|:failed|:cancelled`，而后端 r115f 起终态 id 是
    // `:terminal`、deferred 带 `:g{gen}` ⇒ 收边**永不命中** ⇒ `inflight` 只增不减
    // ⇒ `busyStuck` 置位后长期不复位（停止键与插话拦截双双失效）。
    return inflightTurnsOf(events);
  }, [events]);
  const inflightBusy = inflightTurns.size > 0;
  /** 当前正在发言的成员（按房间名册顺序稳定输出） */
  const speakingHandles = useMemo(() => {
    const ids = new Set([...inflightTurns.values()].filter(Boolean));
    if (!ids.size) return [];
    return room.members.filter(m => ids.has(m.member_id)).map(m => m.handle);
  }, [inflightTurns, room.members]);

  // 🔴 round-95 G3：常驻 hold 状态（对齐 Hermes group-hold-status.tsx）。
  // 真值 = `room.holds`（后端 bot_room_holds 表的**持久** map），**不是**事件流
  // 里的 room.holds_changed——后者只是变更流水，重载即与现状脱节；Hermes 原文：
  // "Activity is scoped to one run and disappears across epochs/reloads; this
  // status reads the room's persisted hold map instead."
  const heldMembers = useMemo(() => {
    const held = new Set(room.holds ?? []);
    return room.members.filter(m => held.has(m.member_id));
  }, [room.holds, room.members]);

  // 🔴 round-95：房间头成员可达性（与左栏房间行同一个派生函数）
  const { known: availKnown, available: memberAvailable } =
    memberAvailability(room.members, roster);
  const memberDegraded = availKnown && memberAvailable < room.members.length;

  // 🔴 round-95 G5：本轮 Activity 折叠摘要（对齐 Hermes group-activity.ts +
  // group-chat-view.tsx 的折叠条）。Hermes 的 epoch 是**纯前端运行时**计数器
  // （"a newer send bumps the epoch"），后端不存。ELEVE 取等价语义：以最后一条
  // message.user 为轮边界——用户每次发送即开启新一轮，之前轮的事件不再描述当前
  // 工作（Hermes 原文："superseded runs are dropped from view instead of
  // describing work that already ended"）。故这里无需后端加字段。
  const [activityOpen, setActivityOpen] = useState(false);
  const runActivity = useMemo(() => {
    let startSeq = 0;
    for (const e of events) if (e.kind === KIND_USER) startSeq = Math.max(startSeq, e.seq);
    const handleOf = (id: unknown) => {
      const key = String(id ?? '');
      const m = room.members.find(x => x.member_id === key);
      return m ? `@${m.handle}` : '@成员';
    };
    // 🔴 round-99：活动行改走 `turnStatusOf` 词表（与内联行同一份真值）。
    // 档位对齐 Hermes `groupActivityTone`——**超时与出错同为 destructive**
    // （round-98 曾把超时的行为语义“缺席”错误延伸到视觉层而不标红）。
    const rows: { key: string; label: string; at: number; tone: TurnTone }[] = [];
    for (const e of events) {
      if (e.seq < startSeq) continue;
      const st = turnStatusOf(e.kind, e.payload);
      if (!st) continue;
      // 房间级活动（bounded）没有成员归属 → 不冠 who
      const label = isRoomBoundedActivity(e.kind, e.payload)
        ? st.label
        : `${handleOf(e.payload?.member_id)} ${st.label}`;
      rows.push({ key: String(e.seq), label, at: e.created_at, tone: st.tone });
    }
    return rows;
  }, [events, room.members]);

  // 🔴 round-120：渲染窗口（对齐 Hermes GROUP_CHAT_HISTORY_LIMIT 的窗口化思路）——
  // **保持到达顺序**，只额外算出每个事件的线程归属与每线程的收尾索引。
  // 🔴 2026-09-15：取窗走 `renderWindow`（默认最新一页；点过"加载更早消息"后 =
  // 全部已载入），不再硬编码 `slice(-200)`。
  const windowedEvents = useMemo(
    () => renderWindow(events, historyExpanded),
    [events, historyExpanded],
  );
  const layout = useMemo(() => threadLayout(windowedEvents), [windowedEvents]);

  // 🔴 round-92：忙态兜底。上面的事件流配对是**快路径**，前提是"每个 started
  // 最终都有一条终态事件"。driver 在 started 与终态之间崩溃（进程被杀/跨进程
  // 接管）时这个前提被打破：前端永远等不到配对 → 发送键永久停在"停止"态，
  // 房间对用户界面级死锁（后端可能早已恢复并收口）。
  // 后端 `bot_rooms_pending_task`（driver_first_unresolved：running/indeterminate/
  // stopping）才是"究竟还有没有在飞轮"的真相源。连续两次轮询（20s）都查不到
  // 在飞任务 → 判定事件流缺口，解除忙态。正常长轮期间 task 恒为 running，
  // 不会误解除；解除只影响前端按钮，不动后端恢复语义。
  const [busyStuck, setBusyStuck] = useState(false);
  useEffect(() => { if (!inflightBusy) setBusyStuck(false); }, [inflightBusy]);
  const roomBusy = inflightBusy && !busyStuck;

  // 🔴 r119（botmode 审查 P2-1）：成员轮活动投影（对齐 Hermes
  // `on_room_member_activity` hook）——`turn.started`→终态之间房间原本只有
  // 忙态灯；本状态把「@成员 第 N 步 · 刚用过 X / 正在说…」呈现出来。
  // **覆盖式**（每成员只保留最新一拍）+ **runtime-only**（后端明确不落 room
  // log——Hermes 预算红线：deltas 进 log 会几分钟耗尽房间字节预算），
  // 终态事件到达即清（见 ws 监听分支）。
  // 🔴 r120：`sid → member_id` 坐标表——delta 裸帧（message.delta /
  // reasoning.delta / thinking.delta，由 gateway runner 桥广播，只带 sid）
  // 靠它归属到成员；锚帧 = 后端 `turn.begun` 活动帧（Hermes 侧等价机制是
  // 「帧 → sessions[sid]._hosted_room_task 查回坐标」，此处用显式锚帧替代）。
  const [memberActivity, setMemberActivity] = useState<
    Record<string, { iteration: number; tools: string[]; speaking?: string; thinking?: boolean }>
  >({});
  const activitySidRef = useRef<Record<string, string>>({});

  // 🔴 round-79f 跨进程 driver：未决任务簿记可见性（driver_tasks 首次出网关）。
  // roomBusy 期间每 10s 轻量查询一次——indeterminate（崩溃恢复/接管中）在
  // 单进程下转瞬即逝，跨进程接管后停留可观察，提供显式重试（对齐 Hermes
  // groups.retry 的 at-least-once 确认语义；恢复层 60s 冷却窗已随
  // round-81 indeterminate_at 列退役——session_info 精确判定取代时间窗）。
  const [pendingTask, setPendingTask] = useState<PendingRoomTask | null>(null);
  useEffect(() => {
    if (!inflightBusy) { setPendingTask(null); return; }
    let cancelled = false;
    let emptyPolls = 0;
    const poll = async () => {
      try {
        const tasks = await fetchBotRoomPendingTask(room.room_id);
        if (cancelled) return;
        setPendingTask(tasks[0] ?? null);
        if (tasks.length) {
          emptyPolls = 0;
        } else {
          emptyPolls += 1;
          // 判据是"后端无在飞"而非"时间够久"：网关离线时查询抛错走 catch，
          // 不累计，不会把断网误判成空闲。
          if (emptyPolls >= 2) setBusyStuck(true);
        }
      } catch { /* 网关离线：下轮重试 */ }
    };
    void poll();
    const timer = setInterval(poll, 10_000);
    return () => { cancelled = true; clearInterval(timer); };
  }, [inflightBusy, room.room_id]);

  const handleRetryTask = async () => {
    if (!pendingTask) return;
    if (!window.confirm('重试将重新向该成员投递本轮任务（结果可能重复一次，at-least-once）。确认重试？')) return;
    try {
      await retryBotRoomTask(room.room_id, pendingTask.task_id);
      setPendingTask(null);
    } catch (e) {
      setError(String(e instanceof Error ? e.message : e));
    }
  };

  // 🔴 round-79g：deferred 事件的显式重试（task_id == turn_id；对齐 Hermes
  // 群聊任务行 retry 挂点——at-least-once 确认）
  const handleRetryTaskById = async (turnId: string) => {
    if (!window.confirm('重试将重新向该成员投递本轮任务（结果可能重复一次，at-least-once）。确认重试？')) return;
    try {
      await retryBotRoomTask(room.room_id, turnId);
      await refresh();
    } catch (e) {
      setError(String(e instanceof Error ? e.message : e));
    }
  };

  const stopRetryRef = useRef<{ roomId: string; cancelId: string } | null>(null);
  const stopRoom = async () => {
    // 停止失败/响应丢失时复用同一 cancel_id：后端事件 id 由它派生，
    // 重试命中同一 fence，不会造第二个 stop 事件。
    const retry = stopRetryRef.current?.roomId === room.room_id
      ? stopRetryRef.current
      : { roomId: room.room_id, cancelId: crypto.randomUUID() };
    stopRetryRef.current = retry;
    setBusy(true);
    try {
      await stopBotRoom(room.room_id, retry.cancelId);
      // 先刷新再清除重试身份：refresh 失败时下一次点击仍复用同一 cancel_id，
      // 不会因为 UI 未更新就造出第二个 stop 事件。
      await refresh();
      stopRetryRef.current = null;
    } catch (e) {
      // 🔴 2026-10-23（第五轮 P1）：此前 stop 无 catch——点「停止」失败完全无声，
      // 用户以为停了、实际在飞轮还在跑（进而误以为解散也被卡住）。
      // 响应丢失 ≠ fence 未提交：refresh 可能直接看到最新 stop/hold 投影。
      // retry cancel_id 已保留，用户再点一次会命中同一事件，不会造第二个 stop。
      setError(String(e instanceof Error ? e.message : e));
      await refresh().catch(() => {});
    } finally {
      setBusy(false);
    }
  };

  // 🔴 2026-10-23（第三轮 P1）：成员 hold 控制面 UI——此前 hold 只能靠聊天指令
  // （`@bob 停一下`）触发，普通用户无从操作。语义与指令一致（幂等 + 事件）。
  const setAllHolds = async (hold: boolean) => {
    try {
      await setBotRoomHolds(room.room_id, undefined, hold);
      await refresh();
    } catch (e) {
      setError(String(e instanceof Error ? e.message : e));
    }
  };

  // 🔴 2026-10-23（第五轮 P1）：成员级 hold 的第二入口——点房间头的 `@handle`
  // 直接切换（此前只有"全体暂停"按钮；暂停单个成员仍得手打 `@名字 停一下`）。
  const toggleMemberHold = async (memberId: string, hold: boolean) => {
    try {
      await setBotRoomHolds(room.room_id, [memberId], hold);
      await refresh();
    } catch (e) {
      setError(String(e instanceof Error ? e.message : e));
    }
  };

  const disband = async () => {
    // 🔴 2026-09-05 round-48：解散是永久墓碑（Hermes disband 同义）——
    // 二次确认防误触（此前单击直调，事件流与成员会话随之不可恢复）
    if (!window.confirm(`确定解散群聊「${room.name}」？此操作不可恢复。`)) return;
    setBusy(true);
    try {
      await disbandBotRoom(room.room_id);
      // 🔴 2026-10-23（P2）：房间退役 → 丢弃该房间草稿（含 base64 附件，单房可达
      // 数十 MB）；此前只有测试调 clearBotRoomDraft，模块级 Map 永不回收。
      clearBotRoomDraft(room.room_id);
      onBack();
    } catch (e) {
      // 🔴 round-79g 对齐 Hermes disband（stop 未确认不得解散）：后端拒绝
      // 时已触发取消——提示用户稍后重试（错误文案即行动指引）
      setError(String(e instanceof Error ? e.message : e));
    } finally {
      setBusy(false);
    }
  };

  // ── 房间编辑（重命名 + 成员增删；对齐 Hermes room.renamed/members_changed）──
  const saveEdit = async (addProfiles: string[], removeMemberIds: string[]) => {
    setEditError(null);
    try {
      if (editName.trim() && editName.trim() !== room.name) {
        await renameBotRoom(room.room_id, editName.trim());
      }
      if (addProfiles.length || removeMemberIds.length) {
        await changeBotRoomMembers(room.room_id, addProfiles, removeMemberIds);
      }
      // 🔴 round-97：图变更单独一条 RPC（后端落 room.image_changed）——放最后：
      // 改名/改成员价值更高，不该因为一张图标失败而整体不落。
      if ((editImage ?? null) !== (room.image ?? null)) {
        await setBotRoomImage(room.room_id, editImage);
      }
      setShowEdit(false);
      // 🔴 2026-09-08 round-76：不再 onBack —— 改名/改成员后直接退空态，用户
      // 观感是"房间消失了"。留在房间内刷新事件流（room.renamed / members_changed
      // 事件本身可见），房间列表由 rooms store 自行刷新。
      await refresh();
    } catch (e) {
      setEditError((e as Error).message);
    }
  };

  return (
    <div className="flex flex-col h-full min-h-0">
      {/* 头部 */}
      <div className="flex items-center gap-2 px-3 py-2.5 border-b border-[var(--ui-stroke-tertiary)] shrink-0">
        <button className="p-1 rounded hover:bg-accent/50" onClick={onBack} title="返回">
          <ArrowLeft size={15} className="text-muted-foreground" />
        </button>
        {/* 🔴 round-97：房间图（对齐 Hermes 群聊头部圆形房图；无图画组织字形） */}
        <div className="size-7 shrink-0 overflow-hidden rounded-full bg-accent/30 flex items-center justify-center">
          {room.image ? (
            <img src={room.image} alt="" className="size-full object-cover" />
          ) : (
            <Users size={13} className="text-muted-foreground" />
          )}
        </div>
        <div className="min-w-0 flex-1">
          <div className="text-sm font-medium text-foreground truncate">{room.name}</div>
          <div className="flex items-center gap-1.5 min-w-0">
            <div className="text-[11px] text-muted-foreground truncate min-w-0">
              {room.members.map((m) => {
                const held = heldMembers.some((h) => h.member_id === m.member_id);
                return (
                  <button
                    key={m.member_id}
                    type="button"
                    className={cn(
                      'mr-1 rounded px-0.5 hover:bg-accent/50 hover:text-foreground',
                      held && 'line-through opacity-60',
                    )}
                    title={held ? `恢复 @${m.handle} 的发言` : `暂停 @${m.handle} 的发言`}
                    onClick={() => void toggleMemberHold(m.member_id, !held)}
                  >
                    @{m.handle}
                  </button>
                );
              })}
            </div>
            {/* 🔴 round-95：房间头可用性计数（对齐 Hermes
                group-chat-view.tsx:677-689 "X of Y available"）。派生复用
                房间行同一函数——两个面不能对"几个成员可用"给出两个答案。 */}
            {memberDegraded && (
              <span
                className="shrink-0 inline-flex items-center gap-0.5 text-[10px] text-amber-500"
                title={`${memberAvailable} / ${room.members.length} 个成员可用`}
              >
                <WifiOff size={9} strokeWidth={2.5} />
                {memberAvailable}/{room.members.length}
              </span>
            )}
          </div>
        </div>
        {/* 🔴 round-76：停止是"运行态"的对应动作，无讨论在飞时不可点（此前空跑
            也能点，点了只落一条无意义的围栏事件） */}
        <button
          className="p-1.5 rounded hover:bg-accent/50"
          title={heldMembers.length > 0 ? '已暂停全部成员' : '暂停全部成员发言'}
          disabled={busy || roomBusy || heldMembers.length > 0}
          onClick={() => void setAllHolds(true)}
        >
          <PauseCircle size={13} className="text-muted-foreground" />
        </button>
        <button className="p-1.5 rounded hover:bg-accent/50" title="停止当前讨论" disabled={busy || !roomBusy} onClick={stopRoom}>
          <Square size={13} className="text-muted-foreground" />
        </button>
        <button
          className="p-1.5 rounded hover:bg-accent/50"
          title="群聊设置（重命名/成员/房间图）"
          onClick={() => { setEditImage(room.image ?? null); setShowEdit(true); }}
        >
          <Settings2 size={13} className="text-muted-foreground" />
        </button>
        <button className="p-1.5 rounded hover:bg-destructive/20" title="解散群聊" disabled={busy} onClick={disband}>
          <Trash2 size={13} className="text-destructive" />
        </button>
      </div>

      {/* 房间编辑弹层 */}
      {showEdit && (
        <RoomEditDialog
          room={room}
          roster={roster}
          editName={editName}
          setEditName={setEditName}
          editImage={editImage}
          setEditImage={setEditImage}
          error={editError}
          onSave={saveEdit}
          onClose={() => {
            setShowEdit(false);
            setEditName(room.name);
            setEditImage(room.image ?? null);
            setEditError(null);
          }}
        />
      )}

      {/* 🔴 round-95 G3：常驻 hold 状态条——**有 hold 才出现，且读持久真值**，
          与事件流里那条一次性的 "已暂停…" 内并行互补（那条是变更当时的流水）。 */}
      {heldMembers.length > 0 && (
        <div
          role="status"
          className="flex items-start gap-1.5 border-b border-[var(--ui-stroke-tertiary)] bg-muted/30 px-3 py-1.5 text-[11px] shrink-0"
        >
          <PauseCircle size={12} className="mt-0.5 shrink-0 text-muted-foreground" />
          <div className="min-w-0">
            <div className="font-medium text-foreground">
              {heldMembers.length === room.members.length
                ? `已暂停全部 ${room.members.length} 个成员的发言`
                : `已暂停 ${heldMembers.map(m => `@${m.handle}`).join('、')} 的发言`}
            </div>
            <div className="text-muted-foreground">@提及该成员、或发送 resume 可恢复其发言</div>
          </div>
          {/* 🔴 2026-10-23：控制面入口——不必再手打 resume 指令 */}
          <button
            type="button"
            className="ml-auto shrink-0 text-primary hover:underline"
            onClick={() => void setAllHolds(false)}
          >
            全部恢复
          </button>
        </div>
      )}

      {/* 🔴 round-95 G5：本轮 Activity 折叠条（对齐 Hermes：默认收起，收起态显示
          最新一条；展开按倒序列出本轮全部轮次事件） */}
      <div className="border-b border-[var(--ui-stroke-tertiary)] shrink-0">
        <button
          className="flex w-full min-w-0 items-center gap-1.5 px-3 py-1 text-left text-[11px] text-muted-foreground hover:text-foreground"
          aria-expanded={activityOpen}
          title={activityOpen ? '收起本轮进展' : '展开本轮进展'}
          onClick={() => setActivityOpen(v => !v)}
        >
          {activityOpen ? <ChevronDown size={11} className="shrink-0" /> : <ChevronRight size={11} className="shrink-0" />}
          <span className="shrink-0 font-medium">本轮进展</span>
          {runActivity.length > 0 && (
            <span className="min-w-0 flex-1 truncate">
              {`${runActivity[runActivity.length - 1].label} · ${formatRowAge(runActivity[runActivity.length - 1].at)}`}
            </span>
          )}
        </button>
        {activityOpen && (
          <div className="grid gap-0.5 px-3 pb-1.5">
            {runActivity.length ? (
              [...runActivity].reverse().map((row) => (
                <div key={row.key} className="flex items-center gap-1.5 text-[11px]">
                  <span className={cn('min-w-0 flex-1 truncate', turnToneClass(row.tone))}>
                    {row.label}
                  </span>
                  <span className="shrink-0 text-[10px] text-muted-foreground/70 tabular-nums">
                    {formatRowAge(row.at)}
                  </span>
                </div>
              ))
            ) : (
              <div className="text-[10px] text-muted-foreground/70">本轮暂无进展</div>
            )}
          </div>
        )}
      </div>

      {/* 事件流 */}
      <div
        className="flex-1 min-h-0 overflow-y-auto px-3 py-3 space-y-2"
        ref={scrollRef}
        onScroll={handleScroll}
      >
        {/* 🔴 round-76：向上分页入口（tail 首屏只取最新一页，更早历史按需拉取） */}
        {hasOlder && (
          <div className="flex justify-center">
            <button
              className="px-2.5 py-1 rounded-full text-[11px] border border-[var(--ui-stroke-tertiary)] text-muted-foreground hover:bg-accent/50 disabled:opacity-50"
              disabled={loadingOlder}
              onClick={() => void loadOlder()}
            >
              {loadingOlder ? '加载中…' : '加载更早消息'}
            </button>
          </div>
        )}
        {/* 🔴 2026-10-25：空态提示只在**真无任何事件**时显示（对齐 Hermes
            `group-chat-view.tsx:1474-1487` 的 `room.log.length === 0` 判据）——
            长会话顶部不再常驻一行噪音。 */}
        {historyLoading && windowedEvents.length === 0 && (
          <div className="flex items-center justify-center gap-2 text-xs text-muted-foreground py-6">
            <Loader size={13} className="animate-spin" /> 加载群聊消息…
          </div>
        )}
        {historyError && (
          <div className="flex flex-col items-center gap-1.5 rounded-md bg-destructive/10 px-3 py-2 text-center">
            <span className="text-xs text-destructive break-words">{historyError}</span>
            <button className="text-[11px] text-primary hover:underline" onClick={() => void refresh()}>
              重试
            </button>
          </div>
        )}
        {!historyLoading && !historyError && windowedEvents.length === 0 && (
          <div className="flex items-center gap-2 text-[11px] text-muted-foreground py-1">
            <Bot size={12} />
            <span>群聊已创建 · @提及成员、或直接发言（默认全员回应）</span>
          </div>
        )}
        {/* 🔴 2026-09-05 round-48：渲染窗口上限（对齐 Hermes GROUP_CHAT_HISTORY_LIMIT
            的窗口化思路；长房间事件流不无限增长 DOM）——完整日志仍在后端。
            🔴 round-120：**按到达顺序**渲染（不再按线程分组/排序/折叠）——对齐 Hermes
            `group-chat-view.tsx:1044-1046`："one arrival-ordered conversation …
            Thread ids scope replies and prompts, **not visibility**"。 */}
        {windowedEvents.map((ev, i) => {
          const thread = layout.threadOf[i];
          // 线程尾"回复"入口插在该线程**最后一个事件**之后（对齐 Hermes `threadEnds`）
          const isThreadEnd = layout.ends.get(thread) === i;
          // LEGACY 桶（**首条用户消息之前**的房间级事件：room.created / renamed /
          // members_changed / authority.*）不给回复入口——它没有可续的对话。
          //
          // 🔴 round-121 更正：此前的注释写"ELEVE 后端不认 `'legacy'` 作为线程 id"，
          // **不实**——后端 `bot_rooms_send` 对 thread **零校验**（`rpc_bots.rs:1115`
          // 只是 `params.get("thread")` 透传），policy 对**无 thread 字段**的事件也
          // `map_or(true, …)` 放行（`policy.rs:874/913`）。
          //
          // 真实理由有两条：
          // ① 这些是**房间级元事件**，不是可续的对话（回复它们没有语义）；
          // ② Hermes 的对应物 `assignLegacyThreads` 合成的是**位置派生 id**
          //    （`legacy-N`），其源码注释明确警示 "not stable across a gateway
          //    round-trip"（`group-chat.ts:315-321`）——把这种不稳定 id 当回复目标
          //    会制造跨端不一致，ELEVE 不复制这个脆弱点。
          //
          // ⚠️ 老日志里的**用户消息**（无 thread 字段）不受此特例影响：threadLayout
          // 用其 `event_id` 作线程锚，它们**可以正常回复**。
          const expandable = thread !== LEGACY_THREAD;
          return (
            <Fragment key={ev.seq}>
              {(() => {
                  if (ev.kind === KIND_USER) {
                    // 🔴 阶段1 统一（frontend-chat-unification-2026-09-09）：用户气泡
                    // 走 MessageRow（与单视图/宫格同一渲染原语）——附件缩略图经
                    // attachmentRefs（MessageRow user 分支：dataURL=img+图N 角标，
                    // 文件=徽标，语义与原实现一致）。时间戳是房间特有 UI，保留在前缀行。
                    const atts = Array.isArray(ev.payload.attachments) ? (ev.payload.attachments as Array<{ name?: string; kind?: string; thumb?: string }>) : [];
                    const attachmentRefs = atts.map((a) => a.thumb || a.name || 'file');
                    return (
                      <div key={ev.seq} className="group/msg flex flex-col items-end">
                        {/* 🔴 round-78d：时间戳（对齐 Hermes 消息 log 带 at——异步多轮讨论
                            需判读消息新旧；此前两种气泡零时间信息）。
                            🔴 2026-10-25：用户消息也补 hover/键盘复制（对齐 Hermes
                            `group-chat-view.tsx:1301-1318`——user 条目不给 Reply，但给 Copy）。 */}
                        <span className="flex items-center gap-1 text-[10px] text-muted-foreground/60 mb-0.5 px-1">
                          {formatMessageTime(ev.created_at)}
                          <button
                            type="button"
                            className="p-0.5 rounded opacity-0 group-hover/msg:opacity-100 focus:opacity-100 hover:bg-accent/70 text-muted-foreground hover:text-foreground transition-opacity"
                            title="复制"
                            onClick={() => void navigator.clipboard?.writeText(String(ev.payload.text ?? ''))}
                          >
                            <Copy size={10} />
                          </button>
                        </span>
                        <div className="w-full max-w-[85%] [&>div]:items-end">
                          {/* 🔴 2026-10-24：用户消息里的 @提及同样染 accent
                              （Hermes group-mention-text 对 user 条目同规则） */}
                          <RoomMentionDecorate members={room.members}>
                            <MessageRow
                              message={{
                                id: `ev-${ev.seq}`,
                                role: 'user',
                                parts: [{ type: 'text', text: String(ev.payload.text ?? '') }],
                                attachmentRefs: attachmentRefs.length > 0 ? attachmentRefs : undefined,
                              }}
                            />
                          </RoomMentionDecorate>
                        </div>
                      </div>
                    );
                  }
                  if (ev.kind === KIND_MEMBER) {
                    // 🔴 阶段1 统一：成员气泡走 MessageRow（agent 气泡原语）。
                    // 成员前缀行（@handle · display · time）是群聊特有归属 UI，保留。
                    // 🔴 2026-10-23（第四轮 P1）：不再把 actor.id 当人名（gateway actor
                    // 的 id 是本机 install id）；成员快照 handle 缺失时用 member_id 前缀。
                    const midForBubble = String(ev.payload?.member_id || '');
                    const handle = String(ev.actor.handle || midForBubble.slice(0, 8));
                    const display = memberByHandle[handle] || handle;
                    // 🔴 round-95：发言者归属（对齐 Hermes group-chat-view.tsx:980-1002
                    // botAppearance 头像 + :1008-1017 跨连接同名消歧）。此前前缀只有
                    // 文本，两个连接上的同名 bot 在 transcript 里完全无法区分。
                    const who = findMemberRoster(roster, handle, String(ev.actor.profile || ''));
                    return (
                      <div key={ev.seq} className="group flex flex-col items-start">
                        <span className="flex items-center gap-1 mb-0.5 px-1 select-text min-w-0">
                          <span
                            className="w-4 h-4 rounded-full flex items-center justify-center shrink-0 text-[9px] font-semibold text-white"
                            style={{ background: who?.entry.color || 'var(--accent)' }}
                          >
                            {(display || handle).slice(0, 1).toUpperCase()}
                          </span>
                          <span className="text-[11px] text-muted-foreground truncate">
                            @{handle} · {display} · {formatMessageTime(ev.created_at)}
                          </span>
                          {who?.isRemote && (
                            <span className={cn(
                              'shrink-0 rounded px-1 py-px text-[9px]',
                              who.reachable ? 'bg-accent/60 text-foreground' : 'bg-destructive/20 text-destructive',
                            )}>
                              {who.connectionLabel}
                            </span>
                          )}
                          {/* round-98: 迟到补投——该轮曾超时，这条回复是会话跑完后由
                              收割补进原线程的（对齐 Hermes delivered 活动）。不标出来用户
                              会看到“两条回复”却不知后者属于更早的提问。 */}
                          {ev.payload?.late === true && (
                            <span
                              className="shrink-0 rounded px-1 py-px text-[9px] bg-accent/60 text-foreground"
                              title="该轮曾超时，回复随后补投到本线程"
                            >
                              迟到补投
                            </span>
                          )}
                          {/* 🔴 2026-10-24：hover 操作（对齐 Hermes group-chat-view.tsx:1301-1320
                              Reply/Copy）——Reply 把 `@handle ` 种子进该条所属线程的回复框
                              （主时间线落主 composer）；Copy 复制原文（mention 装饰不改文本）。 */}
                          {/* 🔴 2026-10-25：键盘可达（对齐 Hermes `group-chat-view.tsx:1302`
                              的 `focus-within:opacity-100 / pointer-events-auto`）——
                              纯 hover 时 Tab 聚焦到按钮却仍不可见。 */}
                          <span className="ml-1 inline-flex items-center gap-0.5 opacity-0 pointer-events-none transition-opacity group-hover:opacity-100 group-hover:pointer-events-auto focus-within:opacity-100 focus-within:pointer-events-auto">
                            <button
                              type="button"
                              className="p-0.5 rounded hover:bg-accent/70 text-muted-foreground hover:text-foreground"
                              title={`回复 @${handle}`}
                              onClick={() => replyToMember(handle, thread)}
                            >
                              <Reply size={11} />
                            </button>
                            <button
                              type="button"
                              className="p-0.5 rounded hover:bg-accent/70 text-muted-foreground hover:text-foreground"
                              title="复制"
                              onClick={() => void navigator.clipboard?.writeText(String(ev.payload.text ?? ''))}
                            >
                              <Copy size={11} />
                            </button>
                          </span>
                        </span>
                        <div className="w-full max-w-[85%] [&>div]:items-start">
                          {/* 🔴 2026-10-24：@提及 accent 内联渲染（对齐 Hermes
                              group-mention-text.tsx——纯装饰，code/链接/未知@不染） */}
                          <RoomMentionDecorate members={room.members}>
                            <MessageRow
                              message={{
                                id: `ev-${ev.seq}`,
                                role: 'assistant',
                                parts: [{ type: 'text', text: String(ev.payload.text ?? '') }],
                              }}
                            />
                          </RoomMentionDecorate>
                        </div>
                      </div>
                    );
                  }
                  if (ev.kind === 'room.stop_requested') {
                    // 🔴 round-103：文案补"粘性 hold + 如何恢复"——stop 现在会把全员
                    // 置 held（对齐 Hermes `stopGroupThread`），只写"已停止"会让用户
                    // 以为再发一条消息就能继续（Hermes 原文："remaining turns are
                    // held until resumed"）。
                    return (
                      <div key={ev.seq} className="text-center text-[11px] text-muted-foreground py-0.5">
                        — 讨论已停止（成员保持暂停 —— 说「resume」或直接 @ 某成员可恢复）—
                      </div>
                    );
                  }
                  // 🔴 2026-10-25（对齐 Hermes `group-chat-parts.tsx:443-459`）：
                  // 澄清/审批答完回显——此前卡片提交即消失，时间线无法回溯
                  // "当时选了什么"。答案由后端随 `interaction.resolved` 落库。
                  if (ev.kind === 'interaction.resolved') {
                    const status = String(ev.payload.status ?? '');
                    const mid = String(ev.payload.member_id ?? '');
                    const member = room.members.find((m) => m.member_id === mid);
                    const who = member ? `@${member.handle}` : `@已移除成员(${mid.slice(0, 8)})`;
                    const answer = String(ev.payload.answer ?? '').trim();
                    if (status === 'answered' && answer) {
                      const digest = answer.length > 200 ? `${answer.slice(0, 200)}…` : answer;
                      return (
                        <div key={ev.seq} className="text-center text-[11px] text-muted-foreground/70 py-0.5">
                          — {who} 的提问已答：<span className="text-foreground/80 whitespace-pre-wrap break-words" title={answer}>{digest}</span> —
                        </div>
                      );
                    }
                    if (ev.payload.kind === 'approval' && (status === 'once' || status === 'deny')) {
                      return (
                        <div key={ev.seq} className="text-center text-[11px] text-muted-foreground/70 py-0.5">
                          — {who} 的审批已{status === 'once' ? '批准' : '拒绝'} —
                        </div>
                      );
                    }
                    return null;
                  }
                  if (ev.kind === 'room.disbanded') {
                    return <div key={ev.seq} className="text-center text-[11px] text-destructive py-0.5">— 群聊已解散 —</div>;
                  }
                  {/* 🔴 2026-09-05 round-48 member holds（对齐 Hermes #93129）：
                      hold 集变更 + 成员扣留跳过对用户可见 */}
                  if (ev.kind === 'room.holds_changed') {
                    const members = Array.isArray(room.members) ? room.members : [];
                    const nameOf = (id: string) => {
                      const m = members.find(x => x.member_id === id);
                      // 已移除成员给可读标签（此前只剩 8 位 id 前缀）
                      return m ? `@${m.handle}` : `@已移除成员(${id.slice(0, 8)})`;
                    };
                    const held = Array.isArray(ev.payload.held) ? (ev.payload.held as string[]) : [];
                    const released = Array.isArray(ev.payload.released) ? (ev.payload.released as string[]) : [];
                    const parts: string[] = [];
                    if (ev.payload.release_all === true) parts.push('已恢复全体成员发言');
                    if (held.length) parts.push(`已暂停 ${held.map(nameOf).join('、')} 的发言`);
                    if (released.length) parts.push(`已恢复 ${released.map(nameOf).join('、')} 的发言`);
                    if (!parts.length) return null;
                    return <div key={ev.seq} className="text-center text-[11px] text-muted-foreground py-0.5">— {parts.join('；')} —</div>;
                  }
                  // 🔴 round-99：轮终态统一走 `turnStatusOf` 词表
                  // （与活动行同一份真值；此前两处各自硬编码，措辞已漂移）。
                  // 🔴 round-53：turn.started 不进词表逻辑——用户实测刷屏（每个成员发言前都有一条），
                  // 且成员发言气泡本身就是“已回应”指示，轮转状态由 roomBusy 双态键表达。
                  if (
                    ev.kind === 'turn.settled' ||
                    ev.kind === 'turn.failed' ||
                    ev.kind === 'turn.cancelled' ||
                    ev.kind === 'turn.deferred' ||
                    ev.kind === 'turn.held'
                  ) {
                    const st = turnStatusOf(ev.kind, ev.payload);
                    // 实质发言的 settled：内容在成员气泡里，不再重复一行
                    if (!st || (ev.kind === 'turn.settled' && ev.payload?.passed !== true)) {
                      return null;
                    }
                    // handle 优先花名册映射（恢复层事件的 actor.handle 为空）
                    const mid = String(ev.payload?.member_id || '');
                    const byId = (Array.isArray(room.members) ? room.members : []).find(m => m.member_id === mid);
                    // 🔴 2026-10-23（第四轮 P1）：终态 actor 可能是 gateway（handle 空、
                    // id = 本机 install id）——此前直接 `actor.id` 当人名，渲染成
                    // `@install-xxxx`。按：名册 → 成员快照 handle → 「已移除成员(id8)」；
                    // gateway/system actor 显式标「系统」，绝不把 id 当人名。
                    const actorIsMember = String(ev.actor.kind || '') === 'member';
                    const snapshotHandle = actorIsMember
                      ? String(ev.actor.handle || '').trim()
                      : '';
                    const who = byId
                      ? `@${byId.handle}`
                      : snapshotHandle
                        ? `@${snapshotHandle}`
                        : mid
                          ? `@已移除成员(${mid.slice(0, 8)})`
                          : '@系统';
                    // 🔴 2026-09-14（F2）：同走 `turnIdOf`。此前内联正则不认
                    // `:deferred:g{gen}` ⇒ deferred 行恒拿不到 turnId ⇒
                    // 「重试」按钮不渲染（后端 r115m 的按代次 retry 在 UI 层不可达）。
                    const turnId = turnIdOf(ev.event_id);
                    return (
                      <div key={ev.seq} className={cn('text-center text-[11px] py-0.5', turnToneClass(st.tone))}>
                        — {who} {st.label} —
                        {/* 超时缺席不给重试：会话里那一轮还在跑，重试会双注入同一
                            成员会话（Hermes 对超时也不重试，靠收割补投） */}
                        {st.retryable && turnId && (
                          <button
                            className="ml-2 underline hover:text-foreground"
                            onClick={() => void handleRetryTaskById(turnId)}
                          >
                            重试
                          </button>
                        )}
                      </div>
                    );
                  }
                  // 🔴 round-99：房间级“达到上限而停止”（此前前端**零消费**）。
                  // 讨论撞上轮数/消息数上限后静默停止，用户只看到“没人再回复”却不
                  // 知为何。对齐 Hermes `capped` 活动。
                  if (isRoomBoundedActivity(ev.kind, ev.payload)) {
                    const st = turnStatusOf(ev.kind, ev.payload);
                    if (!st) return null;
                    return (
                      <div key={ev.seq} className={cn('text-center text-[11px] py-0.5', turnToneClass(st.tone))}>
                        — {st.label} —
                      </div>
                    );
                  }
                  if (ev.kind === 'room.renamed') {
                    // 🔴 round-78d：改名/成员变更轨迹可见（对齐 Hermes group-activity
                    // tile——此前 fallback null 且 saveEdit 注释宣称"事件可见"失实）
                    const newName = String(ev.payload.new_name ?? ev.payload.name ?? '');
                    return <div key={ev.seq} className="text-center text-[11px] text-muted-foreground/70 py-0.5">— 房间已改名{newName ? `：「${newName}」` : ''} —</div>;
                  }
                  if (ev.kind === 'room.members_changed') {
                    const members = Array.isArray(room.members) ? room.members : [];
                    const nameOf = (id: string) => {
                      const m = members.find(x => x.member_id === id);
                      // 已移除成员给可读标签（此前只剩 8 位 id 前缀）
                      return m ? `@${m.handle}` : `@已移除成员(${id.slice(0, 8)})`;
                    };
                    const added = Array.isArray(ev.payload.added) ? (ev.payload.added as Array<{ profile?: string }>) : [];
                    const removed = Array.isArray(ev.payload.removed) ? (ev.payload.removed as Array<{ profile?: string; member_id?: string }>) : [];
                    const parts: string[] = [];
                    if (added.length) parts.push(`${added.map(a => a.profile || '?').join('、')} 加入`);
                    if (removed.length) parts.push(`${removed.map(r => r.profile || (r.member_id ? nameOf(r.member_id) : '?')).join('、')} 移出`);
                    if (!parts.length) return null;
                    return <div key={ev.seq} className="text-center text-[11px] text-muted-foreground/70 py-0.5">— 成员变更：{parts.join('；')} —</div>;
                  }
                  if (ev.kind === 'authority.claimed' || ev.kind === 'authority.lost') {
                    // 🔴 round-78d：接管/退位可见（对齐 Hermes replicas lineage 事件）
                    return (
                      <div key={ev.seq} className="text-center text-[11px] text-muted-foreground/70 py-0.5">
                        — {ev.kind === 'authority.claimed' ? '本机已接管讨论（副本晋升为权威）' : '权威已转移（本机退位为副本）'} —
                      </div>
                    );
                  }
                  return null; // turn.settled(实质发言)/room.created 不渲染（信息在气泡与状态行里）
              })()}
              {/* 🔴 round-119/120：线程尾的"回复"入口——对齐 Hermes
                  （`group-chat-view.tsx:1052-1100`：插在该线程**最后一个事件之后**，
                  `replyThread === id ? <输入框> : <回复链接>`，`replyThread` 是**单值**）。
                  默认只渲染一行"回复"链接，点它才把该线程变成输入框；全局同时只有一个。
                  底部主输入框恒 = 开新线程，故"收起回复框"不是必需操作。 */}
              {/* 🔴 2026-09-15（F3）：`busy` 只表示"本次发送在飞"——轮进行中同样可
                  回复（对齐 Hermes：线程回复框无忙态闸） */}
              {isThreadEnd &&
                expandable &&
                (activeReplyThread === thread ? (
                  <ThreadReplyBox
                    members={room.members}
                    value={threadDrafts[thread] ?? ''}
                    onChange={(v) =>
                      setThreadDrafts((cur) => {
                        const next = { ...cur, [thread]: v };
                        patchBotRoomDraft(room.room_id, { replies: next });
                        return next;
                      })
                    }
                    onSubmit={() => void sendInThread(thread)}
                    busy={sending}
                    attachments={threadAttachments[thread] ?? []}
                    onAddFiles={(files) => void addThreadFiles(thread, files)}
                    onRemoveAttachment={(index) => removeThreadAttachment(thread, index)}
                  />
                ) : (
                  <ThreadReplyLink
                    onClick={() => {
                      setActiveReplyThread(thread);
                      patchBotRoomDraft(room.room_id, { activeReplyThread: thread });
                    }}
                  />
                ))}
            </Fragment>
          );
        })}
        {/* 🔴 2026-09-05 round-60：讨论进行中的可见反馈——turn.started 已不
            渲染（round-53），成员轮 LLM 运行期间事件流完全静默，用户观感
            "发消息没反应"（发图卡死事故的观感放大器）。对齐 Hermes 群聊
            running 态：仅在等待时显示一行状态，下一事件到达即自然消失，
            不产生历史刷屏。 */}
        {/* 🔴 round-78d：成员轮交互镜像卡（对齐 Hermes GroupClarifyCard——
            成员 agent 向用户澄清/请求审批时在房间内响应，轮预算自动延长） */}
        {[...pendingInteractions.entries()].map(([requestId, p]) => {
          const member = room.members.find(m => m.member_id === p.memberId);
          const label = member ? `@${member.handle}` : p.memberId.slice(0, 8);
          // 🔴 阶段2 统一（frontend-chat-unification-2026-09-09）：clarify 分支
          // 换装 ClarifyCard（提交通道注入 respondBotRoomInteraction——round-78d
          // 房间域转交通道），与单视图/宫格同一交互卡渲染原语。单选项即提交、
          // 手动输入兜底、过期折叠态全部免费获得。
          // 🔴 2026-10-25：**multiSelect 必须透传**（此前恒当单选）——后端
          // `InteractionRequest::Clarify{multi_select}` 已下发，丢弃会让多选
          // 请求只回一个值、答案错但不报错。批量多题（questions[]）后端不产，
          // 保持单题渲染。
          if (p.kind === 'clarify') {
            return (
              <div key={`interact-${requestId}`} className="max-w-[85%] self-center w-full">
                <ClarifyCard
                  clarifyId={requestId}
                  question={p.question}
                  choices={p.choices}
                  multiSelect={p.multiSelect}
                  title={`${label} 需要你的澄清`}
                  submit={async (resp) => {
                    const ok = await respondBotRoomInteraction(requestId, resp, {
                      roomId: p.roomId,
                      taskId: p.taskId || undefined,
                      executionGeneration: p.executionGeneration,
                    });
                    return ok ? { status: 'resolved' } : { status: 'error' };
                  }}
                  onDone={() => settleInteraction(requestId)}
                  onExpired={() => settleInteraction(requestId)}
                />
              </div>
            );
          }
          // 🔴 approval 分支保留手写卡：round-78d 双通道裁定——房间审批走
          // approval.respond + resolve_all（多成员并发轮全部裁决），与主网关
          // ApprovalCard 的 all:false 语义不同，非重复待合并。
          return (
            <div key={`interact-${requestId}`} className="max-w-[85%] self-center w-full border border-[var(--ui-stroke-tertiary)] rounded-xl bg-popover text-popover-foreground px-3 py-2.5 space-y-2 shadow-sm">
              <div className="text-[11px] font-medium text-amber-600 dark:text-amber-400">
                {label} 请求审批
              </div>
              <>
                <div className="text-sm text-foreground font-mono break-all select-text">{p.command}</div>
                  {p.description && (
                    <div className="text-xs text-muted-foreground break-words">{p.description}</div>
                  )}
                  <div className="flex flex-wrap gap-1.5">
                    {/* 🔴 2026-10-25：房间审批只允许 once/deny（对齐 Hermes
                        `hosted_room_service.py:515-516`）。会话侧的白名单选项
                        （session/always）不得用于房间卡——否则会把"逐卡一次性"
                        授权持久化进成员会话。 */}
                    {[
                      { c: 'once', label: '允许一次' },
                      { c: 'deny', label: '拒绝' },
                    ].map(({ c, label: bl }) => (
                      <button
                        key={c}
                        className={cn(
                          'px-2.5 py-1 rounded-md text-xs transition-colors',
                          c === 'deny'
                            ? 'bg-destructive/10 text-destructive hover:bg-destructive/20'
                            : 'bg-accent text-accent-foreground hover:bg-accent/70',
                        )}
                        onClick={() => {
                          // 🔴 round-94：审批改走 `bot.rooms.approve`（对齐
                          // Hermes groups.approve）。此前走 approval.respond +
                          // resolve_all:true 有两个断点：
                          // ① 按 **session** 全量裁决——"Group:" 成员会话可经
                          //    bot.chats.list 在 UI 单独打开，用户侧可能另有
                          //    注册，一次点击连带 deny 掉他人待审批；
                          // ② 只认 session_id，没有 task/代次身份——上一轮遗留
                          //    的卡会被新一轮的点击误裁（放行的是别人那一次）。
                          // 房间域裁决带 task_id + execution_generation +
                          // request_id 三坐标，后端全等才受理。
                          // 清卡仍坚持 round-92 的"确认成功才清"（失败保留卡片
                          // 可重试，不让审批静默失败）。
                          void approveBotRoomTask({
                            roomId: p.roomId || room.room_id,
                            memberId: p.memberId,
                            taskId: p.taskId,
                            executionGeneration: p.executionGeneration,
                            requestId,
                            choice: c as 'once' | 'deny' | 'session' | 'always',
                          })
                            .then((resolved) => {
                              if (resolved > 0) {
                                settleInteraction(requestId);
                                return;
                              }
                              // 0 = 本次没有裁决任何待审批，不能伪装成成功清卡。
                              setError('审批已失效或已由其他入口处理，请刷新房间状态后重试');
                              void refresh();
                            })
                            .catch((e) => {
                              setError(`审批失败：${e instanceof Error ? e.message : String(e)}`);
                            });
                        }}
                      >
                        {bl}
                      </button>
                    ))}
                  </div>
                </>
            </div>
          );
        })}
        {roomBusy && (
          <div className="flex items-center gap-1.5 text-[11px] text-muted-foreground py-0.5">
            <Loader size={11} className="animate-spin opacity-60" />
            {/* 🔴 r119/r120：成员轮活动投影——覆盖式状态行（runtime-only，
                不落房间日志）。@成员 第 N 步 + 刚用过的工具；r120 起补
                delta 流式态（"正在说：尾句" / "正在思考"）——对应 Hermes
                KIND_BY_FRAME_TYPE 的 message.delta / reasoning.delta 投影
                （data 已在 WS，缺口只是房间坐标归属，见 turn.begun 锚帧）。 */}
            {Object.keys(memberActivity).length > 0 && (
              <span className="truncate">
                {Object.entries(memberActivity).map(([mid, a]) => {
                  const m = room.members.find(x => x.member_id === mid);
                  const who = m ? `@${m.handle}` : mid.slice(0, 8);
                  const step = a.iteration > 0 ? `第 ${a.iteration + 1} 步` : '刚开始';
                  const tools = a.tools.length ? ` · 用过 ${a.tools.join('、')}` : '';
                  const live = a.speaking
                    ? `正在说：${a.speaking}`
                    : a.thinking
                      ? '正在思考…'
                      : `${step}${tools}`;
                  return `${who} ${live}`;
                }).join('；')}
              </span>
            )}
            {pendingTask?.status === 'indeterminate' ? (
              <>
                {/* 🔴 round-79f 跨进程 driver：接管/恢复中 indeterminate 可观察 +
                    显式重试（恢复层 60s 冷却窗已随 round-81 退役） */}
                <span>轮结果确认中（跨进程接管）…</span>
                <button
                  className="underline hover:text-foreground"
                  onClick={() => void handleRetryTask()}
                >
                  手动重试
                </button>
              </>
            ) : (
              <span>
                {speakingHandles.length
                  ? `@${speakingHandles.join('、@')} 正在发言…`
                  : '成员讨论中…'}
              </span>
            )}
          </div>
        )}
        <div ref={bottomRef} />
      </div>

      {/* 输入区（@ 提及对齐 Hermes GroupMentionInput；附件对齐 group-attachments）。
          🔴 2026-09-05 round-59c：外围 1:1 对齐主输入区——删 border-t 分隔线
          （主区无），p-3 四周呼吸（对齐 InputArea 根 p-3，focus 光环有完整
          呼吸空间）；composer 本体的 mx/mb 缩进随之移除（容器已供） */}
      <div
        className="relative flex flex-col shrink-0 p-3"
        onDragOver={(e) => { e.preventDefault(); e.stopPropagation(); }}
        onDrop={(e) => { e.preventDefault(); e.stopPropagation(); void addFiles(e.dataTransfer?.files); }}
      >
        {error && (
          <div className="mt-2 mb-2 px-2.5 py-1.5 rounded-md bg-destructive/10 text-destructive text-xs">
            {error}
            <button className="ml-2 underline" onClick={() => setError(null)}>关闭</button>
          </div>
        )}
        {/* 🔴 round-50：附件预览条 */}
        {attachments.length > 0 && (
          <div className="flex flex-wrap gap-2 pt-2">
            {attachments.map((a, i) => (
              <div key={`${a.name}-${i}`} className="relative group">
                {a.thumb ? (
                  <img src={a.thumb} alt={a.name} className="h-14 w-14 object-cover rounded-md border border-[var(--ui-stroke-tertiary)]" />
                ) : (
                  <div className="h-14 px-2 flex items-center rounded-md border border-[var(--ui-stroke-tertiary)] bg-accent/40 text-[10px] text-muted-foreground max-w-32">
                    <span className="truncate">{a.name}</span>
                  </div>
                )}
                <button
                  className="absolute -top-1.5 -right-1.5 p-0.5 rounded-full bg-background border border-[var(--ui-stroke-tertiary)] text-muted-foreground"
                  onClick={() =>
                    setAttachments((cur) => {
                      const next = cur.filter((_, j) => j !== i);
                      patchBotRoomDraft(room.room_id, { attachments: next });
                      return next;
                    })
                  }
                  title="移除附件"
                >
                  <X size={10} />
                </button>
              </div>
            ))}
          </div>
        )}
        {/* 🔴 2026-09-05 round-59/59c：输入框 UI 1:1 对齐主消息区 InputArea——
            两行形态（输入在上/控制行在下）+ rounded-2xl border 容器 + composer
            高度/内边距/控制尺寸变量全套；外围 p-3 + 无 border-t = 主区同款 */}
        <div className="composer-surface relative rounded-2xl border">
          <div className="flex flex-col gap-(--composer-row-gap) px-(--composer-surface-pad-x) py-(--composer-surface-pad-y)">
            <MentionTextarea
              members={room.members}
              value={draft}
              onChange={(v) => {
                setDraft(v);
                patchBotRoomDraft(room.room_id, { main: v });
              }}
              onSubmit={send}
              onPaste={(e) => { const fs = e.clipboardData?.files; if (fs?.length) { e.preventDefault(); void addFiles(fs); } }}
              placeholder={`发消息到「${room.name}」… 输入 @ 唤起成员，可粘贴/拖入附件`}
            />
            {/* 控制行 — 1:1 对齐主输入区（gap = --composer-control-gap；附件按钮 =
                AttachMenu 同款 class；发送键 size = --composer-control-primary-size，
                外层 ml-auto + control-gap 包裹同款） */}
            <div className="flex items-center gap-(--composer-control-gap)">
              <input
                ref={fileInputRef}
                type="file"
                multiple
                className="hidden"
                onChange={(e) => { void addFiles(e.target.files); e.target.value = ''; }}
              />
              <button
                className="inline-flex size-(--composer-control-size) shrink-0 cursor-pointer items-center justify-center rounded-md text-muted-foreground outline-none transition-colors hover:bg-accent hover:text-foreground"
                onClick={() => fileInputRef.current?.click()}
                title="添加附件（≤15MB，最多 4 个）"
                disabled={sending}
              >
                <Paperclip size={16} />
              </button>
              {/* 🔴 2026-09-15（前端审查 F3）：发送键**恒为发送**——不再随忙态切成
                  停止键。对齐 Hermes：发送键只管发送（发送即：新消息开新锚 + 旧轮作废），
                  停止是**独立控件**（房间头 `Square`，忙态才可点；Hermes 同款放在活动条
                  `group-chat-view.tsx:747/774`）。此前"Doing 忙态 ⇒ 只能先停再发"
                  在两套 Hermes 引擎里都不存在（见 `send` 处注释的取证）。 */}
              <div className="ml-auto flex items-center gap-(--composer-control-gap)">
                <button
                  className={cn(
                    'inline-flex size-(--composer-control-primary-size) shrink-0 cursor-pointer items-center justify-center rounded-full p-0 outline-none transition-all duration-150',
                    'bg-foreground text-background hover:bg-foreground/90 active:scale-90',
                    'disabled:cursor-not-allowed disabled:bg-foreground/30 disabled:opacity-100 disabled:active:scale-100',
                  )}
                  disabled={(!draft.trim() && !attachments.length) || sending}
                  onClick={send}
                  title="发送"
                  aria-label="Send message"
                >
                  <Send size={16} />
                </button>
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

// ══════════════════════════════════════════════════════════════════
// @ 提及输入 — 对齐 Hermes GroupMentionInput（group-chat-parts.tsx:138-330）：
// 光标前 @token 解析 → 浮层（@all/@everyone + 成员前缀过滤）→ 键盘导航
// （↑↓/Enter/Tab/Esc）+ IME composition 守卫（中文输入法 Enter 不误插）→
// 插入 `@handle ` 恢复光标。
// ══════════════════════════════════════════════════════════════════

interface MentionOption {
  handle: string;
  meta: string;
}

interface MentionToken {
  query: string;
  start: number;
}

function mentionTokenAt(text: string, caret: number): MentionToken | null {
  const upto = String(text || '').slice(0, caret);
  // 🔴 round-78：token 含 CJK（与 lib/bot-mentions.ts 同一词汇表；后端
  // resolve_mentions 本就支持 display 名中文匹配）——此前 ASCII-only，
  // 群聊 @中文名 补全 query 恒空串（前缀过滤失效，全列表兜底）
  const match = /(^|\s)@([\w\u4e00-\u9fa5.-]*)$/i.exec(upto);
  if (!match) return null;
  return { query: match[2].toLowerCase(), start: caret - match[2].length - 1 };
}

function MentionTextarea({
  members,
  value,
  onChange,
  onSubmit,
  placeholder,
  onPaste,
}: {
  members: BotRoom['members'];
  value: string;
  onChange: (v: string) => void;
  onSubmit: () => void;
  placeholder?: string;
  /** 🔴 round-50：附件粘贴入口（clipboardData.files → 宿主附件管线） */
  onPaste?: (e: ReactClipboardEvent<HTMLTextAreaElement>) => void;
}) {
  const inputRef = useRef<HTMLTextAreaElement | null>(null);
  const [token, setToken] = useState<MentionToken | null>(null);
  const [selected, setSelected] = useState(0);

  // 🔴 2026-09-05 round-49：自动调高（对齐主输入区 InputArea syncHeight：
  // 随内容增长到上限，长文本不再固定单行滚动）。round-59：上限 150px 与
  // --composer-input-max-height（9.375rem）同值，textarea class 已用该变量
  // 硬限高，JS 上限与其保持一致。
  useEffect(() => {
    const el = inputRef.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, 150)}px`;
  }, [value]);

  const options: MentionOption[] = [];
  if (token) {
    // @all/@everyone 优先（全员响应语义，对齐 Hermes group.everyoneMeta）
    for (const pick of ['everyone', 'all']) {
      if (pick.startsWith(token.query)) {
        options.push({ handle: pick, meta: '全体成员' });
      }
    }
    for (const member of members) {
      const handle = String(member.handle || '').trim();
      const display = String(member.display_name || handle).trim();
      if (!handle) continue;
      // 🔴 2026-10-25：除 handle/display 外也匹配友好名的 slug/collapsed
      // （对齐 Hermes `botMentionTag`）——改名后用户按新名字也能搜到；
      // 选中仍插入 handle（后端 mention 解析只认 handle/display）。
      const tagForms = mentionTagForms(display);
      if (
        token.query &&
        !handle.toLowerCase().startsWith(token.query) &&
        !display.toLowerCase().startsWith(token.query) &&
        !tagForms.some((t) => t.startsWith(token.query))
      ) {
        continue;
      }
      options.push({ handle, meta: display });
    }
  }

  const open = Boolean(token) && options.length > 0;
  const active = open ? Math.min(selected, options.length - 1) : 0;

  const refreshToken = (el: HTMLTextAreaElement) => {
    setToken(mentionTokenAt(el.value, el.selectionStart ?? el.value.length));
    setSelected(0);
  };

  const insert = (handle: string) => {
    if (!token) return;
    const caret = inputRef.current?.selectionStart ?? value.length;
    const next = `${value.slice(0, token.start)}@${handle} ${value.slice(caret)}`;
    onChange(next);
    setToken(null);
    // 光标恢复到插入的 mention 之后（对齐 Hermes insert L231-256）
    const pos = token.start + handle.length + 2;
    requestAnimationFrame(() => {
      const el = inputRef.current;
      if (el) {
        el.focus();
        try { el.setSelectionRange(pos, pos); } catch { /* noop */ }
      }
    });
  };

  return (
    <div className="relative min-w-0">
      {open ? (
        /* 🔴 2026-09-05 round-59c：浮层盒子样式 1:1 对齐 SlashCommandPopup
           （mb-1.5/rounded-lg/p-1/max-h-60 + 项 px-3 py-1.5 text-sm rounded-md
           + 选中 bg-accent text-accent-foreground）；宽度 w-64/left-0 为 @补全
           的光标锚定语义（与主区 slash 全宽不同），保留 */
        <div className="absolute bottom-full left-0 z-50 mb-1.5 max-h-60 w-64 overflow-y-auto rounded-lg border border-[var(--ui-stroke-tertiary)] bg-popover text-popover-foreground p-1 shadow-lg">
          {options.map((option, index) => (
            <button
              key={option.handle}
              className={cn(
                'flex w-full items-center gap-2 px-3 py-1.5 text-left text-sm cursor-pointer rounded-md',
                index === active ? 'bg-accent text-accent-foreground' : 'hover:bg-accent/50',
              )}
              // preventDefault 保持输入框焦点（对齐 Hermes mousedown 语义）
              onMouseDown={(e) => { e.preventDefault(); insert(option.handle); }}
              onMouseEnter={() => setSelected(index)}
            >
              <span className="font-medium">@{option.handle}</span>
              <span className="truncate text-[0.65rem] opacity-60">{option.meta}</span>
            </button>
          ))}
        </div>
      ) : null}
      <textarea
        ref={inputRef}
        rows={1}
        value={value}
        placeholder={placeholder}
        className="max-h-(--composer-input-max-height) min-h-(--composer-input-min-height) w-full resize-none border-0 bg-transparent px-1 pb-0.5 pt-1 text-sm leading-normal outline-none placeholder:text-muted-foreground/60"
        onBlur={() => setToken(null)}
        onPaste={onPaste}
        onChange={(e) => { onChange(e.target.value); refreshToken(e.target); }}
        onClick={(e) => refreshToken(e.target as HTMLTextAreaElement)}
        onKeyDown={(e) => {
          // IME composition 守卫（对齐 Hermes：中文输入法 Enter 是确认拼音，
          // 不得插入 mention/提交；nativeEvent.isComposing 覆盖 Chromium，
          // keyCode 229 覆盖 macOS 中文 IME）
          if (e.nativeEvent.isComposing || e.keyCode === 229) return;
          if (open) {
            if (e.key === 'ArrowDown') { e.preventDefault(); setSelected((active + 1) % options.length); return; }
            if (e.key === 'ArrowUp') { e.preventDefault(); setSelected((active - 1 + options.length) % options.length); return; }
            if (e.key === 'Enter' || e.key === 'Tab') { e.preventDefault(); insert(options[active].handle); return; }
            if (e.key === 'Escape') { e.preventDefault(); setToken(null); return; }
          }
          if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); onSubmit(); }
        }}
      />
    </div>
  );
}

// ══════════════════════════════════════════════════════════════════
// 房间编辑弹层 — 重命名 + 成员增删（对齐 Hermes room.renamed/members_changed）
// ══════════════════════════════════════════════════════════════════

function RoomEditDialog({
  room, roster, editName, setEditName, editImage, setEditImage, error, onSave, onClose,
}: {
  room: BotRoom;
  roster: UnionRosterRow[];
  editName: string;
  setEditName: (v: string) => void;
  /** 🔴 round-97：房间图（随 Save 提交；null = 清除） */
  editImage: string | null;
  setEditImage: (v: string | null) => void;
  error: string | null;
  onSave: (addProfiles: string[], removeMemberIds: string[]) => void;
  onClose: () => void;
}) {
  const [pendingRemove, setPendingRemove] = useState<string[]>([]);
  const [pendingAdd, setPendingAdd] = useState<string[]>([]);
  // 🔴 2026-10-24（对齐 Hermes 房间设置）：
  // - hold 检测开关：立即写（不是 Save 的一部分——Hermes 的 toggle 也是即时生效）
  // - 成员历史压缩：一次一个（网关同一时刻只允许一个压缩流程持有锁）
  const [holdDetection, setHoldDetection] = useState(room.hold_detection !== false);
  const [compressing, setCompressing] = useState<string | null>(null);
  useEffect(() => {
    setHoldDetection(room.hold_detection !== false);
  }, [room.room_id, room.hold_detection]);

  const toggleHoldDetection = async () => {
    const next = !holdDetection;
    setHoldDetection(next); // 乐观；失败回滚
    try {
      await setBotRoomHoldDetection(room.room_id, next);
      await refreshRooms();
    } catch (e) {
      setHoldDetection(!next);
      notifyError(e, '保存停止指令检测开关失败');
    }
  };

  const compressMember = async (memberId: string, handle: string) => {
    if (compressing) return;
    setCompressing(memberId);
    try {
      const outcome = await compressBotRoomMember(room.room_id, memberId);
      if (outcome.status === 'compressed') {
        notifySuccess(
          `已压缩 @${outcome.handle || handle} 的成员历史${outcome.summary ? `：${outcome.summary}` : ''}`,
        );
      } else if (outcome.status === 'skipped') {
        notifyInfo(`@${outcome.handle || handle} 未压缩：${outcome.message ?? '没有可压缩的会话'}`);
      } else {
        notifyError(
          new Error(outcome.message ?? '压缩失败'),
          `压缩 @${outcome.handle || handle} 的历史失败`,
        );
      }
    } catch (e) {
      notifyError(e, `压缩 @${handle} 的历史失败`);
    } finally {
      setCompressing(null);
    }
  };

  const nextCount = room.members.length - pendingRemove.length + pendingAdd.length;
  // 🔴 2026-09-05 round-48：与创建场景统一为 2-6（后端 MIN/MAX_DISCUSSION_MEMBERS
  // 硬约束——此前编辑允许删到 1 人，存盘后房间无法驱动）
  // 🔴 2026-09-15（F4）：边界改走 lib/bot-members.ts 唯一常量（此前与创建弹层
  // 各自内联 2/6）
  const canSave = nextCount >= ROOM_MEMBER_MIN && nextCount <= ROOM_MEMBER_MAX;

  // 🔴 round-95：与创建弹层共用同一份派生（含远端 + 不可达禁用 + 跨连接消歧）
  const addable = pickableMembers(roster).filter(
    (r) => !room.members.some((m) => m.profile === r.profile) && !pendingAdd.includes(r.profile),
  );

  return (
    <div className="absolute inset-0 z-40 flex items-center justify-center bg-black/40 p-4" onClick={onClose}>
      <div
        className="w-full max-w-xs rounded-xl border border-[var(--ui-stroke-tertiary)] bg-[var(--ui-card-bg)] p-4 space-y-3 shadow-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between">
          <span className="text-sm font-medium text-foreground">群聊设置</span>
          <button className="p-1 rounded hover:bg-accent/50" onClick={onClose}>
            <X size={14} className="text-muted-foreground" />
          </button>
        </div>

        <input
          value={editName}
          onChange={(e) => setEditName(e.target.value)}
          placeholder="群聊名称"
          className="w-full px-2.5 py-1.5 rounded-md bg-accent/30 text-sm text-foreground outline-none focus:ring-1 focus:ring-ring"
        />

        {/* 🔴 round-97：房间图（对齐 Hermes group-chat-parts GroupImageControls）
            🔴 round-100：补"生成"（prompt 用编辑中的房间名 + 当前成员） */}
        <RoomImageControls
          image={editImage}
          onImage={setEditImage}
          name={editName}
          memberHandles={room.members.map((m) => m.handle)}
        />

        {/* 🔴 2026-10-24（对齐 Hermes `holdDetection`）：关闭后 @成员 stop/pause
            只是普通内容，不再暂停成员。即时生效（不属于 Save 批次）。 */}
        <label className="flex items-start gap-2 px-1 text-xs text-muted-foreground cursor-pointer select-none">
          <input
            type="checkbox"
            className="mt-0.5"
            checked={holdDetection}
            onChange={() => void toggleHoldDetection()}
          />
          <span>
            检测停止指令
            <span className="block text-[11px] text-muted-foreground/70">
              @成员 stop / pause 会暂停该成员；关闭后按普通内容处理
            </span>
          </span>
        </label>

        <div className="max-h-48 overflow-y-auto space-y-1">
          {/* 当前成员（标记移除） */}
          {room.members.map((m) => {
            const marked = pendingRemove.includes(m.member_id);
            return (
              <div key={m.member_id} className={cn('flex items-center justify-between px-2 py-1.5 rounded-md', marked ? 'opacity-40' : 'hover:bg-accent/30')}>
                <span className="text-sm text-foreground">@{m.handle} · {m.display_name}</span>
                <span className="flex items-center gap-0.5">
                  {/* 🔴 2026-10-24（Hermes group-compress #102291）：成员的
                      `Group:` 隐藏会话在别处不可达，由房间设置提供压缩入口。 */}
                  <button
                    className="p-1 rounded hover:bg-accent/50 disabled:opacity-40"
                    title={`压缩 @${m.handle} 的成员历史`}
                    aria-label={`压缩历史：${m.handle}`}
                    disabled={compressing !== null}
                    onClick={() => void compressMember(m.member_id, m.handle)}
                  >
                    {compressing === m.member_id
                      ? <Loader size={13} className="animate-spin text-muted-foreground" />
                      : <History size={13} className="text-muted-foreground" />}
                  </button>
                  <button
                    className="p-1 rounded hover:bg-destructive/20"
                    title={marked ? '撤销移除' : '移除成员'}
                    onClick={() => setPendingRemove((cur) =>
                      marked ? cur.filter((id) => id !== m.member_id) : [...cur, m.member_id])}
                  >
                    {marked ? <UserPlus size={13} className="text-foreground" /> : <UserMinus size={13} className="text-destructive" />}
                  </button>
                </span>
              </div>
            );
          })}
          {/* 可添加成员 */}
          {addable.map((row) => (
            <div
              key={row.key}
              className={cn(
                'flex items-center justify-between px-2 py-1.5 rounded-md hover:bg-accent/30',
                row.disabled && 'opacity-40',
              )}
              title={row.disabledReason || (row.isRemote ? `远端 · ${row.connectionLabel}` : undefined)}
            >
              <span className="text-sm text-muted-foreground truncate">
                {memberPickLabel(row)} · {row.displayName}
              </span>
              <button
                className="p-1 rounded hover:bg-accent/50 disabled:cursor-not-allowed"
                title={row.disabled ? row.disabledReason : '添加成员'}
                disabled={row.disabled}
                onClick={() => setPendingAdd((cur) => [...cur, row.profile])}
              >
                <UserPlus size={13} className="text-foreground" />
              </button>
            </div>
          ))}
        </div>

        {error && <div className="text-xs text-destructive">{error}</div>}

        <div className="flex items-center justify-between">
          <span className={cn('text-xs', canSave ? 'text-muted-foreground' : 'text-destructive')}>
            成员 {nextCount}/{ROOM_MEMBER_MIN}-{ROOM_MEMBER_MAX}
          </span>
          <button
            className="px-3 py-1.5 rounded-md bg-accent text-accent-foreground text-sm font-medium disabled:opacity-40"
            disabled={!canSave}
            onClick={() => onSave(pendingAdd, pendingRemove)}
          >
            保存
          </button>
        </div>
      </div>
    </div>
  );
}

// ═════════════════════════════════════════════════════════════════════
// 🔴 round-120：线程形状（对齐 Hermes `group-chat-view.tsx:1044-1100`）。
// Hermes 原文："The public room is one arrival-ordered conversation. Thread ids
// scope replies and prompts, **not visibility**" ⇒ 消息按**到达顺序**渲染，
// **不折叠、不重排**；每个线程只在它的**最后一个事件之后**插一个入口：
// 默认是一行"回复"链接，点击后变成该线程的回复框（全局同时只有一个）。
// 底部主输入框恒 = 开新线程。
//
// ⚠️ round-97 曾实现为"最近活跃的线程展开、更早的折叠成摘要行"并自称对齐
// Hermes，那是**误引**——该形状与 `ThreadSummaryRow` 已于 round-120 退役。
// ═════════════════════════════════════════════════════════════════════

/** 线程尾的"回复"链接——点击后该线程占用回复框（对齐 Hermes
 *  `group-chat-view.tsx:1092-1100` 的 `variant="link"` 按钮）。默认态**不是
 *  输入框**，这正是"消息区不该冒出输入框"的关键。 */
function ThreadReplyLink({ onClick }: { onClick: () => void }) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="w-fit px-2 py-1 text-left text-[11px] text-primary/90 hover:text-primary hover:underline"
      title="在该线程内回复"
    >
      回复此线程
    </button>
  );
}

/** 展开态线程的回复框——**继续该线程**（对齐 Hermes `submitReply(thread)`）。
 *  🔴 round-119：只在 `activeReplyThread === 本线程` 时才渲染（对齐 Hermes 的
 *  单值语义：全局同时最多一个回复框）。 */
function ThreadReplyBox({
  members,
  value,
  onChange,
  onSubmit,
  busy,
  attachments,
  onAddFiles,
  onRemoveAttachment,
}: {
  members: BotRoom['members'];
  value: string;
  onChange: (v: string) => void;
  onSubmit: () => void;
  busy: boolean;
  /** 🔴 2026-10-25：线程内附件（对齐 Hermes `group-chat-view.tsx:1394/1411/1452`
   *  ——线程回复同样可附图，drop/paste 目标按 `replyThread` 分桶）。 */
  attachments: RoomAttachmentDraft[];
  onAddFiles: (files: FileList | File[] | null) => void;
  onRemoveAttachment: (index: number) => void;
}) {
  const fileRef = useRef<HTMLInputElement | null>(null);
  return (
    <div className="composer-surface relative rounded-2xl border mt-1.5">
      {attachments.length > 0 && (
        <div className="flex flex-wrap gap-2 px-(--composer-surface-pad-x) pt-2">
          {attachments.map((a, i) => (
            <div key={`${a.name}-${i}`} className="relative group">
              {a.thumb ? (
                <img
                  src={a.thumb}
                  alt={a.name}
                  className="h-14 w-14 object-cover rounded-md border border-[var(--ui-stroke-tertiary)]"
                />
              ) : (
                <div className="h-14 px-2 flex items-center rounded-md border border-[var(--ui-stroke-tertiary)] bg-accent/40 text-[10px] text-muted-foreground max-w-32">
                  <span className="truncate">{a.name}</span>
                </div>
              )}
              <button
                className="absolute -top-1.5 -right-1.5 p-0.5 rounded-full bg-background border border-[var(--ui-stroke-tertiary)] text-muted-foreground"
                onClick={() => onRemoveAttachment(i)}
                title="移除附件"
                type="button"
              >
                <X size={10} />
              </button>
            </div>
          ))}
        </div>
      )}
      <div className="flex items-end gap-2 px-(--composer-surface-pad-x) py-(--composer-surface-pad-y)">
        <input
          ref={fileRef}
          type="file"
          multiple
          className="hidden"
          onChange={(e) => {
            onAddFiles(e.target.files);
            e.target.value = '';
          }}
        />
        <button
          type="button"
          className="inline-flex size-(--composer-control-size) shrink-0 cursor-pointer items-center justify-center rounded-md text-muted-foreground outline-none transition-colors hover:bg-accent hover:text-foreground"
          onClick={() => fileRef.current?.click()}
          title="添加附件"
          aria-label="Add attachment"
        >
          <Paperclip size={15} />
        </button>
        <div className="min-w-0 flex-1">
          <MentionTextarea
            members={members}
            value={value}
            onChange={onChange}
            onSubmit={onSubmit}
            onPaste={(e) => {
              const fs = e.clipboardData?.files;
              if (fs?.length) {
                e.preventDefault();
                onAddFiles(fs);
              }
            }}
            placeholder="回复此线程…（输入 @ 唤起成员，可粘贴附件）"
          />
        </div>
        <button
          className={cn(
            'inline-flex size-(--composer-control-primary-size) shrink-0 cursor-pointer items-center justify-center rounded-full p-0 outline-none transition-all duration-150',
            'bg-foreground text-background hover:bg-foreground/90 active:scale-90',
            'disabled:cursor-not-allowed disabled:bg-foreground/30 disabled:opacity-100 disabled:active:scale-100',
          )}
          disabled={busy || (!value.trim() && !attachments.length)}
          onClick={onSubmit}
          title={busy ? '发送中…' : '回复此线程'}
          aria-label="Reply in thread"
        >
          <Send size={15} />
        </button>
      </div>
    </div>
  );
}
