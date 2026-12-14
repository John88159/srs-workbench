// 商业闭环端到端测试：注册 → 白嫖拦截 → 管理员发码 → 兑换开通 → 出报告 → 配额与安全
// 运行：先启动服务（SRS_ADMIN_TOKEN=test-admin-123），再 node test_api.mjs
const BASE = process.env.SRS_TEST_BASE || 'http://127.0.0.1:8787';
const ADMIN = process.env.SRS_ADMIN_TOKEN || 'test-admin-123';

let pass = 0, fail = 0;
const ok = (cond, name, extra = '') => {
  if (cond) { pass++; console.log(`  PASS  ${name}`); }
  else { fail++; console.log(`  FAIL  ${name}${extra ? '  ->  ' + extra : ''}`); }
};

async function req(path, { method = 'GET', body, token, admin } = {}) {
  const headers = { 'Content-Type': 'application/json' };
  if (token) headers.Authorization = 'Bearer ' + token;
  if (admin) headers['x-admin-token'] = admin;
  const r = await fetch(BASE + path, { method, headers, body: body ? JSON.stringify(body) : undefined });
  const ct = r.headers.get('content-type') || '';
  const j = ct.includes('json') ? await r.json().catch(() => null) : await r.text();
  return { status: r.status, body: j, headers: r.headers };
}

const stamp = Date.now();
const email = `buyer_${stamp}@test.local`;
const email2 = `cheap_${stamp}@test.local`;
const pw = 'test123456';

(async () => {
  console.log('\n=== 1. 定价与注册 ===');
  const plans = await req('/api/plans');
  ok(plans.status === 200 && plans.body.plans.length === 3, '套餐公示接口返回 3 档付费套餐');
  const prices = (plans.body.plans || []).map(p => p.price).sort((a, b) => a - b).join(',');
  ok(prices === '99,199,299', '价格档位为 99/199/299', prices);
  ok(plans.body.free && plans.body.free.quota === 5, '体验版额度 5 份');

  const homepage = await fetch(BASE + '/');
  const html = await homepage.text();
  ok(homepage.status === 200 && html.includes('AI 行业拆解工作台'), '首页可访问');

  const reg = await req('/api/auth/register', { method: 'POST', body: { email, password: pw, plan: 'enterprise' } });
  ok(reg.status === 200, '注册成功');
  ok(reg.body.user && reg.body.user.plan === 'free', '注册后强制为体验版（传 enterprise 也无效）', JSON.stringify(reg.body.user));
  const token = reg.body.token;

  console.log('\n=== 2. 白嫖拦截 ===');
  const freeSwitch = await req('/api/plan', { method: 'POST', token, body: { plan: 'enterprise' } });
  ok(freeSwitch.status === 402, '未付费无法自行切到企业版（402）', String(freeSwitch.status));

  const noToken = await req('/api/admin/codes', { method: 'POST', body: { plan: 'pro' } });
  ok(noToken.status === 401, '无管理口令不能生成激活码');

  const badToken = await req('/api/admin/codes', { method: 'POST', admin: 'wrong-token', body: { plan: 'pro' } });
  ok(badToken.status === 401, '错误管理口令被拒');

  const adminPage = await fetch(BASE + '/admin.html');
  ok(adminPage.status === 200, '运营后台页面可访问');

  console.log('\n=== 3. 管理员发码 ===');
  const gen = await req('/api/admin/codes', { method: 'POST', admin: ADMIN, body: { plan: 'pro', count: 2, days: 30 } });
  ok(gen.status === 200 && gen.body.codes.length === 2, '一次生成 2 个专业版激活码');
  const code1 = gen.body.codes[0].code;
  const code2 = gen.body.codes[1].code;
  ok(/^PRO-[0-9A-F]{8}$/.test(code1), '激活码格式为 PRO-XXXXXXXX', code1);

  console.log('\n=== 4. 兑换开通 ===');
  const wrongCode = await req('/api/redeem', { method: 'POST', token, body: { code: 'PRO-DEADBEEF' } });
  ok(wrongCode.status === 404, '不存在的激活码被拒');

  const redeem = await req('/api/redeem', { method: 'POST', token, body: { code: code1.toLowerCase() } });
  ok(redeem.status === 200 && redeem.body.plan === 'pro', '小写输入也能兑换成功（大小写不敏感）', JSON.stringify(redeem.body));
  ok(redeem.body.daysLeft === 30, '开通 30 天', String(redeem.body.daysLeft));

  const dup = await req('/api/redeem', { method: 'POST', token, body: { code: code1 } });
  ok(dup.status === 400, '同一激活码不能重复使用');

  const me = await req('/api/me', { token });
  ok(me.status === 200 && me.body.user.plan === 'pro', '/api/me 显示专业版');
  ok(me.body.quota.limit === 50, '专业版额度 50 份/月', String(me.body.quota.limit));
  ok(me.body.quota.watermark === false, '专业版去水印');

  const other = await req('/api/auth/register', { method: 'POST', body: { email: email2, password: pw } });
  const token2 = other.body.token;
  const steal = await req('/api/redeem', { method: 'POST', token: token2, body: { code: code1 } });
  ok(steal.status === 400, '已被使用的码，换账号也兑不了');

  console.log('\n=== 5. 出报告与配额 ===');
  const run = await req('/api/analyze', { method: 'POST', token, body: { target: '宠物殡葬', resources: '5万预算，无技术团队' } });
  ok(run.status === 200, '生成报告成功');
  ok(run.body.project && run.body.project.markdown.includes('## 1. 行业速览'), '报告含八段结构');
  ok(run.body.quota.used === 1, '配额计数 +1', String(run.body.quota.used));

  const shortTarget = await req('/api/analyze', { method: 'POST', token, body: { target: 'a' } });
  ok(shortTarget.status === 400, '过短研究对象被拒');

  console.log('\n=== 6. 项目库与导出 ===');
  const list = await req('/api/projects', { token });
  ok(list.status === 200 && list.body.projects.length >= 1, '项目库有记录');
  ok(!list.body.projects[0].markdown, '列表不返回全文（省流量）');

  const pid = run.body.project.id;
  const detail = await req('/api/projects/' + pid, { token });
  ok(detail.status === 200 && detail.body.project.markdown.length > 200, '详情返回完整报告');

  const expMd = await req('/api/export', { method: 'POST', token, body: { projectId: pid, format: 'md' } });
  ok(expMd.status === 200 && expMd.body.filename.endsWith('.md'), '导出 Markdown');
  ok(!expMd.body.filename.includes('%'), '中文文件名未二次编码', expMd.body.filename);

  const expDoc = await req('/api/export', { method: 'POST', token, body: { projectId: pid, format: 'doc' } });
  ok(expDoc.status === 200 && expDoc.body.filename.endsWith('.doc'), '导出 Word');

  const dl = await fetch(BASE + expMd.body.url);
  ok(dl.status === 200, '导出的中文文件名可正常下载', String(dl.status));
  ok((dl.headers.get('content-disposition') || '').includes("filename*=UTF-8''"), '下载头带 UTF-8 文件名');

  const otherUsersProject = await req('/api/projects/' + pid, { token: token2 });
  ok(otherUsersProject.status === 404, '别人看不到我的项目');

  console.log('\n=== 7. 安全检查 ===');
  const traversal = await fetch(BASE + '/output/..%2Fdata%2Fdb.json');
  ok(traversal.status === 403 || traversal.status === 404, '目录穿越被拦截', String(traversal.status));
  const traversal2 = await fetch(BASE + '/output/%2e%2e%2fserver%2findex.mjs');
  ok(traversal2.status === 403 || traversal2.status === 404, '编码后的穿越也被拦', String(traversal2.status));
  const badAuth = await req('/api/me', { token: 'fake-token' });
  ok(badAuth.status === 401, '伪造 token 被拒');

  console.log('\n=== 8. 体验版额度用尽 ===');
  let lastStatus = 0;
  for (let i = 0; i < 6; i++) {
    const r = await req('/api/analyze', { method: 'POST', token: token2, body: { target: `测试行业${i}` } });
    lastStatus = r.status;
  }
  ok(lastStatus === 429, '体验版第 6 份被拦截（429）', String(lastStatus));

  console.log('\n=== 9. 后台数据 ===');
  const codes = await req('/api/admin/codes', { admin: ADMIN });
  ok(codes.body.stats.total >= 2, '后台能看到激活码总数');
  ok(codes.body.stats.used >= 1, '后台显示已使用数量');
  ok(codes.body.stats.revenue >= 199, '后台统计收入 >=199 元', String(codes.body.stats.revenue));
  const c2 = codes.body.codes.find(x => x.code === code2);
  ok(c2 && c2.usedBy === null, '未使用的码状态为未使用');

  const users = await req('/api/admin/users', { admin: ADMIN });
  ok(users.body.users.some(u => u.email === email && u.plan === 'pro'), '后台用户列表显示专业版用户');

  console.log(`\n===== 结果：${pass} 通过 / ${fail} 失败 =====`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error('测试异常：', e); process.exit(1); });