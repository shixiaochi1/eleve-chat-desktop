/**
 * API 客户端 v3 — 领域命令层（桌面模式 & 浏览器模式统一）
 *
 * 🔴 2026-09-01 定位正名（架构审查：原"⚠️ DEPRECATED 冻结"标记名实不符——
 * 本文件 100+ 具名命令封装被 39 个文件消费，services/ws-client 自身也依赖
 * getApiBase，是事实上的标准命令层而非遗留物）。对齐 DSH command 层语义：
 *
 *   utils/bridge.ts   = 传输层（WS RPC 路由 / HTTP fallback，transport）
 *   utils/api.ts      = 领域命令层（具名命令 + 参数形状 + 返回类型，command）
 *   hooks/*           = 领域状态编排（消费 api.ts，不直接散调 call）
 *
 * 规则：
 * - 新命令一律加在本文件（带参数/返回类型），禁止在组件里散裸 call('xxx')——
 *   消灭命令字符串散落（此前 invoke/call 散落 14+ 文件的教训）
 * - 纯传输/无领域语义的调用（如 ping）可直接用 bridge.call
 */
import { call, getHttpBase } from './bridge';
import { requestForBot, type BotRoute } from '../services/connections';

// ====== 会话 ======

export async function fetchSessions(): Promise<any[]> {
  const data = await call('list_sessions', {});
  if (data && Array.isArray(data.sessions)) return data.sessions;
  if (Array.isArray(data)) return data;
  return [];
}

export async function createSession(options?: { model?: string; provider?: string; profile?: string; cwd?: string }): Promise<any> {
  // 对齐 Hermes: createBackendSessionForSend 传 model/provider → per-session override
  return call('create_session', {
    ...(options?.model ? { model: options.model } : {}),
    ...(options?.provider ? { provider: options.provider } : {}),
    ...(options?.profile ? { profile: options.profile } : {}),
    ...(options?.cwd ? { cwd: options.cwd } : {}),
  });
}

/** 重置当前会话（对齐 Eleve reset_session：新 ID + 清消息 + 保留记忆） */
export async function resetSession(sessionId: string, cwd?: string): Promise<any> {
  return call('reset_session', { session_id: sessionId, ...(cwd ? { cwd } : {}) });
}

export async function deleteSession(id: string): Promise<any> {
  return call('delete_session', { session_id: id });
}

export async function activateSession(id: string): Promise<any> {
  return call('activate_session', { session_id: id });
}

export async function getSessionHistory(
  id: string,
  opts?: { limit?: number; beforeId?: number },
): Promise<any> {
  // 🔴 2026-09-01 单视图分页接线：后端 get_session_messages 原生支持可选
  // limit/before_id（gateway ws/mod.rs：传 limit → api_session_messages_paginated，
  // 返回 messages/has_more/oldest_id；不传保持全量兼容）。宫格 useGridChat
  // 已传 PAGE_SIZE；单视图此前不传 → 超长会话全量拉取（内存/GC 峰值根因）。
  return call('get_session_messages', {
    session_id: id,
    ...(opts?.limit !== undefined ? { limit: opts.limit } : {}),
    ...(opts?.beforeId !== undefined ? { before_id: opts.beforeId } : {}),
  });
}

export async function fetchSessionContext(sessionId: string | null | undefined): Promise<any> {
  if (!sessionId) return null;
  try {
    // 🔴 2026-08-10 对齐 Hermes：后端 session.context_breakdown 返回
    // { context_used, context_max, context_percent, categories, estimated_total, model }
    // context_used = 实测 last_prompt_tokens 优先，无实测回退估算（永不为 0）；
    // context_max = 模型解析链结果（内置表→provider-aware→OR live→models.dev→256K）。
    // 归一为 ContextBar/CardContextGauge 的 { total_tokens, context_limit, percentage } 形状。
    const data = await call('get_session_context', { session_id: sessionId });
    if (!data) return null;
    return {
      total_tokens: data.context_used ?? data.total_tokens ?? 0,
      context_limit: data.context_max ?? data.context_limit ?? 0,
      percentage: data.context_percent ?? data.percentage ?? 0,
      model: data.model,
      estimated_total: data.estimated_total,
      categories: data.categories,
      compression_count: data.compression_count,
      // 🔴 2026-08-20 缓存命中数据（对齐 DSH cacheHitPercent：
      // 会话级累计真实 usage——conversation_loop 逐次 API 响应累计，
      // cache_hit_percent = cache_read / (input + cache_read + cache_write)）
      input_tokens: data.input_tokens ?? 0,
      output_tokens: data.output_tokens ?? 0,
      cache_read_tokens: data.cache_read_tokens ?? 0,
      cache_write_tokens: data.cache_write_tokens ?? 0,
      cache_hit_percent: data.cache_hit_percent ?? 0,
    };
  } catch {
    return null;
  }
}

// F1: 会话管理补全（后端已就绪，前端断线）

/** 撤销最后一轮对话 */
export async function undoSessionTurn(sessionId: string): Promise<{ undone: boolean; removed_text?: string; reason?: string }> {
  return call('undo_session_turn', { session_id: sessionId });
}

/** 手动压缩上下文 */
export async function compressSession(sessionId: string, focus?: string): Promise<{ status: string; summary: string }> {
  return call('compress_session', { session_id: sessionId, ...(focus ? { focus } : {}) });
}

/** 分支当前会话 */
export async function branchSession(sessionId: string, name?: string): Promise<{ status: string; branch_id: string }> {
  return call('branch_session', { session_id: sessionId, ...(name ? { name } : {}) });
}

/** 获取会话 token 用量 */
export async function getSessionUsage(sessionId: string): Promise<{
  session_id: string; usage: string;
  input_tokens: number; output_tokens: number; total_tokens: number;
}> {
  return call('get_session_usage', { session_id: sessionId });
}

// F2: 进程与委托管理

export interface ProcessInfo {
  session_id: string;
  command: string;
  cwd: string;
  pid: number;
  started_at: number;
  uptime_seconds: number;
  status: 'running' | 'exited';
  output_preview: string;
  output_tail: string;
  /** 输出缓冲区总字节数（后端 output_buffer.len()）— 镜像按绝对偏移增量写，
   *  解决定长尾窗 >4000B 后窗口平移导致的冻结（旧后端无此字段 → 降级旧逻辑） */
  output_len?: number;
  exit_code?: number;
  completion_reason?: string;
  session_scoped?: boolean;
  detached?: boolean;
}

/** 列出后台进程 */
export async function listProcesses(sessionId: string): Promise<{ processes: ProcessInfo[] }> {
  return call('process_list', { session_id: sessionId });
}

// ── 文件树操作（对齐 Hermes file-actions：重命名/删除走后端，reveal 走 Tauri opener）──

/** 同目录重命名（返回新路径） */
export async function filesRename(path: string, newName: string): Promise<{ path: string }> {
  return call('files_rename', { path, new_name: newName });
}

/** 移入 OS 回收站（对齐 Hermes shell.trashItem；可恢复） */
export async function filesDelete(path: string): Promise<{ deleted: string }> {
  return call('files_delete', { path });
}

/** 杀单个进程 */
export async function killProcess(sessionId: string, processId: string): Promise<any> {
  return call('process_kill', { session_id: sessionId, process_id: processId });
}

/** 杀全部进程 */
export async function stopAllProcesses(): Promise<{ killed: number }> {
  return call('process_stop', {});
}

/** 暂停/恢复委托 */
export async function setDelegationPause(sessionId: string, paused: boolean): Promise<{ paused: boolean }> {
  return call('delegation_pause', { session_id: sessionId, paused });
}

/** 获取委托状态 */
export interface ActiveSubagent {
  subagent_id: string;
  /** 🔴 2026-08-15 双登记合并：父会话 id（后端 delegation.status 已按此过滤，仅同会话子可见） */
  parent_session_id?: string | null;
  goal: string;
  depth: number;
  model: string | null;
  status: string;
  tool_count: number;
  current_tool: string | null;
  elapsed_seconds: number;
  interrupt_message?: string | null;
}

export async function getDelegationStatus(sessionId: string): Promise<{
  running: boolean;
  has_subagents: boolean;
  paused: boolean;
  max_spawn_depth?: number;
  max_concurrent_children?: number;
  active?: ActiveSubagent[];
}> {
  return call('delegation_status', { session_id: sessionId });
}

/** 中断子 Agent（带 subagent_id = 精准中断单个；不带 = 兼容旧语义中断父会话） */
export async function interruptSubagent(
  sessionId: string,
  subagentId?: string,
): Promise<{ status: string; interrupted?: boolean }> {
  const params: Record<string, unknown> = { session_id: sessionId };
  if (subagentId) params.subagent_id = subagentId;
  return call('subagent_interrupt', params);
}

/** 🔴 2026-08-15 编排对齐：向运行中子 Agent 下达指令（步边界注入，不打断当前工具）。
 *  2026-08-15 祖先权威：session_id 为调用方会话（后端校验起源/活树祖先）。 */
export async function steerSubagent(sessionId: string, subagentId: string, instruction: string): Promise<{ status: string; subagent_id: string }> {
  return call('subagent_steer', { session_id: sessionId, subagent_id: subagentId, text: instruction });
}

/** 子会话历史消息（对齐 DSH subagent.history：parent 校验 + 分页游标） */
export interface SubagentHistoryMessage {
  role: string;
  content: unknown;
  tool_name?: string;
  tool_call_id?: string;
  message_id?: string;
  display_kind?: string;
  [k: string]: unknown;
}

/** 🔴 2026-08-15 前端普查待办①：回读子会话消息历史
 * （子会话已落库但不在 SessionManager，走专用 RPC 按 child_session_id 读 DB）。
 * limit/before_id 缺省 = 全量；传 limit 返回最新 N 条，has_more + oldest_id 上翻。 */
export async function getSubagentHistory(
  sessionId: string,
  childSessionId: string,
  limit?: number,
  beforeId?: number,
): Promise<{
  child_session_id: string;
  messages: SubagentHistoryMessage[];
  has_more?: boolean;
  oldest_id?: number | null;
}> {
  const params: Record<string, unknown> = { session_id: sessionId, child_session_id: childSessionId };
  if (limit !== undefined) params.limit = limit;
  if (beforeId !== undefined) params.before_id = beforeId;
  return call('subagent_history', params);
}

// F3: 输入增强

export interface CompletionItem {
  text: string;
  display: string;
  meta: string;
}

/** 路径/@引用补全（W-6：透传会话 cwd，后端对齐 Hermes _completion_cwd 回退链） */
export async function completePath(word: string, cwd?: string): Promise<{ items: CompletionItem[]; replace_from: number }> {
  return call('complete_path', { word, ...(cwd ? { cwd } : {}) });
}

// F4: 信息面板

/** 学习时间线 */
export async function getLearningFrames(): Promise<{ nodes: Array<{ id: string; modified: number }>; [k: string]: unknown }> {
  const res = await call('learning_frames', {});
  // 🔴 2026-08-18 断线修复：后端 learning.frames 返回 { frames: [...] }（对齐 Hermes
  // 时间线帧命名），旧前端读 res.nodes → 恒空 → 面板永远"暂无学习节点"。
  // 统一归一为 nodes，兼容两种键，存量消费方（LearningPanel）零改动。
  const frames = (res && (res.frames || res.nodes)) || [];
  return { ...(res || {}), nodes: Array.isArray(frames) ? frames : [] };
}

/** 学习节点详情 */
export async function getLearningDetail(id: string): Promise<{ ok: boolean; id: string; content?: string; error?: string }> {
  return call('learning_detail', { id });
}

/** 删除学习节点 */
export async function deleteLearning(id: string): Promise<{ ok: boolean; id: string }> {
  return call('learning_delete', { id });
}

/** 编辑学习节点（对齐 Hermes learning.edit → 更新 skill/memory 内容） */
export async function updateLearning(id: string, content: string): Promise<{ ok: boolean; id: string; error?: string }> {
  return call('learning_edit', { id, content });
}

/** Checkpoint 列表（对齐 Hermes rollback.list：{enabled, checkpoints}）。
 * cwd 由后端从会话派生（_session_cwd 语义），前端只传 session_id。 */
export async function listCheckpoints(sessionId: string): Promise<{
  enabled: boolean;
  checkpoints: Array<{ hash: string; short_hash?: string; timestamp?: string; message: string; files_changed?: number }>;
}> {
  return call('rollback_list', { session_id: sessionId });
}

/** Checkpoint 差异（对齐 Hermes rollback.diff：{stat, diff≤4000字}） */
export async function getCheckpointDiff(sessionId: string, hash: string): Promise<{ stat?: string; diff?: string; error?: string }> {
  return call('rollback_diff', { session_id: sessionId, hash });
}

/** 恢复 checkpoint（对齐 Hermes rollback.restore；busy 时后端返 4009） */
export async function restoreCheckpoint(sessionId: string, hash: string): Promise<{
  success: boolean; restored_to?: string; reason?: string; file?: string; error?: string;
  /** 对齐 Hermes history_removed：全量回滚后被截断的消息数（0/缺省 = 未截断） */
  history_removed?: number;
}> {
  return call('rollback_restore', { session_id: sessionId, hash });
}

// ====== 命令 ======

export async function fetchCommands(): Promise<any[]> {
  const catalog = await call('list_commands', {});
  // commands.catalog 返回 { pairs, canon, categories, sub, skill_count }
  // 转换为 CommandDef[] 格式供 CommandMenu 使用
  if (!catalog || !catalog.categories) return [];

  const commands: any[] = [];
  const seen = new Set<string>();

  for (const section of catalog.categories) {
    const category = section.name;
    for (const [cmdPath, description] of section.pairs) {
      // cmdPath 是 "/name" 格式
      const name = cmdPath.startsWith('/') ? cmdPath.slice(1) : cmdPath;
      if (seen.has(name)) continue;
      seen.add(name);

      // 从 canon 中找别名
      const aliases: string[] = [];
      if (catalog.canon) {
        for (const [alias, canonical] of Object.entries(catalog.canon)) {
          const aliasName = alias.startsWith('/') ? alias.slice(1) : alias;
          if (canonical === cmdPath && aliasName !== name) {
            aliases.push(aliasName);
          }
        }
      }

      commands.push({ name, description, category, aliases });
    }
  }

  return commands;
}

// ====== 工具 ======

export async function fetchTools(): Promise<any> {
  return call('list_tools', {});
}

/** GET /api/tools/toolsets — 工具集列表（含真实 enabled 状态，对齐 Hermes getToolsets）
 *  profile 可选：指定查询哪个 profile 的工具开关，缺省走 active profile
 */
export async function fetchToolsets(profile?: string): Promise<any[]> {
  const qs = profile ? `?profile=${encodeURIComponent(profile)}` : '';
  const resp = await fetch(`${getApiBase()}/api/tools/toolsets${qs}`);
  if (!resp.ok) throw new Error(`GET /api/tools/toolsets: ${resp.status}`);
  return resp.json();
}

/** PUT /api/tools/toolsets/:name — 切换工具集开关（D5，对齐 Hermes toggleToolset）
 *  profile 可选：指定目标 profile，缺省走 active profile（后端已支持 body.profile）
 */
export async function toggleToolset(name: string, enabled: boolean, profile?: string): Promise<any> {
  const body: Record<string, unknown> = { enabled };
  if (profile) body.profile = profile;
  const resp = await fetch(`${getApiBase()}/api/tools/toolsets/${encodeURIComponent(name)}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!resp.ok) {
    const err = await resp.json().catch(() => ({}));
    throw new Error(err.error || `PUT /api/tools/toolsets/${name}: ${resp.status}`);
  }
  return resp.json();
}

// ====== MCP 运行状态 ======

/** MCP 服务器运行状态（`GET /api/mcp/servers`）。
 *
 * 三个容易读错的语义：
 * - `parked` 是空闲回收：**工具仍在、调用会自动唤醒**，不是掉线
 * - `status: "configured"` 是"配了但还没连"（发现阶段未跑完），与 `failed` 不同
 * - `reason` 只在 failed 出现，取值是类型化的（后端刻意不回显原始错误文本，
 *   避免 token / 自定义 header 经界面泄漏）
 */
export interface McpServerStatus {
  name: string;
  transport: string;
  status: 'connected' | 'disabled' | 'failed' | 'configured';
  connected: boolean;
  disabled: boolean;
  tools: number;
  parked: boolean;
  reason?: 'auth_required' | 'check_failed' | 'blocked';
}

export interface McpServersResponse {
  servers: McpServerStatus[];
  /** false = bootstrap 还没跑完，此时每台都是 connected:false（不是"没配"） */
  runtime_ready: boolean;
}

/** GET /api/mcp/servers — 每台**已配置**服务器都会出现（含连不上的）。 */
export async function fetchMcpServers(profile?: string): Promise<McpServersResponse> {
  const qs = profile ? `?profile=${encodeURIComponent(profile)}` : '';
  const resp = await fetch(`${getApiBase()}/api/mcp/servers${qs}`);
  if (!resp.ok) throw new Error(`GET /api/mcp/servers: ${resp.status}`);
  return resp.json();
}

// ====== MCP elicitation（服务器请求用户输入） ======

/** 一条待用户应答的 elicitation 请求。 */
export interface PendingElicitation {
  id: number;
  server: string;
  message: string;
  /** `字段名 (类型): 描述`，让用户先看到"要什么"再决定 */
  fields: string[];
  /** false = 后端不采集字段值，界面只渲染「同意 / 拒绝」 */
  form_supported: boolean;
}

/** GET /api/elicitations — 轮询待办（建议 3s 一次；没有待办时返回空数组）。 */
export async function fetchElicitations(): Promise<PendingElicitation[]> {
  const resp = await fetch(`${getApiBase()}/api/elicitations`);
  if (!resp.ok) throw new Error(`GET /api/elicitations: ${resp.status}`);
  const data = await resp.json();
  return Array.isArray(data?.pending) ? data.pending : [];
}

/** POST /api/elicitations/:id/respond — 应答一条请求。
 *
 * `decision` 三态：`accept` / `decline` / `cancel`。
 * 后端对未知取值一律按 decline 处理（fail-closed），但这里不该依赖那层兜底。
 */
export async function respondElicitation(
  id: number,
  decision: 'accept' | 'decline' | 'cancel',
): Promise<{ resolved: boolean }> {
  const resp = await fetch(`${getApiBase()}/api/elicitations/${id}/respond`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ decision }),
  });
  if (!resp.ok) throw new Error(`POST /api/elicitations/${id}/respond: ${resp.status}`);
  return resp.json();
}

// ====== 多 Profile 管理（F9+ Profile 选择器，对齐 Hermes profile list/use） ======

/** profiles.list — 列出所有 profile（含 model/provider/skill_count/has_env 富信息）
 *  返回 { profiles: ProfileInfo[], active: string }
 */
export async function fetchProfiles(): Promise<{ profiles: any[]; active: string }> {
  const data = await call('list_profiles', {});
  return {
    profiles: Array.isArray(data?.profiles) ? data.profiles : [],
    active: typeof data?.active === 'string' ? data.active : 'default',
  };
}

/** profiles.get_active — 查询当前活动 profile 名 */
export async function getActiveProfile(): Promise<string> {
  const data = await call('get_active_profile', {});
  return typeof data?.active === 'string' ? data.active : 'default';
}

/** profiles.create — 新建 Agent（profile），可选从已有 Agent 克隆配置 */
export async function createProfile(name: string, displayName?: string, cloneSource?: string, opts?: { noSkills?: boolean; soul?: string; color?: string }): Promise<any> {
  return call('create_profile', {
    name,
    ...(displayName ? { display_name: displayName } : {}),
    ...(cloneSource ? { clone_source: cloneSource } : {}),
    ...(opts?.noSkills ? { no_skills: true } : {}),
    ...(opts?.soul ? { soul: opts.soul } : {}),
    ...(opts?.color ? { color: opts.color } : {}),
  });
}

/** profiles.set_color — 设置 Agent 主题色（#RRGGBB，仅 UI） */
export async function setProfileColor(name: string, color: string, route?: BotRoute | null): Promise<any> {
  return requestForBot(route, 'profiles.set_color', { name, color });
}

/** profiles.set_avatar — 上传 Agent 头像（base64 data URL → 后端 avatar.png） */
export async function setProfileAvatar(name: string, dataUrl: string, route?: BotRoute | null): Promise<any> {
  return requestForBot(route, 'profiles.set_avatar', { name, data: dataUrl });
}

/** profiles.set_avatar_key — 设置 Agent 默认头像（预设头像库 key，写 profile.yaml） */
export async function setProfileAvatarKey(name: string, avatarKey: string | null, route?: BotRoute | null): Promise<any> {
  return requestForBot(route, 'profiles.set_avatar_key', { name, avatar_key: avatarKey });
}

/** profiles.get_avatar — 读取 Agent 头像（返回 { exists, data?: dataURL }） */
export async function getProfileAvatar(name: string, route?: BotRoute | null): Promise<{ exists: boolean; data?: string; mime?: string }> {
  return requestForBot(route, 'profiles.get_avatar', { name });
}

/** profiles.set_display_name — 设置 Agent 昵称（同步 SOUL.md 身份块） */
export async function setDisplayName(name: string, displayName: string, route?: BotRoute | null): Promise<any> {
  return requestForBot(route, 'profiles.set_display_name', { name, display_name: displayName });
}

/** profiles.get_soul — 读取 Agent SOUL.md */
export async function getProfileSoul(name: string, route?: BotRoute | null): Promise<{ content: string; exists: boolean }> {
  return requestForBot(route, 'profiles.get_soul', { name });
}

/** profiles.set_soul — 写入 Agent SOUL.md */
export async function setProfileSoul(name: string, content: string, route?: BotRoute | null): Promise<any> {
  return requestForBot(route, 'profiles.set_soul', { name, content });
}

/** profiles.get_memory — 读取 Agent MEMORY.md */
export async function getProfileMemory(name: string, route?: BotRoute | null): Promise<{ content: string; exists: boolean }> {
  return requestForBot(route, 'profiles.get_memory', { name });
}

/** profiles.set_memory — 写入 Agent MEMORY.md */
export async function setProfileMemory(name: string, content: string, route?: BotRoute | null): Promise<any> {
  return requestForBot(route, 'profiles.set_memory', { name, content });
}

/** profiles.get_user — 读取 Agent USER.md */
export async function getProfileUser(name: string, route?: BotRoute | null): Promise<{ content: string; exists: boolean }> {
  return requestForBot(route, 'profiles.get_user', { name });
}

/** profiles.set_user — 写入 Agent USER.md */
export async function setProfileUser(name: string, content: string, route?: BotRoute | null): Promise<any> {
  return requestForBot(route, 'profiles.set_user', { name, content });
}

/** profiles.delete — 删除 Agent（移入回收站，可恢复；per-profile 凭证隔离不影响其它 Agent） */
export async function deleteProfile(name: string): Promise<any> {
  return call('delete_profile', { name });
}

// ====== 网关 ======

export async function fetchGatewayStatus(): Promise<any> {
  return call('gateway_status', {});
}

// ====== 审批 ======

/**
 * 提交 clarify 响应 — WS 优先，降级到 HTTP
 *
 * 对齐 Hermes TUI 架构：
 * - WS 连接时：通过 JSON-RPC clarify.respond 提交（同一长连接，无额外 HTTP 开销）
 * - SSE/降级时：通过 HTTP POST /api/clarify-response 提交
 */
export async function submitClarifyResponse(clarifyId: string, response: string, profile?: string): Promise<any> {
  // 🔴 P2-1: 统一走 bridge.call（WS 优先→HTTP 降级由 bridge 内部处理）
  // profile 显式归属（宫格模式）；undefined 时 sendRpc 自动盖当前活跃 profile
  return call('submit_clarify_response', { clarify_id: clarifyId, response, profile });
}

// ====== 健康检查 ======

export async function checkHealth(): Promise<boolean> {
  try {
    const resp = await fetch(`${getApiBase()}/v1/health`, { signal: AbortSignal.timeout(3000) });
    return resp.ok;
  } catch {
    return false;
  }
}

// ====== 用量分析 ======

export async function fetchAnalyticsUsage(days = 30): Promise<{
  daily?: Array<Record<string, unknown>>;
  by_model?: Array<Record<string, unknown>>;
  /** 🔴 2026-08-18 每会话用量明细（后端 usage_analytics 新增；服务端单一真相源） */
  by_session?: Array<{
    session_id?: string;
    title?: string | null;
    model?: string | null;
    input_tokens?: number;
    output_tokens?: number;
    started_at?: number;
    last_active?: number;
  }>;
  totals?: Record<string, unknown>;
  [k: string]: unknown;
}> {
  return call('analytics_usage', { days });
}

// ====== Kanban ======

// 🔴 对齐 Hermes fetchBoard(archived)（审查 d1 P1-4）：include_archived=true 显示归档
export async function getKanbanBoard(board = 'default', includeArchived = false): Promise<any> {
  return call('get_kanban_board', { board, include_archived: includeArchived });
}

export async function getKanbanTask(taskId: string, board = 'default'): Promise<any> {
  return call('get_kanban_task', { task_id: taskId, board });
}

export async function createKanbanTask(data: Record<string, any>): Promise<any> {
  return call('create_kanban_task', data);
}

// 🔴 P0-4：新建前工作量估算（对齐 Hermes estimateNew：辅助模型估 token+复杂度）
export async function estimateKanbanTask(
  title: string,
  body: string,
  board = 'default',
): Promise<{ ok: boolean; est_tokens?: number; complexity?: string; rationale?: string; reason?: string }> {
  return call('estimate_kanban_task', { title, body, board });
}

// 🔴 P0-4b：任务详情估算（对齐 Hermes /tasks/{id}/estimate，抽屉 EstimateSection）
export async function estimateKanbanTaskById(
  taskId: string,
  board = 'default',
): Promise<{ ok: boolean; est_tokens?: number; complexity?: string; rationale?: string; reason?: string }> {
  return call('estimate_kanban_task_by_id', { task_id: taskId, board });
}

/**
 * 更新任务字段/状态。🔴 修复：后端 update handler 从 body 读 board（缺省
 * 'default'），此前不传 board → 非 default 看板上的拖拽/动作/抽屉保存全部
 * 落到 default 板（任务不存在 → 400 或 0 行影响，功能静默失效）。
 */
export async function updateKanbanTask(taskId: string, data: Record<string, any>, board = 'default'): Promise<any> {
  return call('update_kanban_task', { task_id: taskId, board, ...data });
}

export async function deleteKanbanTask(taskId: string, board = 'default'): Promise<any> {
  return call('delete_kanban_task', { task_id: taskId, board });
}

export async function getKanbanStats(board = 'default'): Promise<any> {
  return call('get_kanban_stats', { board });
}

export async function getKanbanAssignees(board = 'default'): Promise<any> {
  return call('get_kanban_assignees', { board });
}

export async function dispatchKanbanTasks(params: Record<string, any> = {}): Promise<any> {
  return call('dispatch_kanban_tasks', params);
}

export async function reclaimKanbanTask(taskId: string, reason: string, board = 'default'): Promise<any> {
  return call('reclaim_kanban_task', { task_id: taskId, reason, board });
}

// --- 🔴 对齐 Hermes 2026-08 一等评审生命周期（request_review / request_changes /
//     reopen_review_task）---

/** running/ready → review（提交评审）。force=true 为显式人工覆盖：
 *  任务 running 有活 claim 时，无 expected_run_id 必须 force（防清活 worker claim）。 */
export async function requestKanbanReview(
  taskId: string,
  opts: { summary?: string; reviewer?: string; force?: boolean; expectedRunId?: string } = {},
  board = 'default',
): Promise<any> {
  return call('request_kanban_review', {
    task_id: taskId,
    board,
    summary: opts.summary,
    reviewer: opts.reviewer,
    force: opts.force ?? false,
    expected_run_id: opts.expectedRunId,
  });
}

/** 评审退回返工：活动 review run → changes_requested（回实现者重跑） */
export async function requestKanbanChanges(taskId: string, reason: string, board = 'default', expectedRunId?: string): Promise<any> {
  return call('request_kanban_changes', { task_id: taskId, board, reason, expected_run_id: expectedRunId });
}

/** 评审重开：review → ready/todo（实现者按新评论重跑） */
export async function reopenKanbanReview(taskId: string, board = 'default'): Promise<any> {
  return call('reopen_kanban_review', { task_id: taskId, board });
}

// --- New kanban functions ---

export async function addKanbanComment(taskId: string, body: string, author: string, board = 'default'): Promise<any> {
  return call('add_kanban_comment', { task_id: taskId, body, author, board });
}

export async function createKanbanLink(parentId: string, childId: string, board = 'default'): Promise<any> {
  return call('create_kanban_link', { parent_id: parentId, child_id: childId, board });
}

export async function deleteKanbanLink(parentId: string, childId: string, board = 'default'): Promise<any> {
  return call('delete_kanban_link', { parent_id: parentId, child_id: childId, board });
}

/**
 * 批量更新任务。🔴 修复①：后端 bulk_update_tasks 读顶层字段
 * （status/assignee/priority/archive/reclaim_first/result/summary/metadata），
 * 此前发送 { ids, data: {...} } 形状恒被忽略 → 批量操作静默失效。
 * 现展开为 { ids, ...fields }，与网关契约对齐。
 * 🔴 修复②：后端从 body 读 board（缺省 'default'），批量操作需按当前板路由。
 */
export async function bulkUpdateKanbanTasks(ids: string[], fields: Record<string, any>, board = 'default'): Promise<any> {
  return call('bulk_update_kanban_tasks', { ids, board, ...fields });
}

export async function reassignKanbanTask(taskId: string, profile: string, reclaimFirst: boolean, reason: string, board = 'default'): Promise<any> {
  return call('reassign_kanban_task', { task_id: taskId, profile, reclaim_first: reclaimFirst, reason, board });
}

export async function getKanbanBoards(): Promise<any> {
  return call('get_kanban_boards', {});
}

export async function createKanbanBoard(slug: string, name: string, description: string, icon: string, color: string, switchTo: boolean, projectId?: string): Promise<any> {
  const payload: Record<string, any> = { slug, name, description, icon, color, switch: switchTo };
  // 🔴 2026-08-16（project_id 系统审查 fe-1）：新建看板可绑定项目（对齐
  //   Hermes NewBoardDialog ProjectPicker → createBoard {project_id}）
  if (projectId !== undefined) {
    payload.project_id = projectId;
  }
  return call('create_kanban_board', payload);
}

/** 项目树（新建/编辑看板项目下拉数据源；对齐 Hermes kanban /projects 列表） */
export async function getProjectsTree(previewLimit = 0, includeDiscovered = true): Promise<any> {
  return call('projects_tree', { preview_limit: previewLimit, include_discovered: includeDiscovered });
}

/**
 * 删除显式项目（对齐 Hermes deleteProject：只删 projects.db 记录，不动磁盘文件；
 * 与 archive 并存——归档保留记录，删除移除记录）。
 * 🔴 2026-09-04 P0：此前组件直呼 call('projects_delete')，而 bridge 未注册该映射
 * → 抛 No WS/HTTP mapping，删除永远失败。命令层正名为本项目，组件不再散裸 call。
 */
export async function deleteProject(id: string, profile?: string | null): Promise<any> {
  return call('projects_delete', { id, ...(profile ? { profile } : {}) });
}

export async function updateKanbanBoard(slug: string, data: Record<string, any>): Promise<any> {
  return call('update_kanban_board', { slug, ...data });
}

export async function deleteKanbanBoard(slug: string, deletePermanently = false): Promise<any> {
  return call('delete_kanban_board', { slug, delete_permanently: deletePermanently });
}

export async function switchKanbanBoard(slug: string): Promise<any> {
  return call('switch_kanban_board', { slug });
}

export async function getKanbanTaskLog(taskId: string, tail: number | string, board = 'default'): Promise<any> {
  return call('get_kanban_task_log', { task_id: taskId, tail, board });
}

export async function pollKanbanEvents(since: string, board = 'default'): Promise<any> {
  return call('poll_kanban_events', { since, board });
}

export async function getKanbanAttachments(taskId: string, board = 'default'): Promise<any> {
  return call('get_kanban_attachments', { task_id: taskId, board });
}

export async function uploadKanbanAttachment(taskId: string, filename: string, contentBase64: string, board = 'default'): Promise<any> {
  return call('upload_kanban_attachment', { task_id: taskId, filename, content_base64: contentBase64, board });
}

// 🔴 修复（批量）：以下端点后端均从 body/query 读 board（缺省 'default'），
// 非 default 看板必须显式传 board，否则落到 default 板（0 行影响/404）。
export async function deleteKanbanAttachment(attachmentId: string, board = 'default'): Promise<any> {
  return call('delete_kanban_attachment', { attachment_id: attachmentId, board });
}

export async function getKanbanDiagnostics(board = 'default'): Promise<any> {
  return call('get_kanban_diagnostics', { board });
}

export async function getKanbanActiveWorkers(board = 'default'): Promise<any> {
  return call('get_kanban_active_workers', { board });
}

export async function getKanbanRun(runId: string, board = 'default'): Promise<any> {
  return call('get_kanban_run', { run_id: runId, board });
}

export async function terminateKanbanRun(runId: string, reason: string, board = 'default'): Promise<any> {
  return call('terminate_kanban_run', { run_id: runId, reason, board });
}

export async function decomposeKanbanTask(taskId: string, author: string, board = 'default'): Promise<any> {
  return call('decompose_kanban_task', { task_id: taskId, author, board });
}

export async function specifyKanbanTask(taskId: string, author: string, board = 'default'): Promise<any> {
  return call('specify_kanban_task', { task_id: taskId, author, board });
}

export async function getKanbanOrchestration(): Promise<any> {
  return call('get_kanban_orchestration', {});
}

export async function setKanbanOrchestration(data: Record<string, any>): Promise<any> {
  return call('set_kanban_orchestration', data);
}

export async function getKanbanProfiles(): Promise<any> {
  return call('get_kanban_profiles', {});
}

// 🔴 连线完善：对齐后端已注册端点（PATCH /profiles/:id、POST /profiles/:id/describe-auto、
//   GET /runs/:id/inspect），此前后端有、前端 API 层未接
/** 更新 profile 描述（编排面板用，对齐 Hermes saveProfileDescription） */
export async function patchKanbanProfile(profileId: string, description: string): Promise<any> {
  return call('patch_kanban_profile', { profile_id: profileId, description });
}

/** 用辅助模型自动生成 profile 描述（对齐 Hermes autoDescribeProfile） */
export async function autoDescribeKanbanProfile(profileId: string): Promise<any> {
  return call('auto_describe_kanban_profile', { profile_id: profileId, overwrite: true });
}

/** 检查 run 进程存活状态（对齐 Hermes inspect_run_endpoint） */
export async function inspectKanbanRun(runId: string, board = 'default'): Promise<any> {
  return call('get_kanban_run_inspect', { run_id: runId, board });
}

export async function getKanbanHomeChannels(taskId: string, board = 'default'): Promise<any> {
  return call('get_kanban_home_channels', { task_id: taskId, board });
}

export async function subscribeKanbanHome(taskId: string, platform: string, board = 'default'): Promise<any> {
  return call('subscribe_kanban_home', { task_id: taskId, platform, board });
}

export async function unsubscribeKanbanHome(taskId: string, platform: string, board = 'default'): Promise<any> {
  return call('unsubscribe_kanban_home', { task_id: taskId, platform, board });
}

export async function getKanbanConfig(): Promise<any> {
  return call('get_kanban_config', {});
}

// ====== Bot Mode（bot 联动 + 群聊，对齐 Hermes bot-mode） ======

/** Bot 花名册条目（bots.roster 返回） */
export interface BotRosterEntry {
  profile: string;
  handle: string;
  display_name: string;
  color?: string | null;
  avatar_key?: string | null;
  /** 🔴 2026-09-04 活动信号：canonical Bot Chat 会话 id（对齐 Hermes RosterRow.canonical_session） */
  canonical_session_id?: string | null;
  /** 🔴 活动信号：canonical Bot Chat 最近活动（epoch 秒；对齐 Hermes RosterRow.last_active） */
  last_active?: number | null;
  /**
   * 🔴 2026-10-23（审计 B2）：后端未读水位线（对齐 Hermes `sessions.last_read_at`）。
   * `null`/缺省 = 从未标记（前端按"已读基线"处理，避免旧库首启全红）。
   * 未读判据：`last_active > last_read_at`。
   */
  last_read_at?: number | null;
  /**
   * 🔴 2026-10-22：canonical Bot Chat 的**最后一条可见消息**（花名册行副标题）。
   *
   * 来源 = 后端 `sessions.last_message_text/at` 冗余快照（append 时落库，不读事件流）。
   * `null`/缺省 = 旧库或新会话无快照 → 前端回退到 description。
   */
  last_message?: { text: string; at: number } | null;
  /** 🔴 2026-09-15（对齐 Hermes roster `botMood = workerActive || (本机 && gateway busy)`）：
   *  该 profile 本机**是否有会话正在跑一轮**。数据源 = gateway `snapshot_running_agents`
   *  （session key `agent:<profile>:…` 归属 profile）。缺省/旧后端 = undefined/false。 */
  busy?: boolean | null;
  /** 🔴 2026-09-15（对齐 Hermes `gateway/session_stall.py`）：该 profile 有会话**卡死**时的
   *  最大空闲秒数（有排队用户消息 + 距上次进展超 `agent.session_stall_timeout_secs`）。
   *  **判据在后端** stall watcher，前端只呈现。null/缺省 = 未卡死。 */
  stalled_secs?: number | null;
  /** 🔴 round-109：花名册展示偏好——**置顶**（服务端持久化于 profile.yaml，
   *  跨 Desktop 共享；对齐 Hermes `BotMeta.pinned`）。 */
  pinned?: boolean;
  /** 🔴 round-109：花名册展示偏好——**隐藏**。
   *  🔴 隐藏是**纯展示**：隐藏的 Agent 照常工作、照常可被 @、照常留在群里
   *  （对齐 Hermes：*"a hidden bot keeps working, remains mentionable, keeps group
   *  membership, and any open chat stays open"*）。 */
  hidden?: boolean;
  /** 🔴 round-108：创建时间（epoch 秒；对齐 Hermes `RosterRow.ui_meta.created`）。
   *  花名册"活动度"取 `max(created, last_active)`——新建的 Agent 还没有消息，
   *  只算 last_active 会让它沉到列表最底并被标"很久没活动"。 */
  created_at?: number | null;
  /** 🔴 round-106：最新一条 **worker 来源**会话（kanban / tool）——对齐 Hermes
   *  `profiles.list` 的 `worker_session`。worker 会话被拒在会话列表之外，所以
   *  必须单独带一路出来，否则 bot 跑 kanban 任务时行上一直显示空闲
   *  （Hermes #90268）。null = 无 worker（旧网关同样省略）。 */
  worker_session?: {
    id: string;
    source: string;
    title: string;
    /** epoch 秒 */
    last_active: number;
  } | null;
  /** 🔴 round-78d：角色描述（Hermes roster 行副行 role——此前后端透传前端未接） */
  description?: string | null;
}

/** 群聊房间事件（bot.rooms.events / bot.room.event 推送） */
export interface BotRoomEvent {
  seq: number;
  event_id: string;
  kind: string;
  actor: { kind: string; id: string; display_name?: string; profile?: string; handle?: string };
  payload: Record<string, unknown>;
  created_at: number;
}

/** 群聊房间身份（bot.rooms.list / create） */
export interface BotRoom {
  room_id: string;
  name: string;
  /** 🔴 round-97：房间图（对齐 Hermes `GroupChat.image`）——256×256 PNG 的
   *  data URL；null/undefined = 无图（渲染通用组织字形）。 */
  image?: string | null;
  /** 🔴 round-110：花名册展示偏好——**置顶**（列表排序优先）。
   *
   *  与 Hermes `GroupChat.pinned` 同名同义：那边前端读它排序
   *  （`roster-pane.tsx:396`），但插件里**没有写点**（`types.ts:180` 原文
   *  "no write site in the plugin today"）——Hermes 预留字段、未做入口，
   *  ELEVE 把它做完整并落库。 */
  pinned?: boolean;
  /** 🔴 round-110：花名册展示偏好——**隐藏**。
   *
   *  ⚠️ Hermes 无对应字段（其 `hidden` 只存在于 Agent 元数据），是我方扩展；
   *  但**与房间记录同源**存储（`bot_rooms` 表），不随浏览器缓存清空。
   *  语义与 Agent 的 hidden 一致：**纯展示**——隐藏的房间照常收发消息、
   *  成员照常发言、@提及照常生效。 */
  hidden?: boolean;
  /** 🔴 round-111：**本地展示顺序**（对齐 Hermes `GroupChat.rosterOrder`，
   *  提交 `9d66e76c5d`——原文 "Local display order, deliberately excluded from
   *  the gateway mirror."）。
   *
   *  `null`/`undefined` = **从未手动排过序** → 保持 pin/activity 原序并落到
   *  同 band 队尾（Hermes 缺省 `Infinity`）。排序与上/下移见 `lib/group-order.ts`。
   *  与 `pinned`/`hidden` 同层落 `bot_rooms` 表（我方刻意偏离 Hermes 的本地
   *  storage），但同样是**纯展示序**：不进房间事件流、不参与跨网关镜像。 */
  roster_order?: number | null;
  /** 🔴 2026-10-24：是否解析 @成员 stop/pause（对齐 Hermes `GroupChat.holdDetection`；
   *  缺省 true = 开启）。关闭后 stop 词只是普通内容，不改 hold 状态。 */
  hold_detection?: boolean;
  members: { member_id: string; profile: string; handle: string; display_name: string }[];
  next_seq: number;
  created_at: number;
  disbanded_at?: number | null;
  /** 🔴 round-95 G3：当前 hold 中的 member_id（**常驻**真值，来自后端
   *  bot_room_holds 表，跨 epoch / 跨刷新存活；对齐 Hermes GroupChat.holds）。
   *  房间内的一次性 room.holds_changed 事件只是"变更流水"，不能当现状用。 */
  holds?: string[];
  /** 🔴 round-95 G6：最后一条消息预览（无消息 = null）。
   *  带作者——Hermes 房间行预览是 `You: …` / `@handle: …`；群聊里没有作者的
   *  预览是歧义的（"这段是谁说的？"）。作者与文本由后端同一次查询取出。 */
  last_message?: {
    text: string;
    /** Unix 秒 */
    created_at: number;
    /** `user` | `member` */
    actor_kind: string;
    /** 成员发言为 handle；用户发言为空串 */
    actor_handle: string;
  } | null;
}

/** Bot 花名册（运行时已注册 profile） */
export async function fetchBotsRoster(): Promise<BotRosterEntry[]> {
  const data = await call('bots_roster', {});
  return Array.isArray(data?.bots) ? data.bots : [];
}

/** ensure 结果：canonical 会话 id + 自动压缩是否暂停（暂停时建议开新话题）。 */
export interface BotChatEnsureResult {
  sessionId: string;
  compressionPaused: boolean;
}

/** 确保 canonical Bot Chat 存在并取 session_id（打开 bot 私聊入口） */
export async function ensureBotChat(profile: string): Promise<BotChatEnsureResult> {
  const data = await call('bot_chat_ensure', { profile });
  return {
    sessionId: data?.session_id || '',
    compressionPaused: data?.compression_paused === true,
  };
}

/**
 * 设置/清除成员 hold（`hold=true` 暂停发言，`false` 恢复）。
 *
 * 🔴 2026-10-23（第三轮 P1）：此前 hold 只能靠聊天指令（`@bob 停一下`）触发，
 * 这是控制面 RPC 的前端封装。`memberIds` 省略/空 = 全房间成员。
 * 返回本次实际变化的 member_id。
 */
export async function setBotRoomHolds(
  roomId: string,
  memberIds: string[] | undefined,
  hold: boolean,
): Promise<string[]> {
  const data = await call('bot_rooms_hold', {
    room_id: roomId,
    member_ids: memberIds,
    hold,
  });
  return Array.isArray(data?.changed) ? (data.changed as string[]) : [];
}

/**
 * 私聊「新话题」：把当前 canonical 轮转为历史（`Bot Chat 话题 #N`，仍可回看），
 * 新建一条空 canonical 并返回其 session_id；压缩产生的 `Bot Chat #N` 仍是当前 canonical。
 *
 * 用于"N 件事不在同一个上下文里说"——单 canonical 会无限累积（实测 284 条 /
 * 17 万 token）；新话题 = 零历史的新会话，DM 落点自动指向它。
 */
export async function newBotChatTopic(profile: string): Promise<string> {
  const data = await call('bot_chat_new_topic', { profile });
  return data?.session_id || '';
}

/**
 * 推进 canonical Bot Chat 的未读水位线（B2，对齐 Hermes `sessions.last_read_at`）。
 * 服务端把水位线设为会话当前 `last_active`；失败静默（本地已先乐观清除）。
 */
export async function markBotChatRead(profile: string): Promise<boolean> {
  const data = await call('bot_chat_mark_read', { profile });
  return Boolean(data?.marked);
}

// ── 🔴 2026-09-08 round-78：远端 bot 链路命令收编（此前组件裸 requestForBot
// 调 WS 方法名 → 两处 P0：方法名错误（get_session_messages ≠ 网关注册名
// session.history）、replicas 走 bridge 无映射死路。领域命令统一加本文件）

/** 远端会话消息（session.history 返回行；与主区消息同形 lite 版） */
export interface RemoteChatMessage {
  id?: string;
  role: string;
  parts?: Array<{ type?: string; text?: string }>;
}

/** 远端会话历史（骑 owner 连接）。🔴 方法名必须是网关 WS 注册名
 * `session.history`——requestForBot 有 route 时字面发送，bridge 的
 * get_session_messages 映射仅 null-route 生效 */

export async function fetchRemoteSessionHistory(
  connId: string,
  sessionId: string,
  limit = 50,
): Promise<RemoteChatMessage[]> {
  const data = await requestForBot<{ messages?: RemoteChatMessage[] }>(
    { connectionId: connId, profile: 'default' },
    'session.history',
    { session_id: sessionId, limit },
    15_000,
  );
  return Array.isArray(data?.messages) ? data.messages : [];
}

// 🔴 阶段2 统一：submitRemotePrompt 已删除——prompt.submit 公共骨架收敛到
// lib/prompt-submit.ts（RemoteBotChatView 直接经 GatewayWsClient 走
// submitPromptViaWs，与单视图/宫格同一 outcome 消费）。

/** 待接管副本房间（bot.rooms.replicas.list；state='replica' 的行可 promote） */
export interface BotRoomReplica {
  room_id: string;
  room_name: string;
  authority_gateway_id: string;
  authority_epoch: number;
  last_ingested_seq: number;
  state: string;
}

export async function fetchBotRoomReplicas(): Promise<BotRoomReplica[]> {
  const data = await call('bot_rooms_replicas_list', {});
  return Array.isArray(data?.replicas) ? data.replicas : [];
}

/** 接管副本房间（显式用户动作；epoch+1 + authority.claimed）
 *
 * 🔴 round-115b：`confirm: true` 与后端门**同批**落地（对齐 Hermes
 * `groups.promote`）——后端已要求调用方断言"旧权威已无法提交"，这里不传会
 * 直接 4118。UI 侧原本就是显式点击（待接管区块的接管按钮），语义一致。 */
export async function promoteBotRoomReplica(roomId: string): Promise<number> {
  const data = await call('bot_rooms_replica_promote', { room_id: roomId, confirm: true });
  return data?.epoch ?? 0;
}

/** 🔴 round-78d：响应成员轮交互房间卡（clarify——oneshot 转交解锁成员
 * agent 的 clarify 工具；approval 卡是裁决不是回答，走 approveBotRoomTask） */
export async function respondBotRoomInteraction(
  requestId: string,
  answer: string,
  coords?: { roomId: string; taskId?: string; executionGeneration?: number },
): Promise<boolean> {
  // 🔴 2026-10-23（P0-2）：带上归属坐标——后端 `room_id + task_id +
  // execution_generation` 与登记值全等才受理（此前只按 request_id，已知 id
  // 即可回答任意房间的卡）。
  const data = await call('bot_rooms_interact_respond', {
    request_id: requestId,
    answer,
    room_id: coords?.roomId,
    task_id: coords?.taskId,
    execution_generation: coords?.executionGeneration ?? 0,
  });
  return data?.ok === true;
}

/** 🔴 round-94：`groups.approve` —— 成员轮执行策略审批卡的一次性裁决。
 * 对齐 Hermes：task_id + execution_generation + request_id **三者全等**才受理
 * （否则后端回 "room approval is no longer pending"）——同一条 command 的
 * 第二次审批是合法重试，身份只能靠 task_id + 代次，不能靠 command。
 * @returns 被裁决的审批条数（0 = 卡已匹配但后端已无对应待审批） */
export async function approveBotRoomTask(params: {
  roomId: string;
  memberId: string;
  taskId: string;
  executionGeneration: number;
  requestId: string;
  choice: 'once' | 'deny' | 'session' | 'always';
}): Promise<number> {
  const data = await call('bot_rooms_approve', {
    room_id: params.roomId,
    member_id: params.memberId,
    task_id: params.taskId,
    execution_generation: params.executionGeneration,
    request_id: params.requestId,
    choice: params.choice,
  });
  return typeof data?.resolved === 'number' ? data.resolved : 0;
}

/** 创建群聊房间（2-6 名 bot）。
 *  🔴 2026-10-24（对齐 Hermes `create_room` 幂等，hosted_rooms.py:857-896）：
 *  调用方携带幂等键 `roomId`（每次打开创建弹层铸一个）——同 id + 同名 +
 *  同成员集合的重试/双击 ⇒ 服务端返回既有房间而非重复建房；缺键 = 服务端
 *  mint 新 id（FRESH room 语义不变）。 */
export async function createBotRoom(
  name: string,
  members: string[],
  image?: string | null,
  roomId?: string,
): Promise<BotRoom> {
  // 缺图/缺幂等键不传键（后端把缺键/空串统一归一为 None，但少传一个键盘面更干净）
  const data = await call('bot_rooms_create', {
    name,
    members,
    ...(image ? { image } : {}),
    ...(roomId ? { room_id: roomId } : {}),
  });
  return data?.room;
}

/** 🔴 round-97：设置/清除房间图（对齐 Hermes `setGroupChatImage`）。
 *  `image = null` = 清除——**必须显式传**（后端把"缺 image 键"判为参数错误，
 *  避免调用方漏参静默清图 = 数据丢失）。 */
export async function setBotRoomImage(roomId: string, image: string | null): Promise<boolean> {
  const data = await call('bot_rooms_image', { room_id: roomId, image });
  return !!data?.event;
}

/** 🔴 round-110：设置房间的花名册展示偏好（置顶 / 隐藏 / 🔴 round-111 手动顺序）。
 *
 *  **至少给一个字段**——全缺后端会拒绝（空写几乎必是漏传参数，静默 no-op
 *  会把 bug 藏起来）。缺键 = 该字段不动（与显式 `false`/`0` 区分）。
 *
 *  与 `setBotRoomImage` 不同，本调用**不产生房间事件**（偏好是纯展示状态，
 *  不进房间历史）⇒ 写后调用方应重拉 `rooms.list` 回灌本地行。 */
export async function setBotRoomPrefs(
  roomId: string,
  patch: { pinned?: boolean; hidden?: boolean; roster_order?: number },
): Promise<BotRoom> {
  const data = await call('bot_rooms_set_prefs', { room_id: roomId, ...patch });
  return data?.room;
}

/** 🔴 2026-10-24：房间 hold 检测开关（对齐 Hermes `setGroupChatHoldDetection`）。
 *  关闭后消息里的 `@成员 stop/pause` 只是普通内容。返回更新后的房间行。 */
export async function setBotRoomHoldDetection(roomId: string, enabled: boolean): Promise<BotRoom> {
  const data = await call('bot_rooms_set_hold_detection', { room_id: roomId, enabled });
  return data?.room;
}

/** 成员历史压缩结果（对齐 Hermes `GroupMemberCompressOutcome` 的单条语义）。 */
export interface BotRoomMemberCompressOutcome {
  member_id: string;
  handle: string;
  /** compressed | skipped | failed */
  status: string;
  summary?: string;
  message?: string;
}

/** 🔴 2026-10-24：压缩某成员的隐藏 plumbing 会话（Hermes `group-compress.ts` #102291）。
 *  超时对齐 Hermes 的 660s（网关压缩在后台提交摘要，30s 会误报超时）。 */
export async function compressBotRoomMember(
  roomId: string,
  memberId: string,
): Promise<BotRoomMemberCompressOutcome> {
  const data = await call(
    'bot_rooms_compress',
    { room_id: roomId, member_id: memberId },
    660_000,
  );
  return data?.outcome;
}

/** 群聊房间列表 */
export async function fetchBotRooms(includeDisbanded = false): Promise<BotRoom[]> {
  const data = await call('bot_rooms_list', { include_disbanded: includeDisbanded });
  return Array.isArray(data?.rooms) ? data.rooms : [];
}

/** 🔴 2026-09-05 round-50：群聊附件（对齐 Hermes group-attachments：
 * image/pdf/file，data 为 dataURL，thumb 为前端降采样缩略图） */
export interface RoomAttachmentDraft {
  name: string;
  kind: 'image' | 'pdf' | 'file';
  thumb?: string;
  data: string;
}

/**
 * `bot.rooms.send` 的回执 = **完整事件行**（`BotRoomEvent` 全字段 + 两个跨线附加键）。
 *
 * 🔴 2026-09-15（前端审查 D2）：后端从 2026-09-14 起就回完整事件行
 * （`rpc_bots.rs::send_event_wire`：RoomEvent 序列化 + `room_id` + `idempotent`），
 * 其注释原话是"此前只回 `{seq, event_id}` ⇒ 客户端既无法判别幂等重放，**也无法把
 * 回执直接并入本地日志**"。前端此前只 `await refresh()` 再拉一次，白等一个往返。
 */
export type BotRoomSendReceipt = BotRoomEvent & {
  room_id?: string;
  /** true = 后端幂等重放（同 `client_event_id` 已落库过，没有新事件产生） */
  idempotent?: boolean;
};

/** 群聊发言（触发后台多 bot 讨论；可携带附件） */
export async function sendBotRoomMessage(
  roomId: string,
  text: string,
  clientEventId?: string,
  attachments?: RoomAttachmentDraft[],
  /** 🔴 round-97：线程内回复框传该线程 id（继续该线程）；主输入框不传 =
   *  开新线程（对齐 Hermes `sendToGroupChat(group, members, text, thread, images)`）。 */
  thread?: string,
): Promise<BotRoomSendReceipt> {
  return call('bot_rooms_send', {
    room_id: roomId,
    text,
    ...(clientEventId ? { client_event_id: clientEventId } : {}),
    ...(attachments?.length ? { attachments } : {}),
    ...(thread ? { thread } : {}),
  });
}

/**
 * 拉取房间事件。两种模式（🔴 2026-09-08 round-76 新增 tail）：
 * - 增量（默认）：`sinceSeq` 之后的最旧一页 —— 实时补齐新事件。
 * - tail：`beforeSeq` 之前的**最新**一页（传 0 = 全房间最新一页）——首屏
 *   "直接看最新"与向上翻历史。返回 `has_more` 表示之前还有更早事件。
 */
export async function fetchBotRoomEvents(
  roomId: string,
  opts: { sinceSeq?: number; beforeSeq?: number; limit?: number } = {},
): Promise<{ events: BotRoomEvent[]; latest_seq: number; has_more: boolean }> {
  const { sinceSeq = 0, beforeSeq, limit = 200 } = opts;
  const data = await call('bot_rooms_events', {
    room_id: roomId,
    since_seq: sinceSeq,
    limit,
    ...(typeof beforeSeq === 'number' ? { before_seq: beforeSeq } : {}),
  });
  return {
    events: Array.isArray(data?.events) ? data.events : [],
    latest_seq: data?.latest_seq ?? 0,
    has_more: !!data?.has_more,
  };
}

/** 权威未决交互 request_id（Hermes groups.state.driver_status.pending_actions）。
 *  只返回带 request_id 的 approval/clarify 动作，retry 任务不属于交互卡。 */
export async function fetchBotRoomPendingInteractionIds(roomId: string): Promise<string[]> {
  const data = await call('bot_rooms_state', { room_id: roomId });
  const actions = data?.driver_status?.pending_actions;
  if (!Array.isArray(actions)) return [];
  return [...new Set(actions
    .map((action: any) => String(action?.request_id || ''))
    .filter(Boolean))];
}

/** 🔴 2026-10-24（对齐 Hermes `group-external-writes.ts` #93813「打开房间时」
 *  sweep）：触发外部写入回填——成员的 `Group: …` 会话里房间引擎之外的写入
 *  （CLI resume / 工具 / routine）以成员名义镜像进房间日志一次。幂等；
 *  fire-and-forget 使用（镜像行经 `bot.room.event` 推送流入视图）。 */
export async function sweepBotRoomExternal(roomId: string): Promise<number> {
  const data = await call('bot_rooms_sweep_external', { room_id: roomId });
  return typeof data?.mirrored === 'number' ? data.mirrored : 0;
}

/** 停止房间在飞讨论（围栏事件） */
export async function stopBotRoom(roomId: string, cancelId?: string): Promise<any> {
  return call('bot_rooms_stop', { room_id: roomId, ...(cancelId ? { cancel_id: cancelId } : {}) });
}

/** 变更房间成员（对齐 Hermes room.members_changed） */
export async function changeBotRoomMembers(roomId: string, add: string[], remove: string[]): Promise<any> {
  return call('bot_rooms_members', { room_id: roomId, add, remove });
}

/** 房间重命名（对齐 Hermes room.renamed） */
export async function renameBotRoom(roomId: string, name: string): Promise<any> {
  return call('bot_rooms_rename', { room_id: roomId, name });
}

/** 解散房间（永久墓碑） */
export async function disbandBotRoom(roomId: string): Promise<any> {
  return call('bot_rooms_disband', { room_id: roomId });
}

/** 🔴 round-79f 跨进程 driver：显式重试 indeterminate 任务（对齐 Hermes
 * groups.retry——"operator accepts at-least-once risk"，人工豁免恢复层
 * 60s 冷却窗；queued/running 不适用、deferred 靠 plan 自然回归） */
export async function retryBotRoomTask(roomId: string, taskId: string): Promise<any> {
  return call('bot_rooms_retry', { room_id: roomId, task_id: taskId });
}

/** 🔴 round-79f：房间未决任务（driver_tasks 簿记首次出网关）——indeterminate
 * 可观察（跨进程接管场景），无未决任务返回空数组 */
export async function fetchBotRoomPendingTask(roomId: string): Promise<PendingRoomTask[]> {
  const res = await call('bot_rooms_tasks', { room_id: roomId });
  return (res?.tasks ?? []) as PendingRoomTask[];
}

export interface PendingRoomTask {
  task_id: string;
  turn_id: string;
  thread_id: string;
  status: string;
  member_id: string | null;
  round_index: number | null;
  // 🔴 round-81：indeterminate_at 字段已随后端列删除（60s 冷却窗退役后零消费）
}

// ====== API Base URL ======

/**
 * 获取动态 API Base URL
 * 桌面模式通过 discoverPort 设置，浏览器模式默认 http://127.0.0.1:3001
 */
export function getApiBase(): string {
  return getHttpBase();
}
