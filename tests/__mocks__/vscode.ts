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

/** 配置写入 scope（与真实枚举取值一致） */
export const ConfigurationTarget = {
  Global: 1,
  Workspace: 2,
  WorkspaceFolder: 3,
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

/** 配置覆盖表（默认空 = 行为与旧版一致：`get` 一律返回 undefined） */
let configValues: Record<string, unknown> = {};

/** 单测辅助：设定 `workspace.getConfiguration().get()` 的读值（beforeEach 后可覆盖） */
export function __setConfiguration(values: Record<string, unknown>): void {
  configValues = { ...values };
}

/** 单测辅助：清空配置覆盖表 */
export function __resetConfiguration(): void {
  configValues = {};
}

/** 配置变更监听器（单测可经 __fireConfigurationChange 触发） */
const configListeners: Array<(e: { affectsConfiguration(s: string): boolean }) => void> = [];

export const workspace = {
  getConfiguration: (_section?: string) => ({
    // 注意：不认 defaultValue（与旧行为一致），未覆盖的键仍返回 undefined，
    // 避免改变存量用例对“读不到”的假设。
    get: <T>(k: string, _dflt?: T): T | undefined =>
      k in configValues ? (configValues[k] as T) : undefined,
    inspect: (k: string) => (
      k in configValues
        ? {
            key: k,
            globalValue: configValues[k],
            workspaceValue: configValues[k],
            workspaceFolderValue: configValues[k],
          }
        : { key: k }
    ),
    update: async (_k: string, _v: unknown, _t?: unknown) => undefined,
  }),
  openTextDocument: async () => ({}),
  workspaceFolders: undefined as Array<{ uri: { fsPath: string } }> | undefined,
  onDidChangeConfiguration: (cb: (e: { affectsConfiguration(s: string): boolean }) => void) => {
    configListeners.push(cb);
    return {
      dispose: () => {
        const i = configListeners.indexOf(cb);
        if (i >= 0) configListeners.splice(i, 1);
      },
    };
  },
};

/** 单测辅助：触发 onDidChangeConfiguration（affected 为被改动的配置键） */
export function __fireConfigurationChange(affected: string): void {
  for (const cb of [...configListeners]) cb({ affectsConfiguration: (s: string) => s === affected });
}

/** 已注册命令 id（按注册顺序）。供「注册了什么 / 注销是否生效」这类断言使用 */
const registeredCommands: string[] = [];

/** 单测辅助：读取当前已注册命令 id */
export function __getRegisteredCommands(): string[] {
  return [...registeredCommands];
}

/** 单测辅助：清空命令登记表（beforeEach 调用，避免用例间互相污染） */
export function __resetRegisteredCommands(): void {
  registeredCommands.length = 0;
}

export const commands = {
  registerCommand: (id: string, _cb?: unknown) => {
    registeredCommands.push(id);
    return {
      dispose: () => {
        const i = registeredCommands.indexOf(id);
        if (i >= 0) registeredCommands.splice(i, 1);
      },
    };
  },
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

// ───────────── 行内补全（方案 A） ─────────────

/** 与真实取值一致：`Invoke = 0`、`Automatic = 1` */
export const InlineCompletionTriggerKind = {
  Invoke: 0,
  Automatic: 1,
} as const;

export class InlineCompletionItem {
  constructor(
    public insertText: unknown,
    public range?: unknown,
  ) {}
}

export class InlineCompletionList {
  constructor(public items: unknown[]) {}
}

/** 已注册的行内补全 provider（顺序即注册顺序） */
const inlineCompletionProviders: Array<{ selector: unknown; provider: unknown }> = [];

/** 单测辅助：读取已注册的补全 provider */
export function __getInlineCompletionProviders(): Array<{ selector: unknown; provider: unknown }> {
  return [...inlineCompletionProviders];
}

/** 单测辅助：清空补全 provider 登记表（beforeEach 调用） */
export function __resetInlineCompletionProviders(): void {
  inlineCompletionProviders.length = 0;
}

export const languages = {
  registerInlineCompletionItemProvider: (selector: unknown, provider: unknown) => {
    const entry = { selector, provider };
    inlineCompletionProviders.push(entry);
    return {
      dispose: () => {
        const i = inlineCompletionProviders.indexOf(entry);
        if (i >= 0) inlineCompletionProviders.splice(i, 1);
      },
    };
  },
};

