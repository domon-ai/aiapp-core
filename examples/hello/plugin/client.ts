// Browser contribution of the hello plugin. Zero dependencies: only DOM and fetch.

const GREET_ENDPOINT = "/host/greet";
const READY_LABEL = "Say hello (ready)";
const RESPONSE_PREFIX = "Host says: ";

interface GreetResponsePayload {
  message?: unknown;
  servedAt?: unknown;
  pid?: unknown;
}

function renderResponse(target: HTMLElement | null, text: string): void {
  if (target !== null) {
    target.textContent = text;
  }
}

async function greet(button: HTMLButtonElement, response: HTMLElement | null): Promise<void> {
  button.disabled = true;
  try {
    const res = await fetch(GREET_ENDPOINT, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "world" }),
    });
    if (!res.ok) {
      renderResponse(response, `Host request failed with HTTP ${res.status}. Please try again.`);
      return;
    }
    const payload = (await res.json()) as GreetResponsePayload;
    const message =
      typeof payload.message === "string" ? payload.message : JSON.stringify(payload);
    // Observable host-execution evidence: render servedAt and pid (when present)
    // alongside the message so the page itself shows which runtime served it
    // (e.g. pid "workerd" under a real Worker runtime).
    const evidence =
      typeof payload.servedAt === "string"
        ? ` (at ${payload.servedAt}${
            typeof payload.pid === "number" || typeof payload.pid === "string" ? `, pid ${payload.pid}` : ""
          })`
        : "";
    renderResponse(response, `${RESPONSE_PREFIX}${message}${evidence}`);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    renderResponse(response, `Host request failed: ${detail}. Please try again.`);
  } finally {
    button.disabled = false;
  }
}

function activateClient(): void {
  const button = document.querySelector<HTMLButtonElement>("#hello-button");
  if (button === null) {
    return;
  }
  const response = document.querySelector<HTMLElement>("#hello-response");
  button.dataset.clientReady = "true";
  button.textContent = READY_LABEL;
  button.addEventListener("click", () => {
    void greet(button, response);
  });
}

if (document.readyState === "loading") {
  document.addEventListener("DOMContentLoaded", activateClient, { once: true });
} else {
  activateClient();
}
