/**
 * Options → Remote engine: follow an engine that runs on another machine.
 *
 * Only drawn inside the desktop application, which is what holds the SSH connection, raises the
 * notifications and opens that engine's window. The link is a key to the engine: it is sent once,
 * cleared from the field when it worked, and never comes back from the control plane. Paired with
 * the engine, the application needs no link any more: this then shows the pairing, not the form.
 */
import { useEffect, useState, type FormEvent } from 'react';
import { ExternalLink, Loader2, Plug, Trash2, Unplug } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { useRemoteEngine } from '@/stores/remoteEngine.store';
import { useServersStore } from '@/stores/servers.store';
import { tr, trn, useLocale } from '@/lib/i18n';

/** The reason in words a person can act on; the detail follows it only for SSH, where it varies. */
function explain(code: string | undefined, detail: string | undefined, server: string | undefined): string {
  switch (code) {
    case 'link-invalid': return tr("That is not the link “ssh-manager control” prints. It looks like http://127.0.0.1:8722/?token=…");
    case 'link-refused': return tr("That engine refused the link. It changes each time the engine’s interface starts: paste the new one.");
    case 'engine-unreachable': return tr("Connected to the server, but no engine answered on that port. If it runs in a container, the port must be reachable from the server itself.");
    case 'ssh-refused': return `${tr("The SSH connection was refused.")} ${detail ?? ''}`.trim();
    case 'ssh-failed': return `${tr("The SSH connection failed.")} ${detail ?? ''}`.trim();
    case 'pairing-refused': return tr("That engine no longer knows this application: the pairing was removed there. Forget this engine, then connect with a link.");
    case 'pairing-mismatch': return tr("What answers on that port of {{server}} is not the engine this application is paired with, or that engine lost its files. This application keeps trying. If the engine does not come back, forget it and connect with a link.", { server });
    case 'pairing-locked': return tr("The key of the pairing could not be read on this machine: its keychain may be locked. Unlock it, then choose Connect.");
    case 'pairing-unsupported': return tr("Connected, but not paired: that engine is too old for it. Update SSH Manager there, then connect again with its new link.");
    case 'pairing-failed': return `${tr("Connected, but not paired.")} ${detail ?? ''}`.trim();
    case 'pairing-left': return tr("Forgotten here, but {{server}} could not be told. To remove this application there too, run “ssh-manager control --paired” on it, then “ssh-manager control --unpair” with its number.", { server });
    default: return detail ?? '';
  }
}

export function RemoteEnginePanel() {
  useLocale();
  const { info, busy, failure, connect, resume, forget, disconnect, open } = useRemoteEngine();
  const servers = useServersStore(s => s.servers);
  const loadServers = useServersStore(s => s.load);
  const [server, setServer] = useState('');
  const [link, setLink] = useState('');
  const [remember, setRemember] = useState(false);
  useEffect(() => { void loadServers(); }, [loadServers]);
  if (!info) return null;

  const following = info.status === 'connected' || info.status === 'reconnecting';
  const connecting = busy || info.status === 'connecting';
  const problem = failure ? explain(failure.code, failure.message, info.server) : info.code ? explain(info.code, info.error, info.server) : '';
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (await connect(server, link, remember)) { setLink(''); setRemember(false); }
  };

  const { paired } = info;
  const forgetButton = paired && (
    <Button
      size="sm" variant="outline" disabled={busy}
      onClick={() => { if (window.confirm(tr("Forget the engine on {{server}}? You will need a new link to follow it again.", { server: paired.server }))) void forget(); }}
    >
      <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />{tr("Forget this engine")}
    </Button>
  );

  return (
    <div className="max-w-3xl space-y-4">
      <div className="rounded-lg border border-border bg-card p-4">
        <h2 className="text-sm font-medium">{tr("Follow an engine on another machine")}</h2>
        <p className="mt-1 text-sm leading-relaxed text-muted-foreground">{tr("Its approval requests arrive here, in the Waiting screen and as notifications. Its interface opens in a window of its own. The connection goes through SSH: that engine opens nothing on its network. This machine’s own engine keeps working as before.")}</p>
      </div>

      <div className="rounded-lg border border-border bg-card p-4">
        {following ? (
          <div className="flex flex-wrap items-center gap-3">
            <div className="min-w-0 flex-1" role="status">
              <p className="text-sm font-medium">
                {info.status === 'connected'
                  ? tr("Connected to the engine on {{server}}", { server: info.server })
                  : tr("Reconnecting to {{server}}…", { server: info.server })}
              </p>
              <p className="mt-0.5 text-xs text-muted-foreground">
                {info.status === 'reconnecting'
                  ? tr("Requests made there do not reach you until it is back.")
                  : info.waiting
                    ? trn(info.waiting, '{{n}} command is waiting for your decision there.', '{{n}} commands are waiting for your decision there.')
                    : tr("Nothing is waiting there.")}
              </p>
            </div>
            <Button size="sm" disabled={busy || info.status !== 'connected'} onClick={() => void open()}><ExternalLink className="h-3.5 w-3.5" />{tr("Open its window")}</Button>
            <Button size="sm" variant="outline" disabled={busy} onClick={() => void disconnect()}><Unplug className="h-3.5 w-3.5" />{tr("Disconnect")}</Button>
            {forgetButton}
          </div>
        ) : paired ? (
          <div className="flex flex-wrap items-center gap-3">
            <div className="min-w-0 flex-1" role="status">
              <p className="text-sm font-medium">{tr("Paired with the engine on {{server}}", { server: paired.server })}</p>
              <p className="mt-0.5 text-xs text-muted-foreground">{info.code === 'pairing-refused' ? tr("Not connected") : tr("Not connected. No link is needed to connect again.")}</p>
            </div>
            <Button size="sm" disabled={connecting} onClick={() => void resume()}>
              {connecting ? <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" /> : <Plug className="h-3.5 w-3.5" aria-hidden="true" />}
              {connecting ? tr("Connecting…") : tr("Connect")}
            </Button>
            {forgetButton}
          </div>
        ) : (
          <form onSubmit={submit} className="space-y-3">
            <label className="block text-sm">
              <span className="mb-1 block font-medium">{tr("SSH server")}</span>
              <select
                className="h-9 w-full rounded-md border border-input bg-background px-3 text-sm"
                value={server}
                disabled={connecting || !servers.length}
                onChange={event => setServer(event.target.value)}
              >
                <option value="">{tr("Choose a server")}</option>
                {servers.map(entry => <option key={entry.name} value={entry.name}>{entry.name}</option>)}
              </select>
            </label>
            {!servers.length && <p className="text-xs text-muted-foreground">{tr("Add the machine under Servers first.")}</p>}
            <label className="block text-sm">
              <span className="mb-1 block font-medium">{tr("Link")}</span>
              <Input
                value={link}
                disabled={connecting}
                onChange={event => setLink(event.target.value)}
                placeholder="http://127.0.0.1:8722/?token=…"
                autoComplete="off"
                spellCheck={false}
                aria-describedby="remote-engine-link-hint"
              />
            </label>
            <p id="remote-engine-link-hint" className="text-xs leading-relaxed text-muted-foreground">{tr("Run “ssh-manager control --port 8722” on that machine and paste the link it prints. The link changes each time it starts, and is never saved here.")}</p>
            <div className="flex items-start gap-2 text-sm">
              <input id="remote-engine-pair" type="checkbox" className="mt-1" checked={remember} disabled={connecting} onChange={event => setRemember(event.target.checked)} aria-describedby="remote-engine-pair-hint" />
              <div>
                <label htmlFor="remote-engine-pair" className="font-medium">{tr("Pair this application with the engine")}</label>
                <p id="remote-engine-pair-hint" className="text-xs leading-relaxed text-muted-foreground">{tr("It then reconnects by itself after a restart on either side, without a new link. Its key stays on this machine, encrypted, and you can end the pairing on either side.")}</p>
              </div>
            </div>
            <Button type="submit" size="sm" disabled={connecting || !server || !link.trim()}>
              {connecting && <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />}
              {connecting ? tr("Connecting…") : tr("Connect")}
            </Button>
          </form>
        )}
        {paired && !paired.fixedPort && (
          <p className="mt-3 rounded-md border border-border bg-muted px-3 py-2 text-xs">{tr("That engine takes another port each time it starts, so this application will not find it after its next restart. Start it with “ssh-manager control --port {{port}}”.", { port: paired.port })}</p>
        )}
        {problem && (
          <p role="alert" className="mt-3 rounded-md border border-destructive/40 bg-destructive/5 px-3 py-2 text-xs text-destructive">{problem}</p>
        )}
      </div>
    </div>
  );
}
