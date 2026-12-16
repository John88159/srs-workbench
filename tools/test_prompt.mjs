// 零成本模式（复制提示词 / 导入报告）回归测试
// 用法: node tools/test_prompt.mjs
// 依赖：服务已在 8787 监听

const BASE = process.env.SRS_BASE || 'http://127.0.0.1:8787';
let pass = 0, fail = 0;
const ok = (c, n, e = '') => { if (c) { pass++; console.log(`  ✓ ${n}`); } else { fail++; console.log(`  ✗ ${n} ${e}`); } };

async function call(p, opts = {}, tk) {
  const r = await fetch(BASE + '/api' + p, {
    ...opts,
    headers: { 'Content-Type': 'application/json', ...(tk ? { Authorization: 'Bearer ' + tk } : {}), ...(opts.headers || {}) },
  });
  let j = {}; try { j = await r.json(); } catch { /* 空 */ }
  return { status: r.status, j };
}

const email = `prompt_${Date.now()}@test.local`;
const reg = await call('/auth/register', { method: 'POST', body: JSON.stringify({ email, password: 'pass123456' }) });
ok(reg.status === 200, '注册成功');
const TK = reg.j.token;

console.log('\n[1] 导出提示词');
const noauth = await call('/prompt', { method: 'POST', body: JSON.stringify({ target: '宠物殡葬' }) });
ok(noauth.status === 401, '未登录被拒');
const short = await call('/prompt', { method: 'POST', body: JSON.stringify({ target: '猫' }) }, TK);
ok(short.status === 400, '过短的研究对象被拒');
const pr = await call('/prompt', { method: 'POST', body: JSON.stringify({ target: '宠物殡葬', resources: '10万预算、一个人、二线城市' }) }, TK);
ok(pr.status === 200 && pr.j.prompt && pr.j.prompt.length > 500, '返回完整提示词');
ok(pr.j.prompt.includes('宠物殡葬'), '提示词带上了研究对象');
ok(pr.j.prompt.includes('10万预算'), '提示词带上了补充资源');
ok(pr.j.prompt.includes('八段') || pr.j.prompt.includes('1.'), '提示词含八段结构说明');

console.log('\n[2] 导入报告');
const empty = await call('/import', { method: 'POST', body: JSON.stringify({ target: '宠物殡葬', markdown: '太短' }) }, TK);
ok(empty.status === 400, '内容过短被拒');
const fake = '# 宠物殡葬拆解\n\n## 结论\n不建议做火化。\n\n'.repeat(20);
const imp = await call('/import', { method: 'POST', body: JSON.stringify({ target: '宠物殡葬', resources: '10万', markdown: fake }) }, TK);
ok(imp.status === 200 && imp.j.project, '导入成功', JSON.stringify(imp.j).slice(0, 200));
ok(imp.j.project.engine === 'manual', 'engine 标记为 manual');
ok(imp.j.project.mode === 'manual', 'mode 标记为 manual');

console.log('\n[3] 不扣额度');
const me = await call('/me', {}, TK);
ok(me.j.quota.used === 0, '导入不消耗月度额度');

console.log('\n[4] 项目库可见');
const list = await call('/projects', {}, TK);
ok(list.j.projects.length >= 1, '项目库里有这份报告');
ok(!JSON.stringify(list.j).includes('markdown'), '列表不返回全文');

console.log('\n[5] 导出带水印（体验版）');
const ex = await fetch(BASE + '/api/export', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + TK },
  body: JSON.stringify({ projectId: imp.j.project.id, format: 'md' }),
});
const exJ = await ex.json().catch(() => ({}));
ok(ex.status === 200 && exJ.url, '导出成功', JSON.stringify(exJ).slice(0, 160));
const fileRes = await fetch(BASE + exJ.url);
const exTxt = await fileRes.text();
ok(fileRes.status === 200, '文件可下载');
ok(exTxt.includes('体验版输出'), '体验版导出带水印', exTxt.slice(-120));

console.log(`\n结果：${pass} 通过 / ${fail} 失败\n`);
process.exit(fail ? 1 : 0);