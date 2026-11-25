import { CheckCircle, WarningCircle, X } from "@phosphor-icons/react";
import { useCallback, useEffect, useRef, useState } from "react";

export interface ToastItem {
  id: number;
  kind: "success" | "error";
  message: string;
}

interface ToastHostProps {
  toasts: ToastItem[];
  onDismiss: (id: number) => void;
}

/** Fixed-position toast stack; entries auto-dismiss after 5s. */
function ToastHost({ toasts, onDismiss }: ToastHostProps) {
  return (
    <div className="toast-host" role="region" aria-label="通知" aria-live="polite">
      {toasts.map((toast) => (
        <div key={toast.id} className={`toast toast-${toast.kind}`}>
          {toast.kind === "success" ? (
            <CheckCircle size={16} weight="fill" aria-hidden="true" />
          ) : (
            <WarningCircle size={16} weight="fill" aria-hidden="true" />
          )}
          <span className="toast-message">{toast.message}</span>
          <button
            className="toast-close"
            onClick={() => onDismiss(toast.id)}
            aria-label="关闭通知"
          >
            <X size={12} aria-hidden="true" />
          </button>
        </div>
      ))}
    </div>
  );
}

/**
 * Application-level toast queue.
 *
 * Mounts the fixed stack and returns a `notify` function that is stable across
 * renders (safe to put in dependency arrays or pass to children).
 */
export function useToasts(): {
  toasts: ToastItem[];
  notify: (kind: ToastItem["kind"], message: string) => void;
  dismiss: (id: number) => void;
} {
  const [toasts, setToasts] = useState<ToastItem[]>([]);
  const nextId = useRef(0);

  useEffect(() => {
    if (toasts.length === 0) return;
    const timers = toasts.map((toast) =>
      setTimeout(() => {
        setToasts((prev) => prev.filter((item) => item.id !== toast.id));
      }, 5000),
    );
    return () => timers.forEach(clearTimeout);
  }, [toasts]);

  const dismiss = useCallback((id: number) => {
    setToasts((prev) => prev.filter((item) => item.id !== id));
  }, []);

  const notify = useCallback((kind: ToastItem["kind"], message: string) => {
    const id = ++nextId.current;
    setToasts((prev) => [...prev.slice(-3), { id, kind, message }]);
  }, []);

  return { toasts, notify, dismiss };
}

export { ToastHost };
