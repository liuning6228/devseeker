/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * vscode 模块最小 stub，仅供单测使用。
 */
export const ExtensionMode = {
  Production: 1,
  Development: 2,
  Test: 3,
} as const;

/** visibleTextEditors 变更监听（单测可经 __fireVisibleTextEditors 触发） */
const visibleEditorsListeners: Array<(editors: unknown[]) => void> = [];

/** 单测辅助：触发 onDidChangeVisibleTextEditors 回调 */
export function __fireVisibleTextEditors(editors: unknown[]): void {
  for (const cb of [...visibleEditorsListeners]) cb(editors);
}

/** shell execution 结束监听（单测可经 __fireEndTerminalShellExecution 触发） */
const endShellExecutionListeners: Array<(e: unknown) => void> = [];

/** 单测辅助：触发 onDidEndTerminalShellExecution 回调（模拟 VS Code 命令结束事件） */
export function __fireEndTerminalShellExecution(event: unknown): void {
  for (const cb of [...endShellExecutionListeners]) cb(event);
}

export const StatusBarAlignment = {
  Left: 1,
  Right: 2,
} as const;

export const TreeItemCollapsibleState = {
  None: 0,
  Collapsed: 1,
  Expanded: 2,
} as const;

export const window = {
  createStatusBarItem: () => ({
    text: '',
    command: '',
    tooltip: '' as unknown,
    backgroundColor: undefined as unknown,
    name: '',
    show: () => undefined,
    hide: () => undefined,
    dispose: () => undefined,
  }),
  showInformationMessage: async () => undefined,
  showErrorMessage: async () => undefined,
  showTextDocument: async () => undefined,
  createTreeView: <T>(_id: string, opts: { treeDataProvider: T }) => ({
    dispose: () => undefined,
    treeDataProvider: opts.treeDataProvider,
  }),
  createTextEditorDecorationType: (_opts?: unknown) => ({
    key: 'mock-decoration-type',
    dispose: () => undefined,
  }),
  /** 单测默认无激活终端（TerminalProcess 剪贴板回退会被跳过） */
  activeTerminal: undefined as unknown,
  /** TerminalProcess exitCode 兜底事件：默认永不触发（由 safety timer 兜底）；单测可经 __fireEndTerminalShellExecution 手动触发 */
  onDidEndTerminalShellExecution: (cb: (e: unknown) => void) => {
    endShellExecutionListeners.push(cb);
    return {
      dispose: () => {
        const i = endShellExecutionListeners.indexOf(cb);
        if (i >= 0) endShellExecutionListeners.splice(i, 1);
      },
    };
  },
  /** 编辑器相关（InlineDiffController 等 UI 模块使用） */
  visibleTextEditors: [] as unknown[],
  activeTextEditor: undefined as unknown,
  onDidChangeActiveTextEditor: (_cb: (e: unknown) => void) => ({ dispose: () => undefined }),
  onDidChangeVisibleTextEditors: (cb: (e: unknown[]) => void) => {
    visibleEditorsListeners.push(cb);
    return {
      dispose: () => {
        const i = visibleEditorsListeners.indexOf(cb);
        if (i >= 0) visibleEditorsListeners.splice(i, 1);
      },
    };
  },
  setStatusBarMessage: (_text: string, _timeout?: number) => ({ dispose: () => undefined }),
  showWarningMessage: async () => undefined,
};

export class Range {
  constructor(
    public readonly start: Position,
    public readonly end: Position,
  ) {}
}

export class Position {
  constructor(
    public readonly line: number,
    public readonly character: number,
  ) {}
}

export const OverviewRulerLane = {
  Left: 1,
  Center: 2,
  Right: 4,
  Full: 7,
} as const;

export const TextEditorRevealType = {
  Default: 0,
  InCenter: 1,
  InCenterIfOutsideViewport: 2,
  AtTop: 3,
} as const;

export const workspace = {
  getConfiguration: () => ({
    get: <T>(_k: string): T | undefined => undefined,
  }),
  openTextDocument: async () => ({}),
  workspaceFolders: undefined as Array<{ uri: { fsPath: string } }> | undefined,
};

export const commands = {
  registerCommand: () => ({ dispose: () => undefined }),
  executeCommand: async () => undefined,
};

export const env = {
  clipboard: {
    writeText: async (_s: string) => undefined,
  },
};

export class Uri {
  static file(p: string) {
    return { fsPath: p, path: p, scheme: 'file' };
  }
}

export class ThemeIcon {
  constructor(public readonly id: string) {}
}

export class ThemeColor {
  constructor(public readonly id: string) {}
}

export class MarkdownString {
  public value = '';
  public isTrusted = false;
  constructor(s?: string) {
    if (s) this.value = s;
  }
  appendMarkdown(s: string): this {
    this.value += s;
    return this;
  }
}

export class TreeItem {
  public id?: string;
  public description?: string;
  public tooltip?: unknown;
  public contextValue?: string;
  public iconPath?: unknown;
  public command?: { command: string; title: string; arguments?: unknown[] };
  constructor(
    public readonly label: string,
    public readonly collapsibleState: number = TreeItemCollapsibleState.None,
  ) {}
}

export class EventEmitter<T> {
  private listeners: Array<(e: T) => void> = [];
  public event = (fn: (e: T) => void) => {
    this.listeners.push(fn);
    return { dispose: () => {
      this.listeners = this.listeners.filter((l) => l !== fn);
    } };
  };
  fire(e: T): void {
    for (const l of this.listeners) l(e);
  }
  dispose(): void {
    this.listeners = [];
  }
}

