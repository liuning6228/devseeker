import React, { useCallback, useEffect, useRef, useState } from 'react';
import { ChevronDown, ChevronRight } from 'lucide-react';
import { cn } from '../../lib/utils.js';
import { ViewHeader } from '../common/ViewHeader.js';
import { Separator } from '../ui/separator.js';
import { ProviderConfigPanel } from './providers/ProviderConfigPanel.js';
import { AutoApproveBar } from './AutoApproveBar.js';
import { Switch } from '../ui/switch.js';
import { Tab } from '../common/Tab.js';
import { PROVIDER_DEFAULTS } from '../../providers.js';
import { postToHost } from '../../vscode-api.js';
import type { ModelConfigPayload, ModelLevelConfigPayload, SearchConfigPayload, EmbedConfigPayload, ApprovalPolicyConfigPayload, GeneralPrefsPayload, GeneralPrefKey, CollabConfigSnapshot, CollabConfigKey } from '../../protocol.js';

type SettingsViewProps = {
  /** 从 extension host 推送的当前模型配置 */
  config?: ModelConfigPayload | null;
  /** 从 extension host 推送的联网搜索配置 */
  searchConfig?: SearchConfigPayload | null;
  /** 从 extension host 推送的索引（Embedding）配置 */
  embedConfig?: EmbedConfigPayload | null;
  /** 从 extension host 推送的审批策略配置 */
  approvalConfig?: ApprovalPolicyConfigPayload | null;
  /**
   * 设置 → 通用 →「能力开关」当前值，**只来自宿主回推**（不做乐观 UI）。
   * null = 尚未收到推送，此时开关一律置灰显示关，避免把「没读到」画成「已关闭」。
   */
  generalPrefs?: GeneralPrefsPayload | null;
  /** 设置 → 协作当前值（FR-12），只来自宿主回推 */
  collabConfig?: CollabConfigSnapshot | null;
  /** 写协作配置（缺省时回退到 postToHost） */
  onUpdateCollabConfig?: (field: CollabConfigKey, value: number | boolean) => void;
  /** 当前助手昵称（从 extension host 推送） */
  nickname?: string;
  /** 当前最大循环轮次（devSeeker.maxTurns，从 extension host 推送） */
  maxTurns?: number;
  onBack?: () => void;
  className?: string;
};

const SETTINGS_TABS = [
  { id: 'llm', label: 'LLM' },
  { id: 'vllm', label: '视觉模型' },
  { id: 'index', label: '索引配置' },
  { id: 'skills', label: '技能' },
  { id: 'general', label: '通用' },
  { id: 'collab', label: '协作' },
  { id: 'approval', label: '审批' },
];

// ─── Level 级别标签 ───
const LEVEL_META = [
  { level: 1 as const, title: '主力模型', desc: '日常编码使用，必填', required: true },
  { level: 2 as const, title: '备选模型', desc: '主模型不可用时降级', required: false },
  { level: 3 as const, title: '兜底模型', desc: '备选也不可用时保底，推荐 Ollama 本地模型', required: false },
];

// ─── VLLM Level 级别标签（均为可选） ───
const VLLM_LEVEL_META = [
  { level: 1 as const, title: '主力视觉模型', desc: '截图粘贴时优先使用', required: false },
  { level: 2 as const, title: '备选视觉模型', desc: '主视觉模型不可用时降级', required: false },
  { level: 3 as const, title: '兜底视觉模型', desc: '备选也不可用时保底', required: false },
];

// ─── 本地编辑保护窗口：该窗口内宿主回推的同名字段不覆盖本地输入 ───
const ECHO_GUARD_MS = 2000;

// ─── 助手昵称（与宿主 src/infra/nickname.ts 的常量保持一致） ───
const DEFAULT_NICKNAME = 'DevSeeker';
const MAX_NICKNAME_LENGTH = 24;

// ─── 最大循环轮次（与宿主 src/ui/general-prefs.ts 的常量保持一致） ───
const MAX_TURNS_MIN = 25;
const MAX_TURNS_MAX = 500;
const MAX_TURNS_DEFAULT = 150;

// ─── 能力开关：宿主回推超时兜底（毫秒） ───
// 正常路径下宿主写盘后立即回推、pending 即刻清空；这是「宿主异常未回推」时的
// 解禁保险——超时后仍然显示旧真值（不改成用户拨的方向），所以不构成乐观 UI。
const PREF_PENDING_TIMEOUT_MS = 3000;

/** 「能力开关」区三行：field 与 shared/protocol.ts 的 GeneralPrefKey 一一对应 */
const GENERAL_PREF_ROWS: ReadonlyArray<{
  field: GeneralPrefKey;
  label: string;
  description: string;
}> = [
  {
    field: 'completions',
    label: '行内补全',
    description: '编辑器内以灰色幽灵文本给出补全建议；关闭时不注册补全引擎（零开销）',
  },
  {
    field: 'wikiLlmSummary',
    label: 'Wiki 模块摘要（LLM）',
    description: '生成仓库 Wiki 时用模型概括模块职责（仅 Top 10 模块，会产生 token 成本）；关闭时纯结构生成',
  },
  {
    field: 'telemetry',
    label: '匿名使用统计',
    description: '发送不含代码内容的匿名使用统计以改进产品',
  },
];

/** 单级配置的本地编辑态。apiKey 只存用户新输入的明文，apiKeySet 表示宿主已保存 */
type LevelState = {
  provider: string;
  model: string;
  apiKey: string;
  apiKeySet: boolean;
  baseUrl: string;
  /** 上下文窗口（token 数）显式配置值；空字符串 = 自动推断 */
  contextWindow: string;
  /** 当前生效的上下文窗口（自动推断结果），用于占位提示 */
  contextWindowEffective: number;
};

const EMPTY_LEVEL: LevelState = { provider: '', model: '', apiKey: '', apiKeySet: false, baseUrl: '', contextWindow: '', contextWindowEffective: 0 };

// ─── 索引配置本地编辑态（数字字段字符串化；空串 = 未显式配置，使用引擎默认） ───
type EmbedState = {
  provider: string;
  /** 用户新输入的 API Key 明文；空 = 未输入（不回传，避免误清已存 Key），删除走「清除」按钮 */
  apiKey: string;
  baseUrl: string;
  model: string;
  dimension: string;
  batchSize: string;
  timeoutMs: string;
};

const INITIAL_EMBED: EmbedState = { provider: 'local-bert', apiKey: '', baseUrl: '', model: '', dimension: '', batchSize: '', timeoutMs: '' };

export function SettingsView({ config, searchConfig, embedConfig, approvalConfig, generalPrefs, collabConfig, onUpdateCollabConfig, nickname, maxTurns, onBack, className }: SettingsViewProps) {
  const [activeTab, setActiveTab] = useState('llm');
  /** 协作上限的本地草稿（null = 显示宿主回推值） */
  const [collabDraft, setCollabDraft] = useState<string | null>(null);
  const [collabSaved, setCollabSaved] = useState(false);

  /** 失焦/回车时提交（输入中不校验，避免打 12 时被夹到 1） */
  const commitCollabMax = useCallback(() => {
    const raw = collabDraft;
    if (raw === null) return;
    setCollabDraft(null);
    const n = Number(raw);
    // 非数值 / 非整数：不写，直接回到宿主值（误输入不落库）
    if (!Number.isFinite(n) || !Number.isInteger(n)) return;
    const write = onUpdateCollabConfig
      ?? ((field: CollabConfigKey, value: number | boolean) => postToHost({ type: 'update_collab_config', field, value }));
    write('team.maxSubAgents', n);
    setCollabSaved(true);
    setTimeout(() => setCollabSaved(false), 2000);
  }, [collabDraft, onUpdateCollabConfig]);
  // Step 21: 配置搜索
  const [searchQuery, setSearchQuery] = useState('');

  // LLM 三级配置（初始为空，等 extension host 推送真实配置后再填充，避免闪现默认值）
  const [llmLevelState, setLlmLevelState] = useState<Record<number, LevelState>>({
    1: { ...EMPTY_LEVEL },
    2: { ...EMPTY_LEVEL },
    3: { ...EMPTY_LEVEL },
  });
  const [llmLevelExpanded, setLlmLevelExpanded] = useState<Record<number, boolean>>({ 1: true });

  // VLLM 三级配置（均为可选；同样初始为空，以宿主配置为准）
  const [vllmLevelState, setVllmLevelState] = useState<Record<number, LevelState>>({
    1: { ...EMPTY_LEVEL },
    2: { ...EMPTY_LEVEL },
    3: { ...EMPTY_LEVEL },
  });
  const [vllmLevelExpanded, setVllmLevelExpanded] = useState<Record<number, boolean>>({ 1: true });

  // ─── 本地编辑标记：`${track}.${level}.${field}` → 最后编辑时间戳 ───
  const editedAtRef = useRef<Map<string, number>>(new Map());
  const markEdited = useCallback((track: 'llm' | 'vllm', level: 1 | 2 | 3, field: string) => {
    editedAtRef.current.set(`${track}.${level}.${field}`, Date.now());
  }, []);
  const isRecentlyEdited = useCallback((track: 'llm' | 'vllm', level: 1 | 2 | 3, field: string) => {
    const k = `${track}.${level}.${field}`;
    const at = editedAtRef.current.get(k);
    if (at === undefined) return false;
    if (Date.now() - at > ECHO_GUARD_MS) {
      editedAtRef.current.delete(k);
      return false;
    }
    return true;
  }, []);

  // ─── 动态模型列表（从 Provider API 获取） ───
  const [llmModelOptions, setLlmModelOptions] = useState<Record<number, { provider: string; models: Array<{ id: string; name: string }> }>>({});
  const [vllmModelOptions, setVllmModelOptions] = useState<Record<number, { provider: string; models: Array<{ id: string; name: string }> }>>({});

  // 监听 extension host 推送的动态模型列表
  useEffect(() => {
    function onMessage(ev: MessageEvent) {
      const msg = ev.data;
      if (msg?.type === 'provider_models_fetched') {
        const { track, level, models, provider: fetchedProvider } = msg;
        const setter = track === 'llm' ? setLlmModelOptions : setVllmModelOptions;
        // 存储时带上所属 provider，方便 ProviderConfigPanel 校验来源是否匹配
        setter((prev) => ({ ...prev, [level]: { provider: fetchedProvider, models } }));
      }
    }
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, []);

  // ─── 从 extension host 推送的 config 同步到本地 state ───
  // 宿主每次写配置都会回推一次 model_config（写入后立即推 + onDidChangeConfiguration 防抖再推）。
  // 若无条件用回推值重置本地 state，会把用户刚输入/刚清空的字段覆盖回旧值，
  // 表现为「API Key 设置后消失」「删完又出现删除的内容」。
  // 因此对最近编辑过的字段（ECHO_GUARD_MS 内）保留本地值，其余以宿主为准。
  useEffect(() => {
    if (!config) return;
    const merge = (
      track: 'llm' | 'vllm',
      level: 1 | 2 | 3,
      prev: LevelState | undefined,
      payload?: ModelLevelConfigPayload,
    ): LevelState => {
      const incoming: LevelState = payload
        ? {
            provider: payload.provider || '',
            model: payload.model || '',
            // 明文永不回传：输入框恢复为空，由 apiKeySet 驱动「已保存」提示。
            // 用户仍在输入框内时 DebouncedTextField 的 editingRef 会拦住这次清空。
            apiKey: '',
            apiKeySet: payload.apiKeySet,
            baseUrl: payload.baseUrl || '',
            contextWindow: payload.contextWindow || '',
            contextWindowEffective: payload.contextWindowEffective ?? 0,
          }
        : { ...EMPTY_LEVEL };
      const next = { ...incoming };
      for (const f of ['provider', 'model', 'apiKey', 'baseUrl', 'contextWindow'] as const) {
        if (isRecentlyEdited(track, level, f)) next[f] = prev?.[f] ?? '';
      }
      return next;
    };
    setLlmLevelState((prev) => ({
      1: merge('llm', 1, prev[1], config.llm.level1),
      2: merge('llm', 2, prev[2], config.llm.level2),
      3: merge('llm', 3, prev[3], config.llm.level3),
    }));
    setVllmLevelState((prev) => ({
      1: merge('vllm', 1, prev[1], config.vllm.level1),
      2: merge('vllm', 2, prev[2], config.vllm.level2),
      3: merge('vllm', 3, prev[3], config.vllm.level3),
    }));
  }, [config, isRecentlyEdited]);

  // 联网搜索
  const [tavilyKeys, setTavilyKeys] = useState('');
  const [bochaKeys, setBochaKeys] = useState('');
  const [searchProvider, setSearchProvider] = useState('auto');

  // ─── 从 extension host 推送的搜索配置同步到本地 state ───
  useEffect(() => {
    if (!searchConfig) return;
    setTavilyKeys(searchConfig.tavilyKeys.join('\n'));
    setBochaKeys(searchConfig.bochaKeys.join('\n'));
    setSearchProvider(searchConfig.defaultProvider || 'auto');
  }, [searchConfig]);

  // 搜索配置变更时即时持久化（防抖 500ms）
  const searchConfigTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const persistSearchField = useCallback(
    (field: 'tavilyKeys' | 'bochaKeys' | 'defaultProvider', value: string | string[]) => {
      if (searchConfigTimer.current) clearTimeout(searchConfigTimer.current);
      searchConfigTimer.current = setTimeout(() => {
        postToHost({ type: 'update_search_config', field, value });
      }, 500);
    },
    [],
  );

  // ─── 助手昵称：本地草稿 + 提交（blur/Enter）+ Esc 撤销 + 宿主回推确认 ───
  // 交互约定：不在每次按键时提交（避免运行中任务反复重建 prompt），仅在失焦/回车时提交；
  // 提交后在宿主回推同值时显示「已保存」（确认落盘而非乐观提示，不撒谎）。
  const [nicknameDraft, setNicknameDraft] = useState(nickname || DEFAULT_NICKNAME);
  const [nicknameSaved, setNicknameSaved] = useState(false);
  /** 本地活动时间戳（输入/提交都会刷新）：窗口内宿主回推不覆盖草稿 */
  const nicknameEditedAtRef = useRef(0);
  /** 最近一次提交的期望值；宿主回推等于它 → 确认落盘 */
  const nicknamePendingRef = useRef<string | null>(null);
  /** Esc 撤销标记：阻止随后的 blur 触发提交 */
  const nicknameCancelRef = useRef(false);
  const nicknameSavedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    if (!nickname) return;
    const pending = nicknamePendingRef.current;
    if (pending !== null && pending === nickname) {
      // 宿主已确认落盘 → 给出明确的「已保存」反馈
      nicknamePendingRef.current = null;
      setNicknameSaved(true);
      if (nicknameSavedTimerRef.current) clearTimeout(nicknameSavedTimerRef.current);
      nicknameSavedTimerRef.current = setTimeout(() => setNicknameSaved(false), 2000);
    } else if (pending !== null && Date.now() - nicknameEditedAtRef.current > ECHO_GUARD_MS) {
      // 窗口外宿主推了个不同的值（如命令面板修改）→ 本地提交已失效
      nicknamePendingRef.current = null;
    }
    if (Date.now() - nicknameEditedAtRef.current >= ECHO_GUARD_MS) {
      setNicknameDraft(nickname);
    }
  }, [nickname]);

  useEffect(() => () => {
    if (nicknameSavedTimerRef.current) clearTimeout(nicknameSavedTimerRef.current);
  }, []);

  /** 提交昵称：trim + 按码点截断；空值回退默认名（镜像宿主 normalizeNickname 语义，emoji 不会被截成半个） */
  const commitNickname = useCallback(() => {
    if (!nickname) return;
    if (nicknameCancelRef.current) {
      nicknameCancelRef.current = false;
      return;
    }
    const trimmed = nicknameDraft.trim();
    const codePoints = Array.from(trimmed);
    const next = (codePoints.length > MAX_NICKNAME_LENGTH
      ? codePoints.slice(0, MAX_NICKNAME_LENGTH).join('')
      : trimmed) || DEFAULT_NICKNAME;
    if (next === nickname) {
      // 无变化（含「清空后等于默认」）→ 仅归位显示，不发送
      setNicknameDraft(nickname);
      return;
    }
    nicknameEditedAtRef.current = Date.now();
    nicknamePendingRef.current = next;
    setNicknameDraft(next);
    postToHost({ type: 'set_nickname', nickname: next });
  }, [nickname, nicknameDraft]);

  const handleResetNickname = useCallback(() => {
    if (!nickname || nickname === DEFAULT_NICKNAME) return;
    nicknameEditedAtRef.current = Date.now();
    nicknamePendingRef.current = DEFAULT_NICKNAME;
    setNicknameDraft(DEFAULT_NICKNAME);
    postToHost({ type: 'set_nickname', nickname: DEFAULT_NICKNAME });
  }, [nickname]);

  /** 当前草稿是否非默认名（决定「恢复默认」按钮是否展示） */
  const nicknameIsCustom = (nicknameDraft.trim() || DEFAULT_NICKNAME) !== DEFAULT_NICKNAME;

  // ─── 最大循环轮次（设置 → 通用）：草稿 + blur/Enter 提交，宿主夹取后回推 ───
  const [maxTurnsDraft, setMaxTurnsDraft] = useState(String(maxTurns ?? MAX_TURNS_DEFAULT));
  useEffect(() => {
    if (typeof maxTurns === 'number') setMaxTurnsDraft(String(maxTurns));
  }, [maxTurns]);
  const commitMaxTurns = useCallback(() => {
    const parsed = Number(maxTurnsDraft);
    const fallback = maxTurns ?? MAX_TURNS_DEFAULT;
    const safe = Number.isFinite(parsed)
      ? Math.min(MAX_TURNS_MAX, Math.max(MAX_TURNS_MIN, Math.floor(parsed)))
      : fallback;
    setMaxTurnsDraft(String(safe));
    if (safe === maxTurns) return;
    postToHost({ type: 'set_max_turns', maxTurns: safe });
  }, [maxTurns, maxTurnsDraft]);

  // ─── 能力开关（设置 → 通用）：只信任宿主回推，不做乐观 UI ───
  // 点击后本地**不改 checked**，只把该行置 pending（disable）并发出 `update_general_pref`；
  // 宿主无论写盘成功还是失败都会回推 `general_prefs`，收到新值即清空 pending。
  const [pendingPrefs, setPendingPrefs] = useState<GeneralPrefKey[]>([]);
  useEffect(() => {
    setPendingPrefs([]);
  }, [generalPrefs]);
  useEffect(() => {
    if (pendingPrefs.length === 0) return;
    const timer = window.setTimeout(() => setPendingPrefs([]), PREF_PENDING_TIMEOUT_MS);
    return () => window.clearTimeout(timer);
  }, [pendingPrefs]);

  /** 拨动一个开关：只发消息，值由宿主决定并回推 */
  const toggleGeneralPref = useCallback(
    (field: GeneralPrefKey) => {
      if (!generalPrefs || pendingPrefs.includes(field)) return;
      setPendingPrefs((prev) => [...prev, field]);
      postToHost({ type: 'update_general_pref', field, value: !generalPrefs[field] });
    },
    [generalPrefs, pendingPrefs],
  );

  // ─── 索引配置：本地态 + 宿主回推同步（ECHO_GUARD 防覆盖）+ 按字段防抖持久化 ───
  const [embedState, setEmbedState] = useState<EmbedState>(INITIAL_EMBED);
  const embedEditedAtRef = useRef<Map<string, number>>(new Map());
  const markEmbedEdited = useCallback((field: string) => {
    embedEditedAtRef.current.set(field, Date.now());
  }, []);
  const embedRecentlyEdited = useCallback((field: string) => {
    const at = embedEditedAtRef.current.get(field);
    if (at === undefined) return false;
    if (Date.now() - at > ECHO_GUARD_MS) {
      embedEditedAtRef.current.delete(field);
      return false;
    }
    return true;
  }, []);
  const embedFieldTimers = useRef<Record<string, ReturnType<typeof setTimeout> | null>>({});
  // 本地态字段 → 协议字段名映射（state 短名 vs 配置节键名）
  const EMBED_FIELD_TO_CONFIG = useRef<
    Record<keyof EmbedState, 'embedProvider' | 'embedApiKey' | 'embedBaseUrl' | 'embedModel' | 'embedDimension' | 'embedBatchSize' | 'embedTimeoutMs'>
  >({
    provider: 'embedProvider',
    apiKey: 'embedApiKey',
    baseUrl: 'embedBaseUrl',
    model: 'embedModel',
    dimension: 'embedDimension',
    batchSize: 'embedBatchSize',
    timeoutMs: 'embedTimeoutMs',
  }).current;
  const persistEmbedField = useCallback((field: 'embedProvider' | 'embedApiKey' | 'embedBaseUrl' | 'embedModel' | 'embedDimension' | 'embedBatchSize' | 'embedTimeoutMs', value: string) => {
    if (embedFieldTimers.current[field]) clearTimeout(embedFieldTimers.current[field]);
    embedFieldTimers.current[field] = setTimeout(() => {
      postToHost({ type: 'update_embed_config', field, value });
    }, 500);
  }, []);
  const updateEmbedField = useCallback((field: keyof EmbedState, value: string) => {
    if (field === 'apiKey') {
      // 输入框为空只意味着「未输入新值」，不代表要清空已保存的 Key（清空走「清除」按钮），
      // 否则失焦/防抖触发的空值提交会把已存的 Key 意外删掉（与 LLM apiKey 行为一致）
      const next = value.trim();
      if (!next) return;
      markEmbedEdited(field);
      setEmbedState((prev) => ({ ...prev, apiKey: next }));
      postToHost({ type: 'update_embed_config', field: 'embedApiKey', value: next });
      return;
    }
    markEmbedEdited(field);
    setEmbedState((prev) => ({ ...prev, [field]: value }));
    if (field === 'provider') {
      // select 即时提交（触发宿主侧切换重索引）；同时清掉上次探活结果，避免残留误导
      setEmbedProbe({ status: 'idle' });
      postToHost({ type: 'update_embed_config', field: 'embedProvider', value });
    } else {
      persistEmbedField(EMBED_FIELD_TO_CONFIG[field], value);
    }
  }, [markEmbedEdited, persistEmbedField, EMBED_FIELD_TO_CONFIG]);

  /** 清除已保存的 Embedding API Key（显式清空，对照 LLM clearApiKey；读回后 embedApiKeySet=false） */
  const clearEmbedApiKey = useCallback(() => {
    markEmbedEdited('apiKey');
    setEmbedState((prev) => ({ ...prev, apiKey: '' }));
    postToHost({ type: 'update_embed_config', field: 'embedApiKey', value: '' });
  }, [markEmbedEdited]);

  useEffect(() => {
    if (!embedConfig) return;
    setEmbedState((prev) => {
      const next: EmbedState = {
        provider: embedConfig.embedProvider || 'local-bert',
        // 明文 Key 不回传：宿主只回推 embedApiKeySet 布尔位，输入框始终从空开始
        apiKey: '',
        baseUrl: embedConfig.embedBaseUrl ?? '',
        model: embedConfig.embedModel ?? '',
        dimension: embedConfig.embedDimension ? String(embedConfig.embedDimension) : '',
        batchSize: embedConfig.embedBatchSize ? String(embedConfig.embedBatchSize) : '',
        timeoutMs: embedConfig.embedTimeoutMs ? String(embedConfig.embedTimeoutMs) : '',
      };
      for (const f of ['provider', 'apiKey', 'baseUrl', 'model', 'dimension', 'batchSize', 'timeoutMs'] as const) {
        // apiKey 永远保留本地值：宿主只回推「是否已保存」布尔位、从不回传明文，
        // 若按回推清空，用户刚输入的 Key 会在其它字段的防抖回推到达后被抹掉。
        if (f === 'apiKey' || embedRecentlyEdited(f)) next[f] = prev[f];
      }
      return next;
    });
  }, [embedConfig, embedRecentlyEdited]);

  // ─── 连接测试（宿主真实探测，按 track+level 粒度） ───
  type TestState = { status: 'idle' | 'testing' | 'success' | 'error'; error?: string };
  const [testStates, setTestStates] = useState<Record<string, TestState>>({});
  const testKey = (track: 'llm' | 'vllm', level: 1 | 2 | 3) => `${track}.${level}`;

  const handleTest = useCallback((track: 'llm' | 'vllm', level: 1 | 2 | 3) => {
    setTestStates((prev) => ({ ...prev, [`${track}.${level}`]: { status: 'testing' } }));
    postToHost({ type: 'test_provider', track, level });
  }, []);

  /** 探测中时按钮已由 testing 控制文案，此处回退 idle */
  const testResultOf = (track: 'llm' | 'vllm', level: 1 | 2 | 3): 'idle' | 'success' | 'error' => {
    const s = testStates[testKey(track, level)]?.status;
    return s === 'success' || s === 'error' ? s : 'idle';
  };

  useEffect(() => {
    function onMessage(ev: MessageEvent) {
      const msg = ev.data;
      if (msg?.type !== 'provider_test_result') return;
      setTestStates((prev) => ({
        ...prev,
        [`${msg.track}.${msg.level}`]: {
          status: msg.ok ? 'success' : 'error',
          error: msg.error,
        },
      }));
    }
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, []);

  // ─── 索引引擎探活：宿主按当前配置构造 embedder 实测 1 条（不落缓存），回推 embed_probe_result ───
  const [embedProbe, setEmbedProbe] = useState<{ status: 'idle' | 'testing' | 'success' | 'error'; message?: string }>({ status: 'idle' });
  const handleProbeEmbed = useCallback(() => {
    setEmbedProbe({ status: 'testing' });
    postToHost({ type: 'probe_embed' });
  }, []);

  useEffect(() => {
    function onMessage(ev: MessageEvent) {
      const msg = ev.data;
      if (msg?.type !== 'embed_probe_result') return;
      setEmbedProbe({
        status: msg.payload.ok ? 'success' : 'error',
        message: msg.payload.message,
      });
    }
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, []);

  // ─── 技能配置（设置页「技能」Tab）：挂载即拉取，宿主写盘后回推 ───
  type SkillsCfgState = {
    enableGlobal: boolean;
    globalDir: string;
    defaultScope: 'auto' | 'workspace' | 'global';
    effectiveDefaultScope?: 'workspace' | 'global';
    resolvedDir: string;
  };
  const [skillsCfg, setSkillsCfg] = useState<SkillsCfgState | null>(null);
  useEffect(() => {
    function onMessage(ev: MessageEvent) {
      const msg = ev.data;
      if (msg?.type !== 'skills_config') return;
      setSkillsCfg(msg.payload as SkillsCfgState);
    }
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, []);
  // 只在切到「技能」页时拉取，避免挂载即多发一条消息（也避免无谓的配置读取）
  useEffect(() => {
    if (activeTab !== 'skills') return;
    postToHost({ type: 'get_skills_config' });
  }, [activeTab]);
  const updateSkillsField = useCallback(
    (field: 'enableGlobal' | 'defaultScope', value: string | boolean) => {
      setSkillsCfg((prev) => (prev ? { ...prev, [field]: value } : prev));
      postToHost({ type: 'update_skills_config', field, value });
    },
    [],
  );

  // 通用更新单个字段（本地 + 持久化到 extension host）
  const updateField = useCallback(
    (setFn: React.Dispatch<React.SetStateAction<Record<number, LevelState>>>, track: 'llm' | 'vllm', level: 1 | 2 | 3, field: 'provider' | 'apiKey' | 'model' | 'baseUrl' | 'reasoningModel' | 'contextWindow', value: string) => {
      markEdited(track, level, field);

      if (field === 'apiKey') {
        // 输入框为空只意味着「未输入新值」，不代表要清空已保存的 Key（清空走「清除」按钮），
        // 否则失焦/防抖触发的空值提交会把已存的 Key 意外删掉
        const next = value.trim();
        if (!next) return;
        setFn((prev) => ({ ...prev, [level]: { ...prev[level], apiKey: next } }));
        postToHost({ type: 'update_model_config', track, level, field, value: next });
        return;
      }

      setFn((prev) => ({
        ...prev,
        [level]: { ...prev[level], [field]: value },
      }));
      postToHost({ type: 'update_model_config', track, level, field, value });
    },
    [markEdited],
  );

  /** 清除已保存的 API Key（含备用 Key 池） */
  const clearApiKey = useCallback(
    (setFn: React.Dispatch<React.SetStateAction<Record<number, LevelState>>>, track: 'llm' | 'vllm', level: 1 | 2 | 3) => {
      markEdited(track, level, 'apiKey');
      setFn((prev) => ({ ...prev, [level]: { ...prev[level], apiKey: '', apiKeySet: false } }));
      postToHost({ type: 'update_model_config', track, level, field: 'apiKey', value: '' });
      postToHost({ type: 'update_model_config', track, level, field: 'apiKeys', value: [] });
    },
    [markEdited],
  );

  // 更新 LLM 某级 provider（同时重置 model 为新 Provider 默认值 + baseUrl，并持久化）
  const updateLlmProvider = useCallback((level: 1 | 2 | 3, provider: string) => {
    markEdited('llm', level, 'provider');
    markEdited('llm', level, 'model');
    markEdited('llm', level, 'baseUrl');
    // Provider 为空时清空本地展示；宿主收到 provider='' 后会同步删除
    // model / baseUrl / reasoningModel / apiKey / contextWindow，无需再逐个下发（避免多次写入相互竞争）
    if (!provider) {
      setLlmLevelState((prev) => ({
        ...prev,
        [level]: { ...EMPTY_LEVEL },
      }));
      postToHost({ type: 'update_model_config', track: 'llm', level, field: 'provider', value: '' });
      return;
    }
    const def = PROVIDER_DEFAULTS[provider as keyof typeof PROVIDER_DEFAULTS];
    const defaultModel = def?.model ?? '';
    const defaultBaseUrl = def?.baseUrl ?? '';
    setLlmLevelState((prev) => {
      // Provider 未变 → 不重置 model / baseUrl，与宿主的幂等处理保持一致
      if (prev[level]?.provider === provider) return prev;
      return {
        ...prev,
        [level]: { ...prev[level], provider, model: defaultModel, baseUrl: defaultBaseUrl },
      };
    });
    // 持久化：provider 变更会自动联动 model + baseUrl
    postToHost({ type: 'update_model_config', track: 'llm', level, field: 'provider', value: provider });
  }, [markEdited]);

  // 更新 VLLM 某级 provider
  const updateVllmProvider = useCallback((level: 1 | 2 | 3, provider: string) => {
    markEdited('vllm', level, 'provider');
    markEdited('vllm', level, 'model');
    markEdited('vllm', level, 'baseUrl');
    // Provider 为空时清空本地展示；其余字段由宿主联动删除
    if (!provider) {
      setVllmLevelState((prev) => ({
        ...prev,
        [level]: { ...EMPTY_LEVEL },
      }));
      postToHost({ type: 'update_model_config', track: 'vllm', level, field: 'provider', value: '' });
      return;
    }
    const def = PROVIDER_DEFAULTS[provider as keyof typeof PROVIDER_DEFAULTS];
    const defaultModel = def?.vllmModel ?? def?.model ?? '';
    const defaultBaseUrl = def?.baseUrl ?? '';
    setVllmLevelState((prev) => {
      // Provider 未变 → 不重置 model / baseUrl，与宿主的幂等处理保持一致
      if (prev[level]?.provider === provider) return prev;
      return {
        ...prev,
        [level]: { ...prev[level], provider, model: defaultModel, baseUrl: defaultBaseUrl },
      };
    });
    postToHost({ type: 'update_model_config', track: 'vllm', level, field: 'provider', value: provider });
  }, [markEdited]);

  const updateLlmLevel = useCallback((level: 1 | 2 | 3, field: 'provider' | 'apiKey' | 'model' | 'baseUrl' | 'reasoningModel' | 'contextWindow', value: string) => {
    updateField(setLlmLevelState, 'llm', level, field, value);
  }, [updateField]);

  const updateVllmLevel = useCallback((level: 1 | 2 | 3, field: 'provider' | 'apiKey' | 'model' | 'baseUrl' | 'reasoningModel' | 'contextWindow', value: string) => {
    updateField(setVllmLevelState, 'vllm', level, field, value);
  }, [updateField]);

  const clearLlmApiKey = useCallback((level: 1 | 2 | 3) => {
    clearApiKey(setLlmLevelState, 'llm', level);
  }, [clearApiKey]);

  const clearVllmApiKey = useCallback((level: 1 | 2 | 3) => {
    clearApiKey(setVllmLevelState, 'vllm', level);
  }, [clearApiKey]);

  return (
    <div className={cn('flex flex-col h-full', className)}>
      <ViewHeader title="设置" onBack={onBack} />
      {/* Step 21: 搜索输入框 */}
      <div className="px-4 pt-2">
        <input type="text" className="settings__search-input" placeholder="🔍 搜索设置项..." value={searchQuery}
          onChange={(e) => setSearchQuery(e.target.value)} />
      </div>
      <Tab tabs={SETTINGS_TABS} activeTab={activeTab} onTabChange={setActiveTab} />

      <div className="flex-1 overflow-y-auto p-4 space-y-4">
        {/* ────────── LLM 三级配置 ────────── */}
        {activeTab === 'llm' && (
          <div className="space-y-3">
            <p className="text-xs text-vscode-fg/50 mb-2">
              配置编码 AI 的模型链。优先使用 Level 1，不可用时自动降级。
            </p>
            {LEVEL_META.map(({ level, title, desc, required }) => {
              const cfg = llmLevelState[level];
              if (!cfg) return null;
              const expanded = llmLevelExpanded[level];
              return (
                <LevelCard
                  key={`llm-l${level}`}
                  level={level}
                  title={title}
                  desc={desc}
                  required={required}
                  expanded={!!expanded}
                  configured={!!cfg.provider}
                  onToggle={() =>
                    setLlmLevelExpanded((prev) => ({ ...prev, [level]: !prev[level] }))
                  }
                >
                  <ProviderConfigPanel
                    providerId={cfg.provider}
                    apiKey={cfg.apiKey}
                    onApiKeyChange={(v) => updateLlmLevel(level, 'apiKey', v)}
                    apiKeySet={cfg.apiKeySet}
                    onApiKeyClear={() => clearLlmApiKey(level)}
                    baseUrl={cfg.baseUrl}
                    onBaseUrlChange={(v) => updateLlmLevel(level, 'baseUrl', v)}
                    model={cfg.model}
                    onModelChange={(v) => updateLlmLevel(level, 'model', v)}
                    onProviderChange={(v) => updateLlmProvider(level, v)}
                    contextWindow={cfg.contextWindow}
                    onContextWindowChange={(v) => updateLlmLevel(level, 'contextWindow', v)}
                    contextWindowEffective={cfg.contextWindowEffective}
                    modelOptions={llmModelOptions[level]?.models}
                    modelOptionsProvider={llmModelOptions[level]?.provider}
                    testing={testStates[testKey('llm', level)]?.status === 'testing'}
                    testResult={testResultOf('llm', level)}
                    testError={testStates[testKey('llm', level)]?.error}
                    onTestConnection={() => handleTest('llm', level)}
                    track="llm"
                  />
                </LevelCard>
              );
            })}
          </div>
        )}

        {/* ────────── 视觉模型 ────────── */}
        {activeTab === 'vllm' && (
          <div className="space-y-3">
            <p className="text-xs text-vscode-fg/50 mb-2">
              截图粘贴时用于理解图像内容，可选。若未配置则使用 LLM 主模型处理图像。
            </p>
            {VLLM_LEVEL_META.map(({ level, title, desc, required }) => {
              const cfg = vllmLevelState[level];
              if (!cfg) return null;
              const expanded = vllmLevelExpanded[level];
              return (
                <LevelCard
                  key={`vllm-l${level}`}
                  level={level}
                  title={title}
                  desc={desc}
                  required={required}
                  expanded={!!expanded}
                  configured={!!cfg.provider}
                  onToggle={() =>
                    setVllmLevelExpanded((prev) => ({ ...prev, [level]: !prev[level] }))
                  }
                >
                  <ProviderConfigPanel
                    providerId={cfg.provider}
                    apiKey={cfg.apiKey}
                    onApiKeyChange={(v) => updateVllmLevel(level, 'apiKey', v)}
                    apiKeySet={cfg.apiKeySet}
                    onApiKeyClear={() => clearVllmApiKey(level)}
                    baseUrl={cfg.baseUrl}
                    onBaseUrlChange={(v) => updateVllmLevel(level, 'baseUrl', v)}
                    model={cfg.model}
                    onModelChange={(v) => updateVllmLevel(level, 'model', v)}
                    onProviderChange={(v) => updateVllmProvider(level, v)}
                    contextWindow={cfg.contextWindow}
                    onContextWindowChange={(v) => updateVllmLevel(level, 'contextWindow', v)}
                    contextWindowEffective={cfg.contextWindowEffective}
                    modelOptions={vllmModelOptions[level]?.models}
                    modelOptionsProvider={vllmModelOptions[level]?.provider}
                    testing={testStates[testKey('vllm', level)]?.status === 'testing'}
                    testResult={testResultOf('vllm', level)}
                    testError={testStates[testKey('vllm', level)]?.error}
                    onTestConnection={() => handleTest('vllm', level)}
                    track="vllm"
                  />
                </LevelCard>
              );
            })}
          </div>
        )}

        {/* ────────── 索引配置 ────────── */}
        {activeTab === 'index' && (
          <div className="space-y-5">
            <p className="text-xs text-vscode-fg/50">
              配置代码库索引的嵌入引擎。三种引擎向量维度不同（384 / 1024 / 768），切换后旧向量自动失效，后台约 3 秒后自动重建索引。
            </p>
            <Section title="嵌入引擎">
              <SettingRow label="嵌入引擎" description="默认 local-bert，完全离线、零成本">
                <select
                  className="px-2 py-1 text-sm rounded border bg-vscode-input-bg text-vscode-input-fg border-vscode-input-border"
                  value={embedState.provider}
                  onChange={(e) => updateEmbedField('provider', e.target.value)}
                >
                  <option value="local-bert">local-bert（本地，默认）</option>
                  <option value="dashscope">dashscope（阿里云百炼）</option>
                  <option value="qwen">qwen（Qwen MaaS 原生协议）</option>
                  <option value="openai-compatible">openai-compatible（自定义 / OpenAI 兼容）</option>
                  <option value="ollama">ollama（本地服务）</option>
                  <option value="bm25">bm25（无模型，词法）</option>
                </select>
              </SettingRow>

              {embedConfig?.effectiveEmbedProvider &&
                embedConfig.effectiveEmbedProvider !== embedState.provider && (
                  <p className="text-xs border rounded p-2 bg-vscode-sidebar-bg/50 text-vscode-fg/70">
                    当前实际生效引擎：<strong>{embedConfig.effectiveEmbedProvider}</strong>
                    {embedConfig.promotedByApiKey
                      ? '（未显式选择引擎但检测到已保存 API Key，已自动走云端；想用本地请显式选择 local-bert 并清除 Key）'
                      : '（与所选引擎不同，可能因本平台缺少 ONNX 原生库自动降级）'}
                  </p>
                )}

              {embedState.provider === 'local-bert' && embedConfig?.embedApiKeySet && (
                <p className="text-xs border rounded p-2 bg-vscode-sidebar-bg/50 text-vscode-fg/70">
                  已保存 Embedding API Key。只要显式选择了 local-bert，就不会再被 Key 自动切到云端；
                  如需完全离线，可清除该 Key。
                  <button
                    className="ml-2 px-2 py-0.5 text-xs rounded border border-vscode-input-border bg-vscode-sidebar-bg text-vscode-fg hover:bg-vscode-list-hoverBackground"
                    onClick={clearEmbedApiKey}
                    title="清除已保存的 Embedding API Key"
                  >
                    清除 Key
                  </button>
                </p>
              )}

              {embedState.provider === 'qwen' && (
                <>
                  <p className="text-xs text-vscode-fg/40 border rounded p-2 bg-vscode-sidebar-bg/50">
                    Qwen MaaS：走 DashScope 原生 embedding 协议（/services/embeddings/text-embedding/text-embedding），默认端点 https://cn-beijing.maas.qianwenaiapi.com/api/v1、默认模型 qwen3.7-text-embedding-flash，需 API Key。维度默认 1024；若「连接测试」提示维度不一致，请把实际维度填到下方「向量维度」。
                  </p>
                  <SettingRow label="API Key" description="已保存时留空不改动；清除走右侧按钮">
                    <div className="flex items-center gap-2">
                      <input
                        type="password"
                        className="w-72 px-2 py-1 text-sm rounded border bg-vscode-input-bg text-vscode-input-fg border-vscode-input-border focus:outline-none focus:ring-1 focus:ring-vscode-focus"
                        value={embedState.apiKey}
                        onChange={(e) => updateEmbedField('apiKey', e.target.value)}
                        placeholder={embedConfig?.embedApiKeySet ? '已保存（输入新值覆盖）' : 'sk-…（留空回退 qwenVl.apiKey）'}
                      />
                      {(embedConfig?.embedApiKeySet || embedState.apiKey) && (
                        <button
                          className="px-2 py-1 text-xs rounded border border-vscode-input-border bg-vscode-sidebar-bg text-vscode-fg hover:bg-vscode-list-hoverBackground"
                          onClick={clearEmbedApiKey}
                          title="清除已保存的 API Key"
                        >
                          清除
                        </button>
                      )}
                    </div>
                  </SettingRow>
                  <SettingRow label="Base URL" description="留空使用默认 Qwen MaaS 端点（/api/v1）">
                    <input
                      type="text"
                      className="w-72 px-2 py-1 text-sm rounded border bg-vscode-input-bg text-vscode-input-fg border-vscode-input-border focus:outline-none focus:ring-1 focus:ring-vscode-focus"
                      value={embedState.baseUrl}
                      onChange={(e) => updateEmbedField('baseUrl', e.target.value)}
                      placeholder="https://cn-beijing.maas.qianwenaiapi.com/api/v1"
                    />
                  </SettingRow>
                  <SettingRow label="模型名" description="留空使用默认 qwen3.7-text-embedding-flash">
                    <input
                      type="text"
                      className="w-72 px-2 py-1 text-sm rounded border bg-vscode-input-bg text-vscode-input-fg border-vscode-input-border focus:outline-none focus:ring-1 focus:ring-vscode-focus"
                      value={embedState.model}
                      onChange={(e) => updateEmbedField('model', e.target.value)}
                      placeholder="qwen3.7-text-embedding-flash"
                    />
                  </SettingRow>
                </>
              )}

              {(embedState.provider === 'dashscope' || embedState.provider === 'openai-compatible') && (
                <>
                  <p className="text-xs text-vscode-fg/40 border rounded p-2 bg-vscode-sidebar-bg/50">
                    {embedState.provider === 'dashscope' ? (
                      '云端模式：需 API Key（优先 devSeeker.codebaseIndex.embedApiKey，留空回退 devSeeker.qwenVl.apiKey）；代码片段将上传至阿里云 DashScope。建索引快（1-3 分钟），语义更丰富（1024 维）。'
                    ) : (
                      '自定义服务器：任意实现 OpenAI `/embeddings` 协议的端点。必填 Base URL（以 /v1 结尾，请求路径会自动拼 /embeddings）、模型名、API Key（自建无鉴权服务可填任意非空占位，如 sk-local）。维度不确定时先点「连接测试」，按返回的实际维度填写。'
                    )}
                  </p>
                  <SettingRow
                    label={embedState.provider === 'dashscope' ? 'API Key' : 'API Key（必填）'}
                    description={
                      embedState.provider === 'dashscope'
                        ? '已保存时留空不改动；清除走右侧按钮'
                        : '必填。已保存时留空不改动；自建无鉴权服务填任意非空占位，清除走右侧按钮'
                    }
                  >
                    <div className="flex items-center gap-2">
                      <input
                        type="password"
                        className="w-72 px-2 py-1 text-sm rounded border bg-vscode-input-bg text-vscode-input-fg border-vscode-input-border focus:outline-none focus:ring-1 focus:ring-vscode-focus"
                        value={embedState.apiKey}
                        onChange={(e) => updateEmbedField('apiKey', e.target.value)}
                        placeholder={
                          embedConfig?.embedApiKeySet
                            ? '已保存（输入新值覆盖）'
                            : embedState.provider === 'dashscope'
                              ? 'sk-…（留空回退 qwenVl.apiKey）'
                              : 'sk-…（必填；自建无鉴权填任意占位）'
                        }
                      />
                      {(embedConfig?.embedApiKeySet || embedState.apiKey) && (
                        <button
                          className="px-2 py-1 text-xs rounded border border-vscode-input-border bg-vscode-sidebar-bg text-vscode-fg hover:bg-vscode-list-hoverBackground"
                          onClick={clearEmbedApiKey}
                          title="清除已保存的 API Key"
                        >
                          清除
                        </button>
                      )}
                    </div>
                  </SettingRow>
                  {embedState.provider === 'openai-compatible' &&
                    !(embedConfig?.embedApiKeySet || embedState.apiKey) && (
                      <p
                        className="text-xs border rounded p-2"
                        style={{
                          color: 'var(--vscode-errorForeground)',
                          borderColor:
                            'var(--vscode-inputValidation-errorBorder, var(--vscode-errorForeground))',
                        }}
                      >
                        尚未配置 API Key：创建索引会失败。请在上方填写（自建无鉴权服务可填任意非空占位）。
                      </p>
                    )}
                  <SettingRow
                    label="Base URL"
                    description={
                      embedState.provider === 'dashscope'
                        ? '留空使用默认百炼兼容端点'
                        : '必填：以 /v1 结尾，例如 http://192.168.1.10:8000/v1（自动拼 /embeddings）'
                    }
                  >
                    <input
                      type="text"
                      className="w-72 px-2 py-1 text-sm rounded border bg-vscode-input-bg text-vscode-input-fg border-vscode-input-border focus:outline-none focus:ring-1 focus:ring-vscode-focus"
                      value={embedState.baseUrl}
                      onChange={(e) => updateEmbedField('baseUrl', e.target.value)}
                      placeholder={
                        embedState.provider === 'dashscope'
                          ? 'https://dashscope.aliyuncs.com/compatible-mode/v1'
                          : 'http://192.168.1.10:8000/v1'
                      }
                    />
                  </SettingRow>
                  <SettingRow
                    label={embedState.provider === 'dashscope' ? '模型名' : '模型名（必填）'}
                    description={
                      embedState.provider === 'dashscope'
                        ? '留空使用默认 text-embedding-v3'
                        : '必填：服务端实际暴露的 embedding 模型名'
                    }
                  >
                    <input
                      type="text"
                      className="w-72 px-2 py-1 text-sm rounded border bg-vscode-input-bg text-vscode-input-fg border-vscode-input-border focus:outline-none focus:ring-1 focus:ring-vscode-focus"
                      value={embedState.model}
                      onChange={(e) => updateEmbedField('model', e.target.value)}
                      placeholder={
                        embedState.provider === 'dashscope'
                          ? 'text-embedding-v3'
                          : 'bge-m3 / text-embedding-3-small'
                      }
                    />
                  </SettingRow>
                </>
              )}

              {embedState.provider === 'ollama' && (
                <>
                  <p className="text-xs text-vscode-fg/40 border rounded p-2 bg-vscode-sidebar-bg/50">
                    Ollama 模式：需本地已启动 Ollama 服务并拉取嵌入模型（默认 nomic-embed-text）。完全离线、零成本，查询毫秒级。
                  </p>
                  <SettingRow label="Base URL" description="留空使用默认本机地址">
                    <input
                      type="text"
                      className="w-72 px-2 py-1 text-sm rounded border bg-vscode-input-bg text-vscode-input-fg border-vscode-input-border focus:outline-none focus:ring-1 focus:ring-vscode-focus"
                      value={embedState.baseUrl}
                      onChange={(e) => updateEmbedField('baseUrl', e.target.value)}
                      placeholder="http://127.0.0.1:11434"
                    />
                  </SettingRow>
                  <SettingRow label="模型名" description="留空使用默认 nomic-embed-text">
                    <input
                      type="text"
                      className="w-72 px-2 py-1 text-sm rounded border bg-vscode-input-bg text-vscode-input-fg border-vscode-input-border focus:outline-none focus:ring-1 focus:ring-vscode-focus"
                      value={embedState.model}
                      onChange={(e) => updateEmbedField('model', e.target.value)}
                      placeholder="nomic-embed-text"
                    />
                  </SettingRow>
                </>
              )}

              {(embedState.provider === 'dashscope' || embedState.provider === 'qwen' || embedState.provider === 'openai-compatible' || embedState.provider === 'ollama') && (
                <>
                  <SettingRow label="向量维度" description="留空使用引擎默认">
                    <input
                      type="number"
                      className="w-28 px-2 py-1 text-sm rounded border bg-vscode-input-bg text-vscode-input-fg border-vscode-input-border focus:outline-none focus:ring-1 focus:ring-vscode-focus"
                      value={embedState.dimension}
                      onChange={(e) => updateEmbedField('dimension', e.target.value)}
                      placeholder={embedState.provider === 'dashscope' || embedState.provider === 'qwen' ? '1024' : embedState.provider === 'openai-compatible' ? '1536' : '768'}
                    />
                  </SettingRow>
                  <SettingRow label="批大小" description="留空使用引擎默认">
                    <input
                      type="number"
                      className="w-28 px-2 py-1 text-sm rounded border bg-vscode-input-bg text-vscode-input-fg border-vscode-input-border focus:outline-none focus:ring-1 focus:ring-vscode-focus"
                      value={embedState.batchSize}
                      onChange={(e) => updateEmbedField('batchSize', e.target.value)}
                      placeholder={embedState.provider === 'ollama' ? '4' : '10'}
                    />
                  </SettingRow>
                  <SettingRow label="超时（ms）" description="留空使用引擎默认">
                    <input
                      type="number"
                      className="w-28 px-2 py-1 text-sm rounded border bg-vscode-input-bg text-vscode-input-fg border-vscode-input-border focus:outline-none focus:ring-1 focus:ring-vscode-focus"
                      value={embedState.timeoutMs}
                      onChange={(e) => updateEmbedField('timeoutMs', e.target.value)}
                      placeholder={embedState.provider === 'ollama' ? '30000' : '60000'}
                    />
                  </SettingRow>
                </>
              )}

              {embedState.provider !== 'local-bert' && embedState.provider !== 'bm25' && (
                <div className="mt-2 flex items-center gap-3">
                  <button
                    className="px-3 py-1 text-xs rounded border border-vscode-input-border bg-vscode-sidebar-bg text-vscode-fg hover:bg-vscode-list-hoverBackground disabled:opacity-50"
                    onClick={handleProbeEmbed}
                    disabled={embedProbe.status === 'testing'}
                  >
                    连接测试
                  </button>
                  {embedProbe.status === 'testing' && <span className="text-xs text-vscode-fg/50">探测中…</span>}
                  {embedProbe.status === 'success' && <span className="text-xs text-green-600">✓ {embedProbe.message}</span>}
                  {embedProbe.status === 'error' && <span className="text-xs text-red-500">✗ {embedProbe.message}</span>}
                </div>
              )}

              <div className="mt-3 space-y-1 text-xs text-vscode-fg/40">
                <div>• 维度：local-bert 384 / dashscope 1024（text-embedding-v3）/ qwen 1024（qwen3.7-text-embedding-flash）/ openai-compatible 1536（text-embedding-3-small）/ ollama 768（nomic-embed-text）</div>
                <div>• 切换引擎后旧向量自动失效（不会计算错误），约 3 秒后后台自动重建索引</div>
                <div>• 成本：嵌入按 token 计费、单价远低于对话模型，以各服务商官网为准</div>
                <div>• 隐私：API Key 仅存本机设置（界面不回显明文）；云端模式依赖代码片段上传所选服务商，local-bert / ollama / bm25 完全离线</div>
              </div>
            </Section>
          </div>
        )}

        {/* ────────── 技能 ────────── */}
        {activeTab === 'skills' && (
          <div className="space-y-5">
            <p className="text-xs text-vscode-fg/50">
              技能（Skill）是可复用的工作流指令模板：Agent 通过 `skill` 工具按名字加载。
              工作区技能只属于当前项目；用户级技能放在本机目录，<strong>所有工作区共享</strong>。
            </p>

            <Section title="用户级技能（跨工作区）">
              <SettingRow
                label="启用用户级技能目录"
                description="勾选后加载 ~/.devseeker/skills（或下方自定义目录），本机所有工作区共享"
              >
                <Switch
                  checked={skillsCfg?.enableGlobal ?? true}
                  disabled={!skillsCfg}
                  aria-label="启用用户级技能目录"
                  onCheckedChange={() =>
                    updateSkillsField('enableGlobal', !(skillsCfg?.enableGlobal ?? true))
                  }
                />
              </SettingRow>
              <SettingRow label="用户级技能目录" description="留空使用默认 ~/.devseeker/skills">
                <div className="flex items-center gap-2">
                  <input
                    type="text"
                    className="w-80 px-2 py-1 text-sm rounded border bg-vscode-input-bg text-vscode-input-fg border-vscode-input-border focus:outline-none focus:ring-1 focus:ring-vscode-focus"
                    value={skillsCfg?.globalDir ?? ''}
                    disabled={!skillsCfg}
                    placeholder="~/.devseeker/skills"
                    onChange={(e) =>
                      setSkillsCfg((prev) => (prev ? { ...prev, globalDir: e.target.value } : prev))
                    }
                    onBlur={(e) =>
                      postToHost({ type: 'update_skills_config', field: 'globalDir', value: e.target.value })
                    }
                  />
                  <button
                    className="px-2 py-1 text-xs rounded border border-vscode-input-border bg-vscode-sidebar-bg text-vscode-fg hover:bg-vscode-list-hoverBackground"
                    onClick={() => postToHost({ type: 'open_skills_dir' })}
                  >
                    打开目录
                  </button>
                  <button
                    className="px-2 py-1 text-xs rounded border border-vscode-input-border bg-vscode-sidebar-bg text-vscode-fg hover:bg-vscode-list-hoverBackground"
                    onClick={() => postToHost({ type: 'reload_skills' })}
                    title="手动新增/修改 SKILL.md 后点此重新扫描"
                  >
                    重新加载技能
                  </button>
                </div>
              </SettingRow>
              <SettingRow
                label="默认创建位置"
                description="Agent 调用 create_skill 未显式指定 scope 时的落盘位置"
              >
                <select
                  className="px-2 py-1 text-sm rounded border bg-vscode-input-bg text-vscode-input-fg border-vscode-input-border"
                  value={skillsCfg?.defaultScope ?? 'auto'}
                  disabled={!skillsCfg}
                  onChange={(e) => updateSkillsField('defaultScope', e.target.value)}
                >
                  <option value="auto">
                    跟随用户级开关（当前：
                    {skillsCfg?.effectiveDefaultScope === 'global' ? '用户级目录' : '当前工作区'}）
                  </option>
                  <option value="workspace">当前工作区（仅本项目可用）</option>
                  <option value="global">用户级（本机所有工作区共享）</option>
                </select>
              </SettingRow>
              {skillsCfg && skillsCfg.defaultScope === 'global' && !skillsCfg.enableGlobal && (
                <p className="text-xs text-yellow-500 px-1">
                  用户级技能目录已关闭：默认创建会回落到当前工作区；显式传 scope="global" 会返回权限错误。
                </p>
              )}
              <p className="text-xs text-vscode-fg/40 py-1">
                实际目录：<code>{skillsCfg?.resolvedDir ?? '读取中…'}</code>
              </p>
            </Section>

            <Section title="怎么创建">
              <ul className="text-xs text-vscode-fg/60 space-y-1 list-disc pl-5">
                <li>
                  对话里让 Agent 调用 <code>create_skill</code>；要跨项目复用就传{' '}
                  <code>scope="global"</code>，或把上面「默认创建位置」设为「用户级」后直接说“创建技能”。
                </li>
                <li>
                  手动放文件也可以：<code>&lt;目录&gt;/&lt;name&gt;/SKILL.md</code>，frontmatter 写{' '}
                  <code>description</code>，正文写指令。
                </li>
                <li>
                  工作区级技能在 <code>&lt;仓库&gt;/.devseeker/skills/</code>；同名时<strong>工作区覆盖用户级</strong>。
                </li>
                <li>手动改文件后点上方「重新加载技能」即可生效（无需重载窗口）。</li>
              </ul>
            </Section>
          </div>
        )}

        {/* ────────── 通用 ────────── */}
        {activeTab === 'general' && (
          <div className="space-y-5">
            <Section title="联网搜索">
              <SettingRow label="默认搜索 Provider" description="按查询语言自动路由">
                <select
                  className="px-2 py-1 text-sm rounded border bg-vscode-input-bg text-vscode-input-fg border-vscode-input-border"
                  value={searchProvider}
                  onChange={(e) => {
                    setSearchProvider(e.target.value);
                    persistSearchField('defaultProvider', e.target.value);
                  }}
                >
                  <option value="auto">auto（自动）</option>
                  <option value="tavily">Tavily（英文优先）</option>
                  <option value="bocha">博查（中文优先）</option>
                </select>
              </SettingRow>
              <div className="space-y-3 mt-3">
                <div className="space-y-1">
                  <label className="text-xs text-vscode-fg/60">Tavily API Key（支持多个，每行一个）</label>
                  <textarea
                    className="w-full px-3 py-2 text-sm rounded border bg-vscode-input-bg text-vscode-input-fg border-vscode-input-border focus:outline-none focus:ring-2 focus:ring-vscode-focus resize-y min-h-[60px]"
                    placeholder={"tavily-xxx\ntavily-yyy"}
                    value={tavilyKeys}
                    onChange={(e) => {
                      setTavilyKeys(e.target.value);
                      persistSearchField('tavilyKeys', e.target.value);
                    }}
                    rows={3}
                  />
                  <p className="text-xs text-vscode-fg/40">英文场景优先，1000 次/月免费。多个 Key 分行填写，系统自动随机选择 + 故障切换。</p>
                </div>
                <div className="space-y-1">
                  <label className="text-xs text-vscode-fg/60">博查 Bocha API Key（支持多个，每行一个）</label>
                  <textarea
                    className="w-full px-3 py-2 text-sm rounded border bg-vscode-input-bg text-vscode-input-fg border-vscode-input-border focus:outline-none focus:ring-2 focus:ring-vscode-focus resize-y min-h-[60px]"
                    placeholder={"bocha-xxx\nbocha-yyy"}
                    value={bochaKeys}
                    onChange={(e) => {
                      setBochaKeys(e.target.value);
                      persistSearchField('bochaKeys', e.target.value);
                    }}
                    rows={3}
                  />
                  <p className="text-xs text-vscode-fg/40">中文场景优先。多个 Key 分行填写，系统自动随机选择 + 故障切换。</p>
                </div>
              </div>
            </Section>

            <Separator />

            <Section title="通用">
              <SettingRow label="助手昵称" description="对话标签 / 状态栏 / 助手自我介绍使用的名称（最长 24 字符）">
                <div className="flex items-center gap-2">
                  <input
                    type="text"
                    className="w-44 px-2 py-1 text-sm rounded border bg-vscode-input-bg text-vscode-input-fg border-vscode-input-border focus:outline-none focus:ring-2 focus:ring-vscode-focus"
                    value={nicknameDraft}
                    maxLength={MAX_NICKNAME_LENGTH}
                    placeholder={`${DEFAULT_NICKNAME}（默认）`}
                    aria-label="助手昵称"
                    onChange={(e) => {
                      nicknameEditedAtRef.current = Date.now();
                      setNicknameDraft(e.target.value);
                    }}
                    onBlur={commitNickname}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') {
                        e.currentTarget.blur();
                      } else if (e.key === 'Escape') {
                        // Esc：撤销未提交的编辑（标记阻止随后的 blur 提交）
                        nicknameCancelRef.current = true;
                        setNicknameDraft(nickname || DEFAULT_NICKNAME);
                        e.currentTarget.blur();
                      }
                    }}
                  />
                  {nicknameIsCustom && (
                    <button
                      type="button"
                      // 阻止输入框失焦触发 blur 提交：避免「先提交草稿、再重置」的冗余双写（最终态仍正确，但多余）
                      onMouseDown={(e) => e.preventDefault()}
                      onClick={handleResetNickname}
                      className="text-xs text-vscode-fg/60 hover:text-vscode-fg underline cursor-pointer"
                    >
                      恢复默认
                    </button>
                  )}
                  {nicknameSaved && <span className="text-xs text-green-600">✓ 已保存</span>}
                </div>
              </SettingRow>
              <p className="text-xs text-vscode-fg/40 py-1">
                修改后立即生效（包括正在运行的任务）；留空保存将回退默认名 {DEFAULT_NICKNAME}。
              </p>
              <SettingRow label="最大循环轮次" description="单任务最大循环轮次（25-500），修改后当前主任务与后续任务生效">
                <input
                  type="number"
                  value={maxTurnsDraft}
                  min={MAX_TURNS_MIN}
                  max={MAX_TURNS_MAX}
                  disabled={typeof maxTurns !== 'number'}
                  aria-label="最大循环轮次"
                  onChange={(e) => setMaxTurnsDraft(e.target.value)}
                  onBlur={commitMaxTurns}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') e.currentTarget.blur();
                  }}
                  className="w-20 px-2 py-1 text-sm rounded border bg-vscode-input-bg text-vscode-input-fg border-vscode-input-border focus:outline-none focus:ring-2 focus:ring-vscode-focus disabled:opacity-50"
                />
              </SettingRow>
            </Section>

            <Separator />

            {/*
              能力开关：三个键与 VS Code 设置「DevSeeker · 通用」完全同源，
              任一处修改另一处下次读 config 即一致（命令与 UI 同源，不做内存镜像）。
            */}
            <Section title="能力开关">
              {GENERAL_PREF_ROWS.map((row, i) => (
                <React.Fragment key={row.field}>
                  {i > 0 && <Separator />}
                  <SettingRow label={row.label} description={row.description}>
                    <Switch
                      checked={generalPrefs ? generalPrefs[row.field] : false}
                      disabled={!generalPrefs || pendingPrefs.includes(row.field)}
                      aria-label={row.label}
                      onCheckedChange={() => toggleGeneralPref(row.field)}
                    />
                  </SettingRow>
                </React.Fragment>
              ))}
              <p className="text-xs text-vscode-fg/40 py-1">
                {generalPrefs
                  ? '与 VS Code 设置 → 扩展 → DevSeeker · 通用 是同一批配置键；开关只显示宿主已落盘的真值。'
                  : '正在读取配置…'}
              </p>
            </Section>
          </div>
        )}

        {/* ────────── 审批 ────────── */}
        {activeTab === 'collab' && (
          <Section title="团队模式">
            {/* AC-12.1.3：总开关关闭时明确提示（不隐藏设置项） */}
            {collabConfig && !collabConfig.enabled && (
              <div
                role="status"
                style={{
                  fontSize: 11, padding: '5px 8px', borderRadius: 4, marginBottom: 8,
                  background: 'var(--vscode-inputValidation-warningBackground, rgba(210,153,34,.15))',
                  border: '1px solid var(--vscode-editorWarning-foreground, #d29922)',
                }}
              >
                协作功能未启用，修改将在启用后生效。
              </div>
            )}
            <SettingRow
              label="启用多智能体协作"
              description="关闭时行为与旧版本完全一致（不建表、不改主循环）"
            >
              <Switch
                checked={collabConfig?.enabled ?? false}
                disabled={!collabConfig}
                aria-label="启用多智能体协作"
                onCheckedChange={(v: boolean) => {
                  const write = onUpdateCollabConfig
                    ?? ((field: CollabConfigKey, value: number | boolean) =>
                      postToHost({ type: 'update_collab_config', field, value }));
                  write('enabled', v);
                }}
              />
            </SettingRow>
            <SettingRow
              label="子智能体数量上限"
              description="单个团队可创建的子智能体数量上限（不含主智能体）· 1–50"
            >
              <div className="flex items-center gap-1">
                <input
                  type="number"
                  min={1}
                  max={50}
                  value={collabDraft ?? String(collabConfig?.maxSubAgents ?? 12)}
                  onChange={(e) => setCollabDraft(e.target.value)}
                  onBlur={commitCollabMax}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') (e.target as HTMLInputElement).blur();
                  }}
                  disabled={!collabConfig}
                  aria-label="子智能体数量上限"
                  className="w-20 px-2 py-1 text-sm rounded border bg-vscode-input-bg text-vscode-input-fg border-vscode-input-border"
                />
                <span className="text-xs text-vscode-fg/50">个</span>
                {collabSaved && <span className="text-xs text-green-600">✓ 已保存</span>}
              </div>
            </SettingRow>
            <p className="text-xs text-vscode-fg/40 py-1">
              修改即时生效：只限制新建，不会解散已有团队。<br />
              若当前团队已超上限，会在组织架构视图提示。
            </p>
            {!collabConfig && (
              <p className="text-xs text-vscode-fg/40 py-1">正在读取配置…</p>
            )}
          </Section>
        )}

        {activeTab === 'approval' && (
          <Section title="工具审批策略">
            <AutoApproveBar config={approvalConfig ?? null} />
            <div className="mt-4 text-xs text-vscode-fg/40">
              修改即写入 .devseeker/approval-policy.yaml，下次任务生效；也可手工编辑该文件进一步自定义。
            </div>
          </Section>
        )}
      </div>
    </div>
  );
}

// ─── 子组件 ───

/** 可折叠分级卡片 */
function LevelCard({
  level,
  title,
  desc,
  required,
  expanded,
  configured,
  onToggle,
  children,
}: {
  level: number;
  title: string;
  desc: string;
  required: boolean;
  expanded: boolean;
  configured: boolean;
  onToggle: () => void;
  children: React.ReactNode;
}) {
  return (
    <div className={cn(
      'rounded-lg border overflow-hidden',
      expanded ? 'border-vscode-focus/30' : 'border-vscode-input-border',
      !configured ? 'opacity-70' : '',
    )}>
      <button
        type="button"
        onClick={onToggle}
        className="flex items-center justify-between w-full px-4 py-3 text-left cursor-pointer hover:bg-vscode-sidebar-bg transition-colors"
      >
        <div className="flex items-center gap-2">
          <span className="text-xs font-mono text-vscode-fg/50 w-5">L{level}</span>
          <span className="text-sm font-medium text-vscode-fg">{title}</span>
          {!required && !configured && (
            <span className="text-xs text-vscode-fg/40">（未配置）</span>
          )}
        </div>
        <div className="flex items-center gap-2">
          {required && <span className="text-xs text-orange-500">必填</span>}
          <span className="text-xs text-vscode-fg/30">{expanded ? '▲' : '▼'}</span>
        </div>
      </button>
      {expanded && (
        <div className="px-4 pb-4 space-y-3">
          <p className="text-xs text-vscode-fg/40">{desc}</p>
          {children}
        </div>
      )}
    </div>
  );
}

/** 可折叠分段（用于通用 tab） */
function Section({ title, children }: { title: string; children: React.ReactNode }) {
  const [open, setOpen] = useState(true);
  return (
    <div>
      <button
        onClick={() => setOpen(!open)}
        className="flex items-center gap-2 text-sm font-medium text-vscode-fg mb-3 cursor-pointer"
      >
        {open ? <ChevronDown className="h-4 w-4" /> : <ChevronRight className="h-4 w-4" />}
        {title}
      </button>
      {open && <div className="pl-2">{children}</div>}
    </div>
  );
}

/** 设置行 */
function SettingRow({
  label,
  description,
  children,
}: {
  label: string;
  description?: string;
  children: React.ReactNode;
}) {
  return (
    <div className="flex items-center justify-between gap-4 py-1">
      <div className="flex-1 min-w-0">
        <div className="text-sm text-vscode-fg">{label}</div>
        {description && <div className="text-xs text-vscode-fg/50">{description}</div>}
      </div>
      <div className="shrink-0">{children}</div>
    </div>
  );
}
