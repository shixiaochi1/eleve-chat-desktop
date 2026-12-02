import { Shield, Zap, Puzzle, Lock, Power, FolderOpen, Brain, Wrench, Plug, MessageCircle, ShieldCheck, Mic, Network, type LucideIcon } from 'lucide-react';
import { cn } from '../../lib/utils';
import { useSettingsDirty } from '../../store/settings-dirty';

interface NavItem {
  id: string;
  label: string;
  icon: LucideIcon;
}

/** 导航项列表（连续平铺，无分组间隔） */
const NAV_ITEMS: NavItem[] = [
  { id: 'providers', label: '服务商', icon: Shield },
  { id: 'models', label: '模型', icon: Zap },
  { id: 'workspace', label: '工作区', icon: FolderOpen },
  { id: 'memory', label: '记忆', icon: Brain },
  { id: 'chat', label: '聊天', icon: MessageCircle },
  { id: 'safety', label: '安全防护', icon: ShieldCheck },
  { id: 'voice', label: '语音', icon: Mic },
  { id: 'mcp', label: 'MCP', icon: Plug },
  { id: 'plugins', label: '插件', icon: Puzzle },
  // 🔴 2026-08-10 网关功能已搬入 LOGO 面板（GatewayPanel），设置里移除重复入口
  { id: 'connection', label: '连接', icon: Network },
  { id: 'security', label: '密钥安全', icon: Lock },
  { id: 'advanced', label: '高级', icon: Wrench },
  { id: 'system', label: '系统', icon: Power },
];

export default function SettingsNav({ activeSection, onSectionChange }: { activeSection: string; onSectionChange: (id: string) => void }) {
  // 🔴 2026-11-13：显式保存页有未落盘改动时，标题旁给一个可见提示
  const dirty = useSettingsDirty();
  return (
    <nav className="flex flex-col px-2.5 pt-6 pb-3">
      {/* 面板标题 */}
      <div className="flex items-center gap-2 px-3 pb-4 text-base font-semibold text-[var(--theme-foreground)]">
        设置
        {dirty && (
          <>
            <span
              className="size-1.5 shrink-0 rounded-full bg-warning"
              title="当前页有未保存的修改"
              aria-hidden="true"
            />
            <span className="sr-only">当前页有未保存的修改</span>
          </>
        )}
      </div>

      <div className="flex flex-col gap-1.5">
        {NAV_ITEMS.map(item => {
          const Icon = item.icon;
          const isActive = activeSection === item.id;
          return (
            <button
              key={item.id}
              className={cn(
                'flex h-8 w-full items-center justify-start gap-2.5 rounded-md px-3 text-sm text-left transition-colors',
                isActive
                  ? 'bg-[var(--theme-accent)] text-[var(--theme-accent-foreground)] font-medium'
                  : 'text-[var(--theme-muted-foreground)] hover:bg-[var(--theme-accent)]/20 hover:text-[var(--theme-foreground)]'
              )}
              onClick={() => onSectionChange(item.id)}
              type="button"
              aria-current={isActive ? 'page' : undefined}
            >
              <Icon size={16} strokeWidth={1.5} className="shrink-0" />
              <span className="truncate">{item.label}</span>
            </button>
          );
        })}
      </div>
    </nav>
  );
}