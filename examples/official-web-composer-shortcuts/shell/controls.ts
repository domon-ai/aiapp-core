/**
 * Generic, accessible contribution lifecycle controls for `shell.html`.
 * Zero external npm dependencies.
 */

export type ContributionStatus = 'loading' | 'enabled' | 'disabled' | 'error';

export type ContributionAction = 'enable' | 'disable' | 'retry';

export interface ContributionEntryState {
  id: string;
  label: string;
  status: ContributionStatus;
  error?: string | null;
}

export interface ContributionController {
  getItems: () => readonly ContributionEntryState[];
  subscribe: (listener: (items: readonly ContributionEntryState[]) => void) => () => void;
  enable: (id: string) => Promise<void> | void;
  disable: (id: string) => Promise<void> | void;
  retry: (id: string) => Promise<void> | void;
}

const STATUS_LABELS: Record<ContributionStatus, string> = {
  loading: 'Loading',
  enabled: 'Enabled',
  disabled: 'Disabled',
  error: 'Error',
};

interface ActionDescriptor {
  action: ContributionAction;
  label: string;
}

function getActionsForItem(item: ContributionEntryState): ActionDescriptor[] {
  switch (item.status) {
    case 'loading':
    case 'enabled':
      return [{ action: 'disable', label: `Disable ${item.label}` }];
    case 'disabled':
      return [{ action: 'enable', label: `Enable ${item.label}` }];
    case 'error':
      return [
        { action: 'retry', label: `Retry ${item.label}` },
        { action: 'disable', label: `Disable ${item.label}` },
      ];
  }
}

export function mountContributionControls(
  container: HTMLElement,
  controller: ContributionController,
): () => void {
  const doc = container.ownerDocument;
  const inFlight = new Set<string>();
  let disposed = false;

  const invokeAction = async (id: string, action: ContributionAction): Promise<void> => {
    const key = `${id}:${action}`;
    if (disposed || inFlight.has(key)) {
      return;
    }
    inFlight.add(key);
    render(controller.getItems());
    try {
      await controller[action](id);
    } finally {
      inFlight.delete(key);
      if (!disposed) {
        render(controller.getItems());
      }
    }
  };

  const render = (items: readonly ContributionEntryState[]): void => {
    if (disposed) {
      return;
    }
    if (items.length === 0) {
      container.hidden = true;
      container.replaceChildren();
      return;
    }

    container.hidden = false;
    const rows: HTMLElement[] = items.map((item) => {
      const row = doc.createElement('div');
      row.dataset.contributionRow = item.id;
      row.dataset.contributionStatus = item.status;

      const header = doc.createElement('div');
      header.className = 'contribution-row-header';

      const meta = doc.createElement('div');
      meta.className = 'contribution-row-meta';

      const labelEl = doc.createElement('span');
      labelEl.className = 'contribution-label';
      labelEl.textContent = item.label;

      const statusEl = doc.createElement('span');
      statusEl.dataset.contributionStatusText = item.id;
      statusEl.textContent = STATUS_LABELS[item.status];
      if (item.status !== 'error') {
        statusEl.setAttribute('role', 'status');
      }

      meta.append(labelEl, statusEl);

      const actionsEl = doc.createElement('div');
      actionsEl.className = 'contribution-actions';

      for (const descriptor of getActionsForItem(item)) {
        const btn = doc.createElement('button');
        btn.type = 'button';
        btn.dataset.contributionId = item.id;
        btn.dataset.contributionAction = descriptor.action;
        btn.textContent = descriptor.label;
        btn.disabled = inFlight.has(`${item.id}:${descriptor.action}`);
        btn.addEventListener('click', () => {
          void invokeAction(item.id, descriptor.action);
        });
        actionsEl.append(btn);
      }

      header.append(meta, actionsEl);

      const errorEl = doc.createElement('p');
      errorEl.dataset.contributionError = item.id;
      errorEl.setAttribute('role', 'alert');
      const isError = item.status === 'error';
      errorEl.hidden = !isError;
      errorEl.textContent = isError
        ? (item.error && item.error.trim().length > 0
            ? item.error
            : `Failed to load ${item.label}.`)
        : '';

      row.append(header, errorEl);
      return row;
    });

    container.replaceChildren(...rows);
  };

  render(controller.getItems());
  const unsubscribe = controller.subscribe((items) => {
    render(items);
  });

  return () => {
    if (disposed) {
      return;
    }
    disposed = true;
    unsubscribe();
    inFlight.clear();
    container.hidden = true;
    container.replaceChildren();
  };
}
