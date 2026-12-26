import { describe, expect, test } from 'bun:test';
import { EditorState, type Extension, type TransactionSpec } from '@codemirror/state';
import { type EditorView, type ViewUpdate } from '@codemirror/view';
import {
  codeLensAction,
  codeLensExtension,
  groupCodeLensesByLine,
  type LspCodeLens,
  type LspPosition,
  type LspRange,
} from './codeLens';

// codeLensExtension() renders block widgets and drives debounced per-plugin
// requests through CodeMirror's view lifecycle. This suite runs without a DOM:
// it covers the pure contract helpers, checks the extension value is valid
// CodeMirror state, and drives the plugin through a fake EditorView backed by
// a real EditorState to observe request counts and dispatched lens lines.
// Widget DOM rendering, CodeMirror's own update loop, and real LSP servers are
// left to real-app verification.

const pos = (line: number, character: number): LspPosition => ({ line, character });

const rangeAt = (start: LspPosition, end: LspPosition = start): LspRange => ({ start, end });

const lensWithArguments = (command: string, args?: unknown): LspCodeLens => ({
  range: rangeAt(pos(3, 4), pos(3, 8)),
  command: {
    title: 'lens title',
    command,
    ...(args === undefined ? {} : { arguments: args as unknown[] }),
  },
});

const lensOnLine = (line: number, character: number, command?: string): LspCodeLens => ({
  range: rangeAt(pos(line, character), pos(line, character + 1)),
  ...(command === undefined ? {} : { command: { title: command, command } }),
});

const freezeLens = (lens: LspCodeLens): LspCodeLens => {
  Object.freeze(lens.range.start);
  Object.freeze(lens.range.end);
  Object.freeze(lens.range);
  if (lens.command) Object.freeze(lens.command);
  return Object.freeze(lens);
};

describe('codeLensAction', () => {
  test('returns null when the lens has no command', () => {
    expect(codeLensAction({ range: rangeAt(pos(1, 0)) })).toBeNull();
  });

  test('returns null when the command string is empty', () => {
    const lens: LspCodeLens = {
      range: rangeAt(pos(1, 0)),
      command: { title: 'Empty', command: '' },
    };
    expect(codeLensAction(lens)).toBeNull();
  });

  test('returns null without throwing for malformed lenses', () => {
    const malformed: unknown[] = [
      null,
      undefined,
      {},
      { range: null, command: null },
      { range: rangeAt(pos(1, 0)), command: null },
    ];

    for (const lens of malformed) {
      expect(codeLensAction(lens as LspCodeLens)).toBeNull();
    }
  });

  test('does not throw for a malformed non-string command', () => {
    const lens = {
      range: rangeAt(pos(1, 0)),
      command: { title: 'Broken', command: 42 },
    } as unknown as LspCodeLens;
    expect(() => codeLensAction(lens)).not.toThrow();
  });

  test('extracts the resolved position from editor.action.showReferences arguments', () => {
    const lens = lensWithArguments('editor.action.showReferences', [
      'file:///workspace/demo.php',
      { line: 12, character: 7 },
      null,
    ]);

    expect(codeLensAction(lens)).toEqual({
      kind: 'references',
      position: { line: 12, character: 7 },
    });
  });

  test('accepts zero line and character in editor.action.showReferences arguments', () => {
    const lens = lensWithArguments('editor.action.showReferences', [
      'file:///workspace/demo.php',
      { line: 0, character: 0 },
      null,
    ]);

    expect(codeLensAction(lens)).toEqual({
      kind: 'references',
      position: { line: 0, character: 0 },
    });
  });

  test('falls back to range.start when editor.action.showReferences has no arguments', () => {
    const lens: LspCodeLens = {
      range: rangeAt(pos(3, 4), pos(3, 8)),
      command: { title: '1 reference', command: 'editor.action.showReferences' },
    };

    expect(codeLensAction(lens)).toEqual({
      kind: 'references',
      position: { line: 3, character: 4 },
    });
  });

  test('falls back to range.start when editor.action.showReferences position is invalid', () => {
    const invalidArguments: unknown[] = [
      [],
      ['file:///workspace/demo.php'],
      ['file:///workspace/demo.php', null, null],
      ['file:///workspace/demo.php', undefined, null],
      ['file:///workspace/demo.php', { line: -1, character: 0 }, null],
      ['file:///workspace/demo.php', { line: 0, character: -1 }, null],
      ['file:///workspace/demo.php', { line: 1.5, character: 0 }, null],
      ['file:///workspace/demo.php', { line: 0, character: 2.5 }, null],
      ['file:///workspace/demo.php', { line: '0', character: 0 }, null],
      ['file:///workspace/demo.php', { line: 0, character: '0' }, null],
      ['file:///workspace/demo.php', { line: 0 }, null],
      ['file:///workspace/demo.php', { character: 0 }, null],
      ['file:///workspace/demo.php', [0, 0], null],
      ['file:///workspace/demo.php', '12:7', null],
    ];

    for (const args of invalidArguments) {
      const lens = lensWithArguments('editor.action.showReferences', args);
      const result = codeLensAction(lens);
      expect({ args, result }).toEqual({
        args,
        result: { kind: 'references', position: { line: 3, character: 4 } },
      });
    }
  });

  test('falls back to range.start when editor.action.showReferences arguments are malformed', () => {
    const malformedArguments: unknown[] = [null, 'not-an-array', { line: 1, character: 2 }, 17];

    for (const args of malformedArguments) {
      const lens = lensWithArguments('editor.action.showReferences', args);
      expect(codeLensAction(lens)).toEqual({
        kind: 'references',
        position: { line: 3, character: 4 },
      });
    }
  });

  test('returns a command action with empty arguments by default', () => {
    const lens: LspCodeLens = {
      range: rangeAt(pos(3, 4)),
      command: { title: 'Run test', command: 'phpunit.runTest' },
    };

    expect(codeLensAction(lens)).toEqual({
      kind: 'command',
      command: 'phpunit.runTest',
      arguments: [],
    });
  });

  test('returns a command action with empty arguments when arguments is explicitly undefined', () => {
    const lens: LspCodeLens = {
      range: rangeAt(pos(3, 4)),
      command: { title: 'Run test', command: 'phpunit.runTest', arguments: undefined },
    };

    expect(codeLensAction(lens)).toEqual({
      kind: 'command',
      command: 'phpunit.runTest',
      arguments: [],
    });
  });

  test('returns a command action preserving explicit arguments', () => {
    const lens = lensWithArguments('phpunit.runTest', [{ file: 'a.php' }, 1, null]);

    expect(codeLensAction(lens)).toEqual({
      kind: 'command',
      command: 'phpunit.runTest',
      arguments: [{ file: 'a.php' }, 1, null],
    });
  });

  test('treats command names that only resemble editor.action.showReferences as plain commands', () => {
    const lens = lensWithArguments('editor.action.showReferencesOther', [
      'file:///workspace/demo.php',
      { line: 9, character: 2 },
      null,
    ]);

    expect(codeLensAction(lens)).toEqual({
      kind: 'command',
      command: 'editor.action.showReferencesOther',
      arguments: ['file:///workspace/demo.php', { line: 9, character: 2 }, null],
    });
  });

  test('does not throw for malformed arguments on other commands', () => {
    const malformedArguments: unknown[] = [null, 'not-an-array', { limit: 5 }, 3];

    for (const args of malformedArguments) {
      const lens = lensWithArguments('my.command', args);
      expect(() => codeLensAction(lens)).not.toThrow();
      const action = codeLensAction(lens);
      expect(action?.kind).toBe('command');
      if (action?.kind === 'command') {
        expect(action.command).toBe('my.command');
      }
    }
  });
});

describe('groupCodeLensesByLine', () => {
  test('returns an empty Map when there are no lenses', () => {
    const grouped = groupCodeLensesByLine([]);
    expect(grouped).toBeInstanceOf(Map);
    expect(grouped.size).toBe(0);
  });

  test('groups lenses by range.start.line and preserves input order within a line', () => {
    const first = lensOnLine(5, 2, 'first');
    const second = lensOnLine(1, 0, 'second');
    const third = lensOnLine(5, 0, 'third');
    const fourth = lensOnLine(1, 9, 'fourth');
    const noCommand = lensOnLine(5, 4);

    const grouped = groupCodeLensesByLine([first, second, third, fourth, noCommand]);

    expect(grouped.size).toBe(2);
    expect(grouped.get(5)).toEqual([first, third, noCommand]);
    expect(grouped.get(1)).toEqual([second, fourth]);
    expect(grouped.has(0)).toBe(false);
  });

  test('keeps repeated lenses on the same line in input order', () => {
    const a = lensOnLine(0, 8, 'a');
    const b = lensOnLine(0, 2, 'b');
    const c = lensOnLine(0, 5, 'c');

    const grouped = groupCodeLensesByLine([a, b, c]);

    expect(grouped.size).toBe(1);
    const line0 = grouped.get(0) ?? [];
    expect(line0).toEqual([a, b, c]);
    expect(line0[0]).toBe(a);
    expect(line0[1]).toBe(b);
    expect(line0[2]).toBe(c);
  });

  test('does not mutate the input array or its lenses', () => {
    const input = Object.freeze([
      freezeLens(lensOnLine(2, 0, 'a')),
      freezeLens(lensOnLine(1, 0, 'b')),
      freezeLens(lensOnLine(2, 1, 'c')),
    ]);
    const snapshot = input.slice();

    const grouped = groupCodeLensesByLine(input);

    expect(input).toEqual(snapshot);
    expect(input).toHaveLength(3);
    expect(grouped.get(2)).toEqual([input[0], input[2]]);
    expect(grouped.get(1)).toEqual([input[1]]);
  });
});

describe('codeLensExtension', () => {
  test('returns an extension accepted by EditorState', () => {
    const extension: Extension = codeLensExtension();
    expect(extension).not.toBeUndefined();
    expect(extension).not.toBeNull();

    const state = EditorState.create({ doc: '<?php\n', extensions: extension });
    expect(state.doc.toString()).toBe('<?php\n');
  });
});

type CodeLensRequest = {
  method: string;
  params: unknown;
  resolve: (value: unknown) => void;
  reject: (reason: unknown) => void;
};

type FakeLspPlugin = {
  uri: string;
  client: {
    connected: boolean;
    serverCapabilities: { codeLensProvider: Record<string, never> };
    sync: () => void;
    request: (method: string, params: unknown) => Promise<unknown>;
  };
};

type RenderedLine = { entries: Array<{ lens: LspCodeLens }> };

type CodeLensInstance = {
  update: (update: ViewUpdate) => void;
  destroy: () => void;
};

const FAKE_URI = 'file:///workspace/demo.ts';

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

const waitFor = async (
  predicate: () => boolean,
  timeoutMs: number,
  description: string,
): Promise<void> => {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) {
      throw new Error(`Timed out after ${timeoutMs}ms waiting for ${description}`);
    }
    await sleep(10);
  }
};

const createCodeLensHarness = (initialDoc: string) => {
  let state = EditorState.create({ doc: initialDoc });
  const requests: CodeLensRequest[] = [];
  const dispatches: TransactionSpec[] = [];

  const plugin: FakeLspPlugin = {
    uri: FAKE_URI,
    client: {
      connected: true,
      serverCapabilities: { codeLensProvider: {} },
      sync: () => undefined,
      request: (method, params) =>
        new Promise((resolve, reject) => {
          requests.push({ method, params, resolve, reject });
        }),
    },
  };

  const view = {
    get state() {
      return state;
    },
    plugin: () => ({ getAll: () => [plugin] }),
    dispatch: (spec: TransactionSpec) => {
      dispatches.push(spec);
      state = state.update(spec).state;
    },
  };

  // The lens rendering lives in a StateField (block decorations may not come
  // from a ViewPlugin), so the extension is a tuple: pick its ViewPlugin.
  const lensExtension = codeLensExtension();
  // Both the StateField and the ViewPlugin expose `create`; the plugin is the
  // last entry of the tuple.
  const lensPlugin = (Array.isArray(lensExtension) ? lensExtension : [lensExtension])
    .filter((entry) => typeof (entry as { create?: unknown }).create === 'function')
    .pop() as unknown as { create(view: EditorView): CodeLensInstance } | undefined;
  if (!lensPlugin) throw new Error('code lens view plugin was not found in the extension');
  const instance = lensPlugin.create(view as unknown as EditorView);

  const applyDocEdit = (insert: string): void => {
    const transaction = state.update({ changes: { from: 0, insert } });
    state = transaction.state;
    instance.update({
      docChanged: true,
      changes: transaction.changes,
      transactions: [transaction],
    } as unknown as ViewUpdate);
  };

  // CodeLensView publishes what it renders by dispatching its line model to
  // the view; read the latest such dispatch instead of private plugin fields.
  const renderedTitles = (): string[] => {
    let latest: RenderedLine[] | null = null;
    for (const spec of dispatches) {
      const effects =
        spec.effects === undefined
          ? []
          : Array.isArray(spec.effects)
            ? spec.effects
            : [spec.effects];
      for (const effect of effects) {
        const value: unknown = effect.value;
        if (!Array.isArray(value)) continue;
        const looksLikeLines = value.every(
          (line) =>
            typeof line === 'object' &&
            line !== null &&
            Array.isArray((line as { entries?: unknown }).entries),
        );
        if (looksLikeLines) latest = value as RenderedLine[];
      }
    }
    if (!latest) return [];
    return latest.flatMap((line) =>
      line.entries.map((entry) => entry.lens.command?.title ?? ''),
    );
  };

  return { requests, instance, applyDocEdit, renderedTitles };
};

describe('codeLensExtension request lifecycle', () => {
  test('requests fresh lenses after an edit while a codeLens request is in flight', async () => {
    const harness = createCodeLensHarness('line0\nline1\n');
    try {
      await waitFor(
        () => harness.requests.length >= 1,
        1000,
        'the initial codeLens request',
      );
      const initial = harness.requests[0];
      if (!initial) throw new Error('initial codeLens request was not issued');
      expect(initial.method).toBe('textDocument/codeLens');

      // Change the document while the initial request is still unanswered,
      // then let the old request answer with lenses computed for the old text.
      harness.applyDocEdit('edited\n');
      initial.resolve([
        {
          range: rangeAt(pos(0, 0), pos(0, 5)),
          command: { title: 'stale lens', command: 'demo.stale' },
        },
      ]);
      await Promise.resolve();

      await waitFor(
        () => harness.requests.length >= 2,
        2000,
        'a new codeLens request after the document edit',
      );
      expect(harness.requests).toHaveLength(2);
      const postEdit = harness.requests[1];
      if (!postEdit) throw new Error('post-edit codeLens request was not issued');
      expect(postEdit.method).toBe('textDocument/codeLens');
      expect(postEdit.params).toEqual({ textDocument: { uri: FAKE_URI } });

      postEdit.resolve([
        {
          range: rangeAt(pos(1, 0), pos(1, 5)),
          command: { title: 'fresh lens', command: 'demo.fresh' },
        },
      ]);
      await waitFor(
        () => harness.renderedTitles().includes('fresh lens'),
        500,
        'the post-edit lens to render',
      );
      expect(harness.renderedTitles()).toEqual(['fresh lens']);
      expect(harness.renderedTitles()).not.toContain('stale lens');
      expect(harness.requests).toHaveLength(2);
    } finally {
      harness.instance.destroy();
    }
  }, 8000);

  test('retries a null codeLens response and renders the later array result', async () => {
    const harness = createCodeLensHarness('line0\nline1\n');
    try {
      await waitFor(
        () => harness.requests.length >= 1,
        1000,
        'the initial codeLens request',
      );
      const initial = harness.requests[0];
      if (!initial) throw new Error('initial codeLens request was not issued');

      // gopls answers null while it is still loading packages: that is not an
      // authoritative empty result, so it must not be cached.
      initial.resolve(null);

      await waitFor(
        () => harness.requests.length >= 2,
        2500,
        'a retry after the null codeLens response',
      );
      // Give a buggy implementation room to fire extra retries immediately.
      await sleep(100);
      expect(harness.requests).toHaveLength(2);
      const retried = harness.requests[1];
      if (!retried) throw new Error('retried codeLens request was not issued');
      expect(retried.method).toBe('textDocument/codeLens');
      expect(retried.params).toEqual({ textDocument: { uri: FAKE_URI } });

      retried.resolve([
        {
          range: rangeAt(pos(1, 0), pos(1, 5)),
          command: { title: 'ready lens', command: 'demo.ready' },
        },
      ]);
      await waitFor(
        () => harness.renderedTitles().includes('ready lens'),
        500,
        'the retried lens to render',
      );
      expect(harness.renderedTitles()).toEqual(['ready lens']);

      // An array response is authoritative and ends the retry chain.
      await sleep(1200);
      expect(harness.requests).toHaveLength(2);
    } finally {
      harness.instance.destroy();
    }
  }, 12000);

  test('treats an empty array codeLens response as authoritative and does not retry', async () => {
    const harness = createCodeLensHarness('line0\nline1\n');
    try {
      await waitFor(
        () => harness.requests.length >= 1,
        1000,
        'the initial codeLens request',
      );
      const initial = harness.requests[0];
      if (!initial) throw new Error('initial codeLens request was not issued');

      initial.resolve([]);

      // Longer than the first backoff step: an empty array must stay cached.
      await sleep(1500);
      expect(harness.requests).toHaveLength(1);
      expect(harness.renderedTitles()).toEqual([]);
    } finally {
      harness.instance.destroy();
    }
  }, 8000);

  test('cancels the pending retry after a null response when destroyed', async () => {
    const harness = createCodeLensHarness('line0\nline1\n');
    try {
      await waitFor(
        () => harness.requests.length >= 1,
        1000,
        'the initial codeLens request',
      );
      const initial = harness.requests[0];
      if (!initial) throw new Error('initial codeLens request was not issued');

      initial.resolve(null);
      // Let the null answer schedule its backoff retry before destroying.
      await sleep(50);
      harness.instance.destroy();

      await sleep(1500);
      expect(harness.requests).toHaveLength(1);
    } finally {
      harness.instance.destroy();
    }
  }, 8000);

  test('retries a rejected codeLens request and renders the later result', async () => {
    const harness = createCodeLensHarness('line0\nline1\n');
    try {
      await waitFor(
        () => harness.requests.length >= 1,
        1000,
        'the initial codeLens request',
      );
      const failed = harness.requests[0];
      if (!failed) throw new Error('initial codeLens request was not issued');
      expect(failed.method).toBe('textDocument/codeLens');

      failed.reject(new Error('server unavailable'));

      await waitFor(
        () => harness.requests.length >= 2,
        3500,
        'a retried codeLens request after the rejected response',
      );
      expect(harness.requests).toHaveLength(2);
      const retried = harness.requests[1];
      if (!retried) throw new Error('retried codeLens request was not issued');
      expect(retried.method).toBe('textDocument/codeLens');

      retried.resolve([
        {
          range: rangeAt(pos(1, 0), pos(1, 5)),
          command: { title: 'recovered lens', command: 'demo.recovered' },
        },
      ]);
      await waitFor(
        () => harness.renderedTitles().includes('recovered lens'),
        500,
        'the recovered lens to render',
      );
      expect(harness.renderedTitles()).toEqual(['recovered lens']);
      expect(harness.requests).toHaveLength(2);
    } finally {
      harness.instance.destroy();
    }
  }, 10000);
});
