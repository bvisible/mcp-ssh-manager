/** Options → Remote engine, on the engine's side: who may follow it without a link, and an end to that. */
import { useState } from 'react';
import { Trash2 } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { usePairings } from '@/stores/pairings.store';
import { tr, useLocale } from '@/lib/i18n';

export function PairedApps() {
  useLocale();
  const apps = usePairings(s => s.apps);
  const remove = usePairings(s => s.remove);
  const [problem, setProblem] = useState('');
  if (!apps.length && !problem) return null;

  return (
    <section aria-labelledby="paired-apps" className="max-w-3xl rounded-lg border border-border bg-card p-4">
      <h2 id="paired-apps" className="text-sm font-medium">{tr("Applications paired with this engine")}</h2>
      <p className="mt-1 text-sm leading-relaxed text-muted-foreground">{tr("They follow this engine from another machine and decide on its requests, without a new link after a restart. Remove any you do not recognise.")}</p>
      <ul className="mt-3 divide-y divide-border-subtle">
        {apps.map(app => (
          <li key={app.id} className="flex items-center gap-3 py-2">
            <span className="min-w-0 flex-1">
              <span className="block truncate text-sm font-medium">{app.name}</span>
              <span className="block text-xs text-muted-foreground">
                {app.connected ? tr("Connected now") : tr("Not connected")} · {tr("paired on {{date}}", { date: new Date(app.pairedAt).toLocaleDateString() })} · <span className="font-mono">{app.id}</span>
              </span>
            </span>
            <Button
              size="sm" variant="outline" aria-label={tr("Remove {{name}}", { name: app.name })}
              onClick={async () => {
                if (!window.confirm(tr("Remove {{name}}? It is cut off at once, and needs a link to follow this engine again. If that machine is lost or stolen, restart this engine too: the link it was paired with works until then.", { name: app.name }))) return;
                setProblem('');
                try { await remove(app.id); } catch (cause) { setProblem((cause as Error).message); }
              }}
            >
              <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />{tr("Remove")}
            </Button>
          </li>
        ))}
      </ul>
      {problem && <p role="alert" className="mt-3 rounded-md border border-destructive/40 bg-destructive/5 px-3 py-2 text-xs text-destructive">{problem}</p>}
    </section>
  );
}
