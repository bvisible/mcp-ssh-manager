/** The application icon, drawn rather than loaded: it has to be crisp at 24px. */
export function BrandMark({ size = 24 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 28 28" aria-hidden="true" className="shrink-0 text-foreground">
      {/* The ring is the text colour at low opacity: invisible on the light
          rail, and what keeps the black tile from vanishing into the dark one. */}
      <rect x="0.5" y="0.5" width="27" height="27" rx="6.5" fill="#141413" stroke="currentColor" strokeOpacity="0.18" />
      <polyline points="8.5 9 13.5 14 8.5 19" fill="none" stroke="#E0611A" strokeWidth="2.6" strokeLinecap="round" strokeLinejoin="round" />
      <line x1="15.5" y1="19.5" x2="20.5" y2="19.5" stroke="#FFFFFF" strokeWidth="2.4" strokeLinecap="round" />
    </svg>
  );
}
