/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/**
 * 本机浏览器可执行文件探测（M7-2 · 治 C3 的第一步）
 *
 * 设计边界（对齐既有决策"缺失原生库的平台按能力降级而非下线平台"）：
 * - **只探测本机已有**的 Chrome / Edge / Chromium，绝不在扩展里下载浏览器二进制
 *   （下载体积正是 0.9.9 发布踩过的坑）；
 * - 用户可用 `devSeeker.browser.executablePath` 显式覆盖（企业机、非标准安装路径）；
 * - 探测不到 → 返回 undefined，上层工具据此回 `capability-missing`，
 *   以 `<system>` 提示模型改用静态检查，而非让整个任务失败。
 */

export interface BrowserProbeDeps {
  /** 平台标识，默认 `process.platform`；注入以便跨平台单测 */
  platform?: NodeJS.Platform;
  /** 文件存在性检查，默认走 fs 同步 existsSync（探测用，一次性） */
  exists?: (p: string) => boolean;
  /** 环境变量读取，默认 process.env；用于 PROGRAMFILES 等定位 */
  env?: (key: string) => string | undefined;
}

/** 常见安装路径候选（按平台）。用户覆盖项在更上层拼接，命中优先级最高 */
function candidatePaths(
  platform: NodeJS.Platform,
  env: (key: string) => string | undefined,
): string[] {
  switch (platform) {
    case 'win32': {
      const pf = env('PROGRAMFILES') ?? 'C:\\Program Files';
      const pf86 = env('PROGRAMFILES(X86)') ?? 'C:\\Program Files (x86)';
      const local = env('LOCALAPPDATA');
      return [
        `${pf}\\Google\\Chrome\\Application\\chrome.exe`,
        `${pf86}\\Google\\Chrome\\Application\\chrome.exe`,
        `${pf}\\Microsoft\\Edge\\Application\\msedge.exe`,
        `${pf86}\\Microsoft\\Edge\\Application\\msedge.exe`,
        ...(local ? [`${local}\\Chromium\\Application\\chrome.exe`] : []),
      ];
    }
    case 'darwin':
      return [
        '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
        '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
        '/Applications/Chromium.app/Contents/MacOS/Chromium',
      ];
    case 'linux':
    default:
      return [
        // 绝对路径候选（常见发行版）
        '/usr/bin/google-chrome',
        '/usr/bin/google-chrome-stable',
        '/usr/bin/microsoft-edge',
        '/usr/bin/chromium',
        '/usr/bin/chromium-browser',
        '/snap/bin/chromium',
      ];
  }
}

/**
 * 解析出一个可用的浏览器可执行文件绝对路径。
 *
 * @param override `devSeeker.browser.executablePath`；非空则优先校验其存在并直接采用
 * @returns 命中的路径；全部落空返回 undefined（上层据此能力降级）
 */
export function detectBrowserExecutable(
  override: string | undefined,
  deps: BrowserProbeDeps = {},
): string | undefined {
  const platform = deps.platform ?? process.platform;
  const env = deps.env ?? ((k) => process.env[k]);
  const exists =
    deps.exists ??
    // 延迟 require 避免在无 fs 环境（如纯逻辑单测）里报错；仅在真正探测时才用
    ((p: string): boolean => {
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      const fs = require('node:fs') as typeof import('node:fs');
      try {
        return fs.existsSync(p);
      } catch {
        return false;
      }
    });

  const trimmed = (override ?? '').trim();
  if (trimmed) {
    return exists(trimmed) ? trimmed : undefined;
  }

  // 非 win32：PATH 上的裸命令名也试一轮（chrome/chromium/msedge），
  // 由 exists 负责绝对化——这里仅按候选绝对路径与命令名存在性判定。
  for (const p of candidatePaths(platform, env)) {
    if (exists(p)) return p;
  }

  if (platform !== 'win32') {
    const binNames = ['google-chrome', 'chrome', 'chromium', 'chromium-browser', 'microsoft-edge', 'msedge'];
    const pathVar = env('PATH') ?? '';
    const seps = platform === 'darwin' ? ':' : ':';
    for (const dir of pathVar.split(seps)) {
      if (!dir) continue;
      for (const name of binNames) {
        const full = `${dir.replace(/\/$/, '')}/${name}`;
        if (exists(full)) return full;
      }
    }
  }

  return undefined;
}
