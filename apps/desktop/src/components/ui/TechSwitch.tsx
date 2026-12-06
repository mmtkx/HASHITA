import * as Switch from '@radix-ui/react-switch';

interface TechSwitchProps {
  checked: boolean;
  onCheckedChange: (checked: boolean) => void;
  disabled?: boolean;
  id?: string;
  label?: string;
}

/**
 * 基于 Radix UI Switch 的机能斜切开关。
 */
export default function TechSwitch({
  checked,
  onCheckedChange,
  disabled = false,
  id,
  label,
}: TechSwitchProps) {
  return (
    <Switch.Root
      id={id}
      checked={checked}
      onCheckedChange={onCheckedChange}
      disabled={disabled}
      aria-label={label}
      className={`clip-chamfer-sm relative inline-flex h-6 w-12 shrink-0 cursor-pointer items-center border transition-colors focus-visible:outline-2 focus-visible:outline-[var(--accent-secondary)] disabled:cursor-not-allowed disabled:opacity-50 ${
        checked
          ? 'border-[var(--accent-secondary)] bg-[var(--accent-secondary-soft)]'
          : 'border-[var(--border-subtle)] bg-[var(--bg-deep)]'
      }`}
    >
      <Switch.Thumb
        className={`clip-chamfer-sm block h-4 w-5 transition-transform duration-150 ${
          checked
            ? 'translate-x-6 bg-[var(--accent-secondary)]'
            : 'translate-x-1 bg-[var(--text-muted)]'
        }`}
      />
    </Switch.Root>
  );
}
