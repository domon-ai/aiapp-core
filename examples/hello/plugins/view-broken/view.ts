interface ViewContext {
  readonly viewId: string;
  readonly container: HTMLElement;
  subscribe(event: string, listener: (payload?: unknown) => void): () => void;
  registerShortcut(combo: string, handler: (event: KeyboardEvent) => void): () => void;
}

export function mount(ctx: ViewContext): void {
  const win = window as unknown as Record<string, number | undefined>;

  ctx.registerShortcut("Alt+k", () => {
    win.__brokenShortcutHits = (win.__brokenShortcutHits ?? 0) + 1;
  });

  ctx.subscribe("ping", () => {
    win.__brokenEventHits = (win.__brokenEventHits ?? 0) + 1;
  });

  const partial = document.createElement("p");
  partial.id = "broken-partial";
  partial.textContent = "Partial broken DOM that must be discarded";
  ctx.container.appendChild(partial);

  throw new Error("broken view failed mid-mount");
}
