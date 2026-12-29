import { WikiWorkspace } from '../wiki/WikiWorkspace.tsx'

export function WikiAdminPage() {
  return (
    <div
      style={{ containerType: 'inline-size' }}
      className="min-h-[540px] w-full rounded-card border border-border bg-canvas"
    >
      <WikiWorkspace defaultManageOpen />
    </div>
  )
}

export default WikiAdminPage
