import { AlertTriangle } from 'lucide-react';

/** 配置读取失败提示：阻断保存，避免用默认值覆盖未读到的真实配置。 */
export default function SettingsLoadFailure({ onRetry }: { onRetry?: () => void }) {
  return (
    <div role="alert" className="mb-4 flex items-start gap-2 rounded-lg border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive">
      <AlertTriangle size={14} className="mt-0.5 shrink-0" />
      <span className="min-w-0 flex-1">无法读取现有配置，已禁止保存以免覆盖已有设置。</span>
      {onRetry && (
        <button type="button" className="shrink-0 underline underline-offset-2" onClick={onRetry}>
          重试
        </button>
      )}
    </div>
  );
}
