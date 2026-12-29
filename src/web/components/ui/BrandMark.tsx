import { cn } from './primitives.tsx'

export function TychoLogo({
  size = 22,
  className,
}: {
  size?: number
  className?: string
}) {
  return (
    <svg
      data-testid="tycho-logo"
      width={size}
      height={size}
      viewBox="0 0 100 100"
      fill="none"
      aria-hidden="true"
      className={cn('inline-block shrink-0', className)}
    >
      <rect width="100" height="100" rx="21" fill="var(--accent)" />
      <path
        d="M24 33h52M50 33v41"
        stroke="var(--ink-on-accent)"
        strokeWidth="9"
        strokeLinecap="round"
      />
      <circle
        cx="74"
        cy="60"
        r="7"
        fill="var(--ink-on-accent)"
        style={{ fill: 'color-mix(in oklab, var(--ink-on-accent) 78%, var(--accent))' }}
      />
    </svg>
  )
}
