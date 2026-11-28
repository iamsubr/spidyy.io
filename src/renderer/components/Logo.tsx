import type { ReactNode } from 'react';
import logoUrl from '../assets/spidyy-logo.png';

export function Logo({ size = 34 }: { size?: number }) {
  return <img className="brand-mark" src={logoUrl} width={size} height={size} alt="Spidyy" draggable={false} />;
}

/** The product name, always set in Brick Sans. */
export function Wordmark() {
  return <span className="wordmark">Spidyy</span>;
}

/** Renders text with every occurrence of “Spidyy” set as the wordmark. */
export function brandify(text: string): ReactNode[] {
  return text.split(/(Spidyy)/).map((part, i) => (part === 'Spidyy' ? <Wordmark key={i} /> : part));
}
