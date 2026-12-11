// Overflow `...` action menus for sidebar agent rows and collapsible group headers.
// Both menus accept a `portalContainer` so they render cleanly above mobile `<dialog>` drawers.
import {
  ArrowDown,
  ArrowUp,
  Check,
  Ellipsis,
  FolderInput,
  FolderPlus,
  Palette as PaletteIcon,
  Pencil,
  Pin,
  PinOff,
  Trash2,
} from 'lucide-react';
import { Menu, MenuContent, MenuItem, MenuLabel, MenuSeparator, MenuTrigger } from '@/components/ui/menu';
import { useI18n } from '@/lib/i18n';
import type { SidebarProject } from '@/lib/queries';
import { cn } from '@/lib/utils';

export function AgentQuickMenu({
  agent,
  categories,
  canMoveUp,
  canMoveDown,
  portalContainer,
  onMoveUp,
  onMoveDown,
  onEditIdentity,
  onPatch,
  onOpenNewGroup,
}: {
  agent: SidebarProject;
  categories: readonly string[];
  canMoveUp: boolean;
  canMoveDown: boolean;
  portalContainer?: HTMLElement | null;
  onMoveUp: () => void;
  onMoveDown: () => void;
  onEditIdentity: (agent: SidebarProject) => void;
  onPatch: (agent: SidebarProject, body: Record<string, unknown>) => Promise<void>;
  onOpenNewGroup: (agent: SidebarProject) => void;
}) {
  const { t } = useI18n();
  return (
    <Menu>
      <MenuTrigger asChild>
        <button
          draggable={false}
          type="button"
          data-agent-actions={agent.id}
          aria-label={t('nav.projectActions', { name: agent.name })}
          onClick={(event) => event.stopPropagation()}
          className={cn(
            'inline-flex size-6 flex-none cursor-pointer items-center justify-center rounded-[var(--radius-v1-xs)] text-[var(--fg-tertiary)] transition-[opacity,background-color,color] duration-100',
            'opacity-0 group-hover/agentrow:opacity-100 group-focus-within/agentrow:opacity-100 focus-visible:opacity-100 data-[state=open]:opacity-100 [@media(hover:none)]:opacity-100',
            'hover:bg-[var(--bg-hover)] hover:text-[var(--fg-primary)]',
          )}
        >
          <Ellipsis className="size-3.5" aria-hidden="true" />
        </button>
      </MenuTrigger>
      <MenuContent container={portalContainer} align="end" side="right" className="min-w-48">
        <MenuItem onSelect={() => onEditIdentity(agent)}>
          <PaletteIcon aria-hidden="true" />
          <span>{t('v1.identity.menuAction')}</span>
        </MenuItem>
        <MenuItem onSelect={() => void onPatch(agent, { pinned: !agent.pinned })}>
          {agent.pinned ? <PinOff aria-hidden="true" /> : <Pin aria-hidden="true" />}
          <span>{agent.pinned ? t('nav.unpinProject') : t('nav.pinProject')}</span>
        </MenuItem>
        <MenuItem disabled={!canMoveUp} onSelect={onMoveUp}>
          <ArrowUp aria-hidden="true" />
          <span>{t('nav.moveProjectUp')}</span>
        </MenuItem>
        <MenuItem disabled={!canMoveDown} onSelect={onMoveDown}>
          <ArrowDown aria-hidden="true" />
          <span>{t('nav.moveProjectDown')}</span>
        </MenuItem>
        <MenuSeparator />
        <MenuLabel>{t('nav.moveCategory')}</MenuLabel>
        {categories.map((cat) => {
          const active = !agent.pinned && agent.category === cat;
          return (
            <MenuItem
              key={cat}
              onSelect={() => {
                if (!active) void onPatch(agent, { category: cat, ...(agent.pinned ? { pinned: false } : {}) });
              }}
            >
              <Check className={cn('size-3.5 flex-none', active ? 'text-[var(--accent)] opacity-100' : 'opacity-0')} aria-hidden="true" />
              <span className="min-w-0 flex-1 truncate">{cat}</span>
            </MenuItem>
          );
        })}
        {agent.category ? (
          <MenuItem onSelect={() => void onPatch(agent, { category: null, ...(agent.pinned ? { pinned: false } : {}) })}>
            <FolderInput aria-hidden="true" />
            <span>{t('nav.clearCategory')}</span>
          </MenuItem>
        ) : null}
        <MenuItem onSelect={() => onOpenNewGroup(agent)}>
          <FolderPlus aria-hidden="true" />
          <span>{t('nav.newCategoryAction')}</span>
        </MenuItem>
      </MenuContent>
    </Menu>
  );
}

export function GroupHeaderMenu({
  category,
  canMoveUp,
  canMoveDown,
  portalContainer,
  onRename,
  onMoveUp,
  onMoveDown,
  onDelete,
}: {
  category: string;
  canMoveUp: boolean;
  canMoveDown: boolean;
  portalContainer?: HTMLElement | null;
  onRename: () => void;
  onMoveUp: () => void;
  onMoveDown: () => void;
  onDelete: () => void;
}) {
  const { t } = useI18n();
  return (
    <Menu>
      <MenuTrigger asChild>
        <button
          draggable={false}
          type="button"
          data-group-actions={category}
          aria-label={t('v1.sidebar.groupActions', { name: category })}
          onClick={(event) => event.stopPropagation()}
          className={cn(
            'inline-flex size-5 flex-none cursor-pointer items-center justify-center rounded-[var(--radius-v1-xs)] text-[var(--fg-tertiary)] transition-[opacity,background-color,color] duration-100',
            'opacity-0 group-hover/grouphead:opacity-100 group-focus-within/grouphead:opacity-100 focus-visible:opacity-100 data-[state=open]:opacity-100 [@media(hover:none)]:opacity-100',
            'hover:bg-[var(--bg-hover)] hover:text-[var(--fg-primary)]',
          )}
        >
          <Ellipsis className="size-3.5" aria-hidden="true" />
        </button>
      </MenuTrigger>
      <MenuContent container={portalContainer} align="end" side="right" className="min-w-44">
        <MenuItem onSelect={onRename}>
          <Pencil aria-hidden="true" />
          <span>{t('v1.sidebar.renameGroup')}</span>
        </MenuItem>
        <MenuItem disabled={!canMoveUp} onSelect={onMoveUp}>
          <ArrowUp aria-hidden="true" />
          <span>{t('v1.sidebar.moveGroupUp')}</span>
        </MenuItem>
        <MenuItem disabled={!canMoveDown} onSelect={onMoveDown}>
          <ArrowDown aria-hidden="true" />
          <span>{t('v1.sidebar.moveGroupDown')}</span>
        </MenuItem>
        <MenuSeparator />
        <MenuItem danger onSelect={onDelete}>
          <Trash2 aria-hidden="true" />
          <span>{t('v1.sidebar.deleteGroup')}</span>
        </MenuItem>
      </MenuContent>
    </Menu>
  );
}
