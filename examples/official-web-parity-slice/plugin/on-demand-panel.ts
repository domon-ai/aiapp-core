export interface OnDemandPanelContext {
  root: HTMLElement;
}

export interface OnDemandPanelHandle {
  unmount: () => void;
}

export function mount(ctx: OnDemandPanelContext): OnDemandPanelHandle {
  const { root } = ctx;
  const panel = document.createElement('section');
  panel.setAttribute('data-on-demand-panel', 'true');
  panel.setAttribute('aria-label', 'On-demand parity panel');
  panel.style.marginTop = '12px';
  panel.style.padding = '12px';
  panel.style.border = '1px solid #cbd5e1';
  panel.style.borderRadius = '8px';
  panel.style.background = '#f8fafc';

  const heading = document.createElement('h3');
  heading.textContent = 'On-Demand Parity Diagnostics Panel';
  heading.style.margin = '0 0 6px 0';
  heading.style.fontSize = '14px';

  const detail = document.createElement('p');
  detail.textContent =
    'Loaded lazily on user click via parity-slice-on-demand (excluded from cold-open bundle).';
  detail.style.margin = '0';
  detail.style.fontSize = '13px';
  detail.style.color = '#334155';

  panel.append(heading, detail);
  root.replaceChildren(panel);

  const globalState = (window as unknown as {
    __AIAPP_PARITY_SLICE__?: { onDemandLoaded?: boolean };
  }).__AIAPP_PARITY_SLICE__;
  if (globalState) {
    globalState.onDemandLoaded = true;
  }

  return {
    unmount() {
      panel.remove();
    },
  };
}

export default mount;
