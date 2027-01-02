import { cloneElement, useEffect, useId, useState, type ReactElement } from 'react';
import { ChevronDown, LockKeyhole, ShieldCheck } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { servers as api, state, type ServerConfig } from '@/lib/api';
import { tr, useLocale } from '@/lib/i18n';

const BLANK: ServerConfig = { id: '', name: '', host: '', port: 22, username: '', mode: 'unrestricted', approval: 'never' };
const inputClass = 'w-full rounded-md border border-input bg-transparent px-3 py-2 text-sm shadow-xs focus-visible:outline-2 focus-visible:outline-ring';
const selectClass = 'w-full rounded-md border border-input bg-card px-3 py-2 text-sm text-card-foreground shadow-xs focus-visible:outline-2 focus-visible:outline-ring';

export function ServerDialog({ server, prefill, onClose, onSaved }: {
  server: ServerConfig | null;
  prefill?: Partial<ServerConfig>;
  onClose: () => void;
  onSaved: () => void;
}) {
  useLocale();
  const [draft, setDraft] = useState<ServerConfig>(server ?? { ...BLANK, ...prefill });
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const set = <K extends keyof ServerConfig>(key: K, value: ServerConfig[K]) => setDraft(current => ({ ...current, [key]: value }));

  // An agent key (the public key of one identity the SSH agent holds) cannot be combined with a
  // password, a private key or agent forwarding: the engine refuses the connection. The form
  // makes the choice once, here, instead of letting the connection fail later.
  const usesAgentKey = Boolean(draft.agentPublicKeyPath?.trim());
  const hasOtherCredential = Boolean(draft.password || draft.privateKey?.trim() || draft.forwardAgent);
  const willDropSaved = usesAgentKey && Boolean(draft.hasPassword || server?.privateKey?.trim());
  const renaming = Boolean(server && draft.name && draft.name !== server.name);
  // A server that only carries the switch is read only to the engine, so the form says so. Choosing "Unrestricted" turns it off.
  const mode = draft.strictReads && (draft.mode ?? 'unrestricted') === 'unrestricted' ? 'readonly' : draft.mode ?? 'unrestricted';
  const [agentSocket, setAgentSocket] = useState<boolean | null>(null);
  useEffect(() => {
    if (!usesAgentKey || agentSocket !== null) return;
    void state.options().then(options => setAgentSocket(options.agentSocket !== false)).catch(() => {});
  }, [usesAgentKey, agentSocket]);

  const save = async () => {
    setSaving(true); setError(null);
    try { await api.save(draft, server?.name); onSaved(); }
    catch (cause) { setError((cause as Error).message); }
    finally { setSaving(false); }
  };

  return (
    <Dialog open onOpenChange={open => !open && onClose()}>
      <DialogContent className="max-h-[85dvh] overflow-y-auto sm:max-w-xl">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2"><LockKeyhole className="h-5 w-5 text-primary" />{server ? tr("Edit {{v0}}", { v0: server.name }) : tr("Add a server")}</DialogTitle>
          <DialogDescription>{tr("Credentials stay encrypted on this machine. Leave a password or passphrase blank to keep its saved value.")}</DialogDescription>
        </DialogHeader>
        <form className="grid gap-4" onSubmit={event => { event.preventDefault(); void save(); }}>
          <div className="grid grid-cols-2 gap-3">
            <Field label={tr("Name")} hint={!renaming && server?.formerNames?.length
              ? tr("Its former names still lead here: {{v0}}", { v0: server.formerNames.join(', ') }) : undefined}><Input required value={draft.name} placeholder="production"
              onChange={e => set('name', e.target.value.toLowerCase().replace(/[^a-z0-9_]/g, ''))} /></Field>
            <Field label={tr("Group")}><Input value={draft.category ?? ''} placeholder={tr("optional")} onChange={e => set('category', e.target.value)} /></Field>
          </div>
          {renaming && <div role="status" className="grid gap-1 text-xs text-muted-foreground">
            <p>{tr("{{v0}} still leads to this server, for the agents that use that name. Groups, jump servers and saved commands follow the new name.", { v0: server!.name })}</p>
            <p>{tr("With an older engine, the old name can reach another server, or this one without its approval: update the engine first.")}</p>
          </div>}
          <div className="grid grid-cols-[1fr_6rem] gap-3">
            <Field label={tr("Host")}><Input required value={draft.host} placeholder="example.com" onChange={e => set('host', e.target.value)} /></Field>
            <Field label={tr("Port")}><Input required type="number" min={1} max={65535} value={draft.port || ''} onChange={e => set('port', Number(e.target.value))} /></Field>
          </div>
          <div className="grid grid-cols-2 gap-3">
            <Field label={tr("User")}><Input required value={draft.username} autoComplete="off" onChange={e => set('username', e.target.value)} /></Field>
            <Field label={tr("Password")}><Input type="password" autoComplete="new-password" disabled={usesAgentKey}
              placeholder={usesAgentKey ? tr("Not used with an agent key") : server ? tr("unchanged") : tr("optional")} onChange={e => set('password', e.target.value)} /></Field>
          </div>
          <Field label={tr("Private key")}><Input value={usesAgentKey ? '' : draft.privateKey ?? ''} disabled={usesAgentKey}
            placeholder={usesAgentKey ? tr("Not used with an agent key") : "~/.ssh/id_ed25519"} onChange={e => set('privateKey', e.target.value)} /></Field>
          <Field label={tr("Key passphrase")}><Input type="password" autoComplete="new-password" placeholder={server ? tr("unchanged") : tr("if your key is encrypted")} onChange={e => set('passphrase', e.target.value)} /></Field>
          <Field label={tr("Agent public key")}
            hint={hasOtherCredential && !usesAgentKey
              ? tr("Clear the password, the private key and agent forwarding to use an agent key.")
              : tr("Use one identity held by your SSH agent: the private key never reaches this application. Path of its .pub file.")}>
            <Input value={draft.agentPublicKeyPath ?? ''} disabled={hasOtherCredential && !usesAgentKey} placeholder="~/.ssh/id_ed25519.pub"
              onChange={e => set('agentPublicKeyPath', e.target.value)} /></Field>
          {usesAgentKey && agentSocket === false && <p role="status" className="text-xs text-destructive">
            {tr("No SSH agent is visible to this application (SSH_AUTH_SOCK is empty): the connection will fail until one is running.")}</p>}
          {willDropSaved && <p role="status" className="text-xs text-muted-foreground">
            {tr("Saving removes the password and the private key saved for this server: an agent key cannot be combined with them.")}</p>}
          <Field label={tr("Default directory")}><Input value={draft.defaultDirectory ?? ''} placeholder="/var/www" onChange={e => set('defaultDirectory', e.target.value)} /></Field>

          <fieldset className="grid gap-3 rounded-lg border border-border bg-sidebar p-3">
            <legend className="flex items-center gap-1.5 px-1 text-sm font-medium"><ShieldCheck className="h-4 w-4" /> {tr("Agent permissions")}</legend>
            <div className="grid grid-cols-2 gap-3">
              <Field label={tr("Mode")}><select className={selectClass} value={mode} onChange={e => {
                const chosen = e.target.value as ServerConfig['mode'];
                setDraft(current => ({ ...current, mode: chosen, ...(chosen === 'unrestricted' && current.strictReads && { strictReads: false }) }));
              }}>
                <option value="unrestricted">{tr("Unrestricted")}</option><option value="readonly">{tr("Read only")}</option><option value="restricted">{tr("Restricted")}</option>
              </select></Field>
              <Field label={tr("Approval")}><select className={selectClass} value={draft.approval ?? 'never'} onChange={e => set('approval', e.target.value as ServerConfig['approval'])}>
                <option value="never">{tr("Off")}</option><option value="destructive">{tr("Destructive requests")}</option><option value="except-reads">{tr("Everything but reads")}</option><option value="always">{tr("Every request")}</option>
              </select></Field>
            </div>
            <p className="text-xs leading-relaxed text-muted-foreground">{draft.approval && draft.approval !== 'never'
              ? tr("Requests needing approval wait for you. If the control plane is unavailable, they are refused.")
              : tr("Agents can work without this interface. Turn on approval when you want to review their requests.")}</p>
            {draft.approval === 'except-reads' && <p className="text-xs leading-relaxed text-muted-foreground">
              {tr("Commands recognized as reads run without asking: status, logs, files. Anything that writes, any script and any command it does not know waits for you.")}</p>}
            {mode === 'readonly' && !draft.strictReads && <p className="text-xs leading-relaxed text-muted-foreground">
              {tr("Read only refuses the tools and the common commands that change something. It is a guard rail, not a guarantee: a script or a program can still write. Use an account that cannot write when you need certainty.")}</p>}
            {mode !== 'unrestricted' && <div className="grid gap-1.5">
              <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={draft.strictReads ?? false} onChange={e => set('strictReads', e.target.checked)} /> {tr("Strict reads")}</label>
              <p className="text-xs leading-relaxed text-muted-foreground">
                {tr("Only commands known to read run: status, logs, files. Scripts, interpreters, web and database requests, and any command it does not know are refused.")}</p>
            </div>}
            {mode === 'restricted' && <>
              <Patterns label={tr("Allowed command patterns")} value={draft.allowPatterns} onChange={value => set('allowPatterns', value)} />
              <p className="text-xs text-muted-foreground">{tr("One regular expression per line. With no allowed patterns, all commands are refused.")}</p>
            </>}
            {(mode !== 'unrestricted' || (draft.denyPatterns?.length ?? 0) > 0) && <>
              <Patterns label={tr("Denied command patterns")} value={draft.denyPatterns} onChange={value => set('denyPatterns', value)} />
              <p className="text-xs text-muted-foreground">{mode === 'unrestricted'
                ? tr("One regular expression per line. They are not applied in Unrestricted mode.")
                : tr("One regular expression per line. A command that matches one is refused.")}</p>
            </>}
          </fieldset>

          <details className="rounded-lg border border-border">
            <summary className="flex cursor-pointer list-none items-center justify-between p-3 text-sm font-medium">{tr("Advanced connection settings")} <ChevronDown className="h-4 w-4" /></summary>
            <div className="grid gap-3 border-t border-border p-3">
              <Field label={tr("Description")}><Input value={draft.description ?? ''} onChange={e => set('description', e.target.value)} /></Field>
              <Field label={tr("Jump server")} hint={tr("Name of another configured server to connect through.")}><Input value={draft.proxyJump ?? ''} placeholder="bastion" onChange={e => set('proxyJump', e.target.value)} /></Field>
              <Field label={tr("Proxy command")}><Input value={draft.proxyCommand ?? ''} placeholder="ssh -W %h:%p bastion" onChange={e => set('proxyCommand', e.target.value)} /></Field>
              <Field label={tr("Remote platform")}><select className={selectClass} value={draft.platform ?? 'linux'} onChange={e => set('platform', e.target.value)}>
                <option value="linux">Linux / Unix</option><option value="windows">Windows</option><option value="darwin">macOS</option>
              </select></Field>
              <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={usesAgentKey ? false : draft.forwardAgent ?? false} disabled={usesAgentKey} onChange={e => set('forwardAgent', e.target.checked)} /> {tr("Forward the SSH agent")}</label>
              <Field label={tr("Audit log path")}><Input value={draft.auditLog ?? ''} placeholder="/path/to/audit.jsonl" onChange={e => set('auditLog', e.target.value)} /></Field>
            </div>
          </details>
          {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
          <DialogFooter>
            <Button type="button" variant="ghost" onClick={onClose}>{tr("Cancel")}</Button>
            <Button type="submit" disabled={saving || !draft.name || !draft.host || !draft.username}>{saving ? tr("Saving…") : tr("Save")}</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function Field({ label, hint, children }: { label: string; hint?: string; children: ReactElement<{ id?: string }> }) {
  useLocale();
  const id = useId();
  return <div className="grid gap-1.5"><label htmlFor={id} className="text-sm font-medium">{label}</label>{cloneElement(children, { id })}{hint && <p className="text-xs text-muted-foreground">{hint}</p>}</div>;
}
function Patterns({ label, value, onChange }: { label: string; value?: string[]; onChange: (value: string[]) => void }) {
  useLocale();
  // Keep the editable text until blur: splitting on each keystroke eats the newline.
  const [text, setText] = useState((value ?? []).join('\n'));
  return <Field label={label}><textarea className={`${inputClass} min-h-20 font-mono text-xs`} value={text}
    onChange={e => setText(e.target.value)} onBlur={() => onChange(text.split('\n').map(line => line.trim()).filter(Boolean))} /></Field>;
}
