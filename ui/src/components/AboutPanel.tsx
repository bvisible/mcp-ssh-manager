/**
 * Options → About: which version this is, and where to go for help. Drawn in a
 * browser tab as in the desktop application, so the version is one place away
 * either way.
 *
 * The links leave the window: the desktop application hands them to the system's
 * browser. The only thing put in an address is the version, which the bug report
 * form asks for.
 */
import { BookOpen, Bug, Code2, ExternalLink, MessageCircle, ScrollText, ShieldAlert } from 'lucide-react';
import { BrandMark } from '@/components/BrandMark';
import { useAppUpdate } from '@/stores/appUpdate.store';
import { tr, useLocale } from '@/lib/i18n';

const REPOSITORY = 'https://github.com/bvisible/mcp-ssh-manager';

export function AboutPanel({ engineVersion }: { engineVersion: string }) {
  useLocale();
  // The application's own version where there is one: it is what was installed,
  // and what Updates compares against.
  const version = useAppUpdate(s => s.info?.currentVersion) ?? engineVersion;

  const links = [
    { icon: BookOpen, href: `${REPOSITORY}#readme`, title: tr('Documentation'), hint: tr('Setup, the tools your agents get, and how to limit them.') },
    { icon: ScrollText, href: `${REPOSITORY}/releases/tag/v${version}`, title: tr('Release notes'), hint: tr('What this version changed.') },
    { icon: MessageCircle, href: `${REPOSITORY}/discussions`, title: tr('Ask a question'), hint: tr('Setup help and ideas, in discussions everyone can read.') },
    { icon: Bug, href: `${REPOSITORY}/issues/new?template=bug_report.yml&version=${encodeURIComponent(version)}`, title: tr('Report a problem'), hint: tr('Public, with the version filled in. Leave out passwords and keys.') },
    { icon: ShieldAlert, href: `${REPOSITORY}/security/advisories/new`, title: tr('Report a security flaw'), hint: tr('In private, to the maintainers only.') },
    { icon: Code2, href: REPOSITORY, title: tr('Source code'), hint: 'github.com/bvisible/mcp-ssh-manager' },
  ];

  return (
    <div className="max-w-3xl space-y-4">
      <div className="flex items-start gap-4 rounded-lg border border-border bg-card p-4">
        <BrandMark size={48} />
        <div className="min-w-0">
          <h2 className="text-base font-semibold">SSH Manager {version}</h2>
          <p className="mt-1 text-sm leading-relaxed text-muted-foreground">
            {tr('Lets your AI tools work on your servers over SSH, and lets you watch and control what they do.')}
          </p>
        </div>
      </div>

      <ul className="overflow-hidden rounded-lg border border-border bg-card">
        {links.map(({ icon: Icon, href, title, hint }) => (
          <li key={href} className="border-b border-border-subtle last:border-b-0">
            <a href={href} target="_blank" rel="noreferrer" className="flex items-center gap-3 px-4 py-3 hover:bg-card-hover focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring">
              <Icon aria-hidden="true" className="h-4 w-4 shrink-0 text-primary" />
              <span className="min-w-0 flex-1">
                <span className="block text-sm font-medium">{title}</span>
                <span className="block text-xs text-muted-foreground">{hint}</span>
              </span>
              <ExternalLink aria-hidden="true" className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
            </a>
          </li>
        ))}
      </ul>

      <p className="text-xs text-muted-foreground">
        <span>{tr('MIT licence')}</span> · MCP SSH Manager Contributors
      </p>
    </div>
  );
}
