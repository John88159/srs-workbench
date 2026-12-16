// BYOK（自带 Key）回归测试
// 用法: node tools/test_byok.mjs
// 需要一个真实可用的 OpenAI 兼容 Key（默认从 data/config.json 读，也可用 SRS_TEST_KEY 覆盖）
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const BASE = process.env.SRS_BASE || 'http://127.0.0.1:8787';
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const cfg = JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'config.json'), 'utf8'));
const TEST_KEY = process.env.SRS_TEST_KEY || cfg.apiKey;
const TEST_BASE = process.env.SRS_TEST_BASE || cfg.baseUrl;
const TEST_MODEL = process.env.SRS_TEST_MODEL || cfg.model;

let pass = 0, fail = 0;
const ok = (cond, name, extra = '') => {
  if (cond) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; console.log(`  ✗ ${name} ${extra}`); }
};

async function call(p, opts = {}, token) {
  const r = await fetch(BASE + '/api' + p, {
    ...opts,
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: 'Bearer ' + token } : {}),
      ...(opts.headers || {}),
    },
  });
  let j = {};
  try { j = await r.json(); } catch { /* 空响应 */ }
  return { status: r.status, j };
}

const email = `byok_${Date.now()}@test.local`;

console.log('\n[1] 注册测试账号');
const reg = await call('/auth/register', { method: 'POST', body: JSON.stringify({ email, password: 'pass123456' }) });
ok(reg.status === 200 && reg.j.token, '注册成功');
const TK = reg.j.token;

console.log('\n[2] 初始状态');
const me0 = await call('/me', {}, TK);
ok(me0.j.byok && me0.j.byok.on === false, 'byok 默认关闭');
ok(Array.isArray(me0.j.byok.presets) && me0.j.byok.presets.length >= 3, '返回服务商预设');
ok(me0.j.quota.used === 0, '初始用量 0');

console.log('\n[3] 参数校验');
const bad1 = await call('/key', { method: 'POST', body: JSON.stringify({ apiKey: 'short' }) }, TK);
ok(bad1.status === 400, 'Key 过短被拒');
const bad2 = await call('/key', { method: 'POST', body: JSON.stringify({ apiKey: 'sk-abcdefgh12345678', baseUrl: 'ftp://x.com' }) }, TK);
ok(bad2.status === 400, '非法接口地址被拒');
const bad3 = await call('/key', { method: 'POST', body: JSON.stringify({ apiKey: 'sk-invalid-key-1234567890', baseUrl: TEST_BASE, model: TEST_MODEL }) }, TK);
ok(bad3.status === 400, '无效 Key 测试不通过（不落库）', JSON.stringify(bad3.j));

console.log('\n[4] 保存有效 Key');
const save = await call('/key', { method: 'POST', body: JSON.stringify({ apiKey: TEST_KEY, baseUrl: TEST_BASE, model: TEST_MODEL }) }, TK);
ok(save.status === 200 && save.j.byok.on === true, '保存成功', JSON.stringify(save.j));
ok(save.j.byok.tail && save.j.byok.tail.startsWith('****'), '只回传尾号');

console.log('\n[5] 入库检查');
const dbRaw = fs.readFileSync(path.join(ROOT, 'data', 'db.json'), 'utf8');
ok(!dbRaw.includes(TEST_KEY), '库里没有明文 Key');
ok(dbRaw.includes('"enc"'), '库里有加密字段');

console.log('\n[6] /me 状态');
const me1 = await call('/me', {}, TK);
ok(me1.j.byok.on === true, 'byok 已开启');
ok(me1.j.byok.model === TEST_MODEL, '模型名正确');
ok(!JSON.stringify(me1.j).includes(TEST_KEY), '/me 不泄露 Key');

console.log('\n[7] 用自带 Key 生成（约 10-30 秒）');
const t0 = Date.now();
const an = await call('/analyze', { method: 'POST', body: JSON.stringify({ target: '社区团购自提点', resources: '3万预算、夫妻两人、小区门口' }) }, TK);
const secs = ((Date.now() - t0) / 1000).toFixed(1);
ok(an.status === 200, `生成成功（${secs}s）`, JSON.stringify(an.j).slice(0, 300));
ok(an.j.engine === 'byok', 'engine 标记为 byok');
ok(an.j.quota.used === 0, '未消耗月度额度');
ok(an.j.project && an.j.project.markdown.length > 500, '报告非空');

console.log('\n[8] 清除 Key');
const del = await call('/key', { method: 'DELETE' }, TK);
ok(del.status === 200, '清除成功');
const me2 = await call('/me', {}, TK);
ok(me2.j.byok.on === false, '清除后关闭');
ok(me2.j.quota.used === 0, '额度依然为 0');

console.log('\n[9] 未登录防护');
const noauth = await call('/key', { method: 'POST', body: JSON.stringify({ apiKey: TEST_KEY }) });
ok(noauth.status === 401, '未登录不能设置 Key');

console.log(`\n结果：${pass} 通过 / ${fail} 失败\n`);
process.exit(fail ? 1 : 0);