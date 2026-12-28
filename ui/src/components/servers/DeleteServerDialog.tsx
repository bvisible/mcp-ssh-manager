/**
 * The question asked before a server is deleted.
 *
 * It also says what a deletion does not do. The vault is one of the places a server is declared in:
 * a .env that still has it brings it back to the agents, with what that file says and without the
 * approval set here, while this screen no longer shows it.
 */
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription,
  AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import { migration, type ServerConfig } from '@/lib/api';
import { tr, useLocale } from '@/lib/i18n';
import { useServersStore } from '@/stores/servers.store';

export function DeleteServerDialog({ server, onClose }: { server: ServerConfig; onClose: () => void }) {
  useLocale();
  const { t } = useTranslation();
  const remove = useServersStore(state => state.remove);
  const [warning, setWarning] = useState<string | null>(null);
  // Nothing can be deleted before the files were looked at: the answer may depend on it.
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let current = true;
    const unknown = () => tr('Could not check whether a configuration file still declares this server.');
    migration.state()
      .then(({ declared }) => {
        if (!declared) return unknown();
        if (!Object.hasOwn(declared, server.name)) return null;
        return tr('{{place}} still declares this server. Your agents will keep reaching it, with the settings found there and without approval. Remove it there too to cut it off.',
          { place: declared[server.name] ?? tr('The environment of the engine') });
      })
      .catch(unknown)
      .then(text => { if (current) { setWarning(text); setBusy(false); } });
    return () => { current = false; };
  }, [server.name]);

  const confirm = async () => {
    setBusy(true); setError(null);
    try { await remove(server.name); onClose(); }
    catch (cause) { setError((cause as Error).message); setBusy(false); }
  };

  return (
    <AlertDialog open onOpenChange={open => !open && onClose()}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>{tr('Delete {{name}}?', { name: server.name })}</AlertDialogTitle>
          <AlertDialogDescription>{tr('Its address, credentials and security settings are erased from this machine. This cannot be undone.')}</AlertDialogDescription>
        </AlertDialogHeader>
        {warning && <p role="status" className="rounded-md bg-warning-light px-3 py-2 text-sm [overflow-wrap:anywhere]">{warning}</p>}
        {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
        <AlertDialogFooter>
          <AlertDialogCancel>{t('actions.cancel')}</AlertDialogCancel>
          {/* Closed by the deletion itself, so that one that fails can say why. */}
          <AlertDialogAction variant="destructive" disabled={busy}
            onClick={event => { event.preventDefault(); void confirm(); }}>{t('actions.delete')}</AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
