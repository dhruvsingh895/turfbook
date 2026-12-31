import { useEffect } from 'react';

/** Sets a descriptive per-page browser title: "<title> · TurfBook". */
export function useDocumentTitle(title: string): void {
  useEffect(() => {
    document.title = title.includes('TurfBook') ? title : `${title} · TurfBook`;
  }, [title]);
}
