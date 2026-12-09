/** One entry in the tree context menu. Items with `children` open a submenu; items with `confirm` ask a second time inside the menu. */
export interface MenuItem {
  label: string;
  run?: () => void | Promise<void>;
  /** Submenu items, loaded when the submenu opens (so model catalogs are fetched lazily). */
  children?: () => MenuItem[] | Promise<MenuItem[]>;
  disabled?: boolean;
  danger?: boolean;
  /** Marks the current choice in a radio-style submenu. */
  checked?: boolean;
  /** Short reason shown after a disabled item's label. */
  hint?: string;
  /** Two-step confirmation shown in the menu itself instead of a browser dialog. */
  confirm?: { text: string; confirmLabel: string };
  separatorBefore?: boolean;
  /** Inline text field instead of a button: Enter submits the trimmed value (empty is ignored), Esc cancels and returns focus. */
  input?: { value: string; label: string; maxLength: number; onSubmit: (value: string) => void | Promise<void> };
}

export interface EffortChoice { value: string | null; label: string; checked: boolean }

/** Effort submenu choices: the role's default, then each level the model supports. Only an explicit override marks a level as current. */
export function effortMenuChoices(levels: readonly string[], current: string | null, overridden: boolean): EffortChoice[] {
  const saved = overridden ? current : null;
  return [
    { value: null, label: "Use role’s effort", checked: saved === null },
    ...levels.map(level => ({ value: level, label: level, checked: saved === level })),
  ];
}

/** Stop order for decommissioning a team: every non-lead seat first, leads last, so no worker is left orphaned if a stop fails midway. */
export function teamDecommissionOrder(agents: ReadonlyArray<{ id: string; role: string }>): string[] {
  return [...agents.filter(agent => agent.role !== "lead"), ...agents.filter(agent => agent.role === "lead")].map(agent => agent.id);
}

/** Keeps a menu of the given size inside the viewport, preferring the requested corner. */
export function clampMenuPosition(x: number, y: number, width: number, height: number, viewportWidth: number, viewportHeight: number, margin = 8): { left: number; top: number } {
  return {
    left: Math.max(margin, Math.min(x, viewportWidth - width - margin)),
    top: Math.max(margin, Math.min(y, viewportHeight - height - margin)),
  };
}

/** Places a submenu right of its parent item, flipping to the left when it would overflow, then clamping vertically. */
export function submenuPosition(parent: { left: number; right: number; top: number }, width: number, height: number, viewportWidth: number, viewportHeight: number, margin = 8): { left: number; top: number } {
  const left = parent.right + width + margin <= viewportWidth ? parent.right : parent.left - width;
  return clampMenuPosition(left, parent.top - 4, width, height, viewportWidth, viewportHeight, margin);
}

interface Level { el: HTMLElement; trigger: HTMLElement | null }

/**
 * Right-click / keyboard context menu with ARIA menu roles. One instance is reused; open() replaces any menu already showing.
 * Keys: arrows move, Right/Left open/close submenus, Enter/Space activate, Esc closes one level, Tab closes everything.
 */
export class ContextMenu {
  private levels: Level[] = [];
  private returnFocus: (() => HTMLElement | null) | null = null;
  private readonly onKey = (event: KeyboardEvent): void => this.handleKey(event);
  private readonly onPointer = (event: Event): void => { if (!this.levels.some(level => level.el.contains(event.target as Node))) this.close(); };
  private readonly onDismiss = (): void => this.close();

  get isOpen(): boolean { return this.levels.length > 0; }

  open(items: MenuItem[], x: number, y: number, returnFocus: () => HTMLElement | null): void {
    this.close(false);
    this.returnFocus = returnFocus;
    const level = this.build(items, null);
    document.body.append(level.el);
    this.levels = [level];
    const box = level.el.getBoundingClientRect();
    const spot = clampMenuPosition(x, y, box.width, box.height, window.innerWidth, window.innerHeight);
    level.el.style.left = `${spot.left}px`; level.el.style.top = `${spot.top}px`;
    this.focusItem(level.el, 0);
    document.addEventListener("keydown", this.onKey, true);
    document.addEventListener("pointerdown", this.onPointer, true);
    window.addEventListener("resize", this.onDismiss);
    window.addEventListener("blur", this.onDismiss);
    document.addEventListener("scroll", this.onDismiss, true);
  }

  close(restoreFocus = true): void {
    for (const level of this.levels) level.el.remove();
    this.levels = [];
    document.removeEventListener("keydown", this.onKey, true);
    document.removeEventListener("pointerdown", this.onPointer, true);
    window.removeEventListener("resize", this.onDismiss);
    window.removeEventListener("blur", this.onDismiss);
    document.removeEventListener("scroll", this.onDismiss, true);
    const target = restoreFocus ? this.returnFocus?.() : null;
    this.returnFocus = null;
    target?.focus();
  }

  /** Builds a menu level, or refills `into` so item handlers always refer to the element that is actually on screen. */
  private build(items: MenuItem[], trigger: HTMLElement | null, isSub = false, into?: HTMLElement): Level {
    const el = into ?? document.createElement("div");
    el.replaceChildren(); el.className = isSub ? "ctx-menu sub" : "ctx-menu"; el.setAttribute("role", "menu");
    for (const item of items) {
      if (item.separatorBefore) { const sep = document.createElement("div"); sep.className = "ctx-sep"; sep.setAttribute("role", "separator"); el.append(sep); }
      if (item.input) {
        const field = document.createElement("input"); field.type = "text"; field.className = "ctx-input"; field.tabIndex = -1;
        field.value = item.input.value; field.maxLength = item.input.maxLength; field.placeholder = item.input.label; field.setAttribute("aria-label", item.input.label);
        field.addEventListener("keydown", event => {
          if (event.key !== "Enter") return;
          event.preventDefault(); event.stopPropagation();
          const value = field.value.trim(); if (!value) return;
          this.close(); void item.input!.onSubmit(value);
        });
        el.append(field); continue;
      }
      const button = document.createElement("button"); button.type = "button"; button.tabIndex = -1;
      button.className = item.danger ? "ctx-item danger" : "ctx-item";
      button.setAttribute("role", item.checked !== undefined ? "menuitemradio" : "menuitem");
      if (item.checked !== undefined) button.setAttribute("aria-checked", String(item.checked));
      if (item.disabled) button.setAttribute("aria-disabled", "true");
      if (item.children) { button.setAttribute("aria-haspopup", "menu"); button.setAttribute("aria-expanded", "false"); }
      if (item.checked !== undefined) { const check = document.createElement("span"); check.className = "ctx-check"; check.textContent = item.checked ? "✓" : ""; button.append(check); }
      button.append(item.label + (item.disabled && item.hint ? ` (${item.hint})` : ""));
      if (item.children) { const arrow = document.createElement("span"); arrow.className = "ctx-arrow"; arrow.textContent = "▸"; arrow.setAttribute("aria-hidden", "true"); button.append(arrow); }
      button.addEventListener("click", () => void this.activate(item, button, el));
      button.addEventListener("mouseenter", () => { if (!item.disabled) { this.closeAfter(el); if (item.children) void this.openSub(item, button, el); button.focus(); } });
      el.append(button);
    }
    return { el, trigger };
  }

  private async activate(item: MenuItem, button: HTMLElement, owner: HTMLElement): Promise<void> {
    if (item.disabled) return;
    if (item.children) { await this.openSub(item, button, owner); return; }
    if (item.confirm) { this.showConfirm(item, owner); return; }
    this.close();
    await item.run?.();
  }

  private showConfirm(item: MenuItem, owner: HTMLElement): void {
    this.closeAfter(owner);
    const note = document.createElement("div"); note.className = "ctx-note"; note.textContent = item.confirm!.text;
    const confirm = { label: item.confirm!.confirmLabel, danger: true, ...(item.run ? { run: item.run } : {}) };
    const cancel: MenuItem = { label: "Cancel", run: () => undefined };
    this.build([confirm, cancel], null, owner.classList.contains("sub"), owner);
    owner.prepend(note);
    this.focusItem(owner, 0);
  }

  private async openSub(item: MenuItem, button: HTMLElement, owner: HTMLElement): Promise<void> {
    this.closeAfter(owner);
    button.setAttribute("aria-expanded", "true");
    const loading: MenuItem[] = [{ label: "Loading…", disabled: true }];
    const level = this.build(loading, button, true);
    document.body.append(level.el); this.levels.push(level);
    this.place(level.el, button);
    let items: MenuItem[];
    try { items = await item.children!(); } catch (error) { items = [{ label: error instanceof Error ? error.message : "Could not load choices.", disabled: true }]; }
    if (!this.levels.includes(level)) return;
    this.build(items.length ? items : [{ label: "Nothing to choose", disabled: true }], button, true, level.el);
    this.place(level.el, button);
    if (document.activeElement === button || level.el.contains(document.activeElement) || document.activeElement === document.body) this.focusItem(level.el, 0);
  }

  private place(el: HTMLElement, trigger: HTMLElement): void {
    const parent = trigger.getBoundingClientRect(); const box = el.getBoundingClientRect();
    const spot = submenuPosition(parent, box.width, box.height, window.innerWidth, window.innerHeight);
    el.style.left = `${spot.left}px`; el.style.top = `${spot.top}px`;
  }

  /** Closes every level opened after `owner`. */
  private closeAfter(owner: HTMLElement): void {
    const index = this.levels.findIndex(level => level.el === owner);
    for (const level of this.levels.splice(index + 1)) { level.trigger?.setAttribute("aria-expanded", "false"); level.el.remove(); }
  }

  private items(el: HTMLElement): HTMLElement[] { return Array.from(el.querySelectorAll<HTMLElement>('[role^="menuitem"], input.ctx-input')); }
  private focusItem(el: HTMLElement, index: number): void { const list = this.items(el); list[Math.max(0, Math.min(index, list.length - 1))]?.focus(); }

  private handleKey(event: KeyboardEvent): void {
    const top = this.levels[this.levels.length - 1]; if (!top) return;
    const list = this.items(top.el);
    const index = list.indexOf(document.activeElement as HTMLElement);
    const stop = (): void => { event.preventDefault(); event.stopPropagation(); };
    // Inside the text field, typing keys stay with the field; only up/down, Esc, Tab and Enter (handled by the field) navigate.
    if (document.activeElement instanceof HTMLInputElement && document.activeElement.classList.contains("ctx-input")
      && !["ArrowDown", "ArrowUp", "Escape", "Tab"].includes(event.key)) return;
    switch (event.key) {
      case "ArrowDown": stop(); this.focusItem(top.el, index < 0 ? 0 : (index + 1) % list.length); break;
      case "ArrowUp": stop(); this.focusItem(top.el, index <= 0 ? list.length - 1 : index - 1); break;
      case "Home": stop(); this.focusItem(top.el, 0); break;
      case "End": stop(); this.focusItem(top.el, list.length - 1); break;
      case "ArrowRight": { const current = list[index]; if (current?.getAttribute("aria-haspopup")) { stop(); current.click(); } break; }
      case "ArrowLeft": case "Escape": {
        stop();
        if (this.levels.length > 1) { const trigger = top.trigger; this.closeAfter(this.levels[this.levels.length - 2]!.el); trigger?.focus(); }
        else if (event.key === "Escape") this.close();
        break;
      }
      case "Enter": case " ": { const current = list[index]; if (current) { stop(); current.click(); } break; }
      case "Tab": stop(); this.close(); break;
      default: break;
    }
  }
}
