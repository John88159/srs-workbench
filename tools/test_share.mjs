// 报告公开分享链接：端到端测试
const BASE = process.env.SRS_BASE || 'http://127.0.0.1:8787';
const ADMIN = process.env.SRS_ADMIN_TOKEN || '';
let pass = 0, fail = 0;
const ok = (c, m) => { c ? (pass++, console.log('  ✓ ' + m)) : (fail++, console.log('  ✗ ' + m)); };
const rnd = () => Math.random().toString(36).slice(2, 8);

async function req(path, opt = {}) {
  const r = await fetch(BASE + path, opt);
  const t = await r.text();
  let j = null; try { j = JSON.parse(t); } catch { }
  return { s: r.status, j, t, h: r.headers };
}
const post = (path, body, token) => req(path, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) },
  body: JSON.stringify(body || {}),
});
const del = (path, token) => req(path, {
  method: 'DELETE',
  headers: { Authorization: 'Bearer ' + token },
});

const MD = `# 宠物殡葬：这行还值不值得干

## 一、结论先说
单店月流水 3–8 万可以做到，净利 25%–35%，真正的门槛不是钱，是"能不能拿到本地宠物医院的转介"。

## 二、谁在赚钱
- 连锁品牌：火化炉自建，客单 800–2500
- 个体工作室：借用第三方的炉，客单 500–1200，毛利被吃掉一半
- 上门接送 + 纪念品：客单 300–600，靠复购和转介

## 三、从哪切
本地没有火化炉的城市，先做"上门接送 + 代为火化"，一台车一个人就能起步，投入 3–6 万。

## 四、要多少钱
车辆押金 1 万、冷藏柜 8 千、纪念品库存 5 千、三个月现金流 1.5 万，合计 4–5 万。

## 五、怎么验证
先跑 20 单：找 3 家宠物医院谈转介分成 20%，看能不能稳定每周来 5 单。跑不通就别租店面。

数据说明：以上客单价与成本为公开访谈区间，具体城市需人工核验。`;

(async () => {
  console.log('\n=== 分享链接端到端 ===');
  const emailA = `share_${rnd()}@yuge.ai`;
  const emailB = `share_${rnd()}@yuge.ai`;
  const pw = 'share123456';

  // 1 未登录
  let r = await post('/api/projects/p_none/share', {});
  ok(r.s === 401, '未登录生成分享 → 401');

  // 2 账号 A
  r = await post('/api/auth/register', { email: emailA, password: pw });
  let tokenA = r.j && (r.j.token || (r.j.user && r.j.user.token));
  ok(!!tokenA, '账号 A 注册成功');

  // 3 太短
  r = await post('/api/import', { target: '宠物殡葬', markdown: '太短' }, tokenA);
  ok(r.s === 400, '粘贴内容过短 → 400');

  // 4 导入报告
  r = await post('/api/import', { target: '宠物殡葬', markdown: MD }, tokenA);
  const pid = r.j && r.j.project && r.j.project.id;
  ok(!!pid, '导入报告 → 得到项目 id');

  // 5 生成分享
  r = await post(`/api/projects/${pid}/share`, {}, tokenA);
  const sid = r.j && r.j.shareId;
  ok(r.s === 200 && !!sid, '生成分享链接 → 200');
  ok(/^[0-9a-f]{10}$/.test(sid || ''), 'shareId 为 10 位 hex：' + sid);
  ok(r.j && r.j.path === '/s/' + sid, 'path 正确：' + (r.j && r.j.path));

  // 6 幂等
  r = await post(`/api/projects/${pid}/share`, {}, tokenA);
  ok(r.j && r.j.shareId === sid, '重复生成 → 同一个链接（幂等）');

  // 7 公开访问（无 token）
  r = await fetch(BASE + '/s/' + sid);
  const html = await r.text();
  ok(r.status === 200, '陌生人不登录访问分享页 → 200');
  ok(html.includes('宠物殡葬'), '页面含研究对象标题');
  ok(html.includes('净利 25%'), '页面含报告正文');
  ok(html.includes('我也拆一个'), '页面含回站 CTA');
  ok(html.includes('不构成投资'), '页面含免责声明');
  ok((r.headers.get('x-robots-tag') || '').includes('noindex'), '页面 noindex，不被搜索引擎抓');
  ok(/<table|<h2|<h1/.test(html), 'markdown 已渲染成 HTML 结构');

  // 8 free 用户带水印提示
  ok(html.includes('体验版输出'), '免费账号的报告 → 显示水印提示');

  // 9 非法/不存在
  r = await fetch(BASE + '/s/zzzzzzzzzz');
  ok(r.status === 404, '随便编的 shareId → 404');
  r = await fetch(BASE + '/s/');
  ok(r.status === 404, '/s/ 空 id → 404');

  // 10 越权
  r = await post('/api/auth/register', { email: emailB, password: pw });
  const tokenB = r.j && (r.j.token || (r.j.user && r.j.user.token));
  ok(!!tokenB, '账号 B 注册成功');
  r = await post(`/api/projects/${pid}/share`, {}, tokenB);
  ok(r.s === 404, 'B 拿 A 的项目生成分享 → 404（越权拦住）');
  r = await del(`/api/projects/${pid}/share`, tokenB);
  ok(r.s === 404, 'B 关闭 A 的分享 → 404');

  // 11 关闭
  r = await del(`/api/projects/${pid}/share`, tokenA);
  ok(r.s === 200, '作者关闭分享 → 200');
  r = await fetch(BASE + '/s/' + sid);
  ok(r.status === 404, '关闭后原链接 → 404');

  // 12 付费账号无水印
  if (ADMIN) {
    r = await req('/api/admin/codes', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-admin-token': ADMIN },
      body: JSON.stringify({ plan: 'pro', count: 1 }),
    });
    const code = r.j && r.j.codes && r.j.codes[0] && r.j.codes[0].code;
    ok(!!code, '管理员发一张 pro 码');
    r = await post('/api/redeem', { code }, tokenA);
    ok(r.s === 200, 'A 兑换 pro 成功');
    r = await post('/api/import', { target: '宠物殡葬', markdown: MD }, tokenA);
    const pid2 = r.j && r.j.project && r.j.project.id;
    r = await post(`/api/projects/${pid2}/share`, {}, tokenA);
    const sid2 = r.j && r.j.shareId;
    ok(!!sid2, 'pro 账号生成分享链接');
    r = await fetch(BASE + '/s/' + sid2);
    const h2 = await r.text();
    ok(r.status === 200 && !h2.includes('体验版输出'), 'pro 账号报告 → 无水印提示');
  } else {
    console.log('  - 跳过付费无水印用例（未设置 SRS_ADMIN_TOKEN）');
  }

  // 13 项目详情回传 shareId（前端据此回显分享条）
  r = await req(`/api/projects/${pid}`, { headers: { Authorization: 'Bearer ' + tokenA } });
  ok(r.j && (r.j.project ? 'shareId' in r.j.project : 'shareId' in r.j), '项目详情返回 shareId 字段（前端回显用）');

  console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
  console.log('清理账号：' + emailA + ' , ' + emailB);
  process.exit(fail ? 1 : 0);
})();
