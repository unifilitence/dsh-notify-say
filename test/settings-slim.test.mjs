/**
 * v0.7.0「设置页瘦身」的兼容性契约（S 系列）。
 *
 * ## 这一组在防什么
 *
 * v0.7.0 把三处历史包袱从界面上收拢：
 *   ① 跳转 4 个控件 → 1 个「跳转模式」（click / auto / off）
 *   ② 静音去重：音源下拉去掉 `'none'`，统一由「语音播报」开关静音
 *   ③ 事件开关 8 个 → 6 个（撤「被拦截」「已中止」，加「异常中断」聚合）
 *
 * **底层字段一个都没删**（老 config.json 必须继续被接受、继续生效）。
 * 于是这个版本真正的风险不在"新界面能不能用"，而在**老配置升级后会不会变味**：
 *
 *   · 老配置 `audioSource:'none'` + `voice:true` → 升级后必须**仍然静音**
 *   · 用户在设置页重新打开「语音播报」 → 必须**真的能打开**（不能弹回）
 *   · 老配置 `multiJumpRule:'clicked'` → 界面上要显示成 earliest，
 *     但**磁盘值不许被静默改写**
 *   · 「异常中断」一个开关要同时写三个底层键，不许只写三分之一
 *
 * 这些路径在本机**复现不了**（线上 config.json 里既没有 `none` 也没有
 * `multiJumpRule`），所以只能靠这里的单测钉住。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  CONFIG_KEYS,
  sanitize,
  readConfig,
  writeConfig,
  configPath,
  normalizeAudioSourceInvariant,
} from '../lib/config-store.js';
import { normalizeConfig } from '../lib/index.js';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const CLIENT = readFileSync(join(ROOT, 'lib', 'client.js'), 'utf8');

/** 造一个隔离的 $DSH_HOME（不碰真实 profile / storages）。 */
function mkHome() {
  const dir = mkdtempSync(join(tmpdir(), 'notify-slim-'));
  return { dir, env: { DSH_HOME: dir } };
}

function cleanup(h) {
  try { rmSync(h.dir, { recursive: true, force: true }); } catch { /* best effort */ }
}

/** 直接往磁盘写一份老版本配置（绕过 writeConfig 的升级逻辑，模拟用户历史文件）。 */
function writeRaw(h, values) {
  const p = configPath(h.env);
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, JSON.stringify({ version: 1, values }, null, 2) + '\n', 'utf8');
  return p;
}

// ── S1: `'none'` 必须留在白名单里 ─────────────────────────────────────────
// 一删白名单，sanitize 就会把它当未知键丢弃 —— 而 `voice` 仍是 true，
// 用户升级后**突然开始出声**。这是本卡最危险的一条。
test('S1: audioSource 白名单仍然接受 none（否则老配置会被丢弃）', () => {
  const s = sanitize({ audioSource: 'none' });
  assert.equal(s.ok, true, "sanitize 不应拒绝 audioSource='none'");
  assert.equal(s.value.audioSource, 'none',
    "白名单必须保留 'none' —— 丢掉它会让老配置静音失效（voice 仍为 true）");
  // 白名单形状：五种都还得在
  for (const src of ['tts', 'bundled', 'system', 'custom', 'none']) {
    assert.equal(sanitize({ audioSource: src }).value.audioSource, src,
      `白名单应仍接受 ${src}`);
  }
  // 但 UI 下拉里不许再有它（只截取 SOURCES 定义那一段，别让后面的
  // 「多个都不跳」之类别的 'none' 污染判定）。
  const srcDef = CLIENT.match(/var SOURCES = \[([\s\S]*?)\n      \]/);
  assert.ok(srcDef, '应能定位 SOURCES 定义');
  assert.ok(!srcDef[1].includes("'none'"),
    "设置页的音源下拉不应再有 'none'");
});

// ── S2: 老配置读进来就是静音（normalizeConfig 折成 voice=false）────────────
test("S2: 老配置 audioSource='none' 读进来后 voice=false、audioSource=tts", () => {
  const cfg = normalizeConfig({ audioSource: 'none', voice: true });
  assert.equal(cfg.voice, false, '必须折成 voice=false —— 用户原来就是静音的');
  assert.equal(cfg.audioSource, 'tts', "audioSource 应归一为 'tts'（否则引擎侧还要到处判 none）");

  // 反向：正常音源不许被误伤
  const ok = normalizeConfig({ audioSource: 'bundled', voice: true });
  assert.equal(ok.voice, true, 'normalizeConfig 不得误伤正常音源');
  assert.equal(ok.audioSource, 'bundled');
});

// ── S3: `normalizeAudioSourceInvariant` 的四种输入 ────────────────────────
test('S3: 落盘不变量只动 none，且尊重"用户主动开语音"', () => {
  // 非 none：原样返回（新对象，不改入参）
  const src = { audioSource: 'system', voice: true };
  const out1 = normalizeAudioSourceInvariant(src);
  assert.deepEqual(out1, src);
  assert.notEqual(out1, src, '应返回新对象，不改入参');

  // none + 无 patch：折成 tts + 静音
  assert.deepEqual(
    normalizeAudioSourceInvariant({ audioSource: 'none', voice: true }),
    { audioSource: 'tts', voice: false },
    '老配置升级：折成 tts 并保持静音',
  );

  // none + patch 显式要开语音：折成 tts 但 voice 保持 true
  assert.deepEqual(
    normalizeAudioSourceInvariant({ audioSource: 'none', voice: true }, { voice: true }),
    { audioSource: 'tts', voice: true },
    '用户主动开语音时必须真的开起来（否则点了没反应）',
  );

  // 脏输入不炸
  assert.deepEqual(normalizeAudioSourceInvariant(null), {});
  assert.deepEqual(normalizeAudioSourceInvariant(undefined), {});
});

// ── S4: 老配置 none → 用户打开语音 → 生效且**不弹回**（本卡的核心回归）──
test('S4: 老配置 audioSource=none → 打开 voice=true → 生效且不弹回', () => {
  const h = mkHome();
  try {
    // ① 用户磁盘上是老配置：静音来源 + 语音开关开着（历史上等效于静音）
    writeRaw(h, { audioSource: 'none', voice: true });

    // ② 读进来：必须仍然是静音（升级不能突然开始响）
    const r1 = readConfig(h.env);
    assert.equal(r1.ok, true);
    const cfg1 = normalizeConfig({ ...r1.value });
    assert.equal(cfg1.voice, false, '读进来必须是静音');
    assert.equal(cfg1.audioSource, 'tts');

    // ③ 用户在设置页点开「语音播报」→ 前端只 PATCH 这一个键
    const w = writeConfig({ voice: true }, h.env);
    assert.equal(w.ok, true, '写配置应成功');

    // ④ 关键：落盘值里不能还留着 'none'，否则下一次读回又会被折回 false
    const raw = JSON.parse(readFileSync(configPath(h.env), 'utf8'));
    assert.equal(raw.values.audioSource, 'tts',
      "落盘时 'none' 必须已被升级掉 —— 否则开关会弹回（本卡专门修的那个 bug）");
    assert.equal(raw.values.voice, true, '落盘的 voice 必须是用户点的 true');

    // ⑤ 读回：这一次必须真的是开着的
    const r2 = readConfig(h.env);
    const cfg2 = normalizeConfig({ ...r2.value });
    assert.equal(cfg2.voice, true, '重新读回后 voice 必须是 true —— 这就是"不弹回"');
    assert.equal(cfg2.audioSource, 'tts', "音源应已是 'tts'");
  } finally {
    cleanup(h);
  }
});

// ── S5: 「异常中断」聚合开关写三个键（前端静态契约）──────────────────────
test('S5: 聚合开关覆盖 error / maxTokens / subagentError 三个底层键', () => {
  // 三个键必须都在 AGGREGATE_KEYS 里
  const m = CLIENT.match(/var AGGREGATE_KEYS = \[([\s\S]*?)\]/);
  assert.ok(m, '应有 AGGREGATE_KEYS 定义');
  for (const k of ['notifyOnError', 'notifyOnMaxTokens', 'notifyOnSubagentError']) {
    assert.ok(m[1].includes("'" + k + "'"), `聚合开关应包含 ${k}`);
  }
  // 必须真的循环写三个键，而不是只写被点的那个
  assert.match(CLIENT, /for \(var i = 0; i < AGGREGATE_KEYS\.length; i\+\+\)/,
    '写入时必须遍历 AGGREGATE_KEYS（否则只改了三分之一）');
  // 混合态必须能被发现并提示，不能静默挑一个
  assert.match(CLIENT, /aggMixed = vals\.some\(function \(x\) \{ return x !== vals\[0\] \}\)/,
    '必须能识别三键不一致的混合态');
  assert.match(CLIENT, /这三项在配置文件里不一致/, '混合态必须给用户明确提示');

  // 反向：撤掉的两个事件不许回到常规开关表
  const t = CLIENT.match(/var TOGGLES = \[([\s\S]*?)\n    \]/);
  assert.ok(t, '应有 TOGGLES');
  for (const gone of ['notifyOnBlocked', 'notifyOnAborted']) {
    assert.ok(!t[1].includes("'" + gone + "'"),
      `${gone} 不应回到常规 UI（底层键保留即可）`);
  }
});

// ── S6: 三个底层键必须仍在白名单与 normalizeConfig 里 ─────────────────────
test('S6: 撤掉的开关，底层键仍然被接受且能读回', () => {
  for (const k of ['notifyOnBlocked', 'notifyOnAborted', 'notifyOnMaxTokens', 'notifyOnSubagentError']) {
    assert.ok(CONFIG_KEYS.includes(k), `${k} 必须仍在 CONFIG_KEYS 里（老配置要能读）`);
    assert.equal(sanitize({ [k]: true }).value[k], true, `sanitize 应仍接受 ${k}`);
  }
  // normalizeConfig 也要认
  const cfg = normalizeConfig({
    notifyOnBlocked: false, notifyOnAborted: true,
    notifyOnMaxTokens: false, notifyOnSubagentError: false,
  });
  assert.equal(cfg.notifyOnBlocked, false);
  assert.equal(cfg.notifyOnAborted, true);
  assert.equal(cfg.notifyOnMaxTokens, false);
  assert.equal(cfg.notifyOnSubagentError, false);
});

// ── S7: 跳转模式 ↔ 四个底层字段的双向映射（前端静态契约）────────────────
test('S7: 跳转模式只做读写映射，不改底层判定', () => {
  // 读：三个字段 → 三档模式
  assert.match(CLIENT, /var jumpMode = \(v\.toastJumpSession === true\)/,
    '必须从 toastJumpSession 推出 click');
  assert.match(CLIENT, /v\.jumpWhenBackground !== false \|\| v\.jumpWhenForeground === true/,
    '必须从 bg/fg 推出 auto');

  // 写：三档各自的落盘组合
  assert.match(CLIENT, /a\.jumpWhenBackground = true/, 'click 模式应顺手抬起 bg');
  assert.match(CLIENT, /b\.jumpWhenBackground = true/, 'auto 模式应顺手抬起 bg');
  assert.match(CLIENT,
    /apply\(\{ toastJumpSession: false, jumpWhenBackground: false, jumpWhenForeground: false \}/,
    'off 模式必须三键一起关');

  // 老配置 clicked：界面显示 earliest，但**不许改写磁盘**
  assert.match(CLIENT, /var curRule = \(rawRule === 'latest' \|\| rawRule === 'none'\) \? rawRule : 'earliest'/,
    'clicked（及未知值）应显示成 earliest');
  assert.match(CLIENT, /apply\(\{ multiJumpRule: e\.target\.value \}/,
    '只有用户真动了下拉才写 multiJumpRule');

  // 底层判定点一个字都没改（这四条是运行时正确性的锚）
  for (const anchor of [
    /function shouldJump\(inp\)/,
    /if \(!en \|\| !en\.jumpWhenForeground \|\| en\.toastJumpSession\)/,
    /if \(en\.toastJumpSession\) \{/,
  ]) {
    assert.match(CLIENT, anchor, `运行时判定点应保持原样：${anchor}`);
  }
});

// ── S8: multiJumpRule 白名单不收窄 ────────────────────────────────────────
test('S8: multiJumpRule 仍接受四个值（含界面上已不出现的 clicked）', () => {
  for (const r of ['clicked', 'earliest', 'latest', 'none']) {
    assert.equal(sanitize({ multiJumpRule: r }).value.multiJumpRule, r,
      `白名单应仍接受 ${r}（老配置要能读）`);
  }
  // ⚠️ sanitize 的 ok 只表示"输入是个对象"，非法值是被**丢弃**（dropped）而不是 ok=false。
  // 第一版这里写成 ok===false 是假红 —— 记在这里免得下次又踩。
  const bad = sanitize({ multiJumpRule: 'bogus' });
  assert.equal(bad.value.multiJumpRule, undefined,
    '非法值不应被写进结果');
  assert.ok((bad.dropped || []).includes('multiJumpRule'),
    '非法值应被记录成 dropped（否则用户改错值会静默消失）');
});
