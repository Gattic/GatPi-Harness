import {
  fuzzyFilter,
  getSelectPageIndex,
  Input,
  truncateToWidth,
  type KeybindingsManager,
  type TUI,
} from "@earendil-works/pi-tui";

export type SuggestionModel = {
  provider: string;
  id: string;
  name?: string;
  label?: string;
  rank?: number;
};

type SuggestionModelRegistry = {
  getAvailable?(): unknown[];
};

type SelectorTheme = {
  fg(color: string, text: string): string;
  bold(text: string): string;
};

type SelectorOptions = {
  tui: TUI;
  theme: SelectorTheme;
  keybindings: KeybindingsManager;
  models: SuggestionModel[];
  currentRef?: string;
  initialQuery?: string;
  done: (value: string | null) => void;
};

const MAX_VISIBLE = 10;
// Same rank weighting as Pi's /model search: half a word-boundary match per rank step.
const RANK_SEARCH_PENALTY = 5;

export function suggestionModelRef(model: Pick<SuggestionModel, "provider" | "id">): string {
  return `${model.provider}/${model.id}`;
}

/** The available models normalized to the fields /model search matches, sorted by provider/model. */
export function availableSuggestionModels(registry: SuggestionModelRegistry | undefined): SuggestionModel[] {
  const byRef = new Map<string, SuggestionModel>();
  for (const entry of registry?.getAvailable?.() ?? []) {
    if (!entry || typeof entry !== "object") continue;
    const raw = entry as Record<string, unknown>;
    if (typeof raw.provider !== "string" || typeof raw.id !== "string" || !raw.provider || !raw.id) continue;
    const model: SuggestionModel = {
      provider: raw.provider,
      id: raw.id,
      ...(typeof raw.name === "string" ? { name: raw.name } : {}),
      ...(typeof raw.label === "string" ? { label: raw.label } : {}),
      ...(typeof raw.rank === "number" && Number.isFinite(raw.rank) ? { rank: raw.rank } : {}),
    };
    byRef.set(suggestionModelRef(model), model);
  }
  return [...byRef.values()].sort((a, b) => suggestionModelRef(a).localeCompare(suggestionModelRef(b)));
}

function searchSuffix(model: SuggestionModel): string {
  return `${model.name ? ` ${model.name}` : ""}${model.label ? ` ${model.label}` : ""}`;
}

/** Provider-first text, like the /model selector, so provider-prefixed queries rank exact providers first. */
export function suggestionModelSearchText(model: SuggestionModel): string {
  return `${model.provider} ${model.provider}/${model.id} ${model.provider} ${model.id}${searchSuffix(model)}`;
}

/** Id-first text, like the /model argument completions. */
export function suggestionModelCompletionSearchText(model: SuggestionModel): string {
  return `${model.id} ${model.provider} ${model.provider}/${model.id} ${model.provider} ${model.id}${searchSuffix(model)}`;
}

export function suggestionModelSearchPenalty(model: SuggestionModel): number {
  return (model.rank ?? 0) * RANK_SEARCH_PENALTY;
}

export function filterSuggestionModels(models: SuggestionModel[], query: string): SuggestionModel[] {
  return fuzzyFilter(models, query, suggestionModelSearchText, suggestionModelSearchPenalty);
}

export function suggestionModelCompletions(
  registry: SuggestionModelRegistry | undefined,
  prefix: string,
): Array<{ value: string; label: string; description: string }> | null {
  const models = availableSuggestionModels(registry);
  const filtered = fuzzyFilter(models, prefix, suggestionModelCompletionSearchText, suggestionModelSearchPenalty);
  if (!filtered.length) return null;
  return filtered.map((model) => ({
    value: suggestionModelRef(model),
    label: model.id,
    description: model.label ? `${model.provider} · ${model.label}` : model.provider,
  }));
}

function splitModelLabel(value: string): string[] {
  return value.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean);
}

/** A model name only when it adds words the ID does not, matching /model's labels. */
function distinctModelName(model: SuggestionModel): string | undefined {
  const name = model.name?.trim();
  if (!name) return undefined;
  const idWords = splitModelLabel(model.id);
  const tokens = new Set(idWords);
  const compactId = idWords.join("");
  const covered = (word: string) => tokens.has(word) || (word.length > 1 && compactId.includes(word));
  return splitModelLabel(name).every(covered) ? undefined : name;
}

export class PromptSuggestionModelSelector {
  readonly capturesViewportInput = true;
  private readonly tui: TUI;
  private readonly theme: SelectorTheme;
  private readonly keybindings: KeybindingsManager;
  private readonly models: SuggestionModel[];
  private readonly currentRef?: string;
  private readonly done: (value: string | null) => void;
  private readonly searchInput: Input;
  private filtered: SuggestionModel[];
  private selectedIndex = 0;
  private closed = false;
  private _focused = false;

  get focused(): boolean {
    return this._focused;
  }

  set focused(value: boolean) {
    this._focused = value;
    this.searchInput.focused = value;
  }

  constructor(options: SelectorOptions) {
    this.tui = options.tui;
    this.theme = options.theme;
    this.keybindings = options.keybindings;
    this.models = options.models;
    this.currentRef = options.currentRef;
    this.done = options.done;
    this.searchInput = new Input({ prompt: "> ", placeholder: "search models" });
    if (options.initialQuery) this.searchInput.setValue(options.initialQuery);
    this.searchInput.onSubmit = () => this.selectCurrent();
    this.filtered = [];
    this.filter(options.initialQuery ?? "");
  }

  private filter(query: string): void {
    if (query.trim()) {
      this.filtered = filterSuggestionModels(this.models, query);
      this.selectedIndex = 0;
      return;
    }
    this.filtered = this.models;
    const currentIndex = this.currentRef
      ? this.filtered.findIndex((model) => suggestionModelRef(model) === this.currentRef)
      : -1;
    this.selectedIndex = currentIndex >= 0 ? currentIndex : Math.min(this.selectedIndex, Math.max(0, this.filtered.length - 1));
  }

  private close(value: string | null): void {
    if (this.closed) return;
    this.closed = true;
    this.done(value);
  }

  private selectCurrent(): void {
    const selected = this.filtered[this.selectedIndex];
    if (selected) this.close(suggestionModelRef(selected));
  }

  handleInput(data: string): void {
    const pageIndex = getSelectPageIndex(
      this.keybindings,
      data,
      this.selectedIndex,
      this.filtered.length,
      MAX_VISIBLE,
    );
    if (this.keybindings.matches(data, "tui.select.up")) {
      if (!this.filtered.length) return;
      this.selectedIndex = this.selectedIndex === 0 ? this.filtered.length - 1 : this.selectedIndex - 1;
    } else if (this.keybindings.matches(data, "tui.select.down")) {
      if (!this.filtered.length) return;
      this.selectedIndex = this.selectedIndex === this.filtered.length - 1 ? 0 : this.selectedIndex + 1;
    } else if (pageIndex !== undefined) {
      if (!this.filtered.length) return;
      this.selectedIndex = pageIndex;
    } else if (this.keybindings.matches(data, "tui.select.confirm")) {
      this.selectCurrent();
      return;
    } else if (this.keybindings.matches(data, "tui.select.cancel")) {
      this.close(null);
      return;
    } else {
      const previousQuery = this.searchInput.getValue();
      this.searchInput.handleInput(data);
      const query = this.searchInput.getValue();
      if (query !== previousQuery) this.filter(query);
    }
    this.tui.requestRender();
  }

  render(width: number): string[] {
    const theme = this.theme;
    const lines: string[] = [];
    lines.push(theme.fg("accent", theme.bold("Prompt suggestion model")));
    if (this.currentRef) lines.push(theme.fg("muted", `Current: ${this.currentRef}`));
    lines.push("");
    lines.push(...this.searchInput.render(width));
    lines.push("");

    if (!this.filtered.length) {
      lines.push(theme.fg("muted", "  No matching models"));
      lines.push("");
      lines.push(theme.fg("dim", "  Type to search · ↑↓ navigate · Enter select · Esc cancel"));
      return lines;
    }

    const startIndex = Math.max(
      0,
      Math.min(this.selectedIndex - Math.floor(MAX_VISIBLE / 2), this.filtered.length - MAX_VISIBLE),
    );
    const endIndex = Math.min(startIndex + MAX_VISIBLE, this.filtered.length);
    for (let i = startIndex; i < endIndex; i++) {
      const model = this.filtered[i];
      if (!model) continue;
      const isSelected = i === this.selectedIndex;
      const isCurrent = suggestionModelRef(model) === this.currentRef;
      const cursor = isSelected ? theme.fg("accent", "→ ") : "  ";
      const currentMarker = isCurrent ? theme.fg("accent", "✓ ") : "  ";
      const modelText = isSelected ? theme.fg("accent", model.id) : model.id;
      const name = distinctModelName(model);
      const nameText = name ? theme.fg("muted", ` (${name})`) : "";
      const labelText = model.label ? theme.fg("muted", ` · ${model.label}`) : "";
      const providerBadge = theme.fg("muted", `[${model.provider}]`);
      lines.push(
        truncateToWidth(`${cursor}${currentMarker}${modelText}${nameText}${labelText} ${providerBadge}`, width, ""),
      );
    }
    if (startIndex > 0 || endIndex < this.filtered.length) {
      lines.push(theme.fg("muted", `  (${this.selectedIndex + 1}/${this.filtered.length})`));
    }
    lines.push("");
    lines.push(theme.fg("dim", "  Type to search · ↑↓ navigate · Enter select · Esc cancel"));
    return lines;
  }

  invalidate(): void {}
}
