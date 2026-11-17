import { DEBUG_TELEPORTS } from "../config";

export function mountDebugMenu(onTeleport: (id: string) => void): () => void {
  const root = document.createElement("div");
  root.id = "debug-menu";
  root.innerHTML = `
    <div class="debug-menu__title">Debug teleports</div>
    ${DEBUG_TELEPORTS.map(
      (t) => `<button type="button" data-teleport="${t.id}">${t.name}</button>`,
    ).join("")}
  `;
  root.addEventListener("click", (event) => {
    const btn = (event.target as HTMLElement).closest("[data-teleport]");
    if (!(btn instanceof HTMLElement)) return;
    const id = btn.getAttribute("data-teleport");
    if (id) onTeleport(id);
  });
  document.body.append(root);
  return () => root.remove();
}
