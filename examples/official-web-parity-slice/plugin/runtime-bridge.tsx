import * as React from 'react';
import * as ReactJSXRuntime from 'react/jsx-runtime';
import * as ReactDOM from 'react-dom';
import * as ReactDOMClient from 'react-dom/client';
import * as Cordis from '@deepseek-ai/cordis';
import * as UiSlots from '@deepseek-ai/dsh-client-ui-slots';

export interface ParityModuleLoader {
  load: (spec: { id: string; factory: (require: (id: string) => unknown) => unknown }) => unknown;
  require: (id: string) => unknown;
  has: (id: string) => boolean;
}

// ── Minimal @deepseek-ai/dsh-client-store ────────────────────────────────────

function createSnapshotStore<T>(initialValue: T) {
  let current = initialValue;
  const listeners = new Set<() => void>();
  return {
    getSnapshot: (): T => current,
    subscribe: (listener: () => void): (() => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    set: (next: T): void => {
      current = next;
      for (const listener of listeners) {
        listener();
      }
    },
  };
}

function defineStore<S extends object, A extends Record<string, (draft: S, ...args: never[]) => unknown>>(
  spec: { init: () => S; actions: A },
) {
  return {
    create() {
      let state = spec.init();
      const listeners = new Set<() => void>();
      const boundActions: Record<string, (...args: unknown[]) => void> = {};

      for (const [name, fn] of Object.entries(spec.actions)) {
        boundActions[name] = (...args: unknown[]) => {
          const draft = structuredClone(state);
          const result = (fn as (d: S, ...a: unknown[]) => S | void)(draft, ...args);
          state = result !== undefined ? result : draft;
          for (const listener of listeners) {
            listener();
          }
        };
      }

      return {
        getSnapshot: (): S => state,
        subscribe: (listener: () => void): (() => void) => {
          listeners.add(listener);
          return () => {
            listeners.delete(listener);
          };
        },
        actions: boundActions,
      };
    },
  };
}

// ── Outer @deepseek-ai/dsh-client-ui-primitives wrappers ─────────────────────

export const modalSelector = '[role="dialog"][aria-modal="true"]';
const modalCloseHandlers = new WeakMap<Element, () => void>();

export function closeTopModal(doc: Document = document): boolean {
  const dialogs = [...doc.querySelectorAll(modalSelector)];
  const top = dialogs.at(-1);
  if (!top) {
    return false;
  }
  const handler = modalCloseHandlers.get(top);
  if (handler) {
    handler();
    return true;
  }
  return false;
}

export function focusWithoutRing(
  el: HTMLElement | null | undefined,
  options?: FocusOptions,
): void {
  el?.focus?.({ preventScroll: options?.preventScroll ?? true });
}

export function isBehindModal(el: Element | null | undefined): boolean {
  if (!el) return false;
  const dialogs = el.ownerDocument.querySelectorAll(modalSelector);
  if (dialogs.length === 0) return false;
  const top = dialogs[dialogs.length - 1];
  return top !== undefined && !top.contains(el);
}

export function observeComposition(doc: Document = document) {
  let composing = false;
  const onStart = () => {
    composing = true;
  };
  const onEnd = () => {
    composing = false;
  };
  doc.addEventListener('compositionstart', onStart, true);
  doc.addEventListener('compositionend', onEnd, true);
  return {
    guards(event: KeyboardEvent): boolean {
      return event.isComposing || composing;
    },
    dispose(): void {
      doc.removeEventListener('compositionstart', onStart, true);
      doc.removeEventListener('compositionend', onEnd, true);
    },
  };
}

export function rankByName<T extends { name: string; label?: string }>(
  items: readonly T[],
  query: string,
): T[] {
  const q = query.trim().toLowerCase();
  if (!q) {
    return [...items];
  }
  const scored: Array<{ item: T; score: number }> = [];
  for (const item of items) {
    const name = item.name.toLowerCase();
    const label = (item.label ?? '').toLowerCase();
    if (name === q || label === q) {
      scored.push({ item, score: 0 });
    } else if (label.startsWith(q) || name.startsWith(q)) {
      scored.push({ item, score: 1 });
    } else if (label.includes(q) || name.includes(q)) {
      scored.push({ item, score: 2 });
    }
  }
  scored.sort((a, b) => a.score - b.score);
  return scored.map((entry) => entry.item);
}

interface ButtonProps extends React.ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: string;
}

function Button({ variant = 'secondary', type = 'button', children, ...rest }: ButtonProps) {
  return (
    <button type={type} data-variant={variant} {...rest}>
      {children}
    </button>
  );
}

interface ModalProps {
  open: boolean;
  onClose?: () => void;
  title?: string;
  description?: string;
  closeLabel?: string;
  headless?: boolean;
  shortcutModal?: string;
  className?: string;
  children?: React.ReactNode;
}

function Modal({
  open,
  onClose,
  title,
  description,
  closeLabel,
  headless,
  shortcutModal,
  className,
  children,
}: ModalProps) {
  const dialogRef = React.useRef<HTMLDivElement>(null);
  const onCloseRef = React.useRef(onClose);
  onCloseRef.current = onClose;

  React.useLayoutEffect(() => {
    const el = dialogRef.current;
    if (!open || !el) return;
    modalCloseHandlers.set(el, () => onCloseRef.current?.());
    return () => {
      modalCloseHandlers.delete(el);
    };
  }, [open]);

  React.useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (
        event.key === 'Escape' &&
        !event.defaultPrevented &&
        !event.ctrlKey &&
        !event.altKey &&
        !event.metaKey &&
        !event.shiftKey
      ) {
        const dialogs = [...document.querySelectorAll(modalSelector)];
        if (dialogs.at(-1) === dialogRef.current) {
          event.preventDefault();
          event.stopPropagation();
          onCloseRef.current?.();
        }
      }
    };
    document.addEventListener('keydown', onKeyDown, true);
    return () => {
      document.removeEventListener('keydown', onKeyDown, true);
    };
  }, [open]);

  if (!open) {
    return null;
  }

  return (
    <div
      ref={dialogRef}
      role="dialog"
      aria-modal="true"
      aria-label={title}
      data-shortcut-modal={shortcutModal}
      className={className}
      tabIndex={-1}
      style={{
        position: 'fixed',
        inset: '10% auto auto 50%',
        transform: 'translateX(-50%)',
        zIndex: 1000,
        background: '#ffffff',
        color: '#0f172a',
        border: '1px solid #cbd5e1',
        borderRadius: '12px',
        padding: '16px',
        minWidth: 'min(520px, 90vw)',
        maxHeight: '75vh',
        overflow: 'auto',
        boxShadow: '0 20px 45px rgba(15, 23, 42, 0.22)',
      }}
    >
      {!headless && title ? (
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '8px' }}>
          <h2 style={{ margin: 0, fontSize: '16px' }}>{title}</h2>
          {closeLabel ? (
            <button type="button" aria-label={closeLabel} onClick={() => onCloseRef.current?.()}>
              ×
            </button>
          ) : null}
        </div>
      ) : null}
      {!headless && description ? <p style={{ margin: '0 0 12px 0' }}>{description}</p> : null}
      {children}
    </div>
  );
}

function ShortcutKeys({ keys, className }: { keys: readonly string[]; className?: string }) {
  return (
    <span className={className} style={{ display: 'inline-flex', gap: '4px', alignItems: 'center' }}>
      {keys.map((key, index) => (
        <kbd
          key={`${key}-${index}`}
          style={{
            padding: '2px 6px',
            borderRadius: '4px',
            border: '1px solid #cbd5e1',
            background: '#f8fafc',
            fontSize: '12px',
          }}
        >
          {key}
        </kbd>
      ))}
    </span>
  );
}

function Tooltip({
  label,
  disabled,
  children,
}: {
  label?: string;
  disabled?: boolean;
  shortcutKeys?: readonly string[];
  children: React.ReactNode;
}) {
  return <span title={disabled ? undefined : label}>{children}</span>;
}

function Toast({
  text,
  onDone,
  icon,
}: {
  text: string;
  onDone?: () => void;
  icon?: React.ReactNode;
}) {
  React.useEffect(() => {
    if (!onDone) return;
    const timer = setTimeout(onDone, 3000);
    return () => clearTimeout(timer);
  }, [onDone, text]);

  return (
    <div role="status" style={{ marginTop: '8px', fontSize: '13px', display: 'flex', gap: '6px' }}>
      {icon}
      <span>{text}</span>
    </div>
  );
}

function IconCloseOutlineRegular(props: React.SVGProps<SVGSVGElement>) {
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true" {...props}>
      <path d="M4 4L12 12M12 4L4 12" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
    </svg>
  );
}

function IconRefreshOutlineRegular(props: React.SVGProps<SVGSVGElement>) {
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true" {...props}>
      <path
        d="M13 8A5 5 0 1 1 11.5 4.5M13 2.5V5.5H10"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

// ── Minimal ctx.locale service ───────────────────────────────────────────────

export interface LocaleFace {
  register: (namespace: string, dictionaries: Record<string, Record<string, string>>) => () => void;
  bind: (namespace: string) => (key: string, params?: Record<string, unknown>) => string;
  subscribe: (listener: () => void) => () => void;
  getSnapshot: () => { revision: number; locale: string };
}

export function createMinimalLocaleService(initialLocale = 'zh'): LocaleFace {
  const locale = initialLocale;
  let revision = 0;
  const dictionariesByNs = new Map<string, Record<string, Record<string, string>>>();
  const listeners = new Set<() => void>();

  const notify = () => {
    revision += 1;
    for (const listener of listeners) {
      listener();
    }
  };

  return {
    register(namespace, dictionaries) {
      dictionariesByNs.set(namespace, dictionaries);
      notify();
      return () => {
        if (dictionariesByNs.get(namespace) === dictionaries) {
          dictionariesByNs.delete(namespace);
          notify();
        }
      };
    },
    bind(namespace) {
      return (key, params) => {
        const dicts = dictionariesByNs.get(namespace);
        const template =
          dicts?.[locale]?.[key] ?? dicts?.en?.[key] ?? dicts?.zh?.[key] ?? key;
        if (!params) {
          return template;
        }
        return template.replace(/\{([a-zA-Z0-9_]+)\}/g, (_match, paramKey: string) => {
          const val = params[paramKey];
          return val === undefined ? `{${paramKey}}` : String(val);
        });
      };
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    getSnapshot() {
      return { revision, locale };
    },
  };
}

// ── Global window.__ModuleLoader__ installer ─────────────────────────────────

export function installParityModuleLoader(): ParityModuleLoader {
  const modules = new Map<string, unknown>([
    ['react', React],
    ['react/jsx-runtime', ReactJSXRuntime],
    ['react-dom', ReactDOM],
    ['react-dom/client', ReactDOMClient],
    ['@deepseek-ai/cordis', Cordis],
    ['@deepseek-ai/dsh-client-ui-slots', UiSlots],
    ['@deepseek-ai/dsh-client-store', { defineStore, createSnapshotStore }],
    [
      '@deepseek-ai/dsh-client-ui-primitives',
      {
        Button,
        Modal,
        ShortcutKeys,
        Tooltip,
        Toast,
        IconCloseOutlineRegular,
        IconRefreshOutlineRegular,
        closeTopModal,
        focusWithoutRing,
        isBehindModal,
        rankByName,
        modalSelector,
        observeComposition,
      },
    ],
  ]);

  const requireModule = (id: string): unknown => {
    if (!modules.has(id)) {
      throw new Error(`[parity-slice] ModuleLoader missing dependency: ${id}`);
    }
    return modules.get(id);
  };

  const loader: ParityModuleLoader = {
    load(spec) {
      const exportsObj = spec.factory(requireModule);
      modules.set(spec.id, exportsObj);
      return exportsObj;
    },
    require: requireModule,
    has: (id) => modules.has(id),
  };

  (window as unknown as { __ModuleLoader__: ParityModuleLoader }).__ModuleLoader__ = loader;
  return loader;
}
