interface HostCallResult {
  ok: boolean;
  status: number;
  text: string;
}

interface ViewContext {
  readonly viewId: string;
  readonly container: HTMLElement;
  getDraft(): string;
  setDraft(value: string): void;
  subscribe(event: string, listener: (payload?: unknown) => void): () => void;
  registerShortcut(combo: string, handler: (event: KeyboardEvent) => void): () => void;
  callHost(service: string, input?: unknown): Promise<HostCallResult>;
}

function incrementGlobalCounter(key: string): number {
  const win = window as unknown as Record<string, number | undefined>;
  const next = (win[key] ?? 0) + 1;
  win[key] = next;
  return next;
}

export function mount(ctx: ViewContext): void {
  const wrapper = document.createElement("div");
  wrapper.dataset.view = "alpha";

  const heading = document.createElement("h2");
  heading.textContent = "Alpha View";
  wrapper.appendChild(heading);

  const label = document.createElement("label");
  label.htmlFor = "view-draft";
  label.textContent = "Shared draft";
  label.style.display = "block";
  label.style.marginBottom = "0.25rem";
  wrapper.appendChild(label);

  const textarea = document.createElement("textarea");
  textarea.id = "view-draft";
  textarea.rows = 3;
  textarea.style.width = "100%";
  textarea.style.boxSizing = "border-box";
  textarea.value = ctx.getDraft();
  textarea.addEventListener("input", () => {
    ctx.setDraft(textarea.value);
  });
  wrapper.appendChild(textarea);

  const counters = document.createElement("p");
  counters.style.margin = "0.75rem 0";

  let shortcutCount = 0;
  let eventCount = 0;

  const shortcutLabel = document.createTextNode("Alt+k hits: ");
  const shortcutEl = document.createElement("span");
  shortcutEl.id = "alpha-shortcut-count";
  shortcutEl.textContent = "0";

  const sep = document.createTextNode(" | Ping events: ");
  const eventEl = document.createElement("span");
  eventEl.id = "alpha-event-count";
  eventEl.textContent = "0";

  counters.append(shortcutLabel, shortcutEl, sep, eventEl);
  wrapper.appendChild(counters);

  const button = document.createElement("button");
  button.id = "hello-button";
  button.type = "button";
  button.dataset.clientReady = "true";
  button.textContent = "Say hello (alpha)";
  wrapper.appendChild(button);

  const response = document.createElement("p");
  response.id = "hello-response";
  response.setAttribute("role", "status");
  response.textContent = "No interaction yet.";
  wrapper.appendChild(response);

  button.addEventListener("click", () => {
    void (async () => {
      button.disabled = true;
      try {
        const result = await ctx.callHost("greet", { name: "world", view: "alpha" });
        response.textContent = result.text;
      } finally {
        button.disabled = false;
      }
    })();
  });

  ctx.registerShortcut("Alt+k", () => {
    shortcutCount += 1;
    shortcutEl.textContent = String(shortcutCount);
    incrementGlobalCounter("__alphaShortcutHits");
    incrementGlobalCounter("__totalShortcutHits");
  });

  ctx.subscribe("ping", () => {
    eventCount += 1;
    eventEl.textContent = String(eventCount);
    incrementGlobalCounter("__alphaEventHits");
    incrementGlobalCounter("__totalEventHits");
  });

  ctx.container.replaceChildren(wrapper);
}
