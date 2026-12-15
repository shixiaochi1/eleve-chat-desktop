/**
 * MCP 设置 — 对齐 Eleve mcp-settings.tsx
 *
 * MCP Server 列表管理：添加/编辑/删除/启用禁用
 * 功能：传输类型标签、**运行状态**、计数、env编辑、JSON编辑器
 *
 * 2026-08-31 卡片 UI 重构：裸行列表 → 统一分组卡片列表（逻辑不变）。
 * 2026-10-30 接入运行状态（`GET /api/mcp/servers`）+ elicitation 收件箱：
 *   - 配置（config.yaml）与运行态是两件事：前者决定"配了什么"，后者决定
 *     "连上没有"。只显示配置的话，用户永远看不出某台服务器已经挂了。
 *   - `parked` 是空闲回收，**工具仍在**，不能画成错误色。
 */
import { useEffect, useState } from 'react';
import { call } from '../../utils/bridge';
import { fetchMcpServers } from '../../utils/api';
import type { McpServerStatus } from '../../utils/api';
import { describeMcpStatus } from '../../utils/mcp-status';
import ElicitationInbox from './ElicitationInbox';
import { notifySuccess, notifyError } from '../../utils/notifications';
import { cn } from '../../lib/utils';
import { Button } from '../ui/button';
import { Input } from '../ui/input';
import { Textarea } from '../ui/textarea';
import { SectionCard, SettingsSaveBar } from './SettingBlocks';
import SettingsLoadFailure from './SettingsLoadFailure';
import {
  Plus, Trash2, ToggleLeft, ToggleRight, RefreshCw,
  Code2, Server, SlidersHorizontal,
} from 'lucide-react';
import McpServerAdvanced from './McpServerAdvanced';

interface MCPServer {
  name: string;
  command: string;
  args: string;
  enabled: boolean;
  url: string;
  /** HTTP 传输细分：http / sse（stdio 时为空） */
  transport: string;
  env: string;
}

interface MCPConfigEntry {
  command?: string;
  args?: string | string[];
  enabled?: boolean;
  url?: string;
  transport?: string;
  env?: unknown;
}

/** `currentProfile` 只影响**运行状态**的归属：MCP 服务器配置是全局的
 * （`config.yaml → mcp_servers`），但"谁采纳了这些连接"是 per-profile 的。
 * 传错 profile 会让每台都显示"未连接"（scope 对不上）。 */
export default function MCPSettings({ currentProfile }: { currentProfile?: string }) {
  const [servers, setServers] = useState<MCPServer[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadFailed, setLoadFailed] = useState(false);
  const [addOpen, setAddOpen] = useState(false);
  // 🔴 2026-11-13：补 url/transport——远程 MCP（HTTP/SSE）此前只能靠 JSON 编辑器手写
  const [newServer, setNewServer] = useState<{ name: string; command: string; args: string; url: string; transport: string; env: string }>({ name: '', command: '', args: '', url: '', transport: 'http', env: '' });
  const [reloading, setReloading] = useState(false);
  // server name → 运行状态（拿不到就保持空：配置页不能因为网关没起来就空屏）
  const [statuses, setStatuses] = useState<Record<string, McpServerStatus>>({});
  const [runtimeReady, setRuntimeReady] = useState(true);
  /** 原始配置条目（高级表单需要未拍平的对象做增量合并） */
  const [rawServers, setRawServers] = useState<Record<string, Record<string, any>>>({});
  /** 当前展开高级配置的服务器名 */
  const [advancedFor, setAdvancedFor] = useState<string | null>(null);

  const [jsonMode, setJsonMode] = useState(false);
  const [jsonContent, setJsonContent] = useState('');

  useEffect(() => {
    loadServers();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [currentProfile]);

  const loadServers = async () => {
    setLoading(true);
    setLoadFailed(false);
    try {
      const cfg = await call('get_config', {});
      const mcpServers = cfg?.mcp_servers || cfg?.mcp?.servers || {};
      const list = Object.entries(mcpServers as Record<string, MCPConfigEntry>).map(([name, conf]) => ({
        name,
        command: conf.command || '',
        args: Array.isArray(conf.args) ? conf.args.join(' ') : (conf.args || ''),
        enabled: conf.enabled !== false,
        url: conf.url || '',
        transport: conf.transport || '',
        env: conf.env ? (typeof conf.env === 'object' ? JSON.stringify(conf.env, null, 2) : String(conf.env)) : '',
      }));
      setServers(list);
      setRawServers(mcpServers as Record<string, Record<string, any>>);
      setJsonContent(JSON.stringify(mcpServers, null, 2));
    } catch {
      setServers([]);
      setRawServers({});
      setLoadFailed(true);
    }
    await loadStatuses();
    setLoading(false);
  };

  /** 运行状态是**次要信息**：取不到就静默降级（不阻塞配置的展示与编辑）。 */
  const loadStatuses = async () => {
    try {
      const data = await fetchMcpServers(currentProfile);
      const map: Record<string, McpServerStatus> = {};
      for (const item of data.servers || []) {
        map[item.name] = item;
      }
      setStatuses(map);
      setRuntimeReady(data.runtime_ready !== false);
    } catch {
      setStatuses({});
      setRuntimeReady(false);
    }
  };

  const handleReload = async () => {
    // 🔴 2026-08-30 消费 approvals.mcp_reload_confirm（对齐 Hermes
    // config_defaults.py L2526 默认 true）：重载前需用户确认。
    // 该开关在「设置 → 安全防护 → MCP 重载确认」配置。
    try {
      const cfg = await call('get_config', {});
      const needConfirm = (cfg?.approvals?.mcp_reload_confirm as boolean | undefined) ?? true;
      if (needConfirm && !window.confirm('确认重载所有 MCP 服务器？运行中的 MCP 连接会重建。')) {
        return;
      }
    } catch {
      // 配置读取失败 → 按默认（需确认）走
      if (!window.confirm('确认重载所有 MCP 服务器？运行中的 MCP 连接会重建。')) {
        return;
      }
    }
    setReloading(true);
    try {
      await call('reload_mcp', {});
      notifySuccess('MCP 服务已重载');
      loadServers();
    } catch (err) {
      notifyError(err, '重载 MCP 失败');
    }
    setReloading(false);
  };

  const getTransportType = (s: { url?: string; command?: string; transport?: string }) => {
    // URL 型细分 http / sse（后端 mcp_servers.<name>.transport）
    if (s.url) return s.transport === 'sse' ? 'sse' : 'http';
    if (s.command) return 'stdio';
    return 'custom';
  };

  const transportLabel = {
    stdio: 'stdio',
    http: 'http',
    sse: 'sse',
    custom: 'custom',
  };

  /** 运行状态徽标（映射逻辑在 `utils/mcp-status.ts`，那里有单测钉住
   * "parked 不是错误"、"failed 优先于 parked" 这两条容易做错的判断）。 */
  const statusBadge = (s: MCPServer) => describeMcpStatus(statuses[s.name], runtimeReady);



  const handleAdd = async () => {
    const name = newServer.name.trim();
    const command = newServer.command.trim();
    const url = newServer.url.trim();
    // 两种传输二选一：stdio 走 command+args，HTTP/SSE 走 url
    if (!name || (!command && !url)) return;
    if (command && url) {
      notifyError(new Error('命令（stdio）与 URL（HTTP/SSE）只能二选一'), '添加失败');
      return;
    }
    try {
      const cfg = await call('get_config', {});
      const mcp: Record<string, any> = cfg?.mcp_servers || {};
      const entry: Record<string, any> = url
        ? { url, transport: newServer.transport || 'http', enabled: true }
        : {
          command,
          args: newServer.args.trim() ? newServer.args.trim().split(/\s+/) : [],
          enabled: true,
        };
      // 解析 env 字段（仅 stdio 子进程环境；HTTP 认证走 headers，不在本表单）
      const envStr = newServer.env.trim();
      if (!url && envStr) {
        try {
          entry.env = JSON.parse(envStr);
        } catch {
          // 尝试 key=value 格式
          const envObj: Record<string, string> = {};
          envStr.split('\n').forEach((line) => {
            const eqIdx = line.indexOf('=');
            if (eqIdx > 0) {
              envObj[line.slice(0, eqIdx).trim()] = line.slice(eqIdx + 1).trim();
            }
          });
          if (Object.keys(envObj).length > 0) entry.env = envObj;
        }
      }
      mcp[name] = entry;
      await call('replace_config', { sections: { mcp_servers: mcp } });
      notifySuccess(`MCP Server "${name}" 已添加`);
      setNewServer({ name: '', command: '', args: '', url: '', transport: 'http', env: '' });
      setAddOpen(false);
      loadServers();
    } catch (err) {
      notifyError(err, '添加 MCP Server 失败');
    }
  };

  const handleDelete = async (name: string) => {
    try {
      const cfg = await call('get_config', {});
      const mcp: Record<string, any> = cfg?.mcp_servers || {};
      delete mcp[name];
      await call('replace_config', { sections: { mcp_servers: mcp } });
      notifySuccess(`MCP Server "${name}" 已删除`);
      loadServers();
    } catch (err) {
      notifyError(err, '删除失败');
    }
  };

  const handleToggle = async (name: string, enabled: boolean) => {
    try {
      const cfg = await call('get_config', {});
      const mcp = cfg?.mcp_servers || {};
      if (mcp[name]) {
        mcp[name].enabled = !enabled;
        await call('replace_config', { sections: { mcp_servers: mcp } });
        loadServers();
      }
    } catch (err) {
      notifyError(err, '切换状态失败');
    }
  };

  const handleSaveJson = async () => {
    try {
      const parsed = JSON.parse(jsonContent);
      await call('replace_config', { sections: { mcp_servers: parsed } });
      notifySuccess('MCP 配置已通过 JSON 更新');
      setJsonMode(false);
      loadServers();
    } catch (err) {
      notifyError(err, 'JSON 格式错误');
    }
  };

  if (loading) return <div className="px-3 py-2 text-xs text-muted-foreground/70">加载中…</div>;

  return (
    <div className="max-w-2xl">
      {/* 服务器请求用户输入的待办（无待办时不占版面） */}
      <ElicitationInbox />
      {loadFailed && <SettingsLoadFailure onRetry={() => void loadServers()} />}
      <SectionCard
        icon={Server}
        title="MCP Server"
        desc="管理 Model Context Protocol 服务器连接"
        headerTrailing={
          <div className="flex shrink-0 items-center gap-2">
            <span className="inline-flex items-center rounded-full bg-primary/10 px-2 py-0.5 text-[10px] font-medium text-primary">
              {loadFailed ? '读取失败' : `${servers.length} 已配置`}
            </span>
            <Button variant="ghost" size="icon-xs" onClick={handleReload} disabled={reloading} title="重载所有 MCP">
              <RefreshCw size={14} className={reloading ? 'animate-spin' : ''} />
            </Button>
            <Button
              variant="ghost"
              size="icon-xs"
              onClick={() => setJsonMode(!jsonMode)}
              title={jsonMode ? '返回普通模式' : 'JSON 编辑器'}
              className={jsonMode ? 'text-primary' : ''}
            >
              <Code2 size={14} />
            </Button>
          </div>
        }
      >
        {jsonMode ? (
          <div className="p-3.5">
            <label className="mb-1.5 block text-[13px] font-medium leading-snug text-foreground">完整 MCP 配置 (JSON)</label>
            <Textarea
              className="min-h-[200px] font-mono text-xs resize-y whitespace-pre overflow-auto"
              value={jsonContent}
              onChange={(e) => setJsonContent(e.target.value)}
            />
            <div className="mt-3 flex gap-2">
              <Button variant="default" size="sm" className="flex-1" onClick={handleSaveJson}>
                保存 JSON
              </Button>
              <Button variant="outline" size="sm" className="flex-1" onClick={() => setJsonMode(false)}>
                取消
              </Button>
            </div>
          </div>
        ) : loadFailed ? (
          <div className="px-4 py-6 text-center">
            <p className="text-xs text-muted-foreground">暂无法显示 MCP Server 配置，请重试读取。</p>
          </div>
        ) : servers.length === 0 ? (
          <div className="px-4 py-6 text-center">
            <p className="text-xs text-muted-foreground">暂无 MCP Server</p>
            <p className="mt-1 text-xs text-muted-foreground/70">点击下方「添加 MCP Server」创建第一个连接</p>
          </div>
        ) : (
          /* Server 列表（行间 hairline 分隔 + hover 反馈） */
          <>
            {servers.map((s) => {
              const ttype = getTransportType(s);
              const expanded = advancedFor === s.name;
              return (
                <div key={s.name}>
                <div className="flex items-center gap-3 px-3.5 py-2.5 transition-colors hover:bg-[var(--ui-row-hover-background)]">
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-1.5">
                      <span className="text-[13px] font-medium text-foreground">{s.name}</span>
                      {/* Transport 类型标签 */}
                      <span className={cn(
                        'inline-flex items-center rounded-full px-2 py-0.5 text-[10px] font-medium',
                        ttype === 'stdio' && 'bg-success/10 text-success',
                        ttype === 'http' && 'bg-info/10 text-info',
                        ttype === 'sse' && 'bg-info/10 text-info',
                        ttype === 'custom' && 'bg-muted-foreground/10 text-muted-foreground',
                      )}>
                        {transportLabel[ttype]}
                      </span>
                      {/* 运行状态：与 transport（静态属性）分开，避免"配的是 stdio 所以是绿的" */}
                      {(() => {
                        const badge = statusBadge(s);
                        return (
                          <span
                            title={badge.title}
                            className={cn(
                              'inline-flex items-center rounded-full px-2 py-0.5 text-[10px] font-medium',
                              badge.cls,
                            )}
                          >
                            {badge.text}
                          </span>
                        );
                      })()}
                    </div>
                    <div className="mt-0.5 truncate font-mono text-[11px] text-muted-foreground/70">
                      {/* HTTP/SSE 型显示 URL（此前只渲染 command+args → 远程服务器整行为空） */}
                      {s.url || `${s.command} ${s.args}`}
                    </div>
                    {s.env && (
                      <div className="mt-0.5 truncate text-[10px] text-muted-foreground/50">
                        env: {s.env.length > 40 ? s.env.slice(0, 40) + '…' : s.env}
                      </div>
                    )}
                  </div>
                  <Button
                    variant="ghost"
                    size="icon-xs"
                    onClick={() => handleToggle(s.name, s.enabled)}
                    title={s.enabled ? '已启用' : '已禁用'}
                    className={s.enabled ? 'text-primary' : 'text-muted-foreground/60'}
                  >
                    {s.enabled ? <ToggleRight size={18} /> : <ToggleLeft size={18} />}
                  </Button>
                  <Button
                    variant="ghost"
                    size="icon-xs"
                    onClick={() => setAdvancedFor(expanded ? null : s.name)}
                    title={expanded ? '收起高级配置' : '高级配置（lazy / 过滤 / sampling / elicitation）'}
                    className={expanded ? 'text-primary' : 'text-muted-foreground/60'}
                  >
                    <SlidersHorizontal size={14} />
                  </Button>
                  <Button variant="ghost" size="icon-xs" onClick={() => handleDelete(s.name)} title="删除">
                    <Trash2 size={14} className="text-destructive" />
                  </Button>
                </div>
                {expanded && rawServers[s.name] && (
                  <McpServerAdvanced
                    name={s.name}
                    entry={rawServers[s.name]}
                    onSaved={() => {
                      setAdvancedFor(null);
                      loadServers();
                    }}
                    onCancel={() => setAdvancedFor(null)}
                  />
                )}
                </div>
              );
            })}
          </>
        )}
      </SectionCard>

      {/* 添加表单 / 添加入口（虚线卡，与「添加服务商」同语言） */}
      {addOpen ? (
        <div className="rounded-xl border border-[var(--ui-stroke-tertiary)] bg-card shadow-xs p-3.5 space-y-3">
          <div className="grid gap-1.5">
            <label className="block text-[13px] font-medium leading-snug text-foreground">名称</label>
            <Input className="h-8 text-xs" value={newServer.name} onChange={(e) => setNewServer({ ...newServer, name: e.target.value })} placeholder="my-server" />
          </div>
          <div className="grid gap-1.5">
            <label className="block text-[13px] font-medium leading-snug text-foreground">命令（stdio）</label>
            <Input className="h-8 text-xs" value={newServer.command} onChange={(e) => setNewServer({ ...newServer, command: e.target.value })} placeholder="npx @example/mcp-server" />
          </div>
          <div className="grid gap-1.5">
            <label className="block text-[13px] font-medium leading-snug text-foreground">URL（HTTP / SSE，与上方命令二选一）</label>
            <div className="flex gap-2">
              <Input
                className="h-8 flex-1 text-xs font-mono"
                value={newServer.url}
                onChange={(e) => setNewServer({ ...newServer, url: e.target.value })}
                placeholder="https://example.com/mcp"
              />
              <select
                className="h-8 shrink-0 rounded-md border border-input bg-transparent px-2 text-xs text-foreground shadow-xs outline-none"
                value={newServer.transport}
                onChange={(e) => setNewServer({ ...newServer, transport: e.target.value })}
                title="传输类型（仅 URL 模式生效）"
              >
                <option value="http">http</option>
                <option value="sse">sse</option>
              </select>
            </div>
          </div>
          <div className="grid gap-1.5">
            <label className="block text-[13px] font-medium leading-snug text-foreground">参数 (空格分隔，仅 stdio)</label>
            <Input className="h-8 text-xs" value={newServer.args} onChange={(e) => setNewServer({ ...newServer, args: e.target.value })} placeholder="--port 3000" />
          </div>
          <div className="grid gap-1.5">
            <label className="block text-[13px] font-medium leading-snug text-foreground">环境变量（仅 stdio；JSON 或 key=value 每行一个）</label>
            <Textarea
              className="min-h-[60px] font-mono text-xs resize-y disabled:opacity-50"
              value={newServer.env}
              onChange={(e) => setNewServer({ ...newServer, env: e.target.value })}
              placeholder='{"KEY": "value"} 或\nKEY=value'
              disabled={!!newServer.url.trim()}
            />
          </div>
          <SettingsSaveBar>
            <Button variant="outline" size="sm" onClick={() => setAddOpen(false)}>取消</Button>
            <Button
              variant="default"
              size="sm"
              onClick={handleAdd}
              disabled={!newServer.name.trim() || (!newServer.command.trim() && !newServer.url.trim())}
            >
              添加
            </Button>
          </SettingsSaveBar>
        </div>
      ) : (
        !jsonMode && (
          <button
            type="button"
            className="grid min-h-[3.25rem] w-full cursor-pointer place-items-center rounded-xl border border-dashed border-[var(--ui-stroke-tertiary)] bg-transparent text-muted-foreground transition-colors hover:border-foreground/30 hover:bg-accent/30 hover:text-foreground"
            onClick={() => setAddOpen(true)}
          >
            <span className="flex items-center gap-1.5 text-xs font-medium">
              <Plus size={14} strokeWidth={2} /> 添加 MCP Server
            </span>
          </button>
        )
      )}
    </div>
  );
}
