import { Input, Key, matchesKey, truncateToWidth, visibleWidth, type Component, type KeybindingsManager } from "@earendil-works/pi-tui";
import { migrateLegacyReasoningCache, supportedEffortsFromResult, supportsEffortPolicy } from "./reasoning.js";
import {
  MODEL_EDITABLE_FIELDS,
  batchSourceOptions,
  cloneJson,
  customWildcardOverride,
  deepEqualJson,
  effectiveFieldValue,
  effectiveModelWithOverride,
  fieldIsOverridden,
  findBatchSourceCandidate,
  inheritedApiWithoutManagedExact,
  resetEditableOverrideFields,
  resolveInheritedModel,
  setEditableOverrideField,
  type BatchSourceOption,
  type ModelEditableField,
} from "./model-editor.js";
import type { CachedModel, CachedProfile, DiscoveryCache, DoctorReport, ManagedConfig, ModelConfig, ModelPolicy, ModelsConfig, ParameterSourceCandidate } from "./types.js";

/**
 * Structural color functions so tui.ts only depends on pi-tui.
 * Adapt Pi's Theme via overlayThemeFromPi; tests use plainOverlayTheme.
 */
export interface OverlayTheme {
  accent(text: string): string;
  border(text: string): string;
  muted(text: string): string;
  dim(text: string): string;
  success(text: string): string;
  warning(text: string): string;
  error(text: string): string;
  bold(text: string): string;
  /** Background fill for the floating panel body (Pi: customMessageBg). */
  panelBg(text: string): string;
  /** Background fill for the highlighted row (Pi: selectedBg). */
  selectionBg(text: string): string;
}

export const plainOverlayTheme: OverlayTheme = {
  accent: (text) => text,
  border: (text) => text,
  muted: (text) => text,
  dim: (text) => text,
  success: (text) => text,
  warning: (text) => text,
  error: (text) => text,
  bold: (text) => text,
  panelBg: (text) => text,
  selectionBg: (text) => text,
};

type PiThemeColor = "accent" | "border" | "muted" | "dim" | "success" | "warning" | "error";
type PiThemeBg = "customMessageBg" | "selectedBg";

export function overlayThemeFromPi(theme: {
  fg(color: PiThemeColor, text: string): string;
  bold(text: string): string;
  bg?(color: PiThemeBg, text: string): string;
}): OverlayTheme {
  const bg = typeof theme.bg === "function" ? theme.bg.bind(theme) : undefined;
  return {
    accent: (text) => theme.fg("accent", text),
    border: (text) => theme.fg("border", text),
    muted: (text) => theme.fg("muted", text),
    dim: (text) => theme.fg("dim", text),
    success: (text) => theme.fg("success", text),
    warning: (text) => theme.fg("warning", text),
    error: (text) => theme.fg("error", text),
    bold: (text) => theme.bold(text),
    // Pi's Theme.bg resets only the background (49m) and fg styles reset only
    // the foreground (39m), so wrapping whole lines composes cleanly.
    panelBg: bg ? (text) => bg("customMessageBg", text) : (text) => text,
    selectionBg: bg ? (text) => bg("selectedBg", text) : (text) => text,
  };
}

export interface ModelOverlayState {
  selected: number;
  query: string;
  filter: "all" | "included" | "excluded" | "unavailable" | "missing-source" | "overridden";
}

export interface ModelOverlayChanges {
  policy: ModelPolicy;
  sources: Record<string, string>;
  overrideChanges?: Record<string, Partial<ModelConfig> | null>;
  overridePrevious?: Record<string, Partial<ModelConfig> | null>;
  apiChanges?: Record<string, string | null>;
}

export type ModelOverlayAction =
  | { type: "back"; state: ModelOverlayState }
  | { type: "save"; changes: ModelOverlayChanges; state: ModelOverlayState }
  | { type: "testModel"; modelId: string; state: ModelOverlayState }
  | { type: "probeReasoning"; modelId: string; state: ModelOverlayState };

type ModelManagerView = "list" | "source" | "fields" | "batch" | "modelApi" | "help";
type ModelHelpReturn = Exclude<ModelManagerView, "help">;

type ModelBatchActionId =
  | "include-marked"
  | "include-only-marked"
  | "exclude-marked"
  | "include-filtered"
  | "include-only-filtered"
  | "exclude-filtered"
  | "source-marked"
  | "source-filtered"
  | "source-all"
  | "clear-marked"
  | "clear-filtered"
  | "clear-all";

interface ModelBatchAction {
  id: ModelBatchActionId;
  label: string;
  description: string;
  confirm?: boolean;
  confirmMessage?: string;
}

interface ListNavigationInput {
  keybindings?: KeybindingsManager;
}

export class DoctorReportOverlay implements Component {
  private scroll = 0;

  constructor(
    private readonly report: DoctorReport,
    private readonly done: () => void,
    private readonly theme: OverlayTheme = plainOverlayTheme,
  ) {}

  render(width: number): string[] {
    const t = this.theme;
    const maxRows = listCapacity(6);
    const issues = this.report.issues;
    this.scroll = Math.max(0, Math.min(this.scroll, Math.max(0, issues.length - maxRows)));
    const visible = issues.slice(this.scroll, this.scroll + maxRows);
    const lines: string[] = [];
    lines.push(padLine(t.accent(t.bold("Doctor Report")), width));
    lines.push(padLine(t.muted(this.report.configDir), width));
    lines.push(padLine("", width));
    for (const issue of visible) {
      lines.push(padLine(`${statusColor(t, issue.level)(fitCell(issue.level.toUpperCase(), 7))} ${issue.code}: ${issue.message}`, width));
    }
    if (visible.length === 0) lines.push(padLine(t.muted("No issues recorded."), width));
    const scroll = scrollInfo(issues.length, this.scroll, this.scroll + visible.length);
    lines.push(padLine("", width));
    lines.push(padLine(t.dim(scroll ? `${scroll} · ↑↓ scroll · esc close` : "↑↓ scroll · esc close"), width));
    return [boxTop(width, t), ...lines.map((line) => frameLine(line, width, t)), boxBottom(width, t)];
  }

  handleInput(data: string): void {
    if (matchesKey(data, Key.escape) || data === "q") this.done();
    else if (isUp(data, {}) || data === "k") this.scroll = Math.max(0, this.scroll - 1);
    else if (isDown(data, {}) || data === "j") this.scroll += 1;
  }

  invalidate(): void {}
}

export class ReadOnlyTextOverlay implements Component {
  private scroll = 0;
  private readonly lines: string[];

  constructor(
    private readonly title: string,
    content: string,
    private readonly done: () => void,
    private readonly theme: OverlayTheme = plainOverlayTheme,
  ) {
    this.lines = content.split("\n");
  }

  render(width: number): string[] {
    const t = this.theme;
    const maxRows = listCapacity(5);
    this.scroll = Math.max(0, Math.min(this.scroll, Math.max(0, this.lines.length - maxRows)));
    const visible = this.lines.slice(this.scroll, this.scroll + maxRows);
    const output: string[] = [];
    output.push(padLine(t.accent(t.bold(this.title)), width));
    output.push(padLine("", width));
    for (const line of visible) output.push(padLine(line, width));
    const scroll = scrollInfo(this.lines.length, this.scroll, this.scroll + visible.length);
    output.push(padLine("", width));
    output.push(padLine(t.dim(scroll ? `${scroll} · ↑↓ scroll · esc close` : "↑↓ scroll · esc close"), width));
    return [boxTop(width, t), ...output.map((line) => frameLine(line, width, t)), boxBottom(width, t)];
  }

  handleInput(data: string): void {
    if (matchesKey(data, Key.escape) || data === "q") this.done();
    else if (isUp(data, {}) || data === "k") this.scroll = Math.max(0, this.scroll - 1);
    else if (isDown(data, {}) || data === "j") this.scroll += 1;
  }

  invalidate(): void {}
}

type CachedProfileModels = NonNullable<DiscoveryCache["profiles"][string]>["models"];

const MODEL_FIELD_LABELS: Record<ModelEditableField, string> = {
  contextWindow: "Context window",
  maxTokens: "Max output tokens",
  costInput: "Cost input",
  costOutput: "Cost output",
  reasoning: "Reasoning",
  imageInput: "Image input",
  api: "Model API",
};

const MODEL_FIELD_DESCRIPTIONS: Record<ModelEditableField, string> = {
  contextWindow: "Context window in tokens; blank or the inherited value removes the exact override.",
  maxTokens: "Maximum output tokens requested; blank or the inherited value removes the exact override.",
  costInput: "USD input cost per million tokens; blank removes that cost subkey.",
  costOutput: "USD output cost per million tokens; blank removes that cost subkey.",
  reasoning: "Whether the model advertises reasoning support; enter toggles the override.",
  imageInput: "Whether image input is declared; enter toggles text-only vs text+image.",
  api: "Managed profile API override; a custom exact api override is shown first and can be replaced here.",
};

const MODEL_FILTERS: Array<ModelOverlayState["filter"]> = ["all", "included", "excluded", "unavailable", "missing-source", "overridden"];

/**
 * Buffered model manager: edits (include/exclude, policy, parameter source,
 * custom override metadata, managed API override) accumulate in memory and
 * persist on ctrl+s. Esc with unsaved changes asks once before discarding.
 */
export class ModelManagerOverlay implements Component {
  private selected: number;
  private query: string;
  private filter: ModelOverlayState["filter"];
  private view: ModelManagerView = "list";
  private helpReturn: ModelHelpReturn = "list";
  private sourceSelected = 0;
  private sourceBatchIds: string[] | undefined;
  private marked = new Set<string>();
  private dirty = false;
  private confirmDiscard = false;
  private notice: string | undefined;

  private pendingPolicy: ModelPolicy;
  private pendingSources: Record<string, string>;
  private clearedSources = new Set<string>();
  private initialOverrides: Record<string, Partial<ModelConfig>>;
  private pendingOverrides: Record<string, Partial<ModelConfig>>;
  private pendingManagedApiChanges = new Map<string, string | null>();

  private fieldModelId: string | undefined;
  private fieldsSelected = 0;
  private fieldsEditingField: ModelEditableField | undefined;
  private fieldsInput = new Input();
  private fieldsResetArmed = false;

  private batchSelected = 0;
  private batchConfirmAction: ModelBatchActionId | undefined;
  private modelApiSelected = 0;

  constructor(
    private readonly input: {
      profile: ManagedConfig["profiles"][string];
      cache: NonNullable<DiscoveryCache["profiles"][string]>;
      initialState?: Partial<ModelOverlayState>;
      theme?: OverlayTheme;
      keybindings?: KeybindingsManager;
      runtimeApis?: string[];
      globalModelOverrides?: Record<string, Partial<ModelConfig>>;
      modelOverrides?: Record<string, Partial<ModelConfig>>;
      onAction: (action: ModelOverlayAction) => void;
    },
  ) {
    this.selected = input.initialState?.selected ?? 0;
    this.query = input.initialState?.query ?? "";
    this.filter = input.initialState?.filter ?? "all";
    this.pendingPolicy = {
      mode: input.profile.modelPolicy.mode,
      include: input.profile.modelPolicy.include ? [...input.profile.modelPolicy.include] : [],
      exclude: input.profile.modelPolicy.exclude ? [...input.profile.modelPolicy.exclude] : [],
    };
    // Keep saved selections for every model, including temporarily unavailable
    // or absent models; validation happens only when resolving a candidate for display.
    this.pendingSources = { ...(input.profile.parameterSourceSelections ?? {}) };
    this.initialOverrides = cloneJson(input.modelOverrides ?? {});
    this.pendingOverrides = cloneJson(this.initialOverrides);
  }

  hasUnsavedChanges(): boolean {
    return this.dirty || Object.keys(this.collectOverrideDelta().changes).length > 0 || this.pendingManagedApiChanges.size > 0;
  }

  showNotice(message: string): void {
    this.notice = message;
  }

  render(width: number): string[] {
    if (this.view === "source") return this.renderSourceView(width);
    if (this.view === "fields") return this.renderFieldsView(width);
    if (this.view === "batch") return this.renderBatchView(width);
    if (this.view === "modelApi") return this.renderModelApiView(width);
    if (this.view === "help") return this.renderHelpView(width);
    return this.renderListView(width);
  }

  private renderListView(width: number): string[] {
    const t = this.input.theme ?? plainOverlayTheme;
    const inner = Math.max(20, width - 4);
    const models = this.filteredModels();
    this.clampSelected(models.length);
    const allModels = Object.values(this.input.cache.models);
    const included = allModels.filter((model) => this.isIncluded(model.id)).length;

    const lines: string[] = [];
    const title = t.accent(t.bold(`Models · ${this.input.profile.id}`));
    const dirtyHint = this.hasUnsavedChanges() ? t.warning("● unsaved — ctrl+s to save") : "";
    lines.push(padLine(titleWithHint(title, dirtyHint, inner), width));
    const markedCount = [...this.marked].filter((id) => this.input.cache.models[id]).length;
    const summary = [`policy ${this.pendingPolicy.mode}`, `${included}/${allModels.length} included`, `filter ${this.filter}`];
    if (markedCount > 0) summary.push(`${markedCount} marked`);
    if (!this.query) summary.push("type to search");
    lines.push(padLine(t.muted(summary.join(" · ")), width));
    if (supportsEffortPolicy(this.input.profile.api)) lines.push(padLine(this.reasoningStatusLine(), width));
    if (this.query) lines.push(padLine(`search: ${this.query}${t.accent("▌")}`, width));
    const preLineCount = lines.length;

    // Responsive columns: always keep the model id readable first; show a
    // compact source when there is room and the full source in the selected detail.
    const widestId = Math.max(12, ...models.map((model) => visibleWidth(model.id)));
    const showSourceCell = inner >= 84;
    const showFullSourceCell = inner >= 124;
    let idWidth: number;
    let compactSourceWidth = 0;
    if (!showSourceCell) {
      idWidth = Math.max(12, inner - 23);
    } else if (showFullSourceCell) {
      const fullSourceWidth = Math.max(16, inner - 24 - Math.min(46, widestId));
      compactSourceWidth = Math.min(fullSourceWidth, 70);
      idWidth = Math.max(12, inner - 24 - compactSourceWidth);
    } else {
      compactSourceWidth = 16;
      idWidth = Math.max(12, inner - 24 - compactSourceWidth);
    }

    const detailParts = models[this.selected] ? this.describeModelDetailParts(models[this.selected]!) : [];
    const maxDetailLines = inner < 70 ? 1 : 2;
    const flowedDetail = detailParts.length > 0 ? flowHints(detailParts, Math.max(10, inner - 4)) : [];
    const detailLines = flowedDetail.length > maxDetailLines
      ? [...flowedDetail.slice(0, maxDetailLines - 1), `${truncateToWidth(flowedDetail[maxDetailLines - 1]!, Math.max(4, inner - 5))} …`]
      : flowedDetail;

    const maxHints = this.input.profile.api === "openai-completions" || this.input.profile.api === "openai-responses"
      ? [
          "enter toggle",
          "tab source",
          "ctrl+e fields",
          "ctrl+g mark",
          "ctrl+b batch",
          "ctrl+t test",
          "ctrl+r reasoning",
          "ctrl+p policy",
          "ctrl+f filter",
          "ctrl+s save",
          "? help",
          "esc back",
        ]
      : [
          "enter toggle",
          "tab source",
          "ctrl+e fields",
          "ctrl+g mark",
          "ctrl+b batch",
          "ctrl+t test",
          "ctrl+p policy",
          "ctrl+f filter",
          "ctrl+s save",
          "? help",
          "esc back",
        ];
    const hintLines = flowHints(maxHints, inner);
    const noticeLine = this.confirmDiscard
      ? "Unsaved changes — esc again to discard, ctrl+s to save."
      : this.notice;
    const afterLineCount = 1 + (noticeLine ? 1 : 0) + hintLines.length;
    const contentBudget = Math.max(1, overlayHeightBudget() - 2);
    const fixedWithoutRows = preLineCount + afterLineCount + detailLines.length;

    let maxRows = 0;
    if (models.length > 0) {
      const availableForRows = Math.max(1, contentBudget - fixedWithoutRows);
      maxRows = Math.min(models.length, availableForRows);
      const fits = (rows: number) => {
        const inWindowDetail = rows > 0 ? detailLines.length : 0;
        const scrollReserve = models.length > rows ? 1 : 0;
        return rows + inWindowDetail + scrollReserve <= availableForRows;
      };
      while (maxRows > 1 && !fits(maxRows)) maxRows -= 1;
    }

    const { start, end } = visibleWindow(models.length, this.selected, Math.max(1, maxRows));
    let selectedRowLine = -1;
    const rowLines: string[] = [];
    if (models.length === 0) {
      rowLines.push(padLine(t.muted("No models match the current filter/search."), width));
    } else {
      for (let index = start; index < end; index += 1) {
        const model = models[index]!;
        const isSelected = index === this.selected;
        const marker = isSelected ? t.accent("→ ") : "  ";
        const mark = this.marked.has(model.id) ? t.accent("* ") : "  ";
        const includedHere = this.isIncluded(model.id);
        const inc = includedHere ? t.success("✓ ") : t.dim("✗ ");
        const id = fitCell(model.id, idWidth);
        const source = this.describeSource(model.id);
        const match = this.matchFor(model.id);
        const overrideCount = Object.keys(this.pendingOverrides[model.id] ?? {}).length;
        const ovrCell = overrideCount > 0 ? t.warning(fitCell(`*${overrideCount}`, 5)) : t.dim(fitCell("—", 5));
        const cells: string[] = [];
        const idCell = isSelected ? t.accent(id) : includedHere ? id : t.dim(id);
        cells.push(idCell);
        if (showSourceCell) {
          const sourceLabel = showFullSourceCell ? source.label : this.compactSourceLabel(model.id);
          const sourceCell = fitCell(sourceLabel, compactSourceWidth);
          cells.push(source.pending ? t.warning(sourceCell) : showFullSourceCell && source.explicit ? sourceCell : t.muted(sourceCell));
        }
        cells.push(matchColor(t, match)(fitCell(match, 10)));
        cells.push(ovrCell);
        rowLines.push(padLine(`${marker}${mark}${inc}${cells.join(" ")}`, width));
        if (isSelected) {
          selectedRowLine = preLineCount + rowLines.length - 1;
          for (const detailLine of detailLines) {
            rowLines.push(padLine(`    ${t.dim(detailLine)}`, width));
          }
        }
      }
    }
    const scroll = scrollInfo(models.length, start, end);
    if (scroll) rowLines.push(padLine(t.muted(`  ${scroll}`), width));

    const output = [
      ...lines,
      ...rowLines,
      padLine("", width),
      ...(noticeLine ? [padLine(t.warning(noticeLine), width)] : []),
      ...hintLines.map((hintLine) => padLine(t.dim(hintLine), width)),
    ];
    return [
      boxTop(width, t),
      ...output.map((line, lineIndex) => frameLine(line, width, t, lineIndex === selectedRowLine ? t.selectionBg : t.panelBg)),
      boxBottom(width, t),
    ];
  }

  private compactSourceLabel(modelId: string): string {
    const label = this.describeSource(modelId).label;
    const pending = label.startsWith("* ");
    const raw = pending ? label.slice(2) : label;
    let compact = raw;
    if (raw.startsWith("pi:")) {
      const provider = raw.split(":")[1];
      compact = provider ? `pi/${provider}` : "pi";
    } else if (raw.startsWith("models-dev:")) {
      const provider = raw.split(":")[1];
      compact = provider ? `dev/${provider}` : "dev";
    } else if (raw.startsWith("endpoint-metadata") || raw.startsWith("endpoint:")) {
      compact = "endpoint";
    } else if (raw.startsWith("generated-default") || raw.startsWith("(built-in")) {
      compact = "default";
    }
    return pending ? `* ${compact}` : compact;
  }

  private describeModelDetailParts(model: CachedProfileModels[string]): string[] {
    const inherited = this.inheritedModelFor(model.id);
    const override = this.pendingOverrides[model.id];
    const effective = effectiveModelWithOverride(inherited, override);
    const source = this.describeSource(model.id);
    const match = this.matchFor(model.id);
    const keys = Object.keys(override ?? {});
    const overrideText = keys.length > 0 ? `${keys.length} override${keys.length === 1 ? "" : "s"}: ${keys.join(", ")}` : "no overrides";
    const parts = [
      `source ${source.label}${source.pending ? " (pending)" : ""}`,
      `ctx ${formatCompactNumber(effective.contextWindow)}`,
      `max ${formatCompactNumber(effective.maxTokens)}`,
      `match ${match}`,
      overrideText,
    ];
    if (!model.available) parts.push("unavailable");
    if (this.marked.has(model.id)) parts.push("marked");
    return parts;
  }

  /** One-line reasoning_effort status: manual override, per-model probe evidence, or pending. */
  private reasoningStatusLine(): string {
    const t = this.input.theme ?? plainOverlayTheme;
    const profile = this.input.profile;
    const modelId = this.filteredModels()[this.selected]?.id;
    const evidence = modelId ? migrateLegacyReasoningCache(this.input.cache.reasoning)?.[modelId] : undefined;
    if (profile.reasoningEfforts && profile.reasoningEfforts.length > 0) {
      return t.accent(`reasoning efforts: manual [${profile.reasoningEfforts.join(", ")}] — wins over probe`);
    }
    if (evidence?.error) return t.warning(`reasoning probe failed: ${evidence.error}`);
    if (evidence) {
      const derived = supportedEffortsFromResult(evidence);
      const accepted = derived.efforts && derived.efforts.length > 0 ? derived.efforts.join(", ") : "none";
      const source = evidence.advertised && evidence.advertised.length > 0 ? "endpoint-declared" : "probed";
      const hint = derived.inconclusive ? " (inconclusive)" : "";
      return t.accent(`reasoning efforts: ${source} [${accepted}]${hint} · ctrl+r re-probe`);
    }
    if (profile.discovery.reasoningProbe) return t.dim("reasoning probe pending — refresh or ctrl+r");
    return t.dim("reasoning: canonical low/medium/high — enable discovery.reasoningProbe or set reasoning efforts");
  }

  private renderFieldsView(width: number): string[] {
    const t = this.input.theme ?? plainOverlayTheme;
    const inner = Math.max(20, width - 4);
    const modelId = this.fieldModelId;
    const cacheModel = modelId ? this.input.cache.models[modelId] : undefined;
    if (!modelId || !cacheModel) {
      return [
        boxTop(width, t),
        frameLine(padLine(t.error("Model is no longer cached."), width), width, t),
        boxBottom(width, t),
      ];
    }
    const inherited = this.inheritedModelFor(modelId);
    const override = this.pendingOverrides[modelId];
    const effective = effectiveModelWithOverride(inherited, override);
    const rows = [...MODEL_EDITABLE_FIELDS, "reset"] as const;
    this.fieldsSelected = Math.max(0, Math.min(this.fieldsSelected, rows.length - 1));
    const maxRows = Math.max(3, listCapacity(10));
    const { start, end } = visibleWindow(rows.length, this.fieldsSelected, maxRows);

    const lines: string[] = [];
    const title = t.accent(t.bold(`Model Fields · ${this.input.profile.id}/${modelId}`));
    const dirtyHint = this.hasUnsavedChanges() ? t.warning("● unsaved") : "";
    lines.push(padLine(titleWithHint(title, dirtyHint, inner), width));
    lines.push(padLine(t.muted("Inherited values include source metadata and managed/wildcard layers; overrides apply last."), width));
    lines.push(padLine("", width));
    let selectedLine = -1;
    for (let index = start; index < end; index += 1) {
      const row = rows[index]!;
      const selected = index === this.fieldsSelected;
      const marker = selected ? t.accent("→ ") : "  ";
      if (row === "reset") {
        const label = fitCell("Reset editable fields", 22);
        const value = "clears editable values; preserves advanced keys";
        lines.push(padLine(`${marker}${selected ? t.accent(label) : label}${value}`, width));
        if (selected) {
          selectedLine = lines.length - 1;
          lines.push(padLine(`    ${t.dim("Enter twice to confirm. Removes editable override fields; compat, thinkingLevelMap, inputLimits and cache costs stay.")}`, width));
        }
        continue;
      }
      const field = row;
      const label = fitCell(MODEL_FIELD_LABELS[field], 22);
      let value: string;
      if (selected && this.fieldsEditingField === field) {
        value = this.fieldsInput.render(Math.max(10, inner - 26))[0] ?? "";
      } else if (field === "api") {
        const customApi = this.pendingOverrides[modelId]?.api;
        const managedApi = this.managedApiValue(modelId);
        if (customApi) value = `${customApi} · custom override (${managedApi ?? "unset"} managed)`;
        else if (managedApi) value = `${managedApi} · managed override`;
        else value = `${this.inheritedApiFor(modelId)} · inherited`;
      } else {
        const overridden = fieldIsOverridden(override, field);
        const raw = effectiveFieldValue(effective, field);
        let shown: string;
        if (field === "costInput" || field === "costOutput") shown = `$${trimNumber(Number(raw))}`;
        else if (field === "reasoning") shown = raw ? "Yes" : "No";
        else if (field === "imageInput") shown = raw ? "text + image" : "text only";
        else if (field === "contextWindow" || field === "maxTokens") shown = String(raw);
        else shown = String(raw);
        const suffix = overridden ? " · override" : " · inherited";
        value = `${shown}${overridden ? t.warning(suffix) : t.dim(suffix)}`;
      }
      lines.push(padLine(`${marker}${selected ? t.accent(label) : label}${value}`, width));
      if (selected) {
        selectedLine = lines.length - 1;
        lines.push(padLine(`    ${t.dim(MODEL_FIELD_DESCRIPTIONS[field])}`, width));
      }
    }
    const scroll = scrollInfo(rows.length, start, end);
    if (scroll) lines.push(padLine(t.muted(`  ${scroll}`), width));
    lines.push(padLine("", width));
    if (this.notice) lines.push(padLine(t.warning(this.notice), width));
    else {
      const count = Object.keys(override ?? {}).length;
      lines.push(padLine(t.muted(`${count} exact override field${count === 1 ? "" : "s"} · wildcard and advanced keys are preserved by field edits`), width));
    }
    lines.push(padLine(t.dim(this.fieldsEditingField
      ? "enter apply · blank / inherited value clears override · esc cancel edit"
      : "esc back · enter edit/toggle · x clear field · R reset (twice) · ctrl+s save · ? help"), width));
    return [
      boxTop(width, t),
      ...lines.map((line, lineIndex) => frameLine(line, width, t, lineIndex === selectedLine ? t.selectionBg : t.panelBg)),
      boxBottom(width, t),
    ];
  }

  private renderBatchView(width: number): string[] {
    const t = this.input.theme ?? plainOverlayTheme;
    const inner = Math.max(20, width - 4);
    const actions = this.batchActions();
    this.batchSelected = Math.max(0, Math.min(this.batchSelected, actions.length - 1));
    const maxRows = Math.max(3, listCapacity(9));
    const { start, end } = visibleWindow(actions.length, this.batchSelected, maxRows);
    const markedCount = [...this.marked].filter((id) => this.input.cache.models[id]).length;
    const filteredCount = this.filteredModels().length;
    const total = Object.keys(this.input.cache.models).length;

    const lines: string[] = [];
    lines.push(padLine(t.accent(t.bold(`Batch Actions · ${this.input.profile.id}`)), width));
    lines.push(padLine(t.muted(`scope: ${filteredCount} filtered · ${markedCount} marked (ctrl+g in list) · ${total} total`), width));
    lines.push(padLine("", width));
    let selectedLine = -1;
    for (let index = start; index < end; index += 1) {
      const action = actions[index]!;
      const selected = index === this.batchSelected;
      const marker = selected ? t.accent("→ ") : "  ";
      const confirmMark = this.batchConfirmAction === action.id ? " (!)" : "";
      lines.push(padLine(`${marker}${selected ? t.accent(action.label) : action.label}${t.warning(confirmMark)}`, width));
      if (selected) {
        selectedLine = lines.length - 1;
        lines.push(padLine(`    ${t.dim(action.description)}`, width));
      }
    }
    const scroll = scrollInfo(actions.length, start, end);
    if (scroll) lines.push(padLine(t.muted(`  ${scroll}`), width));
    lines.push(padLine("", width));
    if (this.notice) lines.push(padLine(t.warning(this.notice), width));
    lines.push(padLine(t.dim("enter run/confirm · ↑↓ choose · esc back · ? help"), width));
    return [
      boxTop(width, t),
      ...lines.map((line, lineIndex) => frameLine(line, width, t, lineIndex === selectedLine ? t.selectionBg : t.panelBg)),
      boxBottom(width, t),
    ];
  }

  private renderModelApiView(width: number): string[] {
    const t = this.input.theme ?? plainOverlayTheme;
    const modelId = this.fieldModelId;
    const inheritedApi = modelId ? this.inheritedApiFor(modelId) : this.input.profile.api;
    const options = ["Use inherited (clear API overrides)", ...(this.input.runtimeApis ?? [])];
    this.modelApiSelected = Math.max(0, Math.min(this.modelApiSelected, options.length - 1));
    const maxRows = Math.max(3, listCapacity(8));
    const { start, end } = visibleWindow(options.length, this.modelApiSelected, maxRows);
    const lines: string[] = [];
    lines.push(padLine(t.accent(t.bold(`Model API Override · ${modelId ?? ""}`)), width));
    lines.push(padLine(t.muted(`inherited api: ${inheritedApi}`), width));
    lines.push(padLine("", width));
    let selectedLine = -1;
    for (let index = start; index < end; index += 1) {
      const selected = index === this.modelApiSelected;
      const marker = selected ? t.accent("→ ") : "  ";
      lines.push(padLine(`${marker}${selected ? t.accent(options[index]!) : options[index]!}`, width));
      if (selected) selectedLine = lines.length - 1;
    }
    const scroll = scrollInfo(options.length, start, end);
    if (scroll) lines.push(padLine(t.muted(`  ${scroll}`), width));
    lines.push(padLine("", width));
    lines.push(padLine(t.dim("enter select · esc back · choosing an api clears any shadowed custom exact api override"), width));
    return [
      boxTop(width, t),
      ...lines.map((line, lineIndex) => frameLine(line, width, t, lineIndex === selectedLine ? t.selectionBg : t.panelBg)),
      boxBottom(width, t),
    ];
  }

  private renderSourceView(width: number): string[] {
    const t = this.input.theme ?? plainOverlayTheme;
    const inner = Math.max(20, width - 4);
    const batchIds = this.sourceBatchIds;
    const model = batchIds ? undefined : this.filteredModels()[this.selected];
    const targetModels = batchIds
      ? batchIds.map((id) => this.input.cache.models[id]).filter((item): item is CachedProfileModels[string] => Boolean(item))
      : model ? [model] : [];
    const batchOptions = batchIds ? batchSourceOptions(targetModels) : undefined;
    const candidates = model?.candidates ?? [];
    const sourceRows = batchOptions
      ? ["(auto)", ...batchOptions.map((option) => option.label)]
      : ["(auto)", ...candidates.map((candidate) => candidate.sourceId)];
    this.sourceSelected = Math.max(0, Math.min(this.sourceSelected, Math.max(0, sourceRows.length - 1)));
    const currentSourceId = model ? this.resolveSourceId(model.id) : undefined;

    const lines: string[] = [];
    lines.push(padLine(t.accent(t.bold(batchIds ? `Parameter Source · ${batchIds.length} models` : `Parameter Source · ${model?.id ?? ""}`)), width));
    if (batchIds) {
      lines.push(padLine(t.muted("choose source type + provider; each model resolves its own matching source id"), width));
    } else {
      lines.push(padLine(t.muted("choose where this model's parameters come from"), width));
    }
    lines.push(padLine(t.muted("exact = same id · normalized = id variant · fuzzy = similar id — verify before trusting"), width));
    lines.push(padLine("", width));

    const maxRows = listCapacity(8);
    const { start, end } = visibleWindow(sourceRows.length, this.sourceSelected, maxRows);
    let selectedRowLine = -1;
    for (let index = start; index < end; index += 1) {
      const isSelected = index === this.sourceSelected;
      const marker = isSelected ? t.accent("→ ") : "  ";
      if (batchIds && batchOptions) {
        const option = index === 0 ? undefined : batchOptions[index - 1];
        const matched = option ? targetModels.filter((item) => findBatchSourceCandidate(item, option)).length : targetModels.length;
        const label = option?.label ?? "(auto)";
        const labelCell = fitCell(label, Math.max(16, inner - 24));
        const detail = option
          ? `${matched}/${targetModels.length} matched`
          : "clear source selections";
        lines.push(padLine(`${marker}${isSelected ? t.accent(labelCell) : labelCell} ${t.muted(detail)}`, width));
      } else {
        const candidate = index === 0 ? undefined : candidates[index - 1]!;
        const infoWidth = 26;
        const sourceWidth = Math.max(16, inner - 2 - 1 - 10 - 1 - infoWidth - 1 - 9);
        const sourceCell = fitCell(candidate?.sourceId ?? "(auto)", sourceWidth);
        const cells = [
          isSelected ? t.accent(sourceCell) : sourceCell,
          candidate ? matchColor(t, candidate.match)(fitCell(candidate.match, 10)) : t.muted(fitCell("auto", 10)),
          t.muted(fitCell(candidate ? describeCandidate(candidate) : "candidates[0]", infoWidth)),
          (candidate ? candidate.sourceId === currentSourceId : !currentSourceId) ? t.muted("(current)") : "         ",
        ];
        lines.push(padLine(`${marker}${cells.join(" ")}`, width));
      }
      if (isSelected) selectedRowLine = lines.length - 1;
    }
    const scroll = scrollInfo(sourceRows.length, start, end);
    if (scroll) lines.push(padLine(t.muted(`  ${scroll}`), width));
    lines.push(padLine("", width));
    if (this.notice) lines.push(padLine(t.warning(this.notice), width));
    lines.push(padLine(t.dim("enter select · esc back · ? help"), width));
    return [
      boxTop(width, t),
      ...lines.map((line, lineIndex) => frameLine(line, width, t, lineIndex === selectedRowLine ? t.selectionBg : t.panelBg)),
      boxBottom(width, t),
    ];
  }

  private renderHelpView(width: number): string[] {
    const t = this.input.theme ?? plainOverlayTheme;
    const inner = Math.max(20, width - 4);
    const sections: Array<[string, string[]]> = [
      ["List", [
        "type search", "ctrl+f filter (all/included/excluded/unavailable/missing-source/overridden)",
        "enter/space include toggle", "ctrl+g mark", "tab source", "ctrl+e edit fields", "ctrl+b batch",
        "ctrl+t test model", "ctrl+r probe reasoning", "ctrl+p policy", "ctrl+s save", "esc back", "? help",
      ]],
      ["Fields", [
        "enter edit/toggle/select", "blank or inherited value clears field", "x clear field override",
        "R reset editable fields (twice to confirm)", "ctrl+s save", "esc back",
      ]],
      ["Batch", [
        "ctrl+b open", "enter run; clear actions need a second enter", "source actions choose type+provider",
        "esc back", "? help",
      ]],
    ];
    const lines: string[] = [];
    lines.push(padLine(t.accent(t.bold(`Help · Models · ${this.input.profile.id}`)), width));
    lines.push(padLine("", width));
    for (const [heading, hints] of sections) {
      lines.push(padLine(t.accent(t.bold(heading)), width));
      for (const hintLine of flowHints(hints, inner)) lines.push(padLine(t.dim(hintLine), width));
    }
    lines.push(padLine("", width));
    lines.push(padLine(t.dim("esc / ? / enter close"), width));
    const budget = overlayHeightBudget();
    if (lines.length + 2 > budget) {
      const keep = Math.max(4, budget - 2);
      const clipped = lines.slice(0, keep);
      clipped[clipped.length - 1] = padLine(t.dim("… narrow terminal · widen for full help · esc closes"), width);
      return [boxTop(width, t), ...clipped.map((line) => frameLine(line, width, t)), boxBottom(width, t)];
    }
    return [
      boxTop(width, t),
      ...lines.map((line) => frameLine(line, width, t)),
      boxBottom(width, t),
    ];
  }

  handleInput(data: string): void {
    if (this.view === "help") return this.handleHelpInput(data);
    if (this.view === "source") return this.handleSourceInput(data);
    if (this.view === "fields") return this.handleFieldsInput(data);
    if (this.view === "batch") return this.handleBatchInput(data);
    if (this.view === "modelApi") return this.handleModelApiInput(data);

    const wasConfirmingDiscard = this.confirmDiscard;
    this.notice = undefined;
    const models = this.filteredModels();
    this.clampSelected(models.length);
    const selectedModel = models[this.selected];

    if (data === "?") return this.openHelp("list");
    if (matchesKey(data, Key.escape)) {
      if (wasConfirmingDiscard) return this.input.onAction({ type: "back", state: this.state() });
      if (this.query) {
        this.query = "";
        this.selected = 0;
        return;
      }
      if (this.hasUnsavedChanges()) {
        this.confirmDiscard = true;
        return;
      }
      return this.input.onAction({ type: "back", state: this.state() });
    }
    this.confirmDiscard = false;

    if (matchesKey(data, Key.ctrl("s"))) return this.emitSave();
    if (selectedModel && matchesKey(data, Key.ctrl("e"))) return this.openFieldsView(selectedModel.id);
    if (selectedModel && matchesKey(data, Key.ctrl("t"))) return this.input.onAction({ type: "testModel", modelId: selectedModel.id, state: this.state() });
    if ((this.input.profile.api === "openai-completions" || this.input.profile.api === "openai-responses") && selectedModel && matchesKey(data, Key.ctrl("r"))) {
      return this.input.onAction({ type: "probeReasoning", modelId: selectedModel.id, state: this.state() });
    }
    if (selectedModel && matchesKey(data, Key.ctrl("g"))) {
      if (this.marked.has(selectedModel.id)) this.marked.delete(selectedModel.id);
      else this.marked.add(selectedModel.id);
      this.notice = `${this.marked.size} model${this.marked.size === 1 ? "" : "s"} marked.`;
      return;
    }
    if (matchesKey(data, Key.ctrl("b"))) {
      this.view = "batch";
      this.batchSelected = 0;
      this.batchConfirmAction = undefined;
      return;
    }
    if (isUp(data, this.input)) this.selected = Math.max(0, this.selected - 1);
    else if (isDown(data, this.input)) this.selected = Math.min(Math.max(0, models.length - 1), this.selected + 1);
    else if (matchesKey(data, Key.ctrl("p"))) this.cyclePolicy();
    else if (matchesKey(data, Key.ctrl("f"))) this.cycleFilter();
    else if (matchesKey(data, Key.tab)) {
      if (!selectedModel) return;
      if (selectedModel.candidates.length === 0) {
        this.notice = `${selectedModel.id} has no Parameter Source candidates — refresh or add overrides.`;
        return;
      }
      const currentId = this.resolveSourceId(selectedModel.id);
      const currentIndex = currentId ? selectedModel.candidates.findIndex((candidate) => candidate.sourceId === currentId) + 1 : 0;
      this.sourceBatchIds = undefined;
      this.sourceSelected = Math.max(0, currentIndex);
      this.view = "source";
    } else if (selectedModel && (isConfirm(data, this.input) || data === " ")) this.toggleModel(selectedModel.id);
    else if (matchesKey(data, Key.backspace)) {
      this.query = this.query.slice(0, -1);
      this.selected = 0;
    } else if (data.length === 1 && data > " ") {
      this.query += data;
      this.selected = 0;
    }
  }

  private handleHelpInput(data: string): void {
    if (matchesKey(data, Key.escape) || data === "?" || data === "q" || isConfirm(data, this.input)) {
      this.view = this.helpReturn;
      this.notice = undefined;
    }
  }

  private openHelp(returnView: ModelHelpReturn): void {
    this.helpReturn = returnView;
    this.view = "help";
    this.notice = undefined;
  }

  private emitSave(): void {
    if (!this.hasUnsavedChanges()) {
      this.notice = "Nothing to save.";
      return;
    }
    const delta = this.collectOverrideDelta();
    const changes: ModelOverlayChanges = {
      policy: activePolicy(this.pendingPolicy),
      sources: { ...this.pendingSources },
    };
    if (Object.keys(delta.changes).length > 0) {
      changes.overrideChanges = delta.changes;
      changes.overridePrevious = delta.previous;
    }
    if (this.pendingManagedApiChanges.size > 0) {
      changes.apiChanges = Object.fromEntries(this.pendingManagedApiChanges.entries());
    }
    this.input.onAction({ type: "save", changes, state: this.state() });
  }

  private collectOverrideDelta(): {
    changes: Record<string, Partial<ModelConfig> | null>;
    previous: Record<string, Partial<ModelConfig> | null>;
  } {
    const changes: Record<string, Partial<ModelConfig> | null> = {};
    const previous: Record<string, Partial<ModelConfig> | null> = {};
    const ids = new Set([...Object.keys(this.initialOverrides), ...Object.keys(this.pendingOverrides)]);
    for (const modelId of ids) {
      const before = this.initialOverrides[modelId] ?? null;
      const after = this.pendingOverrides[modelId] ?? null;
      if (deepEqualJson(before, after)) continue;
      changes[modelId] = after;
      previous[modelId] = before;
    }
    return { changes, previous };
  }

  private openFieldsView(modelId: string): void {
    this.view = "fields";
    this.fieldModelId = modelId;
    this.fieldsSelected = 0;
    this.fieldsEditingField = undefined;
    this.fieldsInput = new Input();
    this.fieldsResetArmed = false;
    this.notice = undefined;
  }

  private inheritedModelFor(modelId: string): ModelConfig {
    const cacheModel = this.input.cache.models[modelId];
    if (!cacheModel) throw new Error(`Unknown cached model ${modelId}`);
    return resolveInheritedModel({
      profile: this.input.profile,
      cacheModel,
      sourceId: this.resolveSourceId(modelId),
      globalModelOverrides: this.input.globalModelOverrides,
      customWildcard: customWildcardOverride(this.pendingOverrides),
      reasoningEvidence: migrateLegacyReasoningCache(this.input.cache.reasoning),
    });
  }

  private inheritedApiFor(modelId: string): string {
    const cacheModel = this.input.cache.models[modelId];
    if (!cacheModel) return this.input.profile.api;
    return inheritedApiWithoutManagedExact({
      profile: this.input.profile,
      cacheModel,
      sourceId: this.resolveSourceId(modelId),
    });
  }

  private managedApiInitial(modelId: string): string | null {
    const value = this.input.profile.modelOverrides?.[modelId]?.api;
    return typeof value === "string" ? value : null;
  }

  private managedApiValue(modelId: string): string | null {
    if (this.pendingManagedApiChanges.has(modelId)) return this.pendingManagedApiChanges.get(modelId) ?? null;
    return this.managedApiInitial(modelId);
  }

  private setManagedApiValue(modelId: string, value: string | null): void {
    if (value === this.managedApiInitial(modelId)) this.pendingManagedApiChanges.delete(modelId);
    else this.pendingManagedApiChanges.set(modelId, value);
  }

  private setPendingOverride(modelId: string, override: Partial<ModelConfig> | undefined): void {
    if (!override || Object.keys(override).length === 0) delete this.pendingOverrides[modelId];
    else this.pendingOverrides[modelId] = override;
  }

  private setCustomField(modelId: string, field: "contextWindow" | "maxTokens" | "costInput" | "costOutput" | "reasoning" | "imageInput", value: unknown | undefined): void {
    const next = setEditableOverrideField(this.pendingOverrides[modelId], field, value);
    this.setPendingOverride(modelId, next);
  }

  private clearCustomApi(modelId: string): void {
    const current = this.pendingOverrides[modelId];
    if (!current || !Object.prototype.hasOwnProperty.call(current, "api")) return;
    const next = cloneJson(current) as Record<string, unknown>;
    delete next.api;
    this.setPendingOverride(modelId, Object.keys(next).length > 0 ? (next as Partial<ModelConfig>) : undefined);
  }

  private handleFieldsInput(data: string): void {
    this.notice = undefined;
    const modelId = this.fieldModelId;
    if (!modelId) {
      this.view = "list";
      return;
    }
    if (this.fieldsEditingField) {
      if (matchesKey(data, Key.escape)) {
        this.fieldsEditingField = undefined;
        this.fieldsInput = new Input();
        return;
      }
      if (isConfirm(data, this.input)) {
        const field = this.fieldsEditingField;
        const raw = this.fieldsInput.getValue();
        this.fieldsEditingField = undefined;
        this.fieldsInput = new Input();
        this.applyFieldTextEdit(modelId, field, raw);
        return;
      }
      this.fieldsInput.handleInput(data);
      return;
    }
    const rows = [...MODEL_EDITABLE_FIELDS, "reset"] as const;
    this.fieldsSelected = Math.max(0, Math.min(this.fieldsSelected, rows.length - 1));
    if (data === "?") return this.openHelp("fields");
    if (matchesKey(data, Key.escape)) {
      this.view = "list";
      this.fieldsResetArmed = false;
      return;
    }
    if (matchesKey(data, Key.ctrl("s"))) return this.emitSave();
    if (isUp(data, this.input) || data === "k") {
      this.fieldsSelected = Math.max(0, this.fieldsSelected - 1);
      this.fieldsResetArmed = false;
      return;
    }
    if (isDown(data, this.input) || data === "j") {
      this.fieldsSelected = Math.min(rows.length - 1, this.fieldsSelected + 1);
      this.fieldsResetArmed = false;
      return;
    }
    const row = rows[this.fieldsSelected]!;
    if (data === "R") {
      this.fieldsSelected = rows.length - 1;
      this.handleResetEditableAction(modelId);
      return;
    }
    if (data === "x") {
      this.clearSelectedFieldOverride(modelId, row);
      return;
    }
    if (!isConfirm(data, this.input)) return;
    if (row === "reset") {
      this.handleResetEditableAction(modelId);
      return;
    }
    if (row === "api") {
      this.openModelApiView(modelId);
      return;
    }
    if (row === "reasoning" || row === "imageInput") {
      this.toggleFieldOverride(modelId, row);
      return;
    }
    const inherited = this.inheritedModelFor(modelId);
    const effective = effectiveModelWithOverride(inherited, this.pendingOverrides[modelId]);
    this.fieldsEditingField = row;
    this.fieldsInput = new Input();
    this.fieldsInput.setValue(String(effectiveFieldValue(effective, row)));
    this.fieldsInput.handleInput("\x1b[F");
  }

  private applyFieldTextEdit(modelId: string, field: ModelEditableField, raw: string): void {
    if (field === "api" || field === "reasoning" || field === "imageInput") return;
    const inherited = this.inheritedModelFor(modelId);
    const baseline = effectiveFieldValue(inherited, field) as number;
    const trimmed = raw.trim();
    if (!trimmed) {
      this.setCustomField(modelId, field, undefined);
      this.notice = `Cleared ${MODEL_FIELD_LABELS[field]} override; using inherited value.`;
      return;
    }
    const parsed = Number(trimmed);
    if (field === "contextWindow" || field === "maxTokens") {
      if (!Number.isInteger(parsed) || parsed <= 0) {
        this.notice = `${MODEL_FIELD_LABELS[field]} must be a positive integer.`;
        return;
      }
    } else if (!Number.isFinite(parsed) || parsed < 0) {
      this.notice = `${MODEL_FIELD_LABELS[field]} must be a finite non-negative number.`;
      return;
    }
    if (parsed === baseline) {
      this.setCustomField(modelId, field, undefined);
      this.notice = `${MODEL_FIELD_LABELS[field]} matches inherited value; override cleared.`;
    } else {
      this.setCustomField(modelId, field, parsed);
      this.notice = `Updated ${MODEL_FIELD_LABELS[field]} override.`;
    }
  }

  private toggleFieldOverride(modelId: string, field: "reasoning" | "imageInput"): void {
    const inherited = this.inheritedModelFor(modelId);
    const effective = effectiveModelWithOverride(inherited, this.pendingOverrides[modelId]);
    const baseline = effectiveFieldValue(inherited, field) as boolean;
    const next = !(effectiveFieldValue(effective, field) as boolean);
    if (next === baseline) {
      this.setCustomField(modelId, field, undefined);
      this.notice = `Cleared ${MODEL_FIELD_LABELS[field]} override; using inherited value.`;
    } else {
      this.setCustomField(modelId, field, next);
      this.notice = `Updated ${MODEL_FIELD_LABELS[field]} override.`;
    }
  }

  private clearSelectedFieldOverride(modelId: string, row: ModelEditableField | "reset"): void {
    this.fieldsResetArmed = false;
    if (row === "reset") return;
    if (row === "api") {
      this.clearCustomApi(modelId);
      this.setManagedApiValue(modelId, null);
      this.notice = `Cleared Model API overrides; using inherited ${this.inheritedApiFor(modelId)}.`;
      return;
    }
    this.setCustomField(modelId, row, undefined);
    this.notice = `Cleared ${MODEL_FIELD_LABELS[row]} override; using inherited value.`;
  }

  private handleResetEditableAction(modelId: string): void {
    if (!this.fieldsResetArmed) {
      this.fieldsResetArmed = true;
      this.notice = "Press enter or R again to clear editable override fields (advanced keys preserved).";
      return;
    }
    this.fieldsResetArmed = false;
    const next = resetEditableOverrideFields(this.pendingOverrides[modelId]);
    this.setPendingOverride(modelId, next);
    this.setManagedApiValue(modelId, null);
    this.notice = "Cleared editable overrides; advanced keys preserved.";
  }

  private openModelApiView(modelId: string): void {
    this.view = "modelApi";
    this.fieldModelId = modelId;
    const runtimeApis = this.input.runtimeApis ?? [];
    const currentManaged = this.managedApiValue(modelId);
    const index = currentManaged ? runtimeApis.indexOf(currentManaged) : -1;
    this.modelApiSelected = index >= 0 ? index + 1 : 0;
    this.notice = undefined;
  }

  private handleModelApiInput(data: string): void {
    this.notice = undefined;
    const options = ["Use inherited (clear API overrides)", ...(this.input.runtimeApis ?? [])];
    this.modelApiSelected = Math.max(0, Math.min(this.modelApiSelected, options.length - 1));
    if (data === "?") return this.openHelp("modelApi");
    if (matchesKey(data, Key.escape)) {
      this.view = "fields";
      return;
    }
    if (isUp(data, this.input) || data === "k") {
      this.modelApiSelected = Math.max(0, this.modelApiSelected - 1);
      return;
    }
    if (isDown(data, this.input) || data === "j") {
      this.modelApiSelected = Math.min(options.length - 1, this.modelApiSelected + 1);
      return;
    }
    if (!isConfirm(data, this.input)) return;
    const modelId = this.fieldModelId;
    if (!modelId) return;
    const inherited = this.inheritedApiFor(modelId);
    const selected = this.modelApiSelected === 0 ? null : (this.input.runtimeApis ?? [])[this.modelApiSelected - 1] ?? null;
    this.clearCustomApi(modelId);
    const managed = selected === null || selected === inherited ? null : selected;
    this.setManagedApiValue(modelId, managed);
    this.view = "fields";
    this.notice = managed ? `Model API override set to ${managed}.` : `Model API uses inherited ${inherited}.`;
  }

  private handleSourceInput(data: string): void {
    this.notice = undefined;
    if (data === "?") return this.openHelp("source");
    if (matchesKey(data, Key.escape)) {
      this.view = "list";
      this.sourceBatchIds = undefined;
      return;
    }
    const batchIds = this.sourceBatchIds;
    const model = batchIds ? undefined : this.filteredModels()[this.selected];
    const targetModels = batchIds
      ? batchIds.map((id) => this.input.cache.models[id]).filter((item): item is CachedProfileModels[string] => Boolean(item))
      : model ? [model] : [];
    const batchOptions = batchIds ? batchSourceOptions(targetModels) : undefined;
    const candidates = model?.candidates ?? [];
    const sourceRows = batchOptions ? ["(auto)", ...batchOptions.map((option) => option.label)] : ["(auto)", ...candidates.map((candidate) => candidate.sourceId)];
    this.sourceSelected = Math.max(0, Math.min(this.sourceSelected, Math.max(0, sourceRows.length - 1)));
    if (isUp(data, this.input) || data === "k") this.sourceSelected = Math.max(0, this.sourceSelected - 1);
    else if (isDown(data, this.input) || data === "j") this.sourceSelected = Math.min(Math.max(0, sourceRows.length - 1), this.sourceSelected + 1);
    else if (isConfirm(data, this.input)) {
      if (batchIds && batchOptions) {
        const ids = [...batchIds];
        if (this.sourceSelected === 0) {
          for (const modelId of ids) {
            delete this.pendingSources[modelId];
            this.clearedSources.add(modelId);
          }
          if (ids.length > 0) this.dirty = true;
          this.notice = `Cleared parameter source for ${ids.length} model${ids.length === 1 ? "" : "s"}.`;
        } else {
          const option = batchOptions[this.sourceSelected - 1];
          if (!option) return;
          let applied = 0;
          let skipped = 0;
          for (const modelId of ids) {
            const target = this.input.cache.models[modelId];
            if (!target) {
              skipped += 1;
              continue;
            }
            const candidate = findBatchSourceCandidate(target, option);
            if (!candidate) {
              skipped += 1;
              continue;
            }
            this.pendingSources[modelId] = candidate.sourceId;
            this.clearedSources.delete(modelId);
            applied += 1;
          }
          if (applied > 0) this.dirty = true;
          this.notice = `${applied} assigned · ${skipped} skipped (no matching source).`;
        }
        this.sourceBatchIds = undefined;
        this.view = "list";
        return;
      }
      const target = model;
      if (!target) return;
      if (this.sourceSelected === 0) {
        delete this.pendingSources[target.id];
        this.clearedSources.add(target.id);
        this.dirty = true;
      } else {
        const candidate = candidates[this.sourceSelected - 1];
        if (!candidate) return;
        this.pendingSources[target.id] = candidate.sourceId;
        this.clearedSources.delete(target.id);
        this.dirty = true;
      }
      this.view = "list";
    }
  }

  private batchActions(): ModelBatchAction[] {
    const allIds = Object.keys(this.input.cache.models);
    const filteredIds = this.filteredModels().map((model) => model.id);
    const markedIds = [...this.marked].filter((id) => Boolean(this.input.cache.models[id]));
    const m = markedIds.length;
    const f = filteredIds.length;
    const t = allIds.length;
    return [
      { id: "include-marked", label: `Include marked models (${m})`, description: "Add the marked models to the active include policy." },
      { id: "include-only-marked", label: `Include only marked models (${m})`, description: "Switch to includeOnly with exactly the marked model ids." },
      { id: "exclude-marked", label: `Exclude marked models (${m})`, description: "Remove the marked models from the active include policy." },
      { id: "include-filtered", label: `Include filtered models (${f})`, description: "Add the currently filtered/search-visible models." },
      { id: "include-only-filtered", label: `Include only filtered models (${f})`, description: "Switch to includeOnly with exactly the filtered models." },
      { id: "exclude-filtered", label: `Exclude filtered models (${f})`, description: "Remove the currently filtered/search-visible models." },
      { id: "source-marked", label: `Assign parameter source to marked… (${m})`, description: "Choose a source type/provider; skipped models keep their current selection." },
      { id: "source-filtered", label: `Assign parameter source to filtered… (${f})`, description: "Choose a source type/provider for filtered models; report assigned/skipped." },
      { id: "source-all", label: `Assign parameter source to all models… (${t})`, description: "Choose a source type/provider for every cached model." },
      { id: "clear-marked", label: `Clear overrides for marked models (${m})`, description: "Removes custom override entries (including advanced keys) and managed API overrides; wildcard * stays.", confirm: true, confirmMessage: "Press enter again to clear overrides for marked models (advanced keys and managed API included)." },
      { id: "clear-filtered", label: `Clear overrides for filtered models (${f})`, description: "Removes custom override entries (including advanced keys) and managed API overrides; wildcard * stays.", confirm: true, confirmMessage: "Press enter again to clear overrides for filtered models (advanced keys and managed API included)." },
      { id: "clear-all", label: `Clear all model overrides (${t})`, description: "Removes custom override entries (including advanced keys) and managed API overrides for all models; wildcard * stays.", confirm: true, confirmMessage: "Press enter again to clear overrides for all models (advanced keys and managed API included)." },
    ];
  }

  private handleBatchInput(data: string): void {
    this.notice = undefined;
    const actions = this.batchActions();
    this.batchSelected = Math.max(0, Math.min(this.batchSelected, actions.length - 1));
    if (data === "?") return this.openHelp("batch");
    if (matchesKey(data, Key.escape)) {
      this.view = "list";
      this.batchConfirmAction = undefined;
      return;
    }
    if (isUp(data, this.input) || data === "k") {
      this.batchSelected = Math.max(0, this.batchSelected - 1);
      this.batchConfirmAction = undefined;
      return;
    }
    if (isDown(data, this.input) || data === "j") {
      this.batchSelected = Math.min(actions.length - 1, this.batchSelected + 1);
      this.batchConfirmAction = undefined;
      return;
    }
    if (!isConfirm(data, this.input)) return;
    const action = actions[this.batchSelected];
    if (!action) return;
    if (action.confirm && this.batchConfirmAction !== action.id) {
      this.batchConfirmAction = action.id;
      this.notice = action.confirmMessage ?? "Press enter again to confirm.";
      return;
    }
    this.batchConfirmAction = undefined;
    this.executeBatchAction(action.id);
  }

  private executeBatchAction(actionId: ModelBatchActionId): void {
    const allIds = Object.keys(this.input.cache.models);
    const filteredIds = this.filteredModels().map((model) => model.id);
    const markedIds = [...this.marked].filter((id) => Boolean(this.input.cache.models[id]));
    const targetIds = actionId.endsWith("marked")
      ? [...markedIds]
      : actionId.endsWith("filtered")
        ? [...filteredIds]
        : actionId === "source-all" || actionId === "clear-all"
          ? [...allIds]
          : [];
    if (targetIds.length === 0) {
      this.notice = actionId.includes("marked")
        ? "No marked models; press ctrl+g on a model in the list to mark it."
        : "No models match the current scope.";
      this.view = "list";
      return;
    }
    if (actionId === "include-marked" || actionId === "include-filtered") {
      this.setIncludedFor(targetIds, true);
      this.view = "list";
      return;
    }
    if (actionId === "exclude-marked" || actionId === "exclude-filtered") {
      this.setIncludedFor(targetIds, false);
      this.view = "list";
      return;
    }
    if (actionId === "include-only-marked" || actionId === "include-only-filtered") {
      this.pendingPolicy = { mode: "includeOnly", include: [...targetIds].sort() };
      this.dirty = true;
      this.notice = `Now including only ${targetIds.length} ${actionId.endsWith("marked") ? "marked" : "filtered"} model${targetIds.length === 1 ? "" : "s"}.`;
      this.view = "list";
      return;
    }
    if (actionId === "source-marked" || actionId === "source-filtered" || actionId === "source-all") {
      this.sourceBatchIds = [...targetIds];
      this.sourceSelected = 0;
      this.view = "source";
      return;
    }
    if (actionId === "clear-marked" || actionId === "clear-filtered" || actionId === "clear-all") {
      let removedCustom = 0;
      let removedApi = 0;
      for (const modelId of targetIds) {
        if (this.pendingOverrides[modelId] !== undefined) {
          delete this.pendingOverrides[modelId];
          removedCustom += 1;
        }
        if (this.managedApiValue(modelId) !== null) {
          this.setManagedApiValue(modelId, null);
          removedApi += 1;
        }
      }
      this.notice = removedCustom + removedApi === 0
        ? "No overrides to clear for the selected scope."
        : `Cleared custom overrides for ${removedCustom} model(s) and managed API overrides for ${removedApi}; wildcard and advanced keys on other entries stay.`;
      this.view = "list";
    }
  }

  private setIncludedFor(ids: string[], included: boolean): void {
    if (this.pendingPolicy.mode === "includeOnly") {
      const set = new Set(this.pendingPolicy.include ?? []);
      for (const id of ids) {
        if (included) set.add(id);
        else set.delete(id);
      }
      this.pendingPolicy.include = [...set].sort();
    } else {
      const set = new Set(this.pendingPolicy.exclude ?? []);
      for (const id of ids) {
        if (included) set.delete(id);
        else set.add(id);
      }
      this.pendingPolicy.exclude = [...set].sort();
    }
    this.dirty = true;
    this.notice = `${included ? "Included" : "Excluded"} ${ids.length} model${ids.length === 1 ? "" : "s"}.`;
  }

  invalidate(): void {}

  private toggleModel(modelId: string): void {
    if (this.pendingPolicy.mode === "includeOnly") {
      const set = new Set(this.pendingPolicy.include ?? []);
      set.has(modelId) ? set.delete(modelId) : set.add(modelId);
      this.pendingPolicy.include = [...set].sort();
    } else {
      const set = new Set(this.pendingPolicy.exclude ?? []);
      set.has(modelId) ? set.delete(modelId) : set.add(modelId);
      this.pendingPolicy.exclude = [...set].sort();
    }
    this.dirty = true;
  }

  private cyclePolicy(): void {
    this.pendingPolicy = { ...this.pendingPolicy, mode: this.pendingPolicy.mode === "includeAll" ? "includeOnly" : "includeAll" };
    this.dirty = true;
  }

  private describeSource(modelId: string): { label: string; pending: boolean; explicit: boolean } {
    const selected = this.resolveSourceId(modelId);
    const saved = this.resolveSavedSourceId(modelId);
    if (selected && selected !== saved) return { label: `* ${selected}`, pending: true, explicit: true };
    if (selected) return { label: selected, pending: false, explicit: true };
    const fallback = this.fallbackSourceId(modelId);
    if (!fallback || fallback === "generated-default") return { label: "(built-in defaults — verify)", pending: false, explicit: false };
    return { label: fallback, pending: false, explicit: false };
  }

  private matchFor(modelId: string): string {
    const model = this.input.cache.models[modelId];
    const sourceId = this.resolveSourceId(modelId) ?? this.fallbackSourceId(modelId);
    return model?.candidates.find((candidate) => candidate.sourceId === sourceId)?.match ?? "—";
  }

  private resolveSourceId(modelId: string): string | undefined {
    const model = this.input.cache.models[modelId];
    const pending = this.pendingSources[modelId];
    if (pending && model?.candidates.some((candidate) => candidate.sourceId === pending)) return pending;
    if (this.clearedSources.has(modelId)) return undefined;
    return this.resolveSavedSourceId(modelId);
  }

  private resolveSavedSourceId(modelId: string): string | undefined {
    if (this.clearedSources.has(modelId)) return undefined;
    const sourceId = this.input.profile.parameterSourceSelections?.[modelId];
    const model = this.input.cache.models[modelId];
    return sourceId && model?.candidates.some((candidate) => candidate.sourceId === sourceId) ? sourceId : undefined;
  }

  private fallbackSourceId(modelId: string): string | undefined {
    return this.input.cache.models[modelId]?.candidates[0]?.sourceId;
  }

  private filteredModels(): CachedProfileModels[string][] {
    const query = this.query.toLowerCase();
    return Object.values(this.input.cache.models).filter((model) => {
      if (query && !model.id.toLowerCase().includes(query) && !(model.name ?? "").toLowerCase().includes(query)) return false;
      if (this.filter === "included") return this.isIncluded(model.id);
      if (this.filter === "excluded") return !this.isIncluded(model.id);
      if (this.filter === "unavailable") return !model.available;
      if (this.filter === "missing-source") return !this.resolveSourceId(model.id) && this.fallbackSourceId(model.id) === "generated-default";
      if (this.filter === "overridden") return Object.keys(this.pendingOverrides[model.id] ?? {}).length > 0;
      return true;
    });
  }

  private isIncluded(modelId: string): boolean {
    if (this.pendingPolicy.mode === "includeOnly") return this.pendingPolicy.include?.includes(modelId) ?? false;
    return !(this.pendingPolicy.exclude?.includes(modelId) ?? false);
  }

  private cycleFilter(): void {
    this.filter = MODEL_FILTERS[(MODEL_FILTERS.indexOf(this.filter) + 1) % MODEL_FILTERS.length]!;
    this.selected = 0;
  }

  private clampSelected(total: number): void {
    this.selected = Math.max(0, Math.min(this.selected, Math.max(0, total - 1)));
  }

  private state(): ModelOverlayState {
    return { selected: this.selected, query: this.query, filter: this.filter };
  }
}

function formatCompactNumber(value: number): string {
  if (!Number.isFinite(value)) return "0";
  if (value >= 1_000_000) return `${trimNumber(value / 1_000_000)}m`;
  if (value >= 1_000) return `${trimNumber(value / 1_000)}k`;
  return trimNumber(value);
}

function activePolicy(policy: ModelPolicy): ModelPolicy {
  return policy.mode === "includeOnly" ? { mode: "includeOnly", include: policy.include ?? [] } : { mode: "includeAll", exclude: policy.exclude ?? [] };
}

export function formatAge(refreshedAtIso: string, now = new Date()): string {
  const refreshedAt = new Date(refreshedAtIso);
  const ageMs = now.getTime() - refreshedAt.getTime();
  if (!Number.isFinite(ageMs)) return "unknown";
  if (ageMs < 60 * 1000) return "just now";
  const minutes = Math.floor(ageMs / (60 * 1000));
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(ageMs / (60 * 60 * 1000));
  if (hours < 24) return `${hours}h ago`;
  return `${Math.floor(hours / 24)}d ago`;
}

function describeCandidate(candidate: ParameterSourceCandidate): string {
  const ctx = `${Math.round(candidate.model.contextWindow / 1000)}k ctx`;
  const cost = `$${trimNumber(candidate.model.cost.input)}/$${trimNumber(candidate.model.cost.output)}`;
  return `${ctx} · ${cost}`;
}

function trimNumber(value: number): string {
  return value.toFixed(2).replace(/\.?0+$/, "") || "0";
}

function statusColor(t: OverlayTheme, status: string): (text: string) => string {
  if (status === "error") return t.error;
  if (status === "warning") return t.warning;
  if (status === "healthy") return t.success;
  if (status === "info") return t.muted;
  return t.dim;
}

function matchColor(t: OverlayTheme, match: string): (text: string) => string {
  if (match === "exact") return t.success;
  if (match === "fuzzy") return t.warning;
  if (match === "normalized") return t.muted;
  return t.dim;
}

function isUp(data: string, input: ListNavigationInput): boolean {
  return input.keybindings?.matches(data, "tui.select.up") ?? matchesKey(data, "up");
}

function isDown(data: string, input: ListNavigationInput): boolean {
  return input.keybindings?.matches(data, "tui.select.down") ?? matchesKey(data, "down");
}

function isConfirm(data: string, input: ListNavigationInput): boolean {
  return input.keybindings?.matches(data, "tui.select.confirm") ?? (data === "\r" || data === "\n");
}

/** ┌───┐ top edge of a boxed overlay panel, filled with the panel background. */
export function boxTop(width: number, t: OverlayTheme): string {
  return t.panelBg(t.border(`┌${"─".repeat(Math.max(0, width - 2))}┐`));
}

/** └───┘ bottom edge of a boxed overlay panel, filled with the panel background. */
export function boxBottom(width: number, t: OverlayTheme): string {
  return t.panelBg(t.border(`└${"─".repeat(Math.max(0, width - 2))}┘`));
}

/**
 * One frame row: │ content │. Content is clipped/padded to width - 2 and
 * callers keep one space of padding inside each border via padLine. The whole
 * row (borders included) is painted with the panel background so the panel
 * reads as a solid card; pass t.selectionBg for the highlighted row.
 */
export function frameLine(content: string, width: number, t: OverlayTheme, bg: (text: string) => string = t.panelBg): string {
  const inner = Math.max(0, width - 2);
  const singleLine = content.replace(/[\r\n]+/g, " ");
  const clipped = truncateToWidth(singleLine, inner);
  return bg(`${t.border("│")}${padVisible(clipped, inner)}${t.border("│")}`);
}

/** Pad to width - 4 so frameLine can wrap the line in "│ " and " " borders. */
function padLine(content: string, width: number): string {
  const inner = Math.max(0, width - 4);
  const singleLine = content.replace(/[\r\n]+/g, " ").replace(/\t/g, "  ");
  const clipped = truncateToWidth(singleLine, inner);
  return ` ${padVisible(clipped, inner)} `;
}

/**
 * Render a notice as wrapped lines instead of one clipped line.
 *
 * Errors that matter — a failed discovery, a rejected key, a save failure —
 * carry the part that explains them at the END of the sentence, so truncating
 * to one row hides the point. Lines are capped so a wall of text cannot push
 * the key hints off the dialog; the cap is generous enough for the messages
 * the extension actually emits.
 */
export function noticeLines(message: string, width: number, color: (text: string) => string, maxLines = 6): string[] {
  const inner = Math.max(10, width - 4);
  const padded = (text: string) => ` ${padVisible(text, inner)} `;
  const words = message.replace(/\s+/g, " ").trim().split(" ").filter(Boolean);
  const rows: string[] = [];
  let current = "";
  for (const word of words) {
    const candidate = current ? `${current} ${word}` : word;
    if (visibleWidth(candidate) <= inner) {
      current = candidate;
      continue;
    }
    if (current) rows.push(current);
    current = word;
  }
  if (current) rows.push(current);
  if (rows.length === 0) return [padded("")];
  const kept = rows.slice(0, Math.max(1, maxLines));
  const clippedTail = rows.length > kept.length;
  return kept.map((row, index) => {
    const text = index === kept.length - 1 && clippedTail ? `${row} …` : row;
    return padded(color(truncateToWidth(text, inner)));
  });
}

function titleWithHint(title: string, hint: string, innerWidth: number): string {
  if (!hint) return title;
  const gap = innerWidth - visibleWidth(title) - visibleWidth(hint);
  if (gap < 2) return `${title}  ${hint}`;
  return `${title}${" ".repeat(gap)}${hint}`;
}

/** Flow hint fragments into lines separated by " · ", wrapping at width. */
function flowHints(hints: string[], width: number): string[] {
  const lines: string[] = [];
  let current = "";
  for (const hint of hints) {
    const candidate = current ? `${current} · ${hint}` : hint;
    if (current && visibleWidth(candidate) > width) {
      lines.push(current);
      current = hint;
    } else {
      current = candidate;
    }
  }
  if (current) lines.push(current);
  return lines;
}

/**
 * Overlay maxHeight clips from the bottom, which would eat the footer, so
 * cap list rows from the terminal height ourselves.
 */
export function overlayHeightBudget(rows = process.stdout.rows || 40): number {
  return Math.max(1, Math.floor(rows * 0.85));
}

export function listCapacity(chromeLines: number): number {
  return Math.max(0, Math.min(16, overlayHeightBudget() - chromeLines));
}

function padVisible(value: string, width: number): string {
  return value + " ".repeat(Math.max(0, width - visibleWidth(value)));
}

function fitCell(value: string, width: number): string {
  return padVisible(truncateToWidth(value, width), width);
}

function visibleWindow(total: number, selected: number, maxRows: number): { start: number; end: number } {
  if (total <= 0 || maxRows <= 0) return { start: 0, end: 0 };
  const half = Math.floor(maxRows / 2);
  const start = Math.max(0, Math.min(selected - half, total - maxRows));
  return { start, end: Math.min(total, start + maxRows) };
}

function scrollInfo(total: number, start: number, end: number): string {
  const above = Math.max(0, start);
  const below = Math.max(0, total - end);
  if (above === 0 && below === 0) return "";
  const parts: string[] = [];
  if (above > 0) parts.push(`↑ ${above} more`);
  if (below > 0) parts.push(`↓ ${below} more`);
  return parts.join("  ");
}
