/**
 * Zero-dependency browser deferred view export (`official-web-profile-adapter#referenceView`).
 *
 * Allows any standard `aiapp-core` consumer app to assemble `shell` + `client` +
 * `referenceView` (+ optional `profileConfig`) through `scripts/build.ts` with
 * zero external npm packages, verifying deferred browser-export loading, honest
 * reference-harness boundary disclosure, and zero idle host dispatches.
 */
import {
  ADAPTER_BOUNDARY,
  type MountedWebProfileViewHandle,
  type WebProfileClientMountContext,
} from './types.js';

function createBadge(testId: string, text: string): HTMLSpanElement {
  const span = document.createElement('span');
  span.className = 'wp-badge';
  span.dataset.testid = testId;
  span.textContent = text;
  return span;
}

export function mountWebProfileView(
  rootEl: HTMLElement,
  context: WebProfileClientMountContext,
): MountedWebProfileViewHandle {
  const section = document.createElement('section');
  section.id = 'web-profile-view';
  section.dataset.viewPhase = 'view-ready';
  section.dataset.testid = 'view-ready';
  section.dataset.profile = 'web';
  section.dataset.adapterBoundary = ADAPTER_BOUNDARY;
  section.dataset.viewKind = 'reference-harness-view';

  const heading = document.createElement('h2');
  heading.textContent = 'Web Profile Reference Harness View (Deferred Browser Export)';
  section.appendChild(heading);

  const boundaryNote = document.createElement('p');
  boundaryNote.dataset.testid = 'reference-harness-boundary';
  boundaryNote.textContent =
    'Loaded via standard aiapp-core client/view assembly (reference harness adapter only; not an official DSH compatibility claim). Zero idle host dispatches.';
  section.appendChild(boundaryNote);

  const inventory = context.inventory ?? context.config?.inventory;
  if (inventory !== undefined) {
    const invBox = document.createElement('div');
    invBox.className = 'wp-inventory';
    invBox.dataset.testid = 'web-profile-inventory';
    invBox.dataset.inventoryLayers = String(inventory.layers.length);
    invBox.dataset.sessionQuerySqlite = inventory.sessionQuerySqliteTag;

    const invHeading = document.createElement('h3');
    invHeading.textContent = '6-Layer Denominator Configuration (Loaded via Client Manifest)';
    invBox.appendChild(invHeading);

    const metrics = document.createElement('div');
    metrics.className = 'wp-metrics';
    metrics.appendChild(createBadge('metric-layers', `Layers: ${inventory.layers.length}`));
    metrics.appendChild(
      createBadge('metric-total-rows', `Total Rows: ${inventory.totalEffectiveRows}`),
    );
    metrics.appendChild(createBadge('metric-active', `Active: ${inventory.counts.active}`));
    metrics.appendChild(createBadge('metric-deferred', `Deferred: ${inventory.counts.deferred}`));
    metrics.appendChild(createBadge('metric-disabled', `Disabled: ${inventory.counts.disabled}`));
    metrics.appendChild(
      createBadge('metric-offline-excluded', `Offline Excluded: ${inventory.counts.offlineExcluded}`),
    );
    metrics.appendChild(
      createBadge(
        'metric-session-query-sqlite',
        `session-query-sqlite: ${inventory.sessionQuerySqliteTag}`,
      ),
    );
    invBox.appendChild(metrics);

    const list = document.createElement('ol');
    list.className = 'wp-layers';
    list.dataset.testid = 'inventory-layer-list';
    for (const layer of inventory.layers) {
      const li = document.createElement('li');
      li.dataset.layerId = layer.id;
      const ruleText = typeof layer.ruleCount === 'number' ? ` — ${layer.ruleCount} rules` : '';
      li.textContent = `${layer.id} (${layer.layerName})${ruleText}`;
      list.appendChild(li);
    }
    invBox.appendChild(list);
    section.appendChild(invBox);
  } else {
    const noConfig = document.createElement('p');
    noConfig.dataset.testid = 'web-profile-config-absent';
    noConfig.textContent =
      'No web-profile-config export selected in app.views; running view without static inventory configuration.';
    section.appendChild(noConfig);
  }

  rootEl.replaceChildren(section);

  return {
    unmount: () => {
      section.remove();
    },
  };
}

export const mount = mountWebProfileView;
