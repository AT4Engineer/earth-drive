import { CITIES, type City } from "./cities";

/** T menu: searchable list of US cities; picking one calls onPick. */
export class TeleportMenu {
  private readonly root: HTMLElement;
  private readonly input: HTMLInputElement;
  private readonly list: HTMLElement;
  private readonly overlay: HTMLElement;
  private matches: City[] = [];
  private sel = 0;

  constructor(private readonly onPick: (city: City) => void) {
    this.root = document.createElement("div");
    this.root.className = "tp-menu";
    this.root.hidden = true;
    this.root.innerHTML = `<div class="tp-title">Teleport to a city <span>(T)</span></div>
      <input class="tp-input" type="text" placeholder="Search cities…" autocomplete="off" spellcheck="false" />
      <div class="tp-list"></div>`;
    this.input = this.root.querySelector("input")!;
    this.list = this.root.querySelector(".tp-list")!;
    document.body.appendChild(this.root);

    this.overlay = document.createElement("div");
    this.overlay.className = "tp-loading";
    this.overlay.hidden = true;
    document.body.appendChild(this.overlay);

    this.input.addEventListener("input", () => this.render());
    this.input.addEventListener("keydown", (e) => {
      e.stopPropagation();
      if (e.key === "Escape") this.close();
      else if (e.key === "ArrowDown") { this.sel = Math.min(this.sel + 1, this.matches.length - 1); this.render(false); e.preventDefault(); }
      else if (e.key === "ArrowUp") { this.sel = Math.max(this.sel - 1, 0); this.render(false); e.preventDefault(); }
      else if (e.key === "Enter") { const c = this.matches[this.sel]; if (c) this.pick(c); }
    });
    this.input.addEventListener("keyup", (e) => e.stopPropagation());
    this.list.addEventListener("click", (e) => {
      const i = Number((e.target as HTMLElement).closest<HTMLElement>("[data-i]")?.dataset.i);
      const c = this.matches[i];
      if (c) this.pick(c);
    });
    window.addEventListener("keydown", (e) => {
      if (e.code !== "KeyT" || e.repeat || e.ctrlKey || e.metaKey || e.altKey) return;
      const t = document.activeElement;
      if (t instanceof HTMLInputElement || t instanceof HTMLTextAreaElement) return;
      e.preventDefault();
      if (this.root.hidden) this.open();
      else this.close();
    });
  }

  open(): void {
    this.root.hidden = false;
    this.input.value = "";
    this.sel = 0;
    this.render();
    window.setTimeout(() => this.input.focus(), 0);
  }

  close(): void {
    this.root.hidden = true;
    this.input.blur();
  }

  setLoading(text: string | undefined): void {
    this.overlay.hidden = !text;
    if (text) this.overlay.textContent = text;
  }

  private pick(c: City): void {
    this.close();
    this.onPick(c);
  }

  private render(resetSel = true): void {
    const q = this.input.value.trim().toLowerCase();
    this.matches = (q
      ? CITIES.filter((c) => `${c.name} ${c.state}`.toLowerCase().includes(q))
      : CITIES.slice()
    ).slice(0, 40);
    if (resetSel) this.sel = 0;
    this.list.innerHTML = this.matches
      .map((c, i) => `<div class="tp-item${i === this.sel ? " tp-item--sel" : ""}" data-i="${i}">${c.name}<span>${c.state}</span></div>`)
      .join("");
    this.list.querySelector(".tp-item--sel")?.scrollIntoView({ block: "nearest" });
  }
}
