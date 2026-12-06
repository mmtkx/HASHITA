import * as Dialog from '@radix-ui/react-dialog';
import { X } from 'lucide-react';
import type { ReactNode } from 'react';

import ChamferBox from './ChamferBox';

interface TechModalProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  subtitle?: string;
  tag?: string;
  wide?: boolean;
  tone?: 'surface' | 'primary' | 'clash' | 'danger';
  disableClose?: boolean;
  children: ReactNode;
}

/**
 * 基于 Radix UI Dialog 无样式原语的异形斜切模态框：
 * 提供完整键盘 Esc 关闭、焦点陷阱与 aria 无障碍支持。
 */
export default function TechModal({
  open,
  onOpenChange,
  title,
  subtitle,
  tag = 'DIALOG // 01',
  wide = false,
  tone = 'clash',
  disableClose = false,
  children,
}: TechModalProps) {
  return (
    <Dialog.Root
      open={open}
      onOpenChange={(next) => {
        if (!disableClose) onOpenChange(next);
      }}
    >
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-50 bg-[color-mix(in_oklch,black_70%,var(--bg-void)_30%)] backdrop-blur-sm" />
        <Dialog.Content
          onEscapeKeyDown={(event) => {
            if (disableClose) event.preventDefault();
          }}
          onPointerDownOutside={(event) => {
            if (disableClose) event.preventDefault();
          }}
          className={`fixed top-1/2 left-1/2 z-50 w-[92vw] -translate-x-1/2 -translate-y-1/2 focus:outline-none ${
            wide ? 'max-w-2xl' : 'max-w-lg'
          }`}
        >
          <ChamferBox
            cut="lg"
            tone={tone}
            cornerTicks
            className="shadow-2xl"
            innerClassName="p-5 max-h-[85vh] flex flex-col gap-4"
          >
            <div className="flex items-start justify-between gap-4 border-b border-[var(--border-subtle)] pb-3">
              <div className="min-w-0">
                <div className="font-mono-tech mb-1 flex items-center gap-2 text-[10px] font-bold tracking-[0.2em] text-[var(--accent-secondary)] uppercase">
                  <span className="inline-block h-1.5 w-1.5 bg-[var(--accent-primary)]" />
                  {tag}
                </div>
                <Dialog.Title className="font-display truncate text-lg font-extrabold tracking-wide text-[var(--text-primary)]">
                  {title}
                </Dialog.Title>
                {subtitle ? (
                  <Dialog.Description className="mt-0.5 text-xs text-[var(--text-muted)]">
                    {subtitle}
                  </Dialog.Description>
                ) : (
                  <Dialog.Description className="sr-only">{title}</Dialog.Description>
                )}
              </div>
              <Dialog.Close asChild>
                <button
                  type="button"
                  disabled={disableClose}
                  aria-label="关闭弹窗"
                  className="clip-chamfer-sm flex h-8 w-8 shrink-0 items-center justify-center border border-[var(--border-subtle)] bg-[var(--bg-panel)] text-[var(--text-muted)] transition hover:border-[var(--accent-primary)] hover:text-[var(--accent-primary)] disabled:opacity-40"
                >
                  <X className="h-4 w-4" />
                </button>
              </Dialog.Close>
            </div>
            <div className="min-h-0 flex-1 overflow-y-auto pr-1">{children}</div>
          </ChamferBox>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
