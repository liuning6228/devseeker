/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 */

/** Repo Wiki barrel */
export type {
  WikiModel,
  WikiModule,
  WikiSymbol,
  WikiStats,
  WikiManifest,
  WikiWriteResult,
  WikiSummary,
} from './types.js';
export {
  buildWikiModel,
  modulePathOf,
  compareSymbols,
  type WikiGraphSource,
  type BuildWikiOptions,
} from './build.js';
export {
  renderOverviewMd,
  renderModulesMd,
  renderModuleMd,
  renderSymbolsMd,
  renderWikiHtml,
  moduleSlug,
  WIKI_GENERATED_HEADER,
  WIKI_PANEL_SCRIPT,
  type WikiHtmlOptions,
} from './render.js';
export {
  writeWiki,
  readWikiManifest,
  hashContent,
  WIKI_DIR_REL,
  WIKI_MANIFEST_NAME,
  WIKI_OVERVIEW_NAME,
  WIKI_SYMBOLS_NAME,
  WIKI_MODULES_DIR,
} from './store.js';
export {
  generateWiki,
  defaultWikiDir,
  wikiDirLabel,
  readLastGeneratedAt,
  type GenerateWikiDeps,
  type GenerateWikiResult,
} from './generate.js';
export { summarizeModules, normalizeSummary, type WikiSummarizeOptions } from './summarize.js';
