/**
 * 通知与跳转逻辑重构专项回归测试：
 *   1. SSE 精准跳转 pushJump 实时广播
 *   2. 前台当前会话免打扰 isUserViewing 精确匹配与退化行为
 *   3. 新默认值：toastJumpSession=true、debounceSeconds=0、muteWhenFocused=false
 *   4. P0 信号（fail/chime）穿透去抖与跨会话冷却
 *   5. 精准跳转与前台免打扰的 config-store 白名单往返
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

import { createAudioChannel } from '../lib/audio-channel.js';
import { FIELD_DEFAULTS } from '../lib/config-schema.js';
import { sanitize } from '../lib/config-store.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const INDEX = readFileSync(join(ROOT, 'lib/index.js'), 'utf8');

function fakeReq(method, url, bodyObj) {
  const req = new EventEmitter();
  req.method = method;
  req.url = url;
  if (bodyObj !== undefined) {
    process.nextTick(() => {
      req.emit('data', JSON.stringify(bodyObj));
      req.emit('end');
    });
  }
  return req;
}

function fakeRes() {
  const res = new EventEmitter();
  res.chunks = [];
  res.status = 0;
  res.writeHead = (code) => { res.status = code; };
  res.write = (s) => { res.chunks.push(String(s)); };
  res.end = (s) => { if (s) res.chunks.push(String(s)); res.ended = true; };
  return res;
}

test('L1: 默认值符合新逻辑（精准跳转默认开、去抖默认关、前台免打扰默认关）', () => {
  assert.equal(FIELD_DEFAULTS.toastJumpSession, true, '精准跳转应为主力默认');
  assert.equal(FIELD_DEFAULTS.debounceSeconds, 0, '同会话去抖默认应关闭，不吞正常连续追问');
  assert.equal(FIELD_DEFAULTS.globalCooldownSeconds, 0, '跨会话冷却默认关闭');
  assert.equal(FIELD_DEFAULTS.muteWhenFocused, false, '前台免打扰默认关闭，由用户按需开启');
});

test('L2: muteWhenFocused 在 config-store 白名单可合法读写', () => {
  assert.equal(sanitize({ muteWhenFocused: true }).value.muteWhenFocused, true);
  assert.equal(sanitize({ muteWhenFocused: false }).value.muteWhenFocused, false);
  assert.equal(sanitize({ muteWhenFocused: 'yes' }).value.muteWhenFocused, undefined);
});

test('L3: audioChannel.pushJump 通过 SSE 实时广播 jump 指令', () => {
  const ch = createAudioChannel({ log: () => {} });
  const req = fakeReq('GET', '/api/dsh-notify-say/audio/stream');
  const res = fakeRes();
  ch.handler(req, res);

  const delivered = ch.pushJump('sess-abc123');
  assert.equal(delivered, 1, '应实时推送到已连接的 SSE 客户端');
  const joined = res.chunks.join('');
  assert.match(joined, /"type":"jump"/, 'SSE 负载应含 type=jump');
  assert.match(joined, /"sessionId":"sess-abc123"/, 'SSE 负载应携带目标 sessionId');

  ch.dispose();
});

test('L4: audioChannel.isUserViewing 精确区分同会话 / 异会话 / 失焦 / 退化', async () => {
  const ch = createAudioChannel({ log: () => {} });
  const req = fakeReq('GET', '/api/dsh-notify-say/audio/stream');
  const res = fakeRes();
  ch.handler(req, res);

  // 从 hello 取出 cid
  const m = res.chunks.join('').match(/"cid":"([^"]+)"/);
  assert.ok(m, '应收到 hello cid');
  const cid = m[1];

  // 刚连上未上报 → 不可见 → false
  assert.equal(ch.isUserViewing('sess-A'), false);

  // 上报：可见 + 聚焦 + 正在看 sess-A
  const r1 = fakeRes();
  await ch.handler(fakeReq('POST', '/api/dsh-notify-say/audio/visible', {
    cid, state: 'visible', focused: true, activeSessionId: 'sess-A',
  }), r1);
  assert.equal(ch.isUserViewing('sess-A'), true, '聚焦在 sess-A 时，sess-A 应判为正在看');
  assert.equal(ch.isUserViewing('sess-B'), false, '聚焦在 sess-A 时，sess-B 不应被静默');

  // 上报：可见但失焦（例如窗口在副屏、用户焦点在浏览器）
  const r2 = fakeRes();
  await ch.handler(fakeReq('POST', '/api/dsh-notify-say/audio/visible', {
    cid, state: 'visible', focused: false, activeSessionId: 'sess-A',
  }), r2);
  assert.equal(ch.isUserViewing('sess-A'), false, '失焦时不应静默');

  // 上报：聚焦但宿主未提供 activeSessionId → 退化为聚焦即静默
  const r3 = fakeRes();
  await ch.handler(fakeReq('POST', '/api/dsh-notify-say/audio/visible', {
    cid, state: 'visible', focused: true, activeSessionId: '',
  }), r3);
  assert.equal(ch.isUserViewing('sess-A'), true, '无 activeSessionId 时退化为聚焦即正在看');

  ch.dispose();
});

test('L5: emitDone 的去抖与跨会话冷却仅约束 done，异常中断穿透冷却', () => {
  assert.match(INDEX, /const isDoneNotification = psKind === 'done'/,
    '去抖与冷却必须明确只约束 done');
  assert.match(INDEX, /if \(isDoneNotification && cfg\.debounceMs > 0/,
    '同会话去抖不得拦下 fail/chime');
  assert.match(INDEX, /if \(isDoneNotification && cfg\.globalCooldownMs > 0/,
    '跨会话冷却不得拦下 fail/chime');
  assert.match(INDEX, /if \(cfg\.muteWhenFocused === true && audioChannel\.isUserViewing\(notifySid\)\)/,
    'notify() 必须支持 muteWhenFocused 前台免打扰门控');
  assert.match(INDEX, /audioChannel\.pushJump\(sid\)/,
    'POST /pending-jump 必须立即经 SSE 推送跳转指令');
});
