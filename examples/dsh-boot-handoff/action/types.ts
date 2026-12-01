export type DeferredLoadMode = 'auto' | 'on-demand';

export interface AnalyzeDraftInput {
  text?: unknown;
  draft?: unknown;
}

export interface AnalyzeDraftResult {
  ok: true;
  hostMode: 'dsh-plugin';
  plugin: string;
  utf8Bytes: number;
  sha256: string;
  lineCount: number;
  nonEmptyLines: number;
  wordCount: number;
  normalizedPreview: string;
}

export interface DeferredMountContext {
  container?: HTMLElement | null;
  hostElement?: HTMLElement | null;
  draftText?: string;
  [key: string]: unknown;
}

export interface DeferredModuleMeta {
  id: string;
  title: string;
  mode: DeferredLoadMode;
  description: string;
  hostCalls: 0;
}

export interface DeferredMountResult {
  ok: true;
  id: string;
  mode: DeferredLoadMode;
  mounted: boolean;
  summary: string;
  hostCalls: 0;
}

export interface DeferredModuleHandle {
  id: string;
  mode: DeferredLoadMode;
  meta: DeferredModuleMeta;
  mount: (ctx?: DeferredMountContext | null) => DeferredMountResult;
}
