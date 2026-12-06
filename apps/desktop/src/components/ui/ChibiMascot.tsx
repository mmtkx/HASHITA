import type { ReactNode } from 'react';

export type MascotMood = 'empty' | 'search' | 'sync' | 'config';

interface ChibiMascotProps {
  mood?: MascotMood;
  title: string;
  description: string;
  codeTag?: string;
  action?: ReactNode;
}

/**
 * 原生矢量 Q 版看板娘「ハシタ (Hashita-chan)」与空状态组件。
 * 纯内联 SVG 绘制，无需任何外部图床，100% 满足 CSP 与离线要求。
 */
export default function ChibiMascot({
  mood = 'empty',
  title,
  description,
  codeTag = 'UNIT // HASHITA-00',
  action,
}: ChibiMascotProps) {
  const accentFace =
    mood === 'search'
      ? 'var(--accent-tertiary)'
      : mood === 'sync'
        ? 'var(--accent-secondary)'
        : 'var(--accent-primary)';

  return (
    <div className="clip-chamfer-lg relative overflow-hidden border border-[var(--border-subtle)] bg-[var(--bg-panel)] p-8">
      <div className="hashita-stripes pointer-events-none absolute inset-y-0 right-0 w-32 opacity-30" />
      <div className="relative z-10 flex flex-col items-center gap-6 text-center md:flex-row md:text-left">
        <div className="relative shrink-0">
          <svg
            width="132"
            height="132"
            viewBox="0 0 132 132"
            fill="none"
            aria-hidden="true"
            className="drop-shadow-lg"
          >
            {/* 机能几何光环 */}
            <polygon
              points="66,4 122,34 122,98 66,128 10,98 10,34"
              fill="var(--bg-void)"
              stroke="var(--accent-secondary)"
              strokeWidth="1.5"
              strokeDasharray="6 3"
            />
            {/* 狐耳机能发饰 */}
            <polygon points="30,44 22,16 50,32" fill="var(--accent-primary)" />
            <polygon points="33,40 27,23 45,34" fill="var(--mascot-ink)" />
            <polygon points="102,44 110,16 82,32" fill="var(--accent-secondary)" />
            <polygon points="99,40 105,23 87,34" fill="var(--mascot-ink)" />

            {/* 后发轮廓 */}
            <path
              d="M28 58 C26 32, 106 32, 104 58 L108 92 L92 100 L40 100 L24 92 Z"
              fill="var(--bg-surface)"
              stroke="var(--mascot-ink)"
              strokeWidth="1.8"
            />

            {/* 脸部 */}
            <rect
              x="38"
              y="44"
              width="56"
              height="46"
              rx="18"
              fill="var(--mascot-skin)"
              stroke="var(--mascot-ink)"
              strokeWidth="1.5"
            />

            {/* 机能护目镜 */}
            <polygon
              points="34,36 98,36 102,46 30,46"
              fill="var(--mascot-ink)"
              stroke={accentFace}
              strokeWidth="1.6"
            />
            <rect x="44" y="39" width="16" height="4" fill="var(--accent-primary)" />
            <rect x="72" y="39" width="16" height="4" fill="var(--accent-secondary)" />

            {/* 刘海 */}
            <path
              d="M36 46 L48 58 L54 46 L66 60 L78 46 L86 57 L96 46"
              fill="var(--bg-surface)"
              stroke="var(--mascot-ink)"
              strokeWidth="1.2"
            />

            {/* 眼睛（按情绪切换） */}
            {mood === 'search' ? (
              <>
                <circle cx="52" cy="68" r="4.5" fill="var(--mascot-ink)" />
                <circle cx="51" cy="66.5" r="1.5" fill="var(--mascot-glint)" />
                <path
                  d="M74 68 L84 68"
                  stroke="var(--mascot-ink)"
                  strokeWidth="3"
                  strokeLinecap="round"
                />
              </>
            ) : mood === 'config' ? (
              <>
                <path
                  d="M46 68 Q52 63 58 68"
                  stroke="var(--mascot-ink)"
                  strokeWidth="2.8"
                  strokeLinecap="round"
                />
                <path
                  d="M74 68 Q80 63 86 68"
                  stroke="var(--mascot-ink)"
                  strokeWidth="2.8"
                  strokeLinecap="round"
                />
              </>
            ) : (
              <>
                <ellipse cx="52" cy="68" rx="4.6" ry="5.6" fill="var(--mascot-ink)" />
                <circle cx="50.5" cy="66" r="1.8" fill="var(--accent-primary)" />
                <ellipse cx="80" cy="68" rx="4.6" ry="5.6" fill="var(--mascot-ink)" />
                <circle cx="78.5" cy="66" r="1.8" fill="var(--accent-secondary)" />
              </>
            )}

            {/* 腮红与猫嘴 */}
            <ellipse cx="44" cy="75" rx="4" ry="2" fill="var(--accent-primary)" opacity="0.45" />
            <ellipse cx="88" cy="75" rx="4" ry="2" fill="var(--accent-primary)" opacity="0.45" />
            <path
              d="M61 77 Q63.5 80 66 77 Q68.5 80 71 77"
              stroke="var(--mascot-ink)"
              strokeWidth="1.8"
              strokeLinecap="round"
            />

            {/* 机能领口 */}
            <polygon
              points="46,94 86,94 94,114 38,114"
              fill="var(--accent-primary)"
              stroke="var(--mascot-ink)"
              strokeWidth="1.5"
            />
            <polygon points="56,94 76,94 70,114 62,114" fill="var(--accent-secondary)" />
          </svg>
        </div>

        <div className="flex-1 space-y-2">
          <div className="font-mono-tech inline-flex items-center gap-2 text-[11px] font-bold tracking-[0.2em] text-[var(--accent-secondary)] uppercase">
            <span className="h-2 w-2 bg-[var(--accent-primary)]" />
            {codeTag}
          </div>
          <h3 className="font-display text-xl font-extrabold tracking-wide text-[var(--text-primary)]">
            {title}
          </h3>
          <p className="max-w-xl text-sm leading-relaxed text-[var(--text-muted)]">{description}</p>
          {action && <div className="pt-2">{action}</div>}
        </div>
      </div>
    </div>
  );
}
