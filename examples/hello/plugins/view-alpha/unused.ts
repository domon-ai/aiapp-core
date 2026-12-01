// Intentionally unselected view export to verify that buildApp excludes unused
// exports from the composition lock and artifact store.
export function mount(ctx: { container: HTMLElement }): void {
  const notice = document.createElement("p");
  notice.textContent = "Unused view export";
  ctx.container.replaceChildren(notice);
}
