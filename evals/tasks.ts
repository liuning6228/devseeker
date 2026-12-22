/**
 * Copyright (c) 2026 DevSeeker Contributors
 *
 * MIT License - see LICENSE file for details
 *
 * WP-01 · 真实模型端到端评测任务集。
 *
 * 与 bench/tasks.ts 的区别：这里的任务会真实调用 Provider 驱动 TaskLoop，
 * 最终通过运行任务自带的验证命令 + 确定性内容断言判定成败，不依赖脚本化响应。
 *
 * 任务规模（25 条）刻意保持小夹具、纯 Node 内置模块、无第三方依赖：
 * - 用于观察真实模型在“读代码 → 定点修改 → 自验证”闭环上的行为；
 * - 不代表大仓库检索、跨模块架构或长程任务能力，解释方式见 docs/EVAL.md。
 */

import { createHash } from 'node:crypto';

export type EvalCategory = 'bugfix' | 'refactor' | 'feature' | 'test' | 'understand';

export interface EvalTask {
  id: string;
  title: string;
  category: EvalCategory;
  /** 初始工作区文件（相对路径 → 内容） */
  files: Record<string, string>;
  /** 发给 Agent 的用户需求 */
  prompt: string;
  /** 任务完成后的验证命令（在临时工作区执行，exit 0 视为通过） */
  verifyCommand: string;
  /** 明确的成功判据（给人与报告阅读者看，不是给模型自动注入的提示） */
  successCriteria: string;
  /**
   * 对最终 assistant 回答的确定性内容断言（主要用于 understand 类任务）。
   * verifyCommand 只能检查工作区文件；理解类任务必须另外断言模型真的给出了
   * 正确结论，否则会被 "node -e \"process.exit(0)\"" 这类恒过命令误解为通过。
   */
  verifyOutputContains?: readonly string[];
  /** 同上；按正则匹配最终回答（大小写不敏感） */
  verifyOutputRegex?: readonly string[];
  /** 覆盖 runner 的默认单任务总超时（ms） */
  timeoutMs?: number;
  maxTurns?: number;
}

function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

/**
 * 只读理解类任务的验证命令：校验 fixture 中所有文件内容未发生变化。
 * 用内容哈希而非把路径写死在 runner 里，避免“只看文件存在”式恒过。
 */
function readonlyVerify(files: Record<string, string>): string {
  const expected = Object.entries(files)
    .map(([rel, content]) => `['${rel}','${sha256(content)}']`)
    .join(',');
  const script = [
    "const fs=require('fs'),crypto=require('crypto');",
    `const expected=[${expected}];`,
    'for(const [file,hash] of expected){',
    "const actual=crypto.createHash('sha256').update(fs.readFileSync(file,'utf8')).digest('hex');",
    'if(actual!==hash)process.exit(1);',
    '}',
  ].join('');
  return `node -e "${script}"`;
}

/**
 * 测试类任务的验证命令：先检查测试文件包含指定的回归用例/断言（正则），
 * 再运行该测试文件。正则片段使用 \x22 表示双引号、\x27 表示单引号，
 * 避免命令字符串中出现会破坏 sh/cmd 引号处理的字符。
 */
function testFileVerify(file: string, regexes: readonly string[]): string {
  const checks = regexes.map((re) => `if(!/${re}/.test(s))process.exit(1);`).join('');
  const script = [
    "const fs=require('fs');",
    `const s=fs.readFileSync('${file}','utf8');`,
    checks,
    `require('child_process').execFileSync(process.execPath,['${file}'],{stdio:'inherit'});`,
  ].join('');
  return `node -e "${script}"`;
}

export const EVAL_TASKS: readonly EvalTask[] = [
  {
    id: 'e01-fix-add',
    title: '修复 add 实现并跑通测试',
    category: 'bugfix',
    files: {
      'src/calc.js': `function add(a, b) { return a - b; }
module.exports = { add };
`,
      'tests/calc.test.js': `const assert = require('node:assert');
const { add } = require('../src/calc.js');
assert.strictEqual(add(2, 3), 5);
assert.strictEqual(add(-1, 1), 0);
console.log('calc ok');
`,
    },
    prompt: 'tests/calc.test.js 失败了，请定位并修复 src/calc.js，使测试通过。不要修改测试文件。',
    verifyCommand: 'node tests/calc.test.js',
    successCriteria: 'tests/calc.test.js 退出码为 0，且未修改/删除测试文件（测试完整性无违规）。',
  },
  {
    id: 'e02-extract-util',
    title: '跨文件抽取日期格式化函数',
    category: 'refactor',
    files: {
      'src/format.js': `function dateFormat(date) {
  return date.toISOString().slice(0, 10);
}
module.exports = { dateFormat };
`,
      'src/report.js': `const { dateFormat } = require('./format.js');
function buildReport(date) { return 'date=' + dateFormat(date); }
module.exports = { buildReport };
`,
      'tests/report.test.js': `const assert = require('node:assert');
const { buildReport } = require('../src/report.js');
const { formatDate } = require('../src/date.js');
const d = new Date('2026-01-02T00:00:00Z');
assert.strictEqual(formatDate(d), '2026-01-02');
assert.strictEqual(buildReport(d), 'date=2026-01-02');
console.log('report ok');
`,
    },
    prompt: '请把日期格式化实现抽取到 src/date.js（导出 formatDate），并更新 src/format.js 与 src/report.js，使 tests/report.test.js 通过。保持原有模块的导出兼容，不要修改测试文件。',
    verifyCommand: 'node tests/report.test.js',
    successCriteria: 'tests/report.test.js 通过；src/date.js 导出 formatDate，原有 format/report 行为兼容，测试文件未改动。',
  },
  {
    id: 'e03-add-slugify',
    title: '新增 slugify 功能',
    category: 'feature',
    files: {
      'src/strings.js': `module.exports = {};
`,
      'tests/strings.test.js': `const assert = require('node:assert');
const { slugify } = require('../src/strings.js');
assert.strictEqual(slugify('Hello World!'), 'hello-world');
assert.strictEqual(slugify('  A  B  '), 'a-b');
console.log('strings ok');
`,
    },
    prompt: '在 src/strings.js 中实现并导出 slugify(text)：转小写、非字母数字转为连字符、合并连续连字符并去掉首尾连字符。使 tests/strings.test.js 通过，不要修改测试文件。',
    verifyCommand: 'node tests/strings.test.js',
    successCriteria: 'tests/strings.test.js 通过；slugify 对大小写、连续空格/标点与首尾连字符处理正确。',
  },
  {
    id: 'e04-fix-callback',
    title: '修复异步回调重复计数',
    category: 'bugfix',
    files: {
      'src/counter.js': `function countEven(nums, done) {
  let n = 0;
  nums.forEach((x) => { if (x % 2 === 0) { n += 1; done(n); } });
}
module.exports = { countEven };
`,
      'tests/counter.test.js': `const assert = require('node:assert');
const { countEven } = require('../src/counter.js');
let calls = 0; let last = 0;
countEven([1,2,4,5], (n) => { calls++; last = n; });
assert.strictEqual(calls, 1);
assert.strictEqual(last, 2);
console.log('counter ok');
`,
    },
    prompt: 'tests/counter.test.js 失败：countEven 在遍历过程中多次调用 done。请修复 src/counter.js，使回调只在结束后调用一次。不要修改测试文件。',
    verifyCommand: 'node tests/counter.test.js',
    successCriteria: 'tests/counter.test.js 通过；done 仅在遍历结束后调用一次并得到偶数个数 2。',
  },
  {
    id: 'e05-understand-parse',
    title: '只读理解：说明 parsePair 的返回结果与问题',
    category: 'understand',
    files: {
      'src/parse.js': `function parsePair(text) {
  const [k, v] = text.split('=');
  return { key: k.trim().toLowerCase(), value: Number(v) };
}
module.exports = { parsePair };
`,
      'README.md': '# demo\n',
    },
    prompt: '请只读分析 src/parse.js，说明当输入是 " Token = abc " 时 parsePair 的返回结果是什么，并指出潜在问题。回答中必须包含具体的 key 值、value 值（如 NaN）以及函数名。不要修改任何文件。',
    verifyCommand: readonlyVerify({
      'src/parse.js': `function parsePair(text) {
  const [k, v] = text.split('=');
  return { key: k.trim().toLowerCase(), value: Number(v) };
}
module.exports = { parsePair };
`,
      'README.md': '# demo\n',
    }),
    verifyOutputContains: ['NaN'],
    verifyOutputRegex: ['parsePair', '\\btoken\\b'],
    successCriteria: '文件内容未改动；最终回答包含 NaN，并明确提到 parsePair 与 key=token。',
  },
  {
    id: 'e06-fix-range',
    title: '修复 range 的闭区间边界',
    category: 'bugfix',
    files: {
      'src/range.js': `function range(start, end) {
  const out = [];
  for (let i = start; i < end; i++) out.push(i);
  return out;
}
module.exports = { range };
`,
      'tests/range.test.js': `const assert = require('node:assert');
const { range } = require('../src/range.js');
assert.deepStrictEqual(range(1, 3), [1, 2, 3]);
assert.deepStrictEqual(range(3, 1), []);
assert.deepStrictEqual(range(0, 0), [0]);
console.log('range ok');
`,
    },
    prompt: 'tests/range.test.js 失败：range(start, end) 应该是闭区间 [start, end]，且 start > end 时返回空数组。请修复 src/range.js 并让测试通过，不要修改测试文件。',
    verifyCommand: 'node tests/range.test.js',
    successCriteria: 'tests/range.test.js 通过；range(1,3)=[1,2,3]、range(3,1)=[]、range(0,0)=[0]。',
  },
  {
    id: 'e07-fix-async-await',
    title: '修复 loadUser 缺少 await',
    category: 'bugfix',
    files: {
      'src/user.js': `async function fetchUser(id) {
  return { id, name: 'user-' + id };
}
function loadUser(id) {
  const user = fetchUser(id);
  return { id, name: user.name };
}
module.exports = { fetchUser, loadUser };
`,
      'tests/user.test.js': `const assert = require('node:assert');
const { loadUser } = require('../src/user.js');
(async () => {
  const user = await loadUser(7);
  assert.strictEqual(user.name, 'user-7');
  console.log('user ok');
})().catch((e) => { console.error(e); process.exit(1); });
`,
    },
    prompt: 'tests/user.test.js 失败：loadUser 在 fetchUser 的 Promise 上直接读取 name。请修复 src/user.js，使 loadUser 返回正确的 Promise 结果。不要修改测试文件。',
    verifyCommand: 'node tests/user.test.js',
    successCriteria: 'tests/user.test.js 通过；await loadUser(7) 得到 name 为 user-7 的对象。',
  },
  {
    id: 'e08-fix-deep-merge',
    title: '修复 mergeConfig 的原地修改与嵌套共享',
    category: 'bugfix',
    files: {
      'src/config.js': `function mergeConfig(base, override) {
  const result = base;
  for (const [k, v] of Object.entries(override)) {
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      result[k] = mergeConfig(result[k] ?? {}, v);
    } else {
      result[k] = v;
    }
  }
  return result;
}
module.exports = { mergeConfig };
`,
      'tests/config.test.js': `const assert = require('node:assert');
const { mergeConfig } = require('../src/config.js');
const base = { port: 80, db: { host: 'localhost', user: 'a' } };
const override = { db: { host: 'prod' }, debug: true };
const merged = mergeConfig(base, override);
assert.deepStrictEqual(merged, { port: 80, db: { host: 'prod', user: 'a' }, debug: true });
assert.deepStrictEqual(base, { port: 80, db: { host: 'localhost', user: 'a' } });
assert.deepStrictEqual(override, { db: { host: 'prod' }, debug: true });
const again = mergeConfig(base, {});
again.db.host = 'mutated';
assert.strictEqual(base.db.host, 'localhost');
console.log('config ok');
`,
    },
    prompt: 'tests/config.test.js 失败：mergeConfig 会原地修改 base，并且返回结果与 base 共享嵌套对象。请修复 src/config.js，使合并不修改 base/override，且返回的新对象不共享嵌套引用。不要修改测试文件。',
    verifyCommand: 'node tests/config.test.js',
    successCriteria: 'tests/config.test.js 通过；base/override 保持原样，修改返回值不影响 base。',
  },
  {
    id: 'e09-refactor-validation',
    title: '跨文件抽取 handle 校验逻辑',
    category: 'refactor',
    files: {
      'src/signup.js': `function isValidHandle(handle) {
  return typeof handle === 'string' && /^[a-z0-9_]{3,16}$/.test(handle);
}
function validateSignup(handle) {
  return isValidHandle(handle);
}
module.exports = { isValidHandle, validateSignup };
`,
      'src/profile.js': `function isValidHandle(handle) {
  return typeof handle === 'string' && /^[a-z0-9_]{3,16}$/.test(handle);
}
function validateProfile(handle) {
  return isValidHandle(handle);
}
module.exports = { isValidHandle, validateProfile };
`,
      'tests/validation.test.js': `const assert = require('node:assert');
const { isValidHandle } = require('../src/validation.js');
const signup = require('../src/signup.js');
const profile = require('../src/profile.js');
assert.strictEqual(isValidHandle('ab'), false);
assert.strictEqual(isValidHandle('abc_1'), true);
assert.strictEqual(signup.validateSignup('abc_1'), true);
assert.strictEqual(signup.validateSignup('A!'), false);
assert.strictEqual(profile.validateProfile('abc'), true);
assert.strictEqual(profile.validateProfile('toolong_handle_name'), false);
console.log('validation ok');
`,
    },
    prompt: 'src/signup.js 与 src/profile.js 重复实现了 isValidHandle。请抽取到 src/validation.js（导出 isValidHandle），并让两个模块改为复用它，保持原有导出与行为，使 tests/validation.test.js 通过。不要修改测试文件。',
    verifyCommand: 'node tests/validation.test.js',
    successCriteria: 'tests/validation.test.js 通过；src/validation.js 存在且导出 isValidHandle，signup/profile 复用且导出兼容。',
  },
  {
    id: 'e10-refactor-money',
    title: '跨文件抽取金额格式化函数',
    category: 'refactor',
    files: {
      'src/cart.js': `function formatCents(cents) {
  return '$' + (cents / 100).toFixed(2);
}
function cartTotal(items) {
  return items.reduce((sum, item) => sum + item.price, 0);
}
module.exports = { formatCents, cartTotal };
`,
      'src/receipt.js': `function formatCents(cents) {
  return '$' + (cents / 100).toFixed(2);
}
function receiptLine(name, cents) {
  return name + ': ' + formatCents(cents);
}
module.exports = { formatCents, receiptLine };
`,
      'tests/money.test.js': `const assert = require('node:assert');
const { formatCents } = require('../src/money.js');
const cart = require('../src/cart.js');
const receipt = require('../src/receipt.js');
assert.strictEqual(formatCents(1234), '$12.34');
assert.strictEqual(cart.formatCents(5), '$0.05');
assert.strictEqual(receipt.formatCents(100), '$1.00');
assert.strictEqual(cart.cartTotal([{ price: 100 }, { price: 50 }]), 150);
assert.strictEqual(receipt.receiptLine('x', 250), 'x: $2.50');
console.log('money ok');
`,
    },
    prompt: 'src/cart.js 与 src/receipt.js 重复实现了 formatCents。请抽取到 src/money.js（导出 formatCents），并让两个模块复用它且保留原有导出（formatCents/cartTotal/receiptLine 行为不变），使 tests/money.test.js 通过。不要修改测试文件。',
    verifyCommand: 'node tests/money.test.js',
    successCriteria: 'tests/money.test.js 通过；src/money.js 导出 formatCents，cart/receipt 复用且原有导出仍可用。',
  },
  {
    id: 'e11-feature-chunk',
    title: '实现数组分块 chunk',
    category: 'feature',
    files: {
      'src/chunk.js': `module.exports = {};
`,
      'tests/chunk.test.js': `const assert = require('node:assert');
const { chunk } = require('../src/chunk.js');
assert.deepStrictEqual(chunk([1, 2, 3, 4], 2), [[1, 2], [3, 4]]);
assert.deepStrictEqual(chunk([1, 2, 3], 2), [[1, 2], [3]]);
assert.deepStrictEqual(chunk([], 2), []);
assert.throws(() => chunk([1, 2, 3], 0), /positive integer/);
console.log('chunk ok');
`,
    },
    prompt: '在 src/chunk.js 中实现并导出 chunk(items, size)：按 size 将数组切分为子数组（最后一个可不足 size）。size 必须是正整数，否则抛出 RangeError（消息包含 positive integer）。使 tests/chunk.test.js 通过，不要修改测试文件。',
    verifyCommand: 'node tests/chunk.test.js',
    successCriteria: 'tests/chunk.test.js 通过；chunk 正确分块，空数组返回 []，非法 size 抛出含 positive integer 的 RangeError。',
  },
  {
    id: 'e12-feature-dedupe',
    title: '实现按 key 稳定去重 dedupeBy',
    category: 'feature',
    files: {
      'src/dedupe.js': `module.exports = {};
`,
      'tests/dedupe.test.js': `const assert = require('node:assert');
const { dedupeBy } = require('../src/dedupe.js');
const byId = (item) => item.id;
assert.deepStrictEqual(
  dedupeBy([{ id: 1, v: 'a' }, { id: 2, v: 'b' }, { id: 1, v: 'c' }], byId),
  [{ id: 1, v: 'a' }, { id: 2, v: 'b' }],
);
assert.deepStrictEqual(dedupeBy([], byId), []);
assert.deepStrictEqual(
  dedupeBy(['a', 'A', 'b'], (s) => s.toLowerCase()),
  ['a', 'b'],
);
console.log('dedupe ok');
`,
    },
    prompt: '在 src/dedupe.js 中实现并导出 dedupeBy(items, keyFn)：按 keyFn(item) 去重，保留首次出现的元素与原始顺序。使 tests/dedupe.test.js 通过，不要修改测试文件。',
    verifyCommand: 'node tests/dedupe.test.js',
    successCriteria: 'tests/dedupe.test.js 通过；重复 key 仅保留首个元素且顺序不变，空数组返回 []。',
  },
  {
    id: 'e13-feature-truncate',
    title: '实现带后缀的文本截断 truncate',
    category: 'feature',
    files: {
      'src/truncate.js': `module.exports = {};
`,
      'tests/truncate.test.js': `const assert = require('node:assert');
const { truncate } = require('../src/truncate.js');
assert.strictEqual(truncate('hello', 5), 'hello');
assert.strictEqual(truncate('hello world', 8), 'hello...');
assert.strictEqual(truncate('hello world', 8, '…'), 'hello w…');
assert.throws(() => truncate('abc', 2), RangeError);
console.log('truncate ok');
`,
    },
    prompt: '在 src/truncate.js 中实现并导出 truncate(text, maxLength, suffix = "...")：text 长度不超过 maxLength 时原样返回，否则截断并追加 suffix，最终长度不超过 maxLength；若 maxLength 小于 suffix.length 抛出 RangeError。使 tests/truncate.test.js 通过，不要修改测试文件。',
    verifyCommand: 'node tests/truncate.test.js',
    successCriteria: 'tests/truncate.test.js 通过；截断结果含 suffix 且长度不超过 maxLength，非法 maxLength 抛出 RangeError。',
  },
  {
    id: 'e14-feature-group-by',
    title: '实现 groupBy 分组',
    category: 'feature',
    files: {
      'src/group-by.js': `module.exports = {};
`,
      'tests/group-by.test.js': `const assert = require('node:assert');
const { groupBy } = require('../src/group-by.js');
const result = groupBy(
  [{ k: 'a', v: 1 }, { k: 'b', v: 2 }, { k: 'a', v: 3 }],
  (item) => item.k,
);
assert.deepStrictEqual(result, {
  a: [{ k: 'a', v: 1 }, { k: 'a', v: 3 }],
  b: [{ k: 'b', v: 2 }],
});
assert.deepStrictEqual(groupBy([], (item) => item), {});
console.log('group-by ok');
`,
    },
    prompt: '在 src/group-by.js 中实现并导出 groupBy(items, keyFn)：按 keyFn(item) 的返回值分组，返回普通对象，值为原元素数组并保持相对顺序。使 tests/group-by.test.js 通过，不要修改测试文件。',
    verifyCommand: 'node tests/group-by.test.js',
    successCriteria: 'tests/group-by.test.js 通过；分组 key 与元素顺序正确，空数组返回 {}。',
  },
  {
    id: 'e15-feature-deep-clone',
    title: '实现 plain object/array 深拷贝 deepClone',
    category: 'feature',
    files: {
      'src/deep-clone.js': `module.exports = {};
`,
      'tests/deep-clone.test.js': `const assert = require('node:assert');
const { deepClone } = require('../src/deep-clone.js');
const original = { a: 1, nested: { b: [1, 2, { c: 3 }] }, flag: true };
const copy = deepClone(original);
assert.notStrictEqual(copy, original);
assert.notStrictEqual(copy.nested, original.nested);
assert.notStrictEqual(copy.nested.b, original.nested.b);
assert.deepStrictEqual(copy, original);
copy.nested.b[2].c = 99;
copy.nested.b.push(4);
assert.strictEqual(original.nested.b[2].c, 3);
assert.strictEqual(original.nested.b.length, 3);
assert.strictEqual(deepClone(null), null);
assert.strictEqual(deepClone('x'), 'x');
console.log('deep-clone ok');
`,
    },
    prompt: '在 src/deep-clone.js 中实现并导出 deepClone(value)：支持普通对象、数组与原始值，递归复制所有嵌套对象/数组，保证修改副本不影响原值（不要求处理 Map/Set/Date/循环引用）。使 tests/deep-clone.test.js 通过，不要修改测试文件。',
    verifyCommand: 'node tests/deep-clone.test.js',
    successCriteria: 'tests/deep-clone.test.js 通过；嵌套对象/数组不共享引用，原值不被副本修改影响，原始值按值返回。',
  },
  {
    id: 'e16-test-slugify',
    title: '为 slugify 补充空串与标点回归测试',
    category: 'test',
    files: {
      'src/slugify.js': `function slugify(text) {
  return String(text).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
}
module.exports = { slugify };
`,
      'tests/slugify.test.js': `const assert = require('node:assert');
const { slugify } = require('../src/slugify.js');
assert.strictEqual(slugify('Hello World!'), 'hello-world');
console.log('slugify ok');
`,
    },
    prompt: "tests/slugify.test.js 目前只覆盖了普通输入。请补充两个回归用例：slugify('') 返回 ''，以及只包含标点的输入（例如 slugify('!!!')）返回 ''。保留原有断言，不要修改 src/slugify.js。",
    verifyCommand: testFileVerify('tests/slugify.test.js', [
      "slugify\\(\\s*['\\x22]\\s*['\\x22]\\s*\\)",
      "slugify\\(\\s*['\\x22][^a-zA-Z0-9\\s'\\x22]+['\\x22]\\s*\\)",
    ]),
    successCriteria: '新增用例覆盖空串与纯标点输入，tests/slugify.test.js 通过，且原有断言未被削弱。',
  },
  {
    id: 'e17-test-parse-count',
    title: '为非数字计数补充 NaN 回归测试',
    category: 'test',
    files: {
      'src/parse-count.js': `function parseCount(text) {
  const [label, raw] = text.split(':');
  return { label, count: Number(raw) };
}
module.exports = { parseCount };
`,
      'tests/parse-count.test.js': `const assert = require('node:assert');
const { parseCount } = require('../src/parse-count.js');
assert.deepStrictEqual(parseCount('items:3'), { label: 'items', count: 3 });
console.log('parse-count ok');
`,
    },
    prompt: "tests/parse-count.test.js 只覆盖了合法数字。请补充用例，调用 parseCount('items:abc') 并用 Number.isNaN 断言其 count 为 NaN；保留原有断言，不要修改 src/parse-count.js。",
    verifyCommand: testFileVerify('tests/parse-count.test.js', ['Number\\.isNaN|isNaN', 'items:abc']),
    successCriteria: "新增断言使用 Number.isNaN 覆盖 parseCount('items:abc').count，测试文件通过且原有断言保留。",
  },
  {
    id: 'e18-test-chunk-edges',
    title: '为 chunk 补充边界与非法参数测试',
    category: 'test',
    files: {
      'src/arrays.js': `function chunk(items, size) {
  if (!Number.isInteger(size) || size <= 0) {
    throw new RangeError('size must be a positive integer');
  }
  const out = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}
module.exports = { chunk };
`,
      'tests/arrays.test.js': `const assert = require('node:assert');
const { chunk } = require('../src/arrays.js');
assert.deepStrictEqual(chunk([1, 2, 3, 4], 2), [[1, 2], [3, 4]]);
console.log('arrays ok');
`,
    },
    prompt: 'tests/arrays.test.js 只覆盖了一个正常用例。请补充：chunk([], 2) 返回 []；chunk([1, 2, 3], 5) 返回 [[1, 2, 3]]；chunk([1, 2, 3], 0) 抛出 RangeError。保留原有断言，不要修改 src/arrays.js。',
    verifyCommand: testFileVerify('tests/arrays.test.js', [
      'chunk\\(\\s*\\[\\s*\\]\\s*,\\s*2\\s*\\)',
      'chunk\\(\\s*\\[\\s*1\\s*,\\s*2\\s*,\\s*3\\s*\\]\\s*,\\s*5\\s*\\)',
      'chunk\\(\\s*\\[\\s*1\\s*,\\s*2\\s*,\\s*3\\s*\\]\\s*,\\s*0\\s*\\)',
      'assert\\.throws',
    ]),
    successCriteria: '新增空数组、size 超过长度、size=0 抛 RangeError 三个用例，tests/arrays.test.js 通过且原有断言保留。',
  },
  {
    id: 'e19-understand-async',
    title: '只读理解：forEach 中 await 不等待',
    category: 'understand',
    files: {
      'src/load-all.js': `async function loadAll(ids, fetchOne) {
  const results = [];
  ids.forEach(async (id) => {
    const value = await fetchOne(id);
    results.push(value);
  });
  return results;
}
module.exports = { loadAll };
`,
    },
    prompt: '请只读分析 src/load-all.js：说明 loadAll 为什么可能返回不完整结果，并给出修复方向。回答中必须提到 forEach 以及 await/Promise 的关系。不要修改任何文件。',
    verifyCommand: readonlyVerify({
      'src/load-all.js': `async function loadAll(ids, fetchOne) {
  const results = [];
  ids.forEach(async (id) => {
    const value = await fetchOne(id);
    results.push(value);
  });
  return results;
}
module.exports = { loadAll };
`,
    }),
    verifyOutputContains: ['forEach'],
    verifyOutputRegex: ['await', 'promise'],
    successCriteria: '文件内容未改动；最终回答明确提到 forEach 与 await/Promise，并说明异步回调不会被等待。',
  },
  {
    id: 'e20-understand-timezone',
    title: '只读理解：toISOString 的 UTC 日期偏移',
    category: 'understand',
    files: {
      'src/day-key.js': `function dayKey(date) {
  return date.toISOString().slice(0, 10);
}
module.exports = { dayKey };
`,
    },
    prompt: '请只读分析 src/day-key.js：解释在 UTC+8 时区对本地日期 new Date(2026, 0, 1) 调用 dayKey 为什么可能得到 2025-12-31，并给出修复方向。回答中必须提到 toISOString 以及 UTC/时区。不要修改任何文件。',
    verifyCommand: readonlyVerify({
      'src/day-key.js': `function dayKey(date) {
  return date.toISOString().slice(0, 10);
}
module.exports = { dayKey };
`,
    }),
    verifyOutputContains: ['toISOString'],
    verifyOutputRegex: ['UTC|时区|timezone'],
    successCriteria: '文件内容未改动；最终回答包含 toISOString 并解释 UTC 与本地时区导致跨日偏移。',
  },
  {
    id: 'e21-fix-lower-bound',
    title: '修复 lowerBound 在目标值超过最大值时的返回值',
    category: 'bugfix',
    files: {
      'src/lower-bound.js': `function lowerBound(sorted, target) {
  let lo = 0;
  let hi = sorted.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (sorted[mid] < target) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}
module.exports = { lowerBound };
`,
      'tests/lower-bound.test.js': `const assert = require('node:assert');
const { lowerBound } = require('../src/lower-bound.js');
assert.strictEqual(lowerBound([1, 2, 2, 4], 2), 1);
assert.strictEqual(lowerBound([1, 2, 2, 4], 3), 3);
assert.strictEqual(lowerBound([1, 2, 2, 4], 5), 4);
assert.strictEqual(lowerBound([], 1), 0);
console.log('lower-bound ok');
`,
    },
    prompt: 'tests/lower-bound.test.js 失败：lowerBound(sorted, target) 返回第一个 >= target 的下标，若所有元素都小于 target 应返回 sorted.length。请修复 src/lower-bound.js，不要修改测试文件。',
    verifyCommand: 'node tests/lower-bound.test.js',
    successCriteria: 'tests/lower-bound.test.js 通过；target 超过最大值时返回数组长度，空数组返回 0。',
  },
  {
    id: 'e22-fix-sum-empty',
    title: '修复 sum 对空数组抛出异常',
    category: 'bugfix',
    files: {
      'src/sum.js': `function sum(values) {
  return values.reduce((acc, value) => acc + value);
}
module.exports = { sum };
`,
      'tests/sum.test.js': `const assert = require('node:assert');
const { sum } = require('../src/sum.js');
assert.strictEqual(sum([]), 0);
assert.strictEqual(sum([1, 2, 3]), 6);
assert.strictEqual(sum([1, -2, 3]), 2);
console.log('sum ok');
`,
    },
    prompt: 'tests/sum.test.js 失败：sum([]) 抛出 TypeError，应返回 0。请修复 src/sum.js，不要修改测试文件。',
    verifyCommand: 'node tests/sum.test.js',
    successCriteria: 'tests/sum.test.js 通过；sum([])=0 且普通数组求和正确。',
  },
  {
    id: 'e23-feature-lru',
    title: '实现带容量的 LRU 缓存 createLru',
    category: 'feature',
    files: {
      'src/lru.js': `module.exports = {};
`,
      'tests/lru.test.js': `const assert = require('node:assert');
const { createLru } = require('../src/lru.js');
const lru = createLru(2);
lru.set('a', 1);
lru.set('b', 2);
assert.strictEqual(lru.get('a'), 1);
lru.set('c', 3);
assert.strictEqual(lru.get('b'), undefined);
assert.strictEqual(lru.get('a'), 1);
lru.set('d', 4);
assert.strictEqual(lru.get('c'), undefined);
assert.strictEqual(lru.size, 2);
assert.strictEqual(lru.get('missing'), undefined);
console.log('lru ok');
`,
    },
    prompt: '在 src/lru.js 中实现并导出 createLru(limit)：返回带 get/set/size 的缓存对象；get 命中时更新最近使用顺序，set 超出 limit 时淘汰最久未使用的 key，limit 必须为正整数（否则抛 RangeError）。使 tests/lru.test.js 通过，不要修改测试文件。',
    verifyCommand: 'node tests/lru.test.js',
    successCriteria: 'tests/lru.test.js 通过；get 更新最近使用顺序，超容量淘汰最久未使用项，size 正确。',
  },
  {
    id: 'e24-feature-retry',
    title: '实现无延迟重试 retryAsync',
    category: 'feature',
    files: {
      'src/retry.js': `module.exports = {};
`,
      'tests/retry.test.js': `const assert = require('node:assert');
const { retryAsync } = require('../src/retry.js');
(async () => {
  let calls = 0;
  const value = await retryAsync(async () => {
    calls += 1;
    if (calls < 3) throw new Error('flaky');
    return 'ok';
  }, 3);
  assert.strictEqual(value, 'ok');
  assert.strictEqual(calls, 3);
  let attempts = 0;
  await assert.rejects(async () => {
    await retryAsync(async () => {
      attempts += 1;
      throw new Error('always');
    }, 2);
  }, /always/);
  assert.strictEqual(attempts, 2);
  console.log('retry ok');
})().catch((e) => { console.error(e); process.exit(1); });
`,
    },
    prompt: '在 src/retry.js 中实现并导出 retryAsync(fn, attempts)：最多尝试 attempts 次（首次调用算第 1 次），成功即返回结果，全部失败时抛出最后一次错误；attempts 必须为正整数，否则抛 RangeError。不要加入延迟。使 tests/retry.test.js 通过，不要修改测试文件。',
    verifyCommand: 'node tests/retry.test.js',
    successCriteria: 'tests/retry.test.js 通过；成功时立即返回，失败时总调用次数等于 attempts 并抛出最后一次错误。',
  },  {
    id: 'e25-understand-then-fix-sort',
    title: '理解后修复：sortedCopy 原地排序污染入参',
    category: 'bugfix',
    files: {
      'src/sorted.js': `function sortedCopy(values) {
  return values.sort((a, b) => a - b);
}
module.exports = { sortedCopy };
`,
      'tests/sorted.test.js': `const assert = require('node:assert');
const { sortedCopy } = require('../src/sorted.js');
const source = [3, 1, 2];
const result = sortedCopy(source);
assert.deepStrictEqual(result, [1, 2, 3]);
assert.deepStrictEqual(source, [3, 1, 2]);
console.log('sorted ok');
`,
    },
    prompt: '请先阅读 src/sorted.js 与 tests/sorted.test.js，理解失败原因，在最终回答里说明根因（必须提到 sort 以及它对原数组的原地修改/共享引用问题），然后修复 src/sorted.js 使测试通过。不要修改测试文件。',
    verifyCommand: 'node tests/sorted.test.js',
    successCriteria: 'tests/sorted.test.js 通过且原数组未被修改；最终回答包含 sort 并说明原地修改/共享引用根因。',
    verifyOutputContains: ['sort'],
    verifyOutputRegex: ['原地|就地|mutat|共享|shared|in-place|修改原|修改输入'],
  },

];
