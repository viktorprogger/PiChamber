import { StateEffect, StateField, type EditorState, type Extension, type Range } from '@codemirror/state';
import {
  Decoration,
  type DecorationSet,
  EditorView,
  ViewPlugin,
  type ViewUpdate,
  WidgetType,
} from '@codemirror/view';
import { findReferences, LSPPlugin } from '@acode.app/lsp-client';

export type LspPosition = { line: number; character: number };
export type LspRange = { start: LspPosition; end: LspPosition };
export type LspCodeLensCommand = { title: string; command: string; arguments?: unknown[] };
export type LspCodeLens = { range: LspRange; command?: LspCodeLensCommand };
type CodeLensAction =
  | { kind: 'references'; position: LspPosition }
  | { kind: 'command'; command: string; arguments: unknown[] };

/** The command servers such as php-lsp use to point a lens at a reference list. */
const SHOW_REFERENCES_COMMAND = 'editor.action.showReferences';
/** Wait for typing to settle before re-requesting lenses for the new text. */
const CHANGE_DEBOUNCE_MS = 500;
/** Poll a not-yet-initialized client without flooding it. */
const PENDING_RETRY_MS = 1_500;
/** ~30s of retries; a later edit or server attach starts a fresh round. */
const MAX_PENDING_RETRIES = 20;
/** First wait before re-asking a server that answered `null` (still loading). */
const NULL_RETRY_BASE_MS = 1_000;
/** 1 + 2 + 4 + 8 + 16 s: bounded so a busy server is never polled forever. */
const MAX_NULL_RETRIES = 5;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null;

const toPosition = (value: unknown): LspPosition | null => {
  if (!isRecord(value)) return null;
  const { line, character } = value;
  if (typeof line !== 'number' || !Number.isInteger(line) || line < 0) return null;
  if (typeof character !== 'number' || !Number.isInteger(character) || character < 0) return null;
  return { line, character };
};

const rangeStart = (lens: Record<string, unknown>): LspPosition | null => {
  const range = lens.range;
  if (!isRecord(range)) return null;
  return toPosition(range.start);
};

/** Servers send `[uri, position, locations]`; only the position is ours to use. */
const referencesPosition = (args: unknown): LspPosition | null => {
  if (!Array.isArray(args)) return null;
  return toPosition(args[1]);
};

/**
 * Describe what a lens does, or `null` when it offers nothing to act on.
 * Malformed lenses and arguments never throw; they only lose their action.
 */
export const codeLensAction = (lens: LspCodeLens): CodeLensAction | null => {
  const raw: unknown = lens;
  if (!isRecord(raw)) return null;

  const command = raw.command;
  if (!isRecord(command)) return null;

  const name = command.command;
  if (typeof name !== 'string' || name.length === 0) return null;

  const args: unknown = command.arguments;

  if (name === SHOW_REFERENCES_COMMAND) {
    const position = referencesPosition(args) ?? rangeStart(raw);
    if (!position) return null;
    return { kind: 'references', position };
  }

  return {
    kind: 'command',
    command: name,
    arguments: Array.isArray(args) ? args : [],
  };
};

/**
 * Bucket lenses by their 0-based start line, keeping the server's order within
 * each line and leaving the input untouched.
 */
export const groupCodeLensesByLine = (lenses: readonly LspCodeLens[]): Map<number, LspCodeLens[]> => {
  const grouped = new Map<number, LspCodeLens[]>();
  for (const lens of lenses) {
    if (!isRecord(lens)) continue;
    const start = rangeStart(lens);
    if (!start) continue;

    const line = grouped.get(start.line);
    if (line) {
      line.push(lens);
      continue;
    }
    grouped.set(start.line, [lens]);
  }
  return grouped;
};

type CodeLensEntry = {
  lens: LspCodeLens;
  /** The server that produced the lens; clicks route back to it. */
  plugin: LSPPlugin;
};

/**
 * Distinguishes a real answer from the two ways a request can need retrying:
 * `null` means the server is not ready yet, `failed` means the request rejected.
 */
type CodeLensFetchResult =
  | { status: 'entries'; entries: CodeLensEntry[] }
  | { status: 'not-ready' }
  | { status: 'failed' };

type CodeLensLine = {
  /** 1-based document line the widget is drawn above. */
  lineNumber: number;
  /** Document offset of that line's start. */
  from: number;
  entries: CodeLensEntry[];
};

const setCodeLensLines = StateEffect.define<readonly CodeLensLine[]>();

// Plugin instances are recreated on reconfigure, so a widget key must carry a
// stable per-plugin identity to avoid reusing another server's click handler.
const pluginIds = new WeakMap<LSPPlugin, number>();
let nextPluginId = 1;

const pluginIdentity = (plugin: LSPPlugin): number => {
  const existing = pluginIds.get(plugin);
  if (existing !== undefined) return existing;
  const id = nextPluginId;
  nextPluginId += 1;
  pluginIds.set(plugin, id);
  return id;
};

const argumentsKey = (args: unknown): string => {
  if (args === undefined) return '';
  try {
    return JSON.stringify(args) ?? '';
  } catch {
    // Unserializable arguments still need some key; their presence is enough.
    return 'unserializable';
  }
};

const entryKey = (entry: CodeLensEntry): string => {
  const { lens, plugin } = entry;
  const command = lens.command;
  const start = lens.range?.start;
  return [
    pluginIdentity(plugin),
    start ? `${start.line}:${start.character}` : '',
    command?.title ?? '',
    command?.command ?? '',
    argumentsKey(command?.arguments),
  ].join('\u0000');
};

const renderLineKey = (line: CodeLensLine): string =>
  `${line.lineNumber}\u0002${line.entries.map(entryKey).join('\u0001')}`;

/** Everything the rendered result depends on, including line offsets. */
const renderKey = (lines: readonly CodeLensLine[]): string =>
  lines.map((line) => `${line.from}\u0003${renderLineKey(line)}`).join('\u0004');

const groupEntriesByLine = (state: EditorState, entries: readonly CodeLensEntry[]): CodeLensLine[] => {
  const byLine = new Map<number, CodeLensLine>();
  for (const entry of entries) {
    // A lens without an action would render an empty block; skip it.
    if (!codeLensAction(entry.lens)) continue;
    const start = entry.lens.range?.start;
    if (!start || !Number.isInteger(start.line)) continue;

    // A server's view of the file can run ahead of the editor, so clamp onto
    // an existing line instead of throwing on an out-of-range line number.
    const lineNumber = Math.min(Math.max(start.line + 1, 1), state.doc.lines);
    const existing = byLine.get(lineNumber);
    if (existing) {
      existing.entries.push(entry);
      continue;
    }
    byLine.set(lineNumber, {
      lineNumber,
      from: state.doc.line(lineNumber).from,
      entries: [entry],
    });
  }
  return [...byLine.values()].sort((a, b) => a.from - b.from);
};

const buildDecorations = (lines: readonly CodeLensLine[]): DecorationSet => {
  if (lines.length === 0) return Decoration.none;

  const ranges: Range<Decoration>[] = [];
  for (const line of lines) {
    ranges.push(
      Decoration.widget({
        widget: new CodeLensLineWidget(line.entries, renderLineKey(line)),
        // A block widget with a non-positive side sits above its line.
        block: true,
        side: -1,
      }).range(line.from),
    );
  }
  return Decoration.set(ranges, true);
};

// Block decorations may not come from a ViewPlugin, so the rendered lenses live
// in a StateField; the plugin owns fetching and dispatches this effect.
const codeLensField = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(decorations, transaction) {
    let next = decorations.map(transaction.changes);
    for (const effect of transaction.effects) {
      if (effect.is(setCodeLensLines)) next = buildDecorations(effect.value);
    }
    return next;
  },
  provide: (field) => EditorView.decorations.from(field),
});

const runCodeLensAction = (view: EditorView, plugin: LSPPlugin, action: CodeLensAction): void => {
  try {
    if (action.kind === 'references') {
      const doc = view.state.doc;
      // Clamp to the document before converting: LSP positions come from the
      // server and may point past the end of the local text.
      const line = Math.min(Math.max(action.position.line, 0), doc.lines - 1);
      const mapped = plugin.fromPosition({ line, character: action.position.character }, doc);
      const anchor = Math.min(Math.max(mapped, 0), doc.length);
      view.dispatch({ selection: { anchor }, scrollIntoView: true });
      view.focus();
      findReferences(view);
      return;
    }

    // A command that cannot run must not break typing, so its rejection ends
    // here instead of surfacing as an unhandled error.
    void plugin.client
      .request('workspace/executeCommand', { command: action.command, arguments: action.arguments })
      .catch(() => undefined);
  } catch {
    // Any unexpected failure while acting on a lens stays contained here.
  }
};

class CodeLensLineWidget extends WidgetType {
  constructor(
    private readonly entries: readonly CodeLensEntry[],
    private readonly key: string,
  ) {
    super();
  }

  eq(other: WidgetType): boolean {
    return other instanceof CodeLensLineWidget && other.key === this.key;
  }

  toDOM(view: EditorView): HTMLElement {
    const container = document.createElement('div');
    container.className = 'cm-lsp-code-lens';

    for (const entry of this.entries) {
      const action = codeLensAction(entry.lens);
      const title = entry.lens.command?.title;
      if (!action || typeof title !== 'string' || title.length === 0) continue;

      // A native button carries the `button` role and Enter/Space activation.
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'cm-lsp-code-lens-action';
      button.textContent = title;
      button.addEventListener('click', (event) => {
        event.preventDefault();
        event.stopPropagation();
        runCodeLensAction(view, entry.plugin, action);
      });
      container.append(button);
    }

    return container;
  }
}

class CodeLensView {
  private readonly view: EditorView;
  /** Lenses already fetched for the current document and plugin set. */
  private readonly cachedEntries = new Map<LSPPlugin, CodeLensEntry[]>();
  private generation = 0;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private retryCount = 0;
  private nullRetryCount = 0;
  private appliedKey = '';
  private destroyed = false;

  constructor(view: EditorView) {
    this.view = view;
    this.scheduleRefresh(0);
  }

  update(update: ViewUpdate): void {
    if (update.docChanged) {
      // Invalidate any request still in flight: its answer describes the old
      // text and must never seed the cache for the new revision. The state
      // field maps the rendered widgets through the edit until then.
      this.generation += 1;
      this.cachedEntries.clear();
      this.retryCount = 0;
      this.nullRetryCount = 0;
      this.scheduleRefresh(CHANGE_DEBOUNCE_MS);
    }

    if (update.transactions.some((transaction) => transaction.reconfigured)) {
      // The attached plugin set lives in the editor configuration; re-read it
      // after the reconfiguration has been applied.
      this.generation += 1;
      this.cachedEntries.clear();
      this.retryCount = 0;
      this.nullRetryCount = 0;
      this.scheduleRefresh(0);
    }
  }

  destroy(): void {
    this.destroyed = true;
    this.generation += 1;
    this.clearTimer();
    this.cachedEntries.clear();
  }

  private isStale(generation: number): boolean {
    return this.destroyed || generation !== this.generation;
  }

  private clearTimer(): void {
    if (this.timer === null) return;
    clearTimeout(this.timer);
    this.timer = null;
  }

  private scheduleRefresh(delayMs: number): void {
    if (this.destroyed) return;
    this.clearTimer();
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.refresh();
    }, delayMs);
  }

  private schedulePendingRetry(): void {
    if (this.destroyed || this.retryCount >= MAX_PENDING_RETRIES) return;
    this.retryCount += 1;
    this.scheduleRefresh(PENDING_RETRY_MS);
  }

  /** Back off exponentially while a server keeps answering `null`. */
  private scheduleNullRetry(): void {
    if (this.destroyed || this.nullRetryCount >= MAX_NULL_RETRIES) return;
    const delayMs = NULL_RETRY_BASE_MS * 2 ** this.nullRetryCount;
    this.nullRetryCount += 1;
    this.scheduleRefresh(delayMs);
  }

  private async refresh(): Promise<void> {
    if (this.destroyed) return;

    const generation = ++this.generation;
    const plugins = LSPPlugin.getAll(this.view);
    const providers: LSPPlugin[] = [];
    let waiting = false;

    for (const plugin of plugins) {
      if (!plugin.client.connected || !plugin.client.serverCapabilities) {
        // The initialize exchange has not answered yet: retrying later beats a
        // request that can only be rejected.
        waiting = true;
        continue;
      }
      if (plugin.client.serverCapabilities.codeLensProvider) providers.push(plugin);
    }

    const entries: CodeLensEntry[] = [];
    let failed = false;
    let notReady = false;
    for (const plugin of providers) {
      let pluginEntries = this.cachedEntries.get(plugin);
      if (!pluginEntries) {
        const fetched = await this.fetchEntries(plugin, generation);
        if (this.isStale(generation)) return;
        if (fetched.status === 'failed') {
          // A failed fetch is not an authoritative empty result: keep it out
          // of the cache and retry instead of hiding lenses until the next edit.
          failed = true;
          continue;
        }
        if (fetched.status === 'not-ready') {
          // `null` means the server is still loading: never cache it as empty.
          notReady = true;
          continue;
        }
        pluginEntries = fetched.entries;
        // Any array answer, even an empty one, is authoritative and ends the
        // null-retry chain.
        this.nullRetryCount = 0;
        this.cachedEntries.set(plugin, pluginEntries);
      }
      entries.push(...pluginEntries);
    }

    if (this.isStale(generation)) return;
    this.applyEntries(entries);

    if (failed) {
      this.schedulePendingRetry();
      return;
    }
    if (notReady) {
      this.scheduleNullRetry();
      return;
    }
    if (waiting) {
      this.schedulePendingRetry();
      return;
    }
    this.retryCount = 0;
    this.nullRetryCount = 0;
  }

  private applyEntries(entries: readonly CodeLensEntry[]): void {
    const lines = groupEntriesByLine(this.view.state, entries);
    const key = renderKey(lines);
    // Re-rendering identical widgets would only cost a transaction.
    if (key === this.appliedKey) return;
    this.appliedKey = key;
    this.view.dispatch({ effects: setCodeLensLines.of(lines) });
  }

  private async fetchEntries(
    plugin: LSPPlugin,
    generation: number,
  ): Promise<CodeLensFetchResult> {
    try {
      // Push pending document changes first so the server answers for the text
      // that is actually in the editor.
      plugin.client.sync();
      const lenses = await plugin.client.request<
        { textDocument: { uri: string } },
        LspCodeLens[] | null
      >('textDocument/codeLens', { textDocument: { uri: plugin.uri } });
      if (this.isStale(generation)) return { status: 'entries', entries: [] };
      // gopls and peers answer `null` while packages are still loading; an
      // absent answer is not an authoritative empty list.
      if (lenses === null) return { status: 'not-ready' };
      if (!Array.isArray(lenses)) return { status: 'entries', entries: [] };

      const entries: CodeLensEntry[] = [];
      for (const lens of lenses) {
        if (this.isStale(generation)) return { status: 'entries', entries: [] };
        const resolved = await this.resolveLens(plugin, lens, generation);
        if (this.isStale(generation)) return { status: 'entries', entries: [] };
        entries.push({ lens: resolved, plugin });
      }
      return { status: 'entries', entries };
    } catch {
      // A failed request leaves the editor usable; the caller retries it.
      return { status: 'failed' };
    }
  }

  private async resolveLens(
    plugin: LSPPlugin,
    lens: LspCodeLens,
    generation: number,
  ): Promise<LspCodeLens> {
    if (!isRecord(lens)) return lens;
    const command = lens.command;
    if (isRecord(command) && typeof command.command === 'string' && command.command.length > 0) {
      return lens;
    }
    // A server that opts out of resolution cannot add the missing command.
    if (plugin.client.serverCapabilities?.codeLensProvider?.resolveProvider === false) return lens;

    try {
      const resolved = await plugin.client.request<LspCodeLens, LspCodeLens>('codeLens/resolve', lens);
      if (this.isStale(generation)) return lens;
      if (!isRecord(resolved) || !isRecord(resolved.range)) return lens;
      return resolved;
    } catch {
      // An unresolvable lens stays a valid lens without an action.
      return lens;
    }
  }
}

const codeLensPlugin = ViewPlugin.fromClass(CodeLensView);

/**
 * Show server-provided code lenses above their lines. Without an attached LSP
 * plugin the extension stays idle and renders nothing.
 */
export const codeLensExtension = (): Extension => [codeLensField, codeLensPlugin];
