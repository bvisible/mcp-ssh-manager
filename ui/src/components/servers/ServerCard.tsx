import { useState, useCallback } from 'react'
import { Monitor, FolderOpen, Terminal, Pencil, Trash2, ShieldCheck } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { cn } from '@/lib/utils'
import { Button } from '@/components/ui/button'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import {
  AlertDialog,
  AlertDialogContent,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogCancel,
  AlertDialogAction
} from '@/components/ui/alert-dialog'
import type { ServerConfig } from '@/types/electron'
import { useWorkspaceStore } from '@/stores/workspace.store'
import { generateId } from '@/lib/utils'
import { tr, useLocale } from '@/lib/i18n'

interface ServerCardProps {
  server: ServerConfig
  viewMode: 'grid' | 'list'
  onEdit: (server: ServerConfig) => void
  onDelete: (server: ServerConfig) => void
}

export function ServerCard({ server, viewMode, onEdit, onDelete }: ServerCardProps) {
  useLocale();
  const { t } = useTranslation()
  const { addTab, activateTab } = useWorkspaceStore()
  const [dupDialog, setDupDialog] = useState<{
    type: 'dual-browser' | 'ssh-terminal'
    existingId: string
  } | null>(null)

  // Connection status selectors (individual selectors avoid unnecessary re-renders)
  const hasBrowser = useWorkspaceStore((s) =>
    s.tabs.some((t) => t.serverId === server.id && t.type === 'dual-browser')
  )
  const hasTerminal = useWorkspaceStore((s) =>
    s.tabs.some((t) => t.serverId === server.id && t.type === 'ssh-terminal')
  )
  const browserTabId = useWorkspaceStore(
    (s) => s.tabs.find((t) => t.serverId === server.id && t.type === 'dual-browser')?.id
  )
  const terminalTabId = useWorkspaceStore(
    (s) => s.tabs.find((t) => t.serverId === server.id && t.type === 'ssh-terminal')?.id
  )
  const isConnected = hasBrowser || hasTerminal

  const openOrPrompt = useCallback(
    (type: 'dual-browser' | 'ssh-terminal') => {
      const existingId = type === 'dual-browser' ? browserTabId : terminalTabId
      if (existingId) {
        setDupDialog({ type, existingId })
      } else {
        addTab({
          id: generateId(),
          type,
          title: server.name,
          serverId: server.id
        })
      }
    },
    [browserTabId, terminalTabId, server.name, server.id, addTab]
  )

  const openFileBrowser = useCallback(() => openOrPrompt('dual-browser'), [openOrPrompt])
  const openSshTerminal = useCallback(() => openOrPrompt('ssh-terminal'), [openOrPrompt])

  const dupDialogLabel =
    dupDialog?.type === 'dual-browser' ? t('actions.browse') : t('actions.connect')

  const handleGoExisting = useCallback(() => {
    if (dupDialog) activateTab(dupDialog.existingId)
    setDupDialog(null)
  }, [dupDialog, activateTab])

  const handleOpenNew = useCallback(() => {
    if (dupDialog) {
      // Bypass store dedup by adding directly
      const { tabs } = useWorkspaceStore.getState()
      const newTab = {
        id: generateId(),
        type: dupDialog.type,
        title: server.name,
        serverId: server.id,
        closable: true as const
      }
      useWorkspaceStore.setState({ tabs: [...tabs, newTab], activeTabId: newTab.id })
    }
    setDupDialog(null)
  }, [dupDialog, server.name, server.id])

  const dialogEl = (
    <AlertDialog open={!!dupDialog} onOpenChange={(open) => !open && setDupDialog(null)}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>{t('servers.dupDialog.title')}</AlertDialogTitle>
          <AlertDialogDescription>
            {t('servers.dupDialog.description', { name: server.name, type: dupDialogLabel })}
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>{t('actions.cancel')}</AlertDialogCancel>
          <AlertDialogAction onClick={handleGoExisting}>
            {t('servers.dupDialog.goExisting')}
          </AlertDialogAction>
          <AlertDialogAction onClick={handleOpenNew}>
            {t('servers.dupDialog.openNew')}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )

  // What is open on this machine, in words: two green glyphs in a corner
  // said the same thing to somebody who already knew what they meant.
  const openLabel = hasBrowser && hasTerminal ? tr("files and shell open") : hasBrowser ? tr("files open") : tr("shell open")
  const address = `${server.username}@${server.host}`

  if (viewMode === 'list') {
    return (
      <>
        <div
          data-server={server.name}
          className={cn(
            'flex items-center gap-3 border-b border-border-subtle px-4 py-2.5 transition-colors last:border-b-0',
            'hover:bg-card-hover'
          )}
        >
          <span
            aria-hidden="true"
            className={cn('h-2 w-2 shrink-0 rounded-full', isConnected ? 'bg-success' : 'bg-border')}
          />
          {/* The name and the address give way in a narrow window, so that the actions never do. */}
          <span title={server.name} className="w-[160px] min-w-20 truncate text-sm font-bold text-foreground">
            {server.name}
          </span>
          <span title={address} className="w-[220px] min-w-0 truncate font-mono text-xs text-muted-foreground">
            {address}
          </span>
          <span className="min-w-0 flex-1 truncate font-mono text-xs text-muted-foreground">
            {server.defaultDirectory || ''}
          </span>

          <ServerProtection server={server} />
          {isConnected && (
            <span className="shrink-0 text-xs font-bold text-success">{openLabel}</span>
          )}

          {/* Always there: shown on hover only, they were found by nobody who was not already pointing at them. */}
          <div className="flex shrink-0 items-center gap-0.5">
            <ActionButton action="files" icon={FolderOpen} tooltip={t('actions.browse')} onClick={openFileBrowser} />
            <ActionButton action="shell" icon={Terminal} tooltip={t('actions.connect')} onClick={openSshTerminal} />
            <ActionButton action="edit" icon={Pencil} tooltip={t('actions.edit')} onClick={() => onEdit(server)} />
            <ActionButton action="delete" icon={Trash2} tooltip={t('actions.delete')} onClick={() => onDelete(server)} variant="destructive" />
          </div>
        </div>
        {dialogEl}
      </>
    )
  }

  // Grid mode (default). The actions are labelled buttons, always visible, editing and deleting included:
  // two unlabelled glyphs that appeared on hover were the main thing a card is
  // for, and the least discoverable thing on it.
  return (
    <>
      <article
        data-server={server.name}
        className={cn(
          'flex min-w-0 flex-col gap-2.5 rounded-xl border border-border bg-card p-4 transition-shadow',
          'hover:shadow-card-hover'
        )}
      >
        <div className="flex items-center gap-2">
          <span
            aria-hidden="true"
            className={cn('h-2 w-2 shrink-0 rounded-full', isConnected ? 'bg-success' : 'bg-border')}
          />
          <h3 className="min-w-0 flex-1 truncate text-[15px] font-bold text-foreground">{server.name}</h3>
          {isConnected && (
            <span className="shrink-0 text-xs font-bold text-success">{openLabel}</span>
          )}
        </div>
        <p className="truncate font-mono text-[12.5px] text-muted-foreground" title={address}>
          {address}
          {server.defaultDirectory && <> · {server.defaultDirectory}</>}
        </p>

        <ServerProtection server={server} />

        <div className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-1">
          <Button data-action="files" variant="outline" size="sm" aria-label={t('actions.browse')} onClick={openFileBrowser}>
            <FolderOpen className="h-3.5 w-3.5" />{tr("Files")}</Button>
          <Button data-action="shell" variant="outline" size="sm" aria-label={tr("Open a shell")} onClick={openSshTerminal}>
            <Terminal className="h-3.5 w-3.5" />{tr("Shell")}</Button>
          <div className="flex items-center">
            <Button data-action="edit" variant="ghost" size="sm" className="h-7 px-2 text-muted-foreground" onClick={() => onEdit(server)}>
              {t('actions.edit')}</Button>
            <Button data-action="delete" variant="ghost" size="sm" className="h-7 px-2 text-muted-foreground hover:bg-destructive-light hover:text-destructive"
              onClick={() => onDelete(server)}>{t('actions.delete')}</Button>
          </div>
        </div>
      </article>
      {dialogEl}
    </>
  )
}

/**
 * How far an agent may go on this machine. The neutral case looks neutral and
 * every departure from it has its own colour — read-only in blue, restricted
 * in amber, approval in the accent — so a production box that asks before it
 * acts is recognisable across the room.
 */
function ServerProtection({ server }: { server: ServerConfig }) {
  useLocale();
  const approval = server.approval ?? 'never';
  const chip = 'inline-flex h-6 min-w-0 items-center gap-1 rounded-md px-2 text-xs whitespace-nowrap'
  const asks = approval === 'always' ? tr("Approval: every request") : approval === 'except-reads' ? tr("Approval: all but reads") : tr("Approval: destructive")
  // In a narrow row it gives way after the address, never by breaking a line out of its colour.
  return <div className="flex min-w-0 shrink-[0.3] flex-wrap items-center gap-1.5">
    {server.mode === 'restricted'
      ? <span data-protection className={cn(chip, 'bg-warning-light font-bold text-warning')}>{server.strictReads ? tr("Restricted to reads") : tr("Restricted")}</span>
      : server.mode === 'readonly' || server.strictReads
        ? <span data-protection className={cn(chip, 'bg-info-light font-bold text-info')}>{server.strictReads ? tr("Strict read only") : tr("Read only")}</span>
        : <span data-protection className={cn(chip, 'border border-border text-muted-foreground')}>{tr("Unrestricted")}</span>}
    {approval === 'never'
      ? <span data-protection className={cn(chip, 'border border-border text-muted-foreground')}>{tr("Approval off")}</span>
      : <span data-protection title={asks} className={cn(chip, 'bg-accent font-bold text-accent-foreground')}>
        <ShieldCheck className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
        <span className="truncate">{asks}</span>
      </span>}
  </div>;
}

// Shared action button component
function ActionButton({
  action,
  icon: Icon,
  tooltip,
  onClick,
  variant
}: {
  action: string
  icon: typeof Monitor
  tooltip: string
  onClick: () => void
  variant?: 'destructive'
}) {
  useLocale();
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <button
          // The tooltip is the only label these carry, and a tooltip is not read
          // by a screen reader or reachable by keyboard — without this the
          // buttons announce as nothing at all.
          aria-label={tooltip}
          data-action={action}
          onClick={(e) => {
            e.stopPropagation()
            onClick()
          }}
          className={cn(
            'flex h-8 w-8 items-center justify-center rounded-md transition-colors',
            variant === 'destructive'
              ? 'text-destructive hover:bg-destructive/10'
              : 'text-muted-foreground hover:bg-secondary hover:text-foreground'
          )}
        >
          <Icon className="h-4 w-4" />
        </button>
      </TooltipTrigger>
      <TooltipContent>{tooltip}</TooltipContent>
    </Tooltip>
  )
}
