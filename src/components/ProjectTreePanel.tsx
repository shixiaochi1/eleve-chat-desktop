/**
 * ProjectTreePanel — Hermes 对齐两阶段项目树
 *
 * 阶段一·总览（projects.tree，hydrate=false）：项目行 + previewSessions（每项目 Top3 最近会话）。
 *   🔴 总览模式后端 lane.sessions 恒为空（hydrate=false → sessions.clear()），
 *   previewSessions 是唯一会话数据——对齐 Hermes sidebar 总览（PROJECT_PREVIEW_COUNT=3）。
 * 阶段二·钻取（projects.project_sessions，hydrate=true）：点击项目行 → 全量水合
 *   Repo → Lane → Session 树——对齐 Hermes drill-in。
 *
 * 交互：点击会话行切换会话；点击项目行钻取；chevron 展开/收起预览。
 * 管理：显式项目可新建/编辑（名称+主题色）/添加文件夹/归档——接线后端
 *   projects.create/update/add_folder/set_primary/archive CRUD（对齐 Hermes 桌面端项目管理）。
 */
import { useState, useEffect, useCallback, useMemo, useRef, useLayoutEffect } from 'react';
import { Plus, RefreshCw, FolderGit, ChevronRight } from 'lucide-react';
import { cn } from '@/lib/utils';
import { isTauri } from '@tauri-apps/api/core';
import { call, isDesktop } from '../utils/bridge';
import { openSessionWindow } from '../lib/session-window';
import { getWsClient } from '../services/ws-client';
import { getDismissedAutoProjectIds, dismissAutoProject } from '../lib/dismissed-projects';
import { mergeWorktreeLanes } from '../lib/worktree-lanes';
import { getDismissedWorktrees, dismissWorktree } from '../lib/dismissed-worktrees';
import { getProjectOrderIds, setProjectOrderIds, orderProjectsByIds } from '../lib/project-order';
import { useSortableList } from '../hooks/useSortableList';
import { toggleArchiveSession } from '../lib/session-actions';
import { undoSessionTurn, compressSession, branchSession, getSessionUsage, deleteProject, newBotChatTopic } from '../utils/api';
import { gitWorktreeList, gitWorktreeRemove, type HermesGitWorktree } from '../lib/git';
import { WorktreeDialog } from './worktree/WorktreeDialog';
import { pickDirectory } from '../utils/directory-picker';
import { notifySuccess, notifyError, notifyInfo } from '../utils/notifications';
import { openLocalBotChat } from '../lib/bot-open';
import { markBotRead } from '../hooks/useBotUnread';
import { getUnionRoster } from '../plugins/bots/state';
import { LOCAL_CONNECTION_ID } from '../services/bot-relay';
import {
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from './ui/dialog';
import {
  loadPinnedIds,
  savePinnedIds,
  RepoNodeItem,
  ProjectItem,
  isBotChatPreview,
  shouldMarkCanonicalBotChatRead,
  type SessionPreview,
  type LaneGroup,
  type ProjectNode,
  type TreeResult,
  type SessionRowActions,
  type ProjectTreePanelProps,
} from './ProjectTreeItems';
import { ProjectDialog, SessionRenameDialog } from './ProjectDialogs';

export default function ProjectTreePanel({ sessionId, sessionListVersion, onSwitchSession, onOpenBotChat, currentProfile, onNewSessionInProject, onEnterProject, onProjectScopeChange, onProjectScopeRestored, onDeleteSession }: ProjectTreePanelProps) {
  const [tree, setTree] = useState<TreeResult | null>(null);
  // 🔴 2026-08-12 点选状态修复 v2（老大指正：点击后全部未激活）：
  //   本地 selectedId = 用户显式点选（纯前端权威），null = 未点选 → 渲染跟随后端 active_id。
  //   ❌ v1 缺陷：fetchTree 成功后 setSelectedId(result.active_id) 回填——点击项目后
  //   set_active → fetchTree → 后端未持久化成功（自动项目/Home 无 set_active、
  //   或后端 active_id 为空）就把本地高亮冲成 null → 点谁都不亮。
  //   ✅ v2：fetchTree 永不写 selectedId（只更新树数据）；仅切 Agent 时重置为 null
  //   （让新 Agent 的 active_id 生效）。点选即持久高亮，不再被任何刷新回跳。
  const [selectedId, setSelectedId] = useState<string | null>(null);
  // 🔴 2026-08-13 并发修复：切 Agent 后的首次树加载等待 active_id 恢复
  // （用户手动点选 → 清标记 → 不再自动恢复，防覆盖用户意图）
  const profileSwitchPendingRef = useRef(false);
  // 🔴 2026-08-13 并发修复：fetchTree 过期响应守卫（快速切 Agent 时旧 profile 的
  // 响应可能后到——若只靠闭包捕获的 currentProfile，旧响应会把树/scope 写成旧 Agent）
  const currentProfileRef = useRef(currentProfile);
  currentProfileRef.current = currentProfile;
  // 🔴 2026-08-16 审计 P2：当前树数据归属的 profile（fetchTree 成功时写入）。
  // 切 Agent 的 silent 刷新窗口内旧树仍可点击——点击守卫拒绝旧 Agent 项目
  // 以新 profile 执行 set_active / scope 污染（详见 persistActiveProject）。
  const treeProfileRef = useRef<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  // 阶段二·钻取状态（projects.project_sessions，hydrate=true 全量水合）
  const [drill, setDrill] = useState<ProjectNode | null>(null);
  const [drillProject, setDrillProject] = useState<ProjectNode | null>(null);
  const [drillLoading, setDrillLoading] = useState(false);
  const [drillError, setDrillError] = useState<string | null>(null);
  // 项目管理（显式项目新建/编辑/加文件夹/归档/删除）
  const [dialogOpen, setDialogOpen] = useState(false);
  const [editing, setEditing] = useState<ProjectNode | null>(null);
  const [deleting, setDeleting] = useState<ProjectNode | null>(null);
  const [deleteBusy, setDeleteBusy] = useState(false);
  // 拖拽排序（2026-08-20：HTML5 DnD → useSortableList 指针拖拽 + 让位动画，
  // 对齐 Hermes $sidebarProjectOrderIds + orderProjectsByIds 持久化语义）
  const [projectOrder, setProjectOrder] = useState<string[]>(() => getProjectOrderIds());
  // 会话行操作（对齐 Hermes session-actions-menu）
  const [pinnedIds, setPinnedIds] = useState<Set<string>>(() => loadPinnedIds());
  const [renameTarget, setRenameTarget] = useState<SessionPreview | null>(null);
  const desktop = isTauri();

  // 渲染列表：手排 order 覆盖在确定性排序之上（对齐 Hermes orderProjectsByIds）
  // 🔴 2026-08-14 老大：项目顺序完全手动——不传 active_id（激活不再置顶/重排）
  const orderedProjects = useMemo(
    () => (tree ? orderProjectsByIds(tree.projects, projectOrder) : []),
    [tree, projectOrder],
  );

  // 🔴 2026-08-14 老大：首次加载自动固化手排 order（当前确定性顺序快照）——
  // 此后纯手排（拖动更新），点击激活/活跃状态永不重排；新项目追加底部
  useEffect(() => {
    if (!tree || projectOrder.length) return;
    const ids = orderProjectsByIds(tree.projects, []).map(p => p.id);
    if (ids.length) {
      setProjectOrder(ids);
      setProjectOrderIds(ids);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tree]);

  // ── 拖拽排序 handlers（useSortableList 指针拖拽：松手提交手排 order 持久化）──
  // 🔴 2026-08-14 老大：项目顺序完全手动——不传 active_id（激活不再置顶/重排）
  // 🔴 2026-09-05 展开/收起对齐修复：卡片实测高度缓存是 hook 内部 ref（React
  //   不可见），预览展开/收起后槽位由 hook 内部重结算，但容器占位高 contentHeight()
  //   是渲染期读取——heightsVersion 是高度缓存的失效信号（值本身无语义，仅触发
  //   重渲染让占位高随新高度重算）
  const [heightsVersion, bumpHeightsVersion] = useState(0);
  const sortable = useSortableList({
    ids: orderedProjects.map((p) => p.id),
    onReorder: (ids) => { setProjectOrder(ids); setProjectOrderIds(ids); },
    gap: 6,
    padTop: 6,
    onHeightsChange: () => bumpHeightsVersion(v => v + 1),
    onDragStateChange: ({ activeId, overId }) => {
      setDraggingId(activeId);
      setDragOverId(overId);
    },
  });
  const [draggingId, setDraggingId] = useState<string | null>(null);
  const [dragOverId, setDragOverId] = useState<string | null>(null);

  // 🔴 2026-08-20 拖拽排序修复：absolute 项目行靠 transform 槽位定位，
  // 必须经 settleAll 归位（初始渲染 + 项目列表/行高变化时）——否则所有行
  // transform 为空叠在 top-0（与 ProfilePanel 同根因）。
  // 无动画模式：初始定位无闪烁；拖拽让位/归位动画由 hook 内部负责。
  // 🔴 2026-08-20 叠加修复：依赖加 orderedProjects（顺序引用）——拖拽提交
  // 后长度不变但顺序变了，只依赖 length 不会重跑 → 被拖行残留脏 transform。
  const { settleAll: settleAllProjects, contentHeight: projectsContentHeight } = sortable;
  useLayoutEffect(() => {
    settleAllProjects(undefined, false);
  }, [settleAllProjects, orderedProjects]);

  // 🔴 2026-09-05 展开/收起对齐修复：占位高随高度缓存失效信号重算
  // （projectsContentHeight 引用稳定，heightsVersion 是唯一变化源）
  const projectsSpacerHeight = useMemo(
    () => projectsContentHeight() + 14,
    [projectsContentHeight, heightsVersion],
  );

  const fetchTree = useCallback(async (silent = false) => {
    try {
      if (!silent) setLoading(true);
      setError(null);
      // 🔴 显式 profile：per-profile projects.db 路由，切 Agent 自动重拉（依赖 currentProfile）
      const reqProfile = currentProfile;
      const result = await call('projects_tree', { preview_limit: 3, include_discovered: true, profile: reqProfile });
      // 🔴 2026-08-13 并发修复：过期响应守卫——快速切 Agent 时旧请求返回后直接丢弃
      // （不写树、不触发 scope 恢复；loading 归位由 finally 兜底）
      if (currentProfileRef.current !== reqProfile) return;
      // 🔴 自动项目 dismiss 过滤（对齐 Hermes filterVisibleProjects：本地隐藏，不删后端）
      const dismissed = getDismissedAutoProjectIds();
      if (dismissed.size > 0 && result?.projects) {
        result.projects = result.projects.filter((p: ProjectNode) => !p.isAuto || !dismissed.has(p.id));
      }
      setTree(result);
      // 🔴 2026-08-16 审计 P2 修复：树归属 profile 标记（点击守卫用）——
      // 切 Agent 时树刷新是 silent（旧树保留到新数据到达），窗口内旧树可点击；
      // persistActiveProject/handleActivate 据此拒绝旧 Agent 项目以新 profile
      // 执行 set_active + scope 污染。
      treeProfileRef.current = reqProfile ?? null;
      // 🔴 2026-08-13 切 Agent 恢复激活项目（老大反馈：项目选中但文件面板“未打开项目”）：
      // 仅切 Agent 后的首次加载（profileSwitchPendingRef）——有 active 项目 → 恢复
      // scope + 文件面板到激活项目根；无 active（或 active 无 path）→ 清面板（最终态
      // 占位，2026-08-14 补：避免旧面板残留）。不动消息区（会话指针恢复由 handleProfileChange 管）。
      // 🔴 2026-08-17 选中态闭合（老大模型）：后端保证 active_id 恒非空——缺失或
      // 指向已删除/归档项目 → 归一化为 HOME（__no_project__）。HOME path = 该 Agent
      // workspace（inject_home_workspace）→ scope/面板切 workspace（HOME = 默认项目
      // = Agent workspace 入口）；点选过项目 → 恢复该项目。
      if (profileSwitchPendingRef.current) {
        profileSwitchPendingRef.current = false;
        const activeId = result?.active_id || '__no_project__';
        const active = result.projects?.find((p: ProjectNode) => p.id === activeId);
        onProjectScopeRestored?.(active?.path || null);
      }
      // 🔴 v2：fetchTree 不写 selectedId（见 state 注释）——任何刷新不得覆盖用户点选
    } catch (e: any) {
      setError(e?.message || '加载失败');
    } finally {
      setLoading(false);
    }
  }, [currentProfile, onProjectScopeRestored]);

  // 🔴 2026-08-12 断线修复：切 Agent 项目树必须跟随切换（对齐 Hermes
  // "Projects are per-profile, so they intentionally follow [profile switch]"）。
  // 原实现 fetchTree 依赖 [currentProfile] 但无任何 effect 触发它——currentProfile
  // 变化只重渲染组件，树保持旧 Agent 数据。补：profile 变化 → 清钻取残留 + 重拉。
  useEffect(() => {
    if (!currentProfile) return;
    // 清钻取视图（旧 Agent 的项目详情不残留）
    setDrill(null);
    setDrillProject(null);
    setDrillError(null);
    setDrillLoading(false);
    setWorktreesMap({});
    // 🔴 v2：切 Agent 重置本地点选 → 跟随新 Agent 后端 active_id（不串台）
    setSelectedId(null);
    // 🔴 2026-08-13：切 Agent 后的首次树加载等待 active_id 恢复 scope+文件面板
    profileSwitchPendingRef.current = true;
    // 🔴 2026-08-13 抖动修复：切 Agent 刷新改 silent——非 silent 会 setLoading(true)
    // → 树区域整体替换成“加载中...”（区块头+项目卡片全消失 → 高度塌缩）→ 数据
    // 回来再恢复 = 两次突变 = 项目卡片上下抖动。silent 保留旧树直到新数据到达，
    // 一次替换（正常数据刷新，无 loading 闪变）
    //
    // 🔴 2026-10-22：私聊唯一入口 = HOME 下那条 canonical 会话（独立分组已删）。
    // ⚠️ 这里**不能**自动 ensureBotChat：`bot.chat.ensure` 是 intro kick 触发点
    // （用户显式打开才让 bot 说第一句）。未开过私聊时由 ProjectItems 渲染占位行，
    // 点击时才 ensure——保持"首行由用户打开触发"的既有语义。
    void fetchTree(true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [currentProfile]);

  // ── 会话行操作 handlers（对齐 Hermes session-actions-menu）──
  const togglePin = useCallback((s: SessionPreview) => {
    setPinnedIds(prev => {
      const next = new Set(prev);
      if (next.has(s.id)) next.delete(s.id); else next.add(s.id);
      savePinnedIds(next);
      return next;
    });
  }, []);

  // 🔴 2026-08-12 对齐 SessionsPanel：归档/取消归档切换（toggleArchiveSession 返回 next 状态，
  //   本地 archivedIds 仅会话内存（SessionsPanel 同款不持久化））
  const [archivedIds, setArchivedIds] = useState<Set<string>>(() => new Set());
  const toggleArchive = useCallback(async (s: SessionPreview) => {
    const isArchived = archivedIds.has(s.id);
    const next = await toggleArchiveSession(s.id, isArchived);
    if (next !== isArchived) {
      setArchivedIds((prev) => {
        const n = new Set(prev);
        if (n.has(s.id)) n.delete(s.id); else n.add(s.id);
        return n;
      });
      void fetchTree(true); // 刷新树（归档后会话移出/入项目桶）
    }
  }, [archivedIds, fetchTree]);

  const handleDeleteSession = useCallback((s: SessionPreview) => {
    // 🔴 2026-09-06 round-68c：统一走 App 权威删除链（清 profile_session_map
    // 僵尸指针 + WS 订阅注册表 + 删当前会话的全局状态收口）——此前只删后端+
    // 刷树，指针残留使 AGENT 按钮"恢复最近会话"落到已删会话（空白消息区）。
    // App.handleDeleteSession 内部 bump sessionListVersion → 树经既有信号自动刷新。
    onDeleteSession?.(s.id);
  }, [onDeleteSession]);

  // 重命名成功：总览刷新 + 钻取数据同步（title 即时生效）
  const handleRenamed = useCallback((id: string, title: string) => {
    void fetchTree(true);
    setDrillProject(prev => {
      if (!prev) return prev;
      const updateSessions = (sessions: SessionPreview[]): SessionPreview[] =>
        sessions.map(s => (s.id === id ? { ...s, title } : s));
      return {
        ...prev,
        repos: prev.repos.map(r => ({ ...r, groups: r.groups.map(g => ({ ...g, sessions: updateSessions(g.sessions) })) })),
      };
    });
  }, [fetchTree]);

  // 行菜单共享规格（对齐 Hermes useProjectActions：kebab 与右键同一套）
  // 🔴 2026-08-12 对齐 SessionsPanel 右键菜单全功能：undo/compress/branch/usage
  const sessionActions = useMemo<SessionRowActions>(() => ({
    profile: currentProfile,
    // 🔴 会话独立窗口（对齐 Hermes session-actions 的 newWindow 项）：
    // 能力门控在 Panel 层判定一次，ProjectTreeItems 保持纯 props 驱动。
    canOpenInWindow: isDesktop(),
    onOpenInWindow: (s) => { void openSessionWindow(s.id, currentProfile); },
    onRenameRequest: setRenameTarget,
    onDeleted: handleDeleteSession,
    isPinned: (s) => pinnedIds.has(s.id),
    onTogglePin: togglePin,
    isArchived: (s) => archivedIds.has(s.id),
    onToggleArchive: toggleArchive,
    // ── F1 会话操作（对齐 SessionsPanel handleUndo/handleCompress/handleBranch/handleUsage）──
    onUndo: async (id) => {
      try {
        const res = await undoSessionTurn(id);
        if (res.undone) notifySuccess('已撤销最后一轮');
        else notifyInfo(res.reason || '没有可撤销的内容');
      } catch (e: any) { notifyError(e, '撤销失败'); }
    },
    onCompress: async (id) => {
      try {
        const res = await compressSession(id);
        notifySuccess(res.summary || '上下文已压缩');
      } catch (e: any) { notifyError(e, '压缩失败'); }
    },
    onBranch: async (id) => {
      try {
        const res = await branchSession(id);
        notifySuccess(`已创建分支: ${res.branch_id?.slice(0, 8) || ''}`);
      } catch (e: any) { notifyError(e, '分支失败'); }
    },
    onUsage: async (id) => {
      try {
        const res = await getSessionUsage(id);
        notifyInfo(`Tokens: ${res.input_tokens?.toLocaleString()} in / ${res.output_tokens?.toLocaleString()} out / ${res.total_tokens?.toLocaleString()} total`);
      } catch (e: any) { notifyError(e, '获取用量失败'); }
    },
  }), [currentProfile, handleDeleteSession, pinnedIds, togglePin, archivedIds, toggleArchive]);

  // 🔴 2026-08-13 问题2修复：项目域激活公共逻辑（高亮 + 显式项目 set_active 持久化）。
  // handleActivate（项目行单击）与会话行点击共用；会话行点击不触发 onEnterProject——
  // 其消息区联动会把刚点的会话切回项目最新会话（2026-08-12 stopPropagation 同款教训）。
  const persistActiveProject = useCallback((project: ProjectNode) => {
    // 🔴 2026-08-16 审计 P2：树归属守卫——切 Agent 的 silent 刷新窗口内旧树
    // 仍可点击；旧 Agent 的项目 id 以新 profile 执行 set_active + scope 会污染
    // 新 Agent（点击期间树数据已属新 Agent 则放行）。守卫只拦"树数据≠当前
    // profile"的陈旧点击（fetchTree 过期响应守卫同族，防的不是响应而是点击）。
    if (treeProfileRef.current !== currentProfile) {
      // 树仍显示旧 Agent 数据：忽略点击（新树到达后用户重新点选）
      return;
    }
    // 🔴 2026-08-13：用户点选 = 意图明确，取消切 Agent 自动恢复（防覆盖用户刚点的选择）
    profileSwitchPendingRef.current = false;
    setSelectedId(project.id);
    // 🔴 2026-08-17 选中态闭合（老大模型）：HOME（__no_project__）也是可持久化
    // 的选中态（后端 projects.set_active 特判放行）——"上次选中 HOME"跨切
    // AGENT 恢复；auto 项目无 db 记录仍跳过（set_active 会 5062）。
    if (!project.isAuto && project.id) {
      void call('projects_set_active', { id: project.id, profile: currentProfile })
        .then(() => void fetchTree(true))
        .catch(() => {});
    }
  }, [currentProfile, fetchTree]);

  // 🔴 2026-08-13 问题2修复：会话行点击 → 项目域同步激活（高亮 + set_active + scope）。
  // 不触发 onEnterProject（防把刚点的会话切回项目最新会话）；文件面板不强制切项目根
  // （跟随该会话 session.info 的 bound_cwd，符合"文件树=会话 cwd"）。
  const handleSessionRowActivate = useCallback((project: ProjectNode) => {
    // 🔴 2026-10-22 自审：切 Agent 的 silent 窗口内旧树仍可点——persistActiveProject
    // 只是忽略 set_active，scope/面板是这里直接写的，必须在入口拦（否则旧 Agent 的
    // 项目 path 会写进新 Agent 的 scope）。
    if (treeProfileRef.current !== currentProfile) return;
    persistActiveProject(project);
    onProjectScopeChange?.(project.path ?? null);
  }, [persistActiveProject, onProjectScopeChange, currentProfile]);

  // 🔴 2026-10-22 任务 A：HOME 里 canonical Bot Chat 行点击 → 走 bot 登记链。
  // 必须经 openLocalBotChat（ensure canonical → 清未读 → App.handleOpenBotChat）：
  // 直接 onSwitchSession 会绕过 registerBotChatSession + setWorkspaceOwner，
  // 右栏域/主区归属与 Agent 面板的私聊入口分叉（交接文档 §4-A）。
  const handleOpenBotChatRow = useCallback((sid: string, title?: string) => {
    if (!onOpenBotChat) {
      onSwitchSession?.(sid); // 未注入时退化为普通切换（不产生平行实现）
      return;
    }
    // 🔴 2026-10-23：已有 sid（当前 canonical / 压缩后的 #N）→ 直接打开，不再 ensure。
    // ensure 会解析到**当前** canonical——点旧行会错误跳到新会话（"新话题"轮转后尤其明显）。
    if (sid) {
      // 已读归属必须看 roster 的 canonical_session_id，而不是标题：
      // 压缩后的 `Bot Chat #N` 仍是当前 canonical；「新话题」退役行则不能
      // 清掉新 canonical 的未读。roster 未到时 helper 只保守接受精确标题。
      const canonicalSessionId = currentProfile
        ? getUnionRoster().find(
            (r) => r.connectionId === LOCAL_CONNECTION_ID && r.entry.profile === currentProfile,
          )?.entry.canonical_session_id
        : null;
      if (currentProfile && shouldMarkCanonicalBotChatRead({
        sessionId: sid,
        title,
        canonicalSessionId,
      })) {
        markBotRead(currentProfile, sid); // 本地乐观 + 后端水位线
      }
      onOpenBotChat(sid);
      return;
    }
    // 占位行（该 Agent 还没开过私聊）：ensure 铸造后再打开
    if (!currentProfile) return;
    void openLocalBotChat(currentProfile, {
      onOpenBotChat: (id) => onOpenBotChat(id),
      onError: (message) => notifyError(message, '打开私聊失败'),
      // 压缩暂停时给可见提示（此前只有后端日志）
      onWarning: (message) => notifyError(message, '私聊'),
    });
  }, [onOpenBotChat, onSwitchSession, currentProfile]);

  // 🔴 2026-10-23（用户反馈：私聊上下文涨得快、N 件事挤一个上下文）：
  // 「新话题」= 后端把当前 canonical 轮转为 `Bot Chat 话题 #N`（保留可回看），新建空
  // canonical；压缩产生的 `Bot Chat #N` 则仍是当前 canonical。创建后走
  // `onOpenBotChat` 登记 bot 域并切换（不能直接 switchSession，
  // 否则绕过 bot 域归属）。旧会话不再接收 DM，新消息全部落到新会话。
  const handleNewBotChatTopic = useCallback(() => {
    if (!currentProfile || !onOpenBotChat) return;
    void (async () => {
      try {
        const sid = await newBotChatTopic(currentProfile);
        if (!sid) {
          notifyError('新话题创建失败：未返回会话 ID', '私聊');
          return;
        }
        onOpenBotChat(sid);
        void fetchTree(true);
      } catch (e) {
        notifyError(`新话题创建失败：${(e as Error).message}`, '私聊');
      }
    })();
  }, [currentProfile, onOpenBotChat, fetchTree]);

  // 钻取视图里 HOME 的 canonical 私聊 id 集合（点击分流用；非 HOME 恒空）
  const drillBotChatIds = useMemo(() => {
    const ids = new Set<string>();
    if (!drillProject?.isNoProject) return ids;
    for (const repo of drillProject.repos) {
      for (const group of repo.groups) {
        for (const s of group.sessions) {
          if (isBotChatPreview(s)) ids.add(s.id);
        }
      }
    }
    return ids;
  }, [drillProject]);

  // 🔴 2026-08-12 单击激活（老大指示：单击激活与 Agent 联动，双击才进入项目）：
  //   只做联动：① onEnterProject（文件面板切项目根/workspace + scope + 消息区选最新会话）
  //   ② 显式项目自动设为激活。不进入钻取视图（双击 handleDrill 才钻取）。
  const handleActivate = useCallback((project: ProjectNode) => {
    // 🔴 2026-10-22 自审：陈旧树点击直接拒绝——persistActiveProject 的守卫只挡
    // set_active，本函数随后的 onEnterProject 会切会话 + 写 scope/面板根（跨 Agent 污染）。
    if (treeProfileRef.current !== currentProfile) return;
    // 🔴 2026-08-12 点选状态 v2：点击立即置本地高亮（含自动/Home），持久不被刷新回跳
    persistActiveProject(project);
    // 🔴 2026-10-22 用户反馈（主区/右栏不联动）：点项目 = 进入项目工作现场 →
    // 主区切该项目的最近会话，右栏域（由会话决定）随之回到项目根。
    // HOME 的 preview 首条是私聊（恒置顶）——点 HOME 不该被动进 bot 域，
    // 所以取最近的非私聊会话作为落点（没有其它会话则不切，保持当前视图）。
    const previews = project.previewSessions ?? [];
    const enterSessionId = project.isNoProject
      ? previews.find(s => !isBotChatPreview(s))?.id ?? null
      : previews[0]?.id ?? null;
    onEnterProject?.(project.path ?? '', enterSessionId);
  }, [persistActiveProject, onEnterProject]);

  // 钻取：双击项目行 → 全量水合的 Repo/Lane/Session 树
  // （双击时浏览器会先触发两次单击（handleActivate，幂等无害），再触发本钻取）
  const handleDrill = useCallback(async (project: ProjectNode) => {
    // 🔴 2026-08-16 审计 P2：树归属守卫（同 persistActiveProject）——
    // 切 Agent 窗口内旧树双击钻取会用旧项目 id 打新 profile 的库。
    if (treeProfileRef.current !== currentProfile) return;
    // 双击也先激活（联动语义一致）
    handleActivate(project);
    setDrill(project);
    setDrillProject(null);
    setDrillError(null);
    setDrillLoading(true);
    try {
      const res: any = await call('projects_project_sessions', { project_id: project.id, profile: currentProfile });
      if (!res?.project) {
        setDrillError('项目不存在或无会话');
      } else {
        setDrillProject(res.project);
      }
    } catch (e: any) {
      setDrillError(e?.message || '加载项目会话失败');
    } finally {
      setDrillLoading(false);
    }
  }, [handleActivate, currentProfile]);

  const handleBack = useCallback(() => {
    setDrill(null);
    setDrillProject(null);
    setDrillError(null);
    // 🔴 2026-08-12 选中语义修正（老大：新会话自动绑定选中的 Agent+项目）：
    //   钻取返回只退出视图，**不清 scope**——选中（active_id 高亮）是持久的，
    //   scope 必须与选中一致（否则项目高亮选中但新会话落 workspace，链路断点）。
    //   scope 生命周期 = 选中状态：切 Agent / 单击其它项目 时更新。
    void fetchTree(true); // 静默刷新总览（钻取期间会话数据可能已变化）
  }, [fetchTree]);

  const handleCreate = useCallback(() => { setEditing(null); setDialogOpen(true); }, []);
  const handleEdit = useCallback((p: ProjectNode) => { setEditing(p); setDialogOpen(true); }, []);
  const handleAddFolder = useCallback(async (project: ProjectNode) => {
    if (!desktop) return;
    const path = await pickDirectory(`为「${project.label}」添加文件夹`, project.path || undefined);
    if (!path) return;
    try {
      // 无主文件夹的项目：首个添加的文件夹自动设为主文件夹
      await call('projects_add_folder', { id: project.id, path, is_primary: !project.path, profile: currentProfile });
      notifySuccess('文件夹已添加');
      void fetchTree(true);
    } catch (e) {
      notifyError(e, '添加文件夹失败');
    }
  }, [desktop, fetchTree, currentProfile]);

  // 设为激活项目（对齐 Hermes setActiveProject → projects.set_active，per-profile 路由）
  const handleSetActive = useCallback(async (project: ProjectNode) => {
    // 🔴 2026-08-16 审计 P2：树归属守卫（同 persistActiveProject）——
    // 切 Agent 窗口内旧树菜单操作拒绝（防旧项目 id 以新 profile 执行）。
    if (treeProfileRef.current !== currentProfile) return;
    try {
      await call('projects_set_active', { id: project.id, profile: currentProfile });
      // 🔴 2026-08-13：菜单设激活 = 用户意图，取消切 Agent 自动恢复
      profileSwitchPendingRef.current = false;
      // 🔴 2026-08-12 点选状态修复：菜单设激活同样即时置高亮（与单击路径一致）
      setSelectedId(project.id);
      // 🔴 2026-08-13 边界修复：菜单设激活与单击路径同权——同步项目域 scope
      // （否则高亮切了但 scope 还是旧项目 → 新建会话落错项目，与问题2同类断线）
      onProjectScopeChange?.(project.path ?? null);
      notifySuccess(`已将「${project.label}」设为激活项目`);
      void fetchTree(true);
    } catch (e) {
      notifyError(e, '激活项目失败');
    }
  }, [currentProfile, fetchTree, onProjectScopeChange]);

  // 在文件管理器中显示（对齐 Hermes revealPath；tauri-opener 与文件面板同款）
  const handleReveal = useCallback(async (path: string) => {
    try {
      const { revealItemInDir } = await import('@tauri-apps/plugin-opener');
      await revealItemInDir(path);
    } catch (err) {
      notifyError(err, '无法在文件管理器中显示');
    }
  }, []);

  // 复制路径（对齐 Hermes copyPath）
  const handleCopyPath = useCallback(async (path: string) => {
    try {
      await navigator.clipboard.writeText(path);
      notifySuccess('路径已复制');
    } catch (err) {
      notifyError(err, '复制失败');
    }
  }, []);

  // 显式项目删除（对齐 Hermes deleteProject：删 projects.db 记录，不删文件；
  // 与归档（archive）并存——归档保留记录，删除移除记录）
  const handleDeleteConfirm = useCallback(async () => {
    if (!deleting || deleteBusy) return;
    setDeleteBusy(true);
    try {
      await deleteProject(deleting.id, currentProfile);
      notifySuccess(`已删除「${deleting.label}」`);
      // 🔴 2026-09-04 对齐 Hermes deleteProject（projects.ts L1058-1061）：删掉的
      // 是激活项目时清掉本地激活态——否则 selectedId 悬空指向已删 id，高亮一个
      // 树里不存在的节点（后端 normalize_active_id 会兜底归一到 Home，本地不冲突）。
      if (selectedId === deleting.id) setSelectedId(null);
      setDeleting(null);
      void fetchTree(true);
    } catch (e) {
      notifyError(e, '删除失败');
    } finally {
      setDeleteBusy(false);
    }
  }, [deleting, deleteBusy, currentProfile, fetchTree, selectedId]);

  // 自动项目「从侧边栏移除」（对齐 Hermes dismissAutoProject：本地隐藏，可刷新恢复）
  const handleDismiss = useCallback((project: ProjectNode) => {
    dismissAutoProject(project.id);
    notifySuccess(`已从侧边栏移除「${project.label}」`);
    void fetchTree(true);
  }, [fetchTree]);

  // ═══════════════ git worktree（对齐 Hermes useRepoWorktreeMap / workspace-header）═══════════
  const [wtDialogRepo, setWtDialogRepo] = useState<string | null>(null);
  const [worktreesMap, setWorktreesMap] = useState<Record<string, HermesGitWorktree[]>>({});
  const [wtRefresh, setWtRefresh] = useState(0);
  const [removeTarget, setRemoveTarget] = useState<{ repoPath: string; lane: LaneGroup } | null>(null);
  const [forceTarget, setForceTarget] = useState<{ repoPath: string; lane: LaneGroup } | null>(null);
  const [removeBusy, setRemoveBusy] = useState(false);

  // 钻取视图：探测各 repo 的 git worktree（对齐 Hermes useRepoWorktreeMap：
  // 从 git worktree list 注入空视觉 lane；wtRefresh 在 add/remove/dismiss 后重探测）
  useEffect(() => {
    if (!drillProject) return;
    let cancelled = false;
    const paths = drillProject.repos.map(r => r.path).filter(Boolean);
    if (!paths.length) return;
    void Promise.all(paths.map(async p => [p, await gitWorktreeList(p).catch(() => [])] as const)).then(entries => {
      if (!cancelled) setWorktreesMap(Object.fromEntries(entries));
    });
    return () => { cancelled = true; };
  }, [drillProject, wtRefresh]);

  // StartWorkButton → WorktreeDialog（repoPath 受控）
  const handleStartWork = useCallback((repoPath: string) => setWtDialogRepo(repoPath), []);

  // worktree 创建/convert 成功 → 关闭对话框 + 刷新探测 + 在该路径新建会话
  // （对齐 Hermes onStarted → requestStartWorkSession）
  const handleWorktreeStarted = useCallback((path: string) => {
    setWtDialogRepo(null);
    setWtRefresh(n => n + 1);
    void fetchTree(true);
    onNewSessionInProject?.(path);
  }, [fetchTree, onNewSessionInProject]);

  // 移除 worktree（git worktree remove）；dirty/locked 报错 → force 升级（对齐 Hermes removeViaGit）
  const handleRemoveWorktree = useCallback(async (repoPath: string, lane: LaneGroup, force: boolean) => {
    if (!lane.path || removeBusy) return;
    setRemoveBusy(true);
    try {
      await gitWorktreeRemove(repoPath, lane.path, force);
      setRemoveTarget(null);
      setForceTarget(null);
      setWtRefresh(n => n + 1);
      void fetchTree(true);
    } catch (err) {
      const msg = String((err as Error)?.message ?? '');
      if (!force && /force|modified|untracked|dirty|locked|contains/i.test(msg)) {
        // dirty 工作区 → 升级 force 确认（对齐 Hermes forceTarget 升级）
        setRemoveTarget(null);
        setForceTarget({ repoPath, lane });
      } else {
        notifyError(err, '移除工作区失败');
        setRemoveTarget(null);
        setForceTarget(null);
      }
    } finally {
      setRemoveBusy(false);
    }
  }, [removeBusy, fetchTree]);

  // 仅从侧边栏隐藏（不删 git worktree；对齐 Hermes dismissWorktree）
  const handleDismissWorktree = useCallback((path: string) => {
    dismissWorktree(path);
    setRemoveTarget(null);
    setForceTarget(null);
    setWtRefresh(n => n + 1);
  }, []);

  // 🔴 冷启动竞态修复（同 ProfilePanel）：mount 时 WS 可能未连，等连接后再加载。
  // 🔴 2026-08-14 抖动根治：依赖 [] 只 mount 跑一次——原依赖 [fetchTree]（其闭包依赖
  //   currentProfile）→ 切 Agent → fetchTree 引用变 → 本 effect 重跑 → 非 silent
  //   fetchTree() → setLoading(true) → 加载中占位与树并存（双 flex-1）→ 列表被压缩
  //   → 项目卡片跳变（“往下走”根因）。切 Agent 的树刷新由 [currentProfile] effect
  //   的 silent fetchTree(true) 负责（L187），本 effect 只需首次加载。
  useEffect(() => {
    let cancelled = false;
    getWsClient()
      .whenConnected()
      .then(() => { if (!cancelled) fetchTree(); })
      .catch(() => { if (!cancelled) setError('无法连接网关，请检查后端服务'); });
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // 🔴 2026-08-12 树自动刷新：会话变化（新建/切换/发消息 bump）→ 静默重拉 projects.tree——
  //   项目卡片预览会话/计数/时间即时回显（原实现只在 mount/切 Agent/手动刷新时拉，
  //   新会话说话后左侧树不更新 = 老大反馈的缺自动回显机制）
  useEffect(() => {
    if (!currentProfile) return;
    if (sessionId === undefined && sessionListVersion === undefined) return;
    void fetchTree(true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessionId, sessionListVersion]);

  return (
    <div className="h-full flex flex-col overflow-hidden">
      {drill ? (
        // ── 阶段二：钻取视图（全量水合 Repo → Lane → Session）──
        <>
          <div className="flex items-center gap-1.5 px-3 py-2.5 border-b border-[var(--ui-stroke-quaternary)] shrink-0">
            <button
              className="p-1 rounded-md text-muted-foreground hover:text-foreground hover:bg-accent/50 transition-colors"
              onClick={handleBack}
              title="返回项目列表"
            >
              <ChevronRight size={14} className="rotate-180" />
            </button>
            <span className="text-xs font-semibold truncate flex-1">{drill.label}</span>
            {drill.sessionCount > 0 && (
              <span className="text-[10px] tabular-nums text-muted-foreground bg-muted/50 rounded px-1.5 py-0.5">{drill.sessionCount}</span>
            )}
            <button
              className="p-1 rounded-md text-muted-foreground hover:text-foreground hover:bg-accent/50 transition-colors disabled:opacity-50"
              onClick={() => handleDrill(drill)}
              disabled={drillLoading}
              title="刷新"
            >
              <RefreshCw size={12} className={drillLoading ? 'animate-spin' : ''} />
            </button>
          </div>
          {drillLoading && (
            <div className="flex-1 flex items-center justify-center text-xs text-muted-foreground">加载中...</div>
          )}
          {drillError && (
            <div className="flex-1 flex flex-col items-center justify-center gap-2 p-4">
              <p className="text-xs text-destructive">{drillError}</p>
              <button className="text-xs text-primary hover:underline" onClick={() => handleDrill(drill)}>重试</button>
            </div>
          )}
          {drillProject && (
            <div className="flex-1 overflow-y-auto min-h-0">
              {drillProject.repos.length === 0 ? (
                <div className="p-4 text-xs text-muted-foreground">{drillProject.isNoProject ? '暂无会话' : '无 Repo 分组'}</div>
              ) : (
                drillProject.repos.map(r => (
                  <RepoNodeItem
                    key={r.id}
                    repo={r}
                    sessionId={sessionId}
                    onSwitchSession={(id) => {
                      // 🔴 2026-10-22 任务 A：同一行（HOME 的 canonical 私聊）在钻取
                      // 视图里也必须走 bot 登记链——与总览卡片同一条语义，
                      // 否则右栏域/主区归属会因入口不同而分叉。
                      if (drillProject.isNoProject && drillBotChatIds.has(id)) handleOpenBotChatRow(id);
                      else onSwitchSession?.(id);
                    }}
                    onSessionRowActivate={() => handleSessionRowActivate(drillProject)}
                    onStartWork={handleStartWork}
                    onReveal={handleReveal}
                    onCopyPath={handleCopyPath}
                    onRemoveWorktree={(lane) => { if (r.path) setRemoveTarget({ repoPath: r.path, lane }); }}
                    lanes={mergeWorktreeLanes(r.groups, worktreesMap[r.path ?? ''] ?? [], getDismissedWorktrees())}
                    sessionActions={sessionActions}
                    defaultExpanded
                  />
                ))
              )}
            </div>
          )}
        </>
      ) : (
        // ── 阶段一：总览（项目行 + previewSessions 预览）──
        <>
          {/* 🔴 2026-08-14 抖动防御：加载中占位仅当无树时显示——loading 与树并存时
              双 flex-1 会压缩列表（项目卡片跳变根因）；树存在时保持树显示 */}
          {loading && !tree && (
            <div className="flex-1 flex items-center justify-center text-xs text-muted-foreground">加载中...</div>
          )}
          {error && (
            <div className="flex-1 flex flex-col items-center justify-center gap-2 p-4">
              <p className="text-xs text-destructive">{error}</p>
              <button className="text-xs text-primary hover:underline" onClick={() => fetchTree()}>重试</button>
            </div>
          )}
          {tree && (
            <>
              {/* 总览工具栏：区块头（对齐 SessionsPanel 风格）+ 实心新建按钮 + 刷新 */}
              <div className="flex items-center justify-between px-3 pt-2.5 pb-1.5 border-b border-[var(--ui-stroke-quaternary)] shrink-0">
                <div className="flex items-center gap-1.5 min-w-0">
                  <span className="text-[10px] font-semibold uppercase tracking-[0.14em] text-muted-foreground/60 select-none">
                    项目
                    <span className="tabular-nums text-muted-foreground/40 ml-1">{tree.projects.length}</span>
                  </span>
                </div>
                <button
                  className="inline-flex items-center gap-1.5 pl-1 pr-2.5 h-[22px] rounded-full text-[11px] leading-normal font-semibold transition-all duration-150 active:scale-[0.96] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring bg-gradient-to-b from-primary to-primary/90 text-primary-foreground shadow-[inset_0_1px_0_rgba(255,255,255,0.25),0_1px_3px_rgba(0,0,0,0.12),0_3px_8px_var(--theme-shadow-color)] hover:shadow-[inset_0_1px_0_rgba(255,255,255,0.25),0_2px_6px_rgba(0,0,0,0.16),0_6px_16px_var(--theme-shadow-color-heavy)] hover:brightness-[1.06] hover:-translate-y-[1.5px] shrink-0"
                  onClick={handleCreate}
                  title="新建项目"
                >
                  <Plus size={12} strokeWidth={2.5} className="shrink-0" />
                  新建项目
                </button>
              </div>
              {/* 🔴 2026-08-13 v13：overflow-anchor:none 禁用浏览器滚动锚定——
                  树内容替换（切 Agent）时浏览器会尝试保持“锚定元素”位置自动调整
                  scrollTop → 项目卡片“往下走到中间然后消失”的抖动根因
                  （对齐聊天线程既有用法 style.css [data-slot='aui_thread-viewport']） */}
              <div
                ref={sortable.containerRef}
                onPointerDown={sortable.onPointerDown}
                className={cn(
                  // 🔴 2026-08-20 底部固定修复：flex-1 min-h-0 —— 项目区占满 Agent 区
                  // 决定的剩余空间（此前无 flex-1 → 高度=内容 → 项目少时底部空出、
                  // 卡片多时撑高，与 Agent 区一样随内容伸缩）。容器高度固定后，
                  // 占位撑高层决定 scrollHeight → 超出内部滚动，不超底部留白。
                  // 🔴 2026-08-20 拖拽滚动条修复：同 ProfilePanel——absolute 项目行
                  // transform 溢出撑大 scrollHeight → 拖拽中 overflow-hidden。
                  'relative flex-1 overflow-y-auto px-3 pb-2 min-h-0 [scrollbar-gutter:stable] [overflow-anchor:none]',
                  draggingId && 'overflow-y-hidden'
                )}
              >
                {/* 🔴 2026-08-20 高度方案（用户要求内容驱动）：占位撑高——容器自然
                    高度 = 项目行总高（不固定 height），项目区 flex-1 拿剩余空间；
                    行多时由项目区容器压缩 + 本容器 overflow-y-auto 滚动 */}
                <div aria-hidden className="w-full" style={{ height: projectsSpacerHeight }} />
                {tree.projects.length === 0 ? (
                  <div className="flex-1 flex flex-col items-center justify-center gap-3 p-4">
                    <div className="w-10 h-10 rounded-xl bg-muted/40 flex items-center justify-center">
                      <FolderGit size={18} className="text-muted-foreground/40" />
                    </div>
                    <p className="text-xs text-muted-foreground">暂无项目</p>
                    <button
                      className="inline-flex items-center gap-1.5 pl-1 pr-2.5 h-[22px] rounded-full text-[11px] leading-normal font-semibold transition-all duration-150 active:scale-[0.96] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring bg-gradient-to-b from-primary to-primary/90 text-primary-foreground shadow-[inset_0_1px_0_rgba(255,255,255,0.25),0_1px_3px_rgba(0,0,0,0.12),0_3px_8px_var(--theme-shadow-color)] hover:shadow-[inset_0_1px_0_rgba(255,255,255,0.25),0_2px_6px_rgba(0,0,0,0.16),0_6px_16px_var(--theme-shadow-color-heavy)] hover:brightness-[1.06] hover:-translate-y-[1.5px]"
                      onClick={handleCreate}
                    >
                      <Plus size={12} strokeWidth={2.5} className="shrink-0" />
                      新建项目
                    </button>
                  </div>
                ) : (
                  // 🔴 总览排序（useSortableList 指针拖拽：手排 order + 确定性排序兜底）
                  orderedProjects.map(p => (
                    <div
                      key={p.id}
                      ref={(el) => sortable.registerItem(p.id, el)}
                      data-sortable-id={p.id}
                      className="absolute top-0"
                      style={{ left: 4, width: 'calc(100% - 8px)' }}
                    >
                      {/* 项目行整体可拖（4px 阈值区分点击/拖动；按钮/输入已排除） */}
                      <div data-drag-handle className="h-full cursor-grab active:cursor-grabbing">
                        <ProjectItem
                          project={p}
                          sessionId={sessionId}
                          onSwitchSession={onSwitchSession}
                          onSessionRowActivate={handleSessionRowActivate}
                          onOpenBotChat={handleOpenBotChatRow}
                          onNewSessionInProject={onNewSessionInProject}
                          onNewBotChatTopic={handleNewBotChatTopic}
                          onDrill={handleDrill}
                          onActivate={handleActivate}
                          onEdit={handleEdit}
                          onAddFolder={handleAddFolder}
                          onSetActive={handleSetActive}
                          onReveal={handleReveal}
                          onCopyPath={handleCopyPath}
                          onDelete={setDeleting}
                          onDismiss={handleDismiss}
                          isActiveProject={(selectedId ?? tree.active_id ?? '__no_project__') === p.id}
                          desktop={desktop}
                          isDragging={draggingId === p.id}
                          isDragOver={dragOverId === p.id}
                          sessionActions={sessionActions}
                        />
                      </div>
                    </div>
                  ))
                )}
              </div>
            </>
          )}
        </>
      )}

      {/* 会话重命名对话框（对齐 Hermes RenameSessionDialog；钻取/总览行共用） */}
      {renameTarget && (
        <SessionRenameDialog
          session={renameTarget}
          onClose={() => setRenameTarget(null)}
          onRenamed={handleRenamed}
        />
      )}

      {/* 项目新建/编辑对话框 */}
      <ProjectDialog
        open={dialogOpen}
        initial={editing}
        onClose={() => setDialogOpen(false)}
        onSaved={() => fetchTree(true)}
        profile={currentProfile}
      />

      {/* 删除确认（对齐 Hermes deleteProject confirm；不删文件，仅删项目记录） */}
      <Dialog open={!!deleting} onOpenChange={(o) => { if (!o && !deleteBusy) setDeleting(null); }}>
        <DialogContent className="max-w-sm">
          <DialogHeader>
            <DialogTitle>删除项目</DialogTitle>
            <DialogDescription>
              将从项目列表移除「{deleting?.label}」，不删除任何文件。
              {deleting?.isAuto ? '' : ' 该操作不可撤销。'}
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <button
              className="rounded border border-[var(--ui-stroke-tertiary)] px-3 py-1.5 text-xs text-muted-foreground transition-colors hover:bg-accent hover:text-accent-foreground"
              onClick={() => setDeleting(null)}
              disabled={deleteBusy}
            >
              取消
            </button>
            <button
              className="rounded bg-destructive px-3 py-1.5 text-xs font-medium text-destructive-foreground transition-colors hover:bg-destructive/90 disabled:opacity-50"
              onClick={() => void handleDeleteConfirm()}
              disabled={deleteBusy}
            >
              {deleteBusy ? '删除中…' : '删除'}
            </button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* worktree 新建/convert 对话框（对齐 Hermes WorktreeDialog） */}
      <WorktreeDialog
        repoPath={wtDialogRepo ?? ''}
        open={!!wtDialogRepo}
        onOpenChange={(o) => { if (!o) setWtDialogRepo(null); }}
        onStarted={handleWorktreeStarted}
      />

      {/* 移除工作区确认（对齐 Hermes removeDialog：取消/仅隐藏/移除） */}
      <Dialog open={!!removeTarget} onOpenChange={(o) => { if (!o && !removeBusy) setRemoveTarget(null); }}>
        <DialogContent className="max-w-sm">
          <DialogHeader>
            <DialogTitle>移除工作区「{removeTarget?.lane.label}」？</DialogTitle>
            <DialogDescription>
              将执行 git worktree remove 从磁盘删除该工作区（分支与会话记录保留）。
            </DialogDescription>
          </DialogHeader>
          <DialogFooter className="sm:justify-between">
            <button
              className="rounded border border-[var(--ui-stroke-tertiary)] px-3 py-1.5 text-xs text-muted-foreground transition-colors hover:bg-accent hover:text-accent-foreground"
              onClick={() => setRemoveTarget(null)}
              disabled={removeBusy}
            >
              取消
            </button>
            <div className="flex items-center gap-2">
              <button
                className="rounded px-3 py-1.5 text-xs text-muted-foreground hover:bg-accent transition-colors"
                onClick={() => removeTarget && handleDismissWorktree(removeTarget.lane.path ?? '')}
                disabled={removeBusy}
              >
                仅从侧边栏隐藏
              </button>
              <button
                className="rounded bg-destructive px-3 py-1.5 text-xs font-medium text-destructive-foreground transition-colors hover:bg-destructive/90 disabled:opacity-50"
                onClick={() => removeTarget && void handleRemoveWorktree(removeTarget.repoPath, removeTarget.lane, false)}
                disabled={removeBusy}
              >
                {removeBusy ? '移除中…' : '移除'}
              </button>
            </div>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* dirty → force 升级（对齐 Hermes forceTarget：强制删除丢弃未提交改动） */}
      <Dialog open={!!forceTarget} onOpenChange={(o) => { if (!o && !removeBusy) setForceTarget(null); }}>
        <DialogContent className="max-w-sm">
          <DialogHeader>
            <DialogTitle>强制移除工作区？</DialogTitle>
            <DialogDescription>
              「{forceTarget?.lane.label}」有未提交/未跟踪改动，git 拒绝移除。强制删除将丢弃这些改动。
            </DialogDescription>
          </DialogHeader>
          <DialogFooter className="sm:justify-between">
            <button
              className="rounded border border-[var(--ui-stroke-tertiary)] px-3 py-1.5 text-xs text-muted-foreground transition-colors hover:bg-accent hover:text-accent-foreground"
              onClick={() => setForceTarget(null)}
              disabled={removeBusy}
            >
              取消
            </button>
            <div className="flex items-center gap-2">
              <button
                className="rounded px-3 py-1.5 text-xs text-muted-foreground hover:bg-accent transition-colors"
                onClick={() => forceTarget && handleDismissWorktree(forceTarget.lane.path ?? '')}
                disabled={removeBusy}
              >
                仅从侧边栏隐藏
              </button>
              <button
                className="rounded bg-destructive px-3 py-1.5 text-xs font-medium text-destructive-foreground transition-colors hover:bg-destructive/90 disabled:opacity-50"
                onClick={() => forceTarget && void handleRemoveWorktree(forceTarget.repoPath, forceTarget.lane, true)}
                disabled={removeBusy}
              >
                {removeBusy ? '移除中…' : '强制移除'}
              </button>
            </div>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
