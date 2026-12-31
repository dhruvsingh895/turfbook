import { useEffect, useId, useRef, type ReactNode } from 'react';

/**
 * Accessible modal built on the native <dialog> element (showModal()).
 * The browser provides the focus trap, inert background, and Escape handling.
 * We add busy guarding, body scroll locking, and explicit focus restoration.
 */
export function Dialog({
  title,
  description,
  children,
  footer,
  onClose,
  busy = false,
}: {
  title: string;
  description?: ReactNode;
  children?: ReactNode;
  footer: ReactNode;
  onClose: () => void;
  busy?: boolean;
}) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const restoreRef = useRef<HTMLElement | null>(null);
  const titleId = useId();
  const descriptionId = useId();
  const busyRef = useRef(busy);
  const onCloseRef = useRef(onClose);
  busyRef.current = busy;
  onCloseRef.current = onClose;

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    restoreRef.current = document.activeElement as HTMLElement | null;
    document.body.classList.add('dialog-open');
    if (!dialog.open) dialog.showModal();

    const preferred = dialog.querySelector<HTMLElement>('[data-autofocus]');
    const field = dialog.querySelector<HTMLElement>('textarea, input, select');
    (preferred ?? field ?? dialog).focus();

    return () => {
      document.body.classList.remove('dialog-open');
      if (dialog.open) dialog.close();
      const restore = restoreRef.current;
      if (restore && document.contains(restore) && !(restore as HTMLButtonElement).disabled) {
        restore.focus();
      } else {
        document.getElementById('main-content')?.focus({ preventScroll: true });
      }
    };
  }, []);

  return (
    <dialog
      ref={dialogRef}
      className="app-dialog"
      aria-modal="true"
      aria-labelledby={titleId}
      aria-describedby={description ? descriptionId : undefined}
      onCancel={(event) => {
        event.preventDefault();
        if (!busyRef.current) onCloseRef.current();
      }}
      onClick={(event) => {
        if (event.target === event.currentTarget && !busyRef.current) onCloseRef.current();
      }}
    >
      <div className="dialog-body">
        <h2 id={titleId}>{title}</h2>
        {description && (
          <div id={descriptionId} className="dialog-description">
            {description}
          </div>
        )}
        {children}
      </div>
      <div className="dialog-actions button-row">{footer}</div>
    </dialog>
  );
}
