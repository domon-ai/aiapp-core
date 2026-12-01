export interface SwappableViewDraft {
  text: string;
  selectionStart: number;
  selectionEnd: number;
  wasFocused: boolean;
  capturedAtMs: number;
  waitedForCompositionEnd: boolean;
}

export interface SwappableViewMountOptions {
  initialDraft?: SwappableViewDraft;
  hostEndpoint?: string;
  onReturnToEditor?: () => void;
}

export interface SwappableViewHandle {
  unmount: () => void;
  getDraftText: () => string;
}

export interface SwappableViewModule {
  mount?: (
    rootEl: HTMLElement,
    options?: SwappableViewMountOptions,
  ) => Promise<SwappableViewHandle> | SwappableViewHandle;
  mountOfficialComposer?: (
    rootEl: HTMLElement,
    options?: SwappableViewMountOptions,
  ) => Promise<SwappableViewHandle> | SwappableViewHandle;
}
