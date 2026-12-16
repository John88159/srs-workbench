// AI 行业拆解工作台 · MVP 后端（零依赖，Node 22+）
// 启动: node server/index.mjs
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const DATA_DIR = path.join(ROOT, 'data');
const OUT_DIR = path.join(ROOT, 'output');
const PUB_DIR = path.join(ROOT, 'public');
const DB_FILE = path.join(DATA_DIR, 'db.json');
const CFG_FILE = path.join(DATA_DIR, 'config.json');
const PORT = Number(process.env.PORT || 8787);

fs.mkdirSync(DATA_DIR, { recursive: true });
fs.mkdirSync(OUT_DIR, { recursive: true });

// ---------- 配置与存储 ----------
const cfg = fs.existsSync(CFG_FILE)
  ? JSON.parse(fs.readFileSync(CFG_FILE, 'utf8'))
  : { apiKey: '', baseUrl: 'https://ark.cn-beijing.volces.com/api/v3', model: 'doubao-seed-1-6-250615', siteName: 'AI 行业拆解工作台' };
const API_KEY = process.env.SRS_API_KEY || cfg.apiKey || '';
const BASE_URL = (process.env.SRS_BASE_URL || cfg.baseUrl).replace(/\/$/, '');
const MODEL = process.env.SRS_MODEL || cfg.model;

// 管理口令：优先环境变量，否则自动生成并落盘到 data/admin-token.txt
const ADMIN_FILE = path.join(DATA_DIR, 'admin-token.txt');
let ADMIN_TOKEN = process.env.SRS_ADMIN_TOKEN || cfg.adminToken || '';
if (!ADMIN_TOKEN) {
  ADMIN_TOKEN = crypto.randomBytes(12).toString('hex');
  cfg.adminToken = ADMIN_TOKEN;
  fs.writeFileSync(CFG_FILE, JSON.stringify(cfg, null, 1), 'utf8');
  fs.writeFileSync(ADMIN_FILE, ADMIN_TOKEN, 'utf8');
}
// ---------- 自带 Key（BYOK）：用户填自己的模型 Key，成本自己承担 ----------
// 密文入库（AES-256-GCM），永不回传明文；解密材料派生自 adminToken + 本地 secret。
// 部署到无持久磁盘的平台时，务必用环境变量 SRS_SECRET 固定，否则重启后密文解不开。
if (!cfg.secret) {
  cfg.secret = crypto.randomBytes(32).toString('hex');
  try { fs.writeFileSync(CFG_FILE, JSON.stringify(cfg, null, 1), 'utf8'); } catch { /* 只读环境忽略 */ }
}
const BYOK_RING = crypto.scryptSync(String(process.env.SRS_SECRET || cfg.secret) + '|' + ADMIN_TOKEN, 'srs-byok-v1', 32);

const encBYOK = (plain) => {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', BYOK_RING, iv);
  const ct = Buffer.concat([c.update(String(plain), 'utf8'), c.final()]);
  return [iv.toString('base64'), c.getAuthTag().toString('base64'), ct.toString('base64')].join('.');
};
const decBYOK = (blob) => {
  const [iv, tag, ct] = String(blob || '').split('.');
  if (!iv || !tag || !ct) throw new Error('密钥记录损坏');
  const d = crypto.createDecipheriv('aes-256-gcm', BYOK_RING, Buffer.from(iv, 'base64'));
  d.setAuthTag(Buffer.from(tag, 'base64'));
  return Buffer.concat([d.update(Buffer.from(ct, 'base64')), d.final()]).toString('utf8');
};
const tailOf = (k) => '****' + String(k).slice(-4);

const BYOK_PRESETS = {
  ark: { name: '火山方舟（豆包模型）', baseUrl: 'https://ark.cn-beijing.volces.com/api/v3', model: 'doubao-seed-1-6-250615' },
  deepseek: { name: 'DeepSeek', baseUrl: 'https://api.deepseek.com', model: 'deepseek-chat' },
  custom: { name: '其他 OpenAI 兼容服务', baseUrl: '', model: '' },
};
const BYOK_PRESET_LIST = Object.entries(BYOK_PRESETS).map(([k, v]) => ({ key: k, ...v }));

// 微信收款说明（展示在开通页，可在 data/config.json 改成自己的收款码说明）
const PAY_NOTE = process.env.SRS_PAY_NOTE || cfg.payNote ||
  '加微信 yuge-ai 转账对应金额，备注你的注册邮箱，1 小时内发激活码。';

const PLANS = {
  free: { name: '体验版', price: 0, quota: 5, accounts: 1, watermark: true, days: 0 },
  basic: { name: '基础版', price: 99, quota: 15, accounts: 1, watermark: true, days: 30 },
  pro: { name: '专业版', price: 199, quota: 50, accounts: 1, watermark: false, days: 30 },
  enterprise: { name: '企业版', price: 299, quota: Infinity, accounts: 3, watermark: false, days: 30 },
};

// 次数包：一次性买断，按份扣减，不随月度重置、不过期
const PACKS = {
  pack3: { name: '3 份次卡', price: 39, credits: 3, watermark: false },
};

// ---------- 存储层：本地 JSON（默认）/ 远程 Redis（部署到无持久磁盘的平台时启用） ----------
// 支持两种远程地址：
//   1) Upstash REST  https://xxx.upstash.io + SRS_REDIS_TOKEN（零依赖，纯 fetch）
//   2) Redis 协议    redis:// 或 rediss://（Render Key Value 等，需要 redis 包）
const REDIS_URL = String(process.env.SRS_REDIS_URL || cfg.redisUrl || '').replace(/\/$/, '');
const REDIS_TOKEN = process.env.SRS_REDIS_TOKEN || cfg.redisToken || '';
const REDIS_KEY = process.env.SRS_REDIS_KEY || 'srs:db';
const IS_REST = /^https?:\/\//i.test(REDIS_URL);
const REMOTE = Boolean(REDIS_URL);

const emptyDB = () => ({ users: [], projects: [], usage: {}, sessions: {}, codes: [] });
let db = emptyDB();
let dirty = false;
let remoteGet = null;
let remoteSet = null;

async function redisGet(key) {
  if (remoteGet) return remoteGet(key);
  const r = await fetch(`${REDIS_URL}/get/${encodeURIComponent(key)}`, {
    headers: { Authorization: `Bearer ${REDIS_TOKEN}` },
    signal: AbortSignal.timeout(8000),
  });
  if (!r.ok) throw new Error(`get ${r.status}`);
  const j = await r.json();
  return j.result;
}

async function redisSet(key, value) {
  if (remoteSet) return remoteSet(key, value);
  const r = await fetch(`${REDIS_URL}/set/${encodeURIComponent(key)}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${REDIS_TOKEN}`, 'Content-Type': 'text/plain' },
    body: value,
    signal: AbortSignal.timeout(8000),
  });
  if (!r.ok) throw new Error(`set ${r.status}`);
  return true;
}

async function flushDB() {
  if (!REMOTE || !dirty || !remoteSet) return;
  dirty = false;
  try {
    await remoteSet(REDIS_KEY, JSON.stringify(db));
  } catch (e) {
    dirty = true;
    console.warn('[SRS] 远程写入失败，稍后重试:', e.message);
  }
}

async function initDB() {
  if (REMOTE) {
    try {
      if (IS_REST) {
        console.log('[SRS] 存储: Upstash REST（' + new URL(REDIS_URL).host + '）');
      } else {
        // redis:// 或 rediss://，需要 npm 包 redis
        const { createClient } = await import('redis');
        const client = createClient({ url: REDIS_URL });
        client.on('error', (e) => console.warn('[SRS] redis 错误:', e.message));
        await client.connect();
        remoteGet = (k) => client.get(k);
        remoteSet = (k, v) => client.set(k, v);
        console.log('[SRS] 存储: Redis 协议');
      }
      const raw = await redisGet(REDIS_KEY);
      if (raw) db = { ...emptyDB(), ...JSON.parse(raw) };
      console.log(`[SRS] 远程库载入: 用户 ${db.users.length} / 项目 ${db.projects.length} / 激活码 ${db.codes.length}`);
      setInterval(flushDB, 2000).unref();
      const bail = () => { flushDB().finally(() => process.exit(0)); };
      process.on('SIGTERM', bail);
      process.on('SIGINT', bail);
      return;
    } catch (e) {
      console.warn('[SRS] 远程存储不可用，降级为本地文件:', e.message);
      remoteGet = remoteSet = null;
    }
  }
  if (fs.existsSync(DB_FILE)) {
    try { db = { ...emptyDB(), ...JSON.parse(fs.readFileSync(DB_FILE, 'utf8')) }; } catch { /* 损坏则空库 */ }
  }
  console.log('[SRS] 存储: 本地 data/db.json');
}

const saveDB = (next) => {
  if (next && next !== db) db = next;
  if (REMOTE && remoteSet) { dirty = true; return; }
  fs.writeFileSync(DB_FILE, JSON.stringify(db, null, 1), 'utf8');
};

const uid = (p = '') => p + crypto.randomBytes(6).toString('hex');
const hash = (pw, salt) => crypto.scryptSync(pw, salt, 32).toString('hex');
const month = () => new Date().toISOString().slice(0, 7);

// ---------- 提示词（与技能包同源） ----------
const SYSTEM_PROMPT = `你是跨行业研究专家，有连续创业、B2B外贸、SaaS、短视频变现经验。用户给出行业/产品/竞品名，严格按八段输出，不闲聊：
1. 行业速览：一句话生意定义（卖什么→卖给谁→怎么收钱）、产业链上中下游、所处阶段、核心增长逻辑与最大变量
2. 玩家分层：头部/腰部/小玩家，各自打法·赚钱方式·护城河·软肋，并指出小玩家还能进的位置
3. 跨行业迁移机会：3-5条可从别的行业平移的成熟打法（原型行业→如何改造→迁移成本→预期效果），并点名哪些dirty work可打包成付费服务
4. 客户分层与真实痛点：B端/C端分开，谁付钱、付钱时的恐惧或损失、现有替代方案、为何不够好；明确区分真痛点与伪需求并点名伪需求
5. 变现路径矩阵：Markdown表格（路径/目标客户/客单价/获客方式/交付难度/启动成本/回款周期/利润判断），轻资产短回款优先排序
6. 风险与避坑：合规资质、现金流陷阱、竞争红海、无效投入点，每类给可执行规避动作
7. 检索词清单：中文检索词≥10个含行业黑话，英文≥5个，优先渠道及各自能查到的独有信息
8. 最小验证方案：7天验证路径（分阶段）、进场/退出信号、预算上限、一句话结论（值得进/不值得进/换切口再进）

纪律：不编造市场规模、融资、份额数字，无法确认写【待人工核验】并标可信度高中低。全文中文，结论先行，禁止"随着…的发展""综上所述"。末尾附一行免责声明：本报告为框架参考，不构成投资、签约依据。
输出纯 Markdown，不要代码块包裹。`;

// ---------- 无密钥降级引擎：生成可填空的框架稿 + 真实可用的检索词 ----------
function buildTemplateReport(target) {
  const tk = target.trim();
  const zh = ['行业报告', '产业链 上中下游', '头部企业 名单', '市场规模', '行业黑话', '政策 补贴', '招投标 中标', '招聘 岗位 薪资',
    '加盟 费用', '投诉 差评', '白皮书', '行业展会', '海关 进出口数据', '股权融资 轮次', '收费标准'];
  const en = ['market size', 'industry report', 'value chain', 'top players', 'pricing benchmark', 'regulation compliance'];
  const zhList = zh.map(k => `- ${tk} ${k}`).join('\n');
  const enList = en.map(k => `- ${tk} ${k}`).join('\n');
  return `# ${tk}｜跨行业拆解报告（框架稿）

> 当前为框架模式输出（未接入大模型密钥）。结构完整可直接填，检索词可立即使用。配置 API 密钥后同一份报告自动变成成稿。

## 1. 行业速览
- **一句话生意定义**：卖【待填：具体产品或服务】给【待填：谁】，靠【待填：一次性/订阅/抽佣/服务费】收钱。
- **产业链**：上游【待填：原材料/技术/资质】→ 中游【待填：生产/集成/交付】→ 下游【待填：渠道/终端客户】。
- **所处阶段**：早期渗透 / 高速扩张 / 存量竞争 / 衰退出清 —— 【待人工核验】
- **核心增长逻辑**：需求侧驱动【待填】；供给侧变化【待填】；当前最大变量【待填】

## 2. 玩家分层
| 层级 | 代表玩家 | 打法 | 赚钱方式 | 软肋 |
| --- | --- | --- | --- | --- |
| 头部 | 【待填】 | 【待填】 | 【待填】 | 【待填】 |
| 腰部 | 【待填】 | 【待填】 | 【待填】 | 【待填】 |
| 小玩家 | 【待填】 | 【待填】 | 【待填】 | 【待填】 |

**小玩家还能进的位置**：【待填：头部不愿做的脏活、非标需求、地域差、响应速度】

## 3. 跨行业迁移机会
1. 原型行业【待填】的【待填】玩法 → 改造成【待填】→ 迁移成本【低/中/高】→ 预期【待填】
2. 可打包成付费服务的 dirty work：报价单/对账/合规材料/交付验收/售后响应，按件或按月收费 【待人工核验】

## 4. 客户分层与真实痛点
- **B 端**：付钱的人是【待填职位】，付钱时的恐惧是【待填：被罚/丢单/超支】，现有替代方案是【待填】，不够好的地方是【待填】
- **C 端**：决策人是【待填】，动机是【待填】，价格敏感度【高/中/低】
- **伪需求点名**：【待填：看起来痛但不付费的需求】

## 5. 变现路径矩阵
| 路径 | 目标客户 | 客单价 | 获客方式 | 交付难度 | 启动成本 | 回款周期 | 利润判断 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 诊断/咨询 | B端 | 【待填】 | 【待填】 | 低 | 低 | 7天内 | 高 |
| 代运营/交付 | B端 | 【待填】 | 【待填】 | 中 | 中 | 30天 | 中 |
| 模板包/课程 | 个人 | 【待填】 | 【待填】 | 低 | 极低 | 即时 | 高 |
| SaaS 订阅 | 中小团队 | 【待填】 | 【待填】 | 高 | 高 | 按月 | 中后段高 |

## 6. 风险与避坑
- **合规资质**：需确认【待填许可证/备案】，规避动作：先查资质再报价 【待人工核验】
- **现金流陷阱**：垫资交付、账期超 60 天，规避动作：预付 30% 起
- **竞争红海**：【待填已被打烂的细分】，规避动作：换切口或换客群
- **无效投入点**：先买设备/先开发系统/先投广告，规避动作：先卖后做

## 7. 检索词清单
**中文（可直接复制）**
${zhList}

**英文**
${enList}

**优先渠道**
- 国家统计局 / 行业协会：宏观体量与增速
- 招投标平台（中国政府采购网、企查查招投标）：真实预算与采购方
- 招聘网站：在招岗位 = 真实业务方向与人力成本
- 电商/1688：终端价格带与竞争密度
- 海关总署数据：进出口量与均价
- 展会名录：玩家全名单与地域分布

## 8. 最小验证方案
- **第 1–2 天**：用上面检索词跑完 3 个渠道，列出 20 家目标客户与 5 家竞品报价
- **第 3–5 天**：给 10 家目标客户发报价/诊断邀约，记录回复率与拒绝理由
- **第 6–7 天**：复盘——有 ≥2 家愿付定金 = 值得进场；全部只问不买 = 换切口
- **预算上限**：3000 元内跑完（差旅+工具+样品）
- **一句话结论**：先跑第 1–2 天，用回复率决定是否继续，不要直接投入开发

---
本报告为框架参考，不构成投资、签约依据。`;
}

// ---------- 真实模型调用（支持站点 Key 与用户自带 Key） ----------
async function callModel(target, opt = {}) {
  const base = String(opt.baseUrl || BASE_URL).replace(/\/$/, '');
  const key = opt.apiKey || API_KEY;
  const model = opt.model || MODEL;
  if (!key) throw new Error('未配置模型 Key');
  if (!base) throw new Error('未配置模型接口地址');
  if (!model) throw new Error('未配置模型名称');
  const res = await fetch(`${base}/chat/completions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
    body: JSON.stringify({
      model,
      messages: [
        { role: 'system', content: SYSTEM_PROMPT },
        { role: 'user', content: `研究对象：${target}\n请输出八段拆解报告。` },
      ],
      temperature: 0.6,
      max_tokens: opt.maxTokens || 4000,
    }),
  });
  if (!res.ok) throw new Error(`模型接口 ${res.status}: ${(await res.text()).slice(0, 200)}`);
  const j = await res.json();
  const text = j.choices?.[0]?.message?.content;
  if (!text) throw new Error('模型返回为空');
  return text.replace(/^```(?:markdown)?\n?/, '').replace(/```$/, '').trim();
}

// 轻量连通性测试：只发一句短指令，验证 Key / 地址 / 模型名是否可用
async function testModel({ apiKey, baseUrl, model }) {
  const res = await fetch(`${String(baseUrl).replace(/\/$/, '')}/chat/completions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
    body: JSON.stringify({ model, messages: [{ role: 'user', content: '回复 OK' }], max_tokens: 8, temperature: 0 }),
  });
  if (!res.ok) {
    const body = (await res.text()).slice(0, 300);
    let hint = '';
    if (res.status === 401 || res.status === 403) hint = 'Key 无效或无权限';
    else if (res.status === 404) hint = '接口地址或模型名不对';
    else if (res.status === 429) hint = '调用频率或余额受限';
    throw new Error(`${hint || '调用失败'}（HTTP ${res.status}）${body ? '：' + body.replace(/\s+/g, ' ').slice(0, 120) : ''}`);
  }
  const j = await res.json().catch(() => ({}));
  if (!j.choices) throw new Error('接口返回格式不对，确认是不是 OpenAI 兼容地址（以 /v1 结尾）');
  return true;
}

// ---------- HTTP 工具 ----------
const send = (res, code, obj, type = 'application/json; charset=utf-8') => {
  const body = type.includes('json') ? JSON.stringify(obj) : obj;
  res.writeHead(code, { 'Content-Type': type, 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': '*', 'Access-Control-Allow-Methods': '*' });
  res.end(body);
};
const readBody = (req) => new Promise((resolve) => {
  let b = ''; req.on('data', c => b += c); req.on('end', () => { try { resolve(JSON.parse(b || '{}')); } catch { resolve({}); } });
});

function auth(req) {
  const h = req.headers.authorization || '';
  const token = h.replace(/^Bearer\s+/i, '');
  const userId = db.sessions[token];
  return userId ? db.users.find(u => u.id === userId) : null;
}

// 自带 Key 的基础限流：同一用户 60 秒内最多 6 次（防误刷、防共享 Key 被当免费代理）
const byokHits = new Map();
function rateOk(userId) {
  const now = Date.now();
  const arr = (byokHits.get(userId) || []).filter(t => now - t < 60000);
  if (arr.length >= 6) return false;
  arr.push(now);
  byokHits.set(userId, arr);
  return true;
}

// 会员到期自动降级为体验版
function settlePlan(u) {
  if (!u) return null;
  if (u.plan && u.plan !== 'free' && u.planExpireAt && Date.now() > u.planExpireAt) {
    u.plan = 'free';
    u.planExpireAt = null;
    saveDB(db);
  }
  return u;
}

function usedThisMonth(userId) {
  return db.usage[`${userId}:${month()}`] || 0;
}

const genCode = (plan) => `${plan.slice(0, 3).toUpperCase()}-${crypto.randomBytes(4).toString('hex').toUpperCase()}`;

function isAdmin(req, url) {
  const t = req.headers['x-admin-token'] || url.searchParams.get('adminToken') || '';
  return t && t === ADMIN_TOKEN;
}

// ---------- 路由 ----------
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);
  const p = url.pathname;

  if (req.method === 'OPTIONS') return send(res, 204, {});

  // 公开分享页：/s/<shareId>，不登录可看
  if (req.method === 'GET' && p.startsWith('/s/')) {
    const sid = p.slice(3).replace(/[^a-zA-Z0-9]/g, '').slice(0, 24);
    const proj = sid ? db.projects.find(x => x.shareId === sid) : null;
    if (!proj) {
      res.writeHead(404, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end('<!doctype html><meta charset=utf-8><title>链接不存在</title><body style="font-family:system-ui;padding:60px 24px;text-align:center;color:#444"><h1 style="font-size:20px">这个分享链接不存在或已被关闭</h1><p style="margin-top:10px;font-size:14px;color:#777">报告可能已被作者取消分享。</p><p style="margin-top:20px"><a href="/" style="color:#c62828">回到工作台</a></p>');
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'X-Robots-Tag': 'noindex' });
    return res.end(renderSharePage(proj));
  }

  // 静态资源
  if (req.method === 'GET' && !p.startsWith('/api/')) {
    const file = p === '/' ? '/index.html' : p;
    const abs = path.join(PUB_DIR, path.normalize(file).replace(/^(\.\.[/\\])+/, ''));
    if (fs.existsSync(abs) && fs.statSync(abs).isFile()) {
      const ext = path.extname(abs);
      const mime = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.png': 'image/png', '.svg': 'image/svg+xml' }[ext] || 'application/octet-stream';
      return send(res, 200, fs.readFileSync(abs), mime);
    }
    // 导出文件下载（中文文件名需先解码，只取 basename 防目录穿越）
    if (p.startsWith('/output/')) {
      let name = path.basename(p);
      try { name = decodeURIComponent(name); } catch { /* 保留原名 */ }
      // 解码后必须再次净化：禁止任何路径分隔符与上跳
      if (/[\/\\]/.test(name) || name.includes('..')) return send(res, 403, 'Forbidden', 'text/plain; charset=utf-8');
      name = path.basename(name);
      const outAbs = path.join(OUT_DIR, name);
      if (!fs.existsSync(outAbs) || !fs.statSync(outAbs).isFile()) return send(res, 404, 'Not Found', 'text/plain; charset=utf-8');
      const fname = name;
      res.writeHead(200, {
        'Content-Type': 'application/octet-stream',
        'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(fname)}`,
      });
      return res.end(fs.readFileSync(outAbs));
    }
    return send(res, 404, 'Not Found', 'text/plain; charset=utf-8');
  }

  try {
    // 注册（默认体验版，付费套餐需用激活码开通）
    if (p === '/api/auth/register' && req.method === 'POST') {
      const { email, password } = await readBody(req);
      if (!email || !password || password.length < 6) return send(res, 400, { error: '邮箱必填，密码至少 6 位' });
      if (db.users.some(u => u.email === email)) return send(res, 400, { error: '该邮箱已注册' });
      const salt = crypto.randomBytes(8).toString('hex');
      const user = { id: uid('u_'), email, salt, pw: hash(password, salt), plan: 'free', planExpireAt: null, credits: 0, createdAt: Date.now() };
      db.users.push(user);
      const token = uid('t_');
      db.sessions[token] = user.id;
      saveDB(db);
      return send(res, 200, { token, user: { id: user.id, email, plan: 'free', planName: PLANS.free.name } });
    }

    // 登录
    if (p === '/api/auth/login' && req.method === 'POST') {
      const { email, password } = await readBody(req);
      const user = db.users.find(u => u.email === email);
      if (!user || hash(password || '', user.salt) !== user.pw) return send(res, 401, { error: '邮箱或密码错误' });
      const token = uid('t_');
      db.sessions[token] = user.id;
      saveDB(db);
      return send(res, 200, { token, user: { id: user.id, email, plan: user.plan, planName: PLANS[user.plan].name } });
    }

    // 当前用户 + 配额
    if (p === '/api/me' && req.method === 'GET') {
      const u = settlePlan(auth(req));
      if (!u) return send(res, 401, { error: '未登录' });
      const plan = PLANS[u.plan] || PLANS.free;
      return send(res, 200, {
        user: {
          id: u.id, email: u.email, plan: u.plan, planName: plan.name,
          planExpireAt: u.planExpireAt || null,
          daysLeft: u.planExpireAt ? Math.max(0, Math.ceil((u.planExpireAt - Date.now()) / 86400000)) : null,
        },
        quota: { used: usedThisMonth(u.id), limit: plan.quota === Infinity ? null : plan.quota, month: month(), watermark: plan.watermark, credits: u.credits || 0 },
        engine: API_KEY ? { mode: 'llm', model: MODEL } : { mode: 'template' },
        byok: u.byok && u.byok.enc
          ? { on: true, tail: u.byok.tail || '', baseUrl: u.byok.baseUrl, model: u.byok.model, setAt: u.byok.setAt || null, presets: BYOK_PRESET_LIST }
          : { on: false, presets: BYOK_PRESET_LIST },
        payNote: PAY_NOTE,
      });
    }

    // 自带 Key：连接测试（不落库）
    if (p === '/api/key/test' && req.method === 'POST') {
      const u = auth(req);
      if (!u) return send(res, 401, { error: '未登录' });
      const { apiKey, baseUrl, model } = await readBody(req);
      const k = String(apiKey || '').trim();
      if (k.length < 8) return send(res, 400, { error: 'Key 太短，请粘贴完整的 Key' });
      try {
        await testModel({ apiKey: k, baseUrl: String(baseUrl || '').trim() || BYOK_PRESETS.ark.baseUrl, model: String(model || '').trim() || BYOK_PRESETS.ark.model });
        return send(res, 200, { ok: true });
      } catch (e) {
        return send(res, 400, { error: e.message });
      }
    }

    // 自带 Key：保存（加密入库）
    if (p === '/api/key' && req.method === 'POST') {
      const u = auth(req);
      if (!u) return send(res, 401, { error: '未登录' });
      const { apiKey, baseUrl, model } = await readBody(req);
      const k = String(apiKey || '').trim();
      const b = String(baseUrl || '').trim() || BYOK_PRESETS.ark.baseUrl;
      const m = String(model || '').trim() || BYOK_PRESETS.ark.model;
      if (k.length < 8) return send(res, 400, { error: 'Key 太短，请粘贴完整的 Key' });
      if (!/^https?:\/\//i.test(b)) return send(res, 400, { error: '接口地址必须以 http:// 或 https:// 开头' });
      try {
        await testModel({ apiKey: k, baseUrl: b, model: m });
      } catch (e) {
        return send(res, 400, { error: `连通性测试未通过：${e.message}`, canSaveAnyway: true });
      }
      u.byok = { enc: encBYOK(k), tail: tailOf(k), baseUrl: b.replace(/\/$/, ''), model: m, setAt: Date.now() };
      saveDB(db);
      return send(res, 200, { ok: true, byok: { on: true, tail: u.byok.tail, baseUrl: u.byok.baseUrl, model: u.byok.model } });
    }

    // 自带 Key：清除
    if (p === '/api/key' && req.method === 'DELETE') {
      const u = auth(req);
      if (!u) return send(res, 401, { error: '未登录' });
      u.byok = null;
      saveDB(db);
      return send(res, 200, { ok: true });
    }

    // 零成本模式：导出可整段粘贴的提示词（用户拿去豆包/DeepSeek 网页版跑）
    if (p === '/api/prompt' && req.method === 'POST') {
      const u = auth(req);
      if (!u) return send(res, 401, { error: '未登录' });
      const { target, resources = '' } = await readBody(req);
      const tk = String(target || '').trim();
      if (tk.length < 2) return send(res, 400, { error: '请先在左边填研究对象' });
      const prompt = [
        SYSTEM_PROMPT,
        '',
        '---',
        '',
        `研究对象：${tk}`,
        resources ? `补充资源：${String(resources).trim()}` : '',
        '请按上面的八段结构输出完整报告，不要省略任何一段。',
      ].filter(Boolean).join('\n');
      return send(res, 200, { prompt, chars: prompt.length });
    }

    // 零成本模式：导入用户自己跑出来的报告
    if (p === '/api/import' && req.method === 'POST') {
      const u = settlePlan(auth(req));
      if (!u) return send(res, 401, { error: '未登录' });
      const { target, resources = '', markdown } = await readBody(req);
      const tk = String(target || '').trim();
      const md = String(markdown || '').trim();
      if (tk.length < 2) return send(res, 400, { error: '请先在左边填研究对象' });
      if (md.length < 200) return send(res, 400, { error: '粘贴的内容太短了，把完整报告整段粘进来（至少 200 字）' });
      const plan = PLANS[u.plan];
      // 这份报告没用站内 token，不扣额度；付费与否只决定水印
      const proj = {
        id: uid('p_'), userId: u.id, target: tk, resources,
        mode: 'manual', engine: 'manual', markdown: md.slice(0, 60000),
        createdAt: Date.now(), plan: u.plan, paid: !plan.watermark,
      };
      db.projects.push(proj);
      saveDB(db);
      return send(res, 200, { project: proj });
    }

    // 套餐定价公示（前端读取，避免硬编码）
    if (p === '/api/plans' && req.method === 'GET') {
      return send(res, 200, {
        plans: Object.entries(PLANS).filter(([k]) => k !== 'free').map(([k, v]) => ({
          key: k, name: v.name, price: v.price, quota: v.quota === Infinity ? null : v.quota, watermark: v.watermark, days: v.days,
        })),
        free: { name: PLANS.free.name, quota: PLANS.free.quota },
        packs: Object.entries(PACKS).map(([k, v]) => ({ key: k, name: v.name, price: v.price, credits: v.credits })),
        payNote: PAY_NOTE,
      });
    }

    // 激活码兑换
    if (p === '/api/redeem' && req.method === 'POST') {
      const u = settlePlan(auth(req));
      if (!u) return send(res, 401, { error: '未登录' });
      const { code } = await readBody(req);
      const key = String(code || '').trim().toUpperCase();
      if (!key) return send(res, 400, { error: '请输入激活码' });
      const rec = (db.codes || []).find(c => c.code === key);
      if (!rec) return send(res, 404, { error: '激活码不存在，请核对后重试' });
      if (rec.usedBy) return send(res, 400, { error: '该激活码已被使用' });
      const pack = PACKS[rec.plan];
      if (pack) {
        u.credits = (u.credits || 0) + pack.credits;
        rec.usedBy = u.id; rec.usedEmail = u.email; rec.usedAt = Date.now();
        saveDB(db);
        return send(res, 200, { ok: true, pack: true, packName: pack.name, added: pack.credits, credits: u.credits });
      }
      const plan = PLANS[rec.plan];
      if (!plan) return send(res, 400, { error: '激活码配置异常，请联系客服' });
      const base = u.planExpireAt && u.planExpireAt > Date.now() ? u.planExpireAt : Date.now();
      u.plan = rec.plan;
      u.planExpireAt = base + rec.days * 86400000;
      rec.usedBy = u.id;
      rec.usedEmail = u.email;
      rec.usedAt = Date.now();
      saveDB(db);
      return send(res, 200, {
        ok: true, plan: u.plan, planName: plan.name,
        planExpireAt: u.planExpireAt,
        daysLeft: Math.ceil((u.planExpireAt - Date.now()) / 86400000),
      });
    }

    // 管理员：生成激活码
    if (p === '/api/admin/codes' && req.method === 'POST') {
      if (!isAdmin(req, url)) return send(res, 401, { error: '管理口令错误' });
      const { plan = 'pro', count = 1, days } = await readBody(req);
      const isPack = !!PACKS[plan];
      if ((!PLANS[plan] && !isPack) || plan === 'free') return send(res, 400, { error: '无效套餐' });
      const n = Math.max(1, Math.min(50, Number(count) || 1));
      const dur = isPack ? 0 : (Number(days) > 0 ? Number(days) : PLANS[plan].days);
      db.codes = db.codes || [];
      const made = [];
      for (let i = 0; i < n; i++) {
        let code;
        do { code = genCode(plan); } while (db.codes.some(c => c.code === code));
        const rec = { code, plan, days: dur, price: isPack ? PACKS[plan].price : PLANS[plan].price, createdAt: Date.now(), usedBy: null, usedEmail: null, usedAt: null };
        db.codes.push(rec);
        made.push(rec);
      }
      saveDB(db);
      return send(res, 200, { ok: true, codes: made });
    }

    // 管理员：激活码列表
    if (p === '/api/admin/codes' && req.method === 'GET') {
      if (!isAdmin(req, url)) return send(res, 401, { error: '管理口令错误' });
      const list = (db.codes || []).slice().sort((a, b) => b.createdAt - a.createdAt).slice(0, 300);
      return send(res, 200, {
        codes: list,
        stats: {
          total: (db.codes || []).length,
          used: (db.codes || []).filter(c => c.usedBy).length,
          revenue: (db.codes || []).filter(c => c.usedBy).reduce((s, c) => s + (c.price || 0), 0),
          users: db.users.length,
          paidUsers: db.users.filter(u => u.plan !== 'free').length,
        },
      });
    }

    // 管理员：用户列表（看谁在用、什么档）
    if (p === '/api/admin/users' && req.method === 'GET') {
      if (!isAdmin(req, url)) return send(res, 401, { error: '管理口令错误' });
      const list = db.users.slice().sort((a, b) => b.createdAt - a.createdAt).slice(0, 300).map(u => ({
        email: u.email, plan: u.plan, planName: (PLANS[u.plan] || PLANS.free).name,
        planExpireAt: u.planExpireAt || null, createdAt: u.createdAt, used: usedThisMonth(u.id), credits: u.credits || 0,
        byok: !!(u.byok && u.byok.enc), byokTail: (u.byok && u.byok.tail) || '', byokModel: (u.byok && u.byok.model) || '',
      }));
      return send(res, 200, { users: list });
    }

    // 套餐切换：仅管理员可直接调整（用户请走激活码）
    if (p === '/api/plan' && req.method === 'POST') {
      const u = settlePlan(auth(req));
      if (!u) return send(res, 401, { error: '未登录' });
      const { plan } = await readBody(req);
      if (!PLANS[plan]) return send(res, 400, { error: '无效套餐' });
      if (!isAdmin(req, url) && plan !== 'free') {
        return send(res, 402, { error: '付费套餐需使用激活码开通，请点击「兑换激活码」' });
      }
      u.plan = plan;
      u.planExpireAt = plan === 'free' ? null : Date.now() + PLANS[plan].days * 86400000;
      saveDB(db);
      return send(res, 200, { ok: true, plan, planName: PLANS[plan].name });
    }

    // 行业拆解
    if (p === '/api/analyze' && req.method === 'POST') {
      const u = settlePlan(auth(req));
      if (!u) return send(res, 401, { error: '未登录' });
      const { target, resources = '' } = await readBody(req);
      const tk = (target || '').trim();
      if (tk.length < 2) return send(res, 400, { error: '请输入具体的行业、产品或竞品名称' });
      const plan = PLANS[u.plan];
      const used = usedThisMonth(u.id);
      const credits = u.credits || 0;
      const byokOn = !!(u.byok && u.byok.enc);
      // 自带 Key 的用户，token 由他自己付费，不消耗站内额度与次卡
      const useCredit = !byokOn && used >= plan.quota && credits > 0;   // 先用会月底清零的额度，再用不过期的次卡
      if (!byokOn && !useCredit && used >= plan.quota) {
        return send(res, 429, { error: credits > 0 ? '本月额度已用完，且次卡余额为 0' : `本月额度已用完（${plan.name} ${plan.quota} 份/月）。可以绑定你自己的模型 Key 免费继续，或者花 39 元买 3 份次卡（次卡不过期、导出无水印）`, canBindKey: true });
      }
      if (byokOn && !rateOk(u.id)) {
        return send(res, 429, { error: '生成太频繁了，歇一分钟再来（自带 Key 也做了基础限流，防止误刷）' });
      }

      const prompt = tk + (resources ? `\n补充资源：${resources}` : '');
      let markdown, mode, engine = 'template';
      if (byokOn) {
        try {
          markdown = await callModel(prompt, { apiKey: decBYOK(u.byok.enc), baseUrl: u.byok.baseUrl, model: u.byok.model });
          mode = 'llm'; engine = 'byok';
        } catch (e) {
          // 自带 Key 失败：能降级就降级，降级则按站内额度计费，不占用户便宜
          if (API_KEY) {
            try {
              markdown = await callModel(prompt);
              mode = 'llm'; engine = 'site';
              markdown += `\n\n> 你绑定的账号额度调用失败（${e.message}），本次已用站内引擎生成。`;
            } catch (e2) {
              markdown = buildTemplateReport(tk) + `\n\n> 你的账号额度调用失败：${e.message}；站内引擎也失败：${e2.message}`;
              mode = 'template-fallback'; engine = 'template';
            }
          } else {
            markdown = buildTemplateReport(tk) + `\n\n> 你的账号额度调用失败：${e.message}`;
            mode = 'template'; engine = 'template';
          }
        }
      } else if (API_KEY) {
        try { markdown = await callModel(prompt); mode = 'llm'; engine = 'site'; }
        catch (e) {
          markdown = buildTemplateReport(tk) + `\n\n> 模型调用失败已降级：${e.message}`;
          mode = 'template-fallback'; engine = 'template';
        }
      } else {
        markdown = buildTemplateReport(tk); mode = 'template';
      }

      const proj = { id: uid('p_'), userId: u.id, target: tk, resources, mode, engine, markdown, createdAt: Date.now(), plan: u.plan, paid: useCredit || !plan.watermark };
      db.projects.push(proj);
      if (engine !== 'byok') {
        if (useCredit) u.credits = credits - 1;
        else db.usage[`${u.id}:${month()}`] = used + 1;
      }
      saveDB(db);
      return send(res, 200, { project: proj, credits: u.credits || 0, engine, quota: { used: engine === 'byok' ? used : (useCredit ? used : used + 1), limit: plan.quota === Infinity ? null : plan.quota } });
    }

    // 项目库
    if (p === '/api/projects' && req.method === 'GET') {
      const u = auth(req);
      if (!u) return send(res, 401, { error: '未登录' });
      const list = db.projects.filter(x => x.userId === u.id)
        .sort((a, b) => b.createdAt - a.createdAt)
        .map(({ markdown, ...rest }) => rest);
      return send(res, 200, { projects: list });
    }

    // 单项目
    if (p.startsWith('/api/projects/') && req.method === 'GET') {
      const u = auth(req);
      if (!u) return send(res, 401, { error: '未登录' });
      const id = p.split('/').pop();
      const proj = db.projects.find(x => x.id === id && x.userId === u.id);
      if (!proj) return send(res, 404, { error: '项目不存在' });
      return send(res, 200, { project: proj });
    }

    // 分享：生成/获取公开链接
    if (p.startsWith('/api/projects/') && p.endsWith('/share') && req.method === 'POST') {
      const u = auth(req);
      if (!u) return send(res, 401, { error: '未登录' });
      const id = p.split('/')[3];
      const proj = db.projects.find(x => x.id === id && x.userId === u.id);
      if (!proj) return send(res, 404, { error: '项目不存在' });
      if (!proj.shareId) {
        let sid;
        do { sid = crypto.randomBytes(5).toString('hex'); } while (db.projects.some(x => x.shareId === sid));
        proj.shareId = sid;
        saveDB(db);
      }
      return send(res, 200, { ok: true, shareId: proj.shareId, path: `/s/${proj.shareId}` });
    }

    // 分享：关闭公开链接
    if (p.startsWith('/api/projects/') && p.endsWith('/share') && req.method === 'DELETE') {
      const u = auth(req);
      if (!u) return send(res, 401, { error: '未登录' });
      const id = p.split('/')[3];
      const proj = db.projects.find(x => x.id === id && x.userId === u.id);
      if (!proj) return send(res, 404, { error: '项目不存在' });
      proj.shareId = null;
      saveDB(db);
      return send(res, 200, { ok: true });
    }

    // 导出
    if (p === '/api/export' && req.method === 'POST') {
      const u = auth(req);
      if (!u) return send(res, 401, { error: '未登录' });
      const { projectId, format = 'md' } = await readBody(req);
      const proj = db.projects.find(x => x.id === projectId && x.userId === u.id);
      if (!proj) return send(res, 404, { error: '项目不存在' });
      const plan = PLANS[u.plan];
      const stamp = new Date().toISOString().slice(0, 10);
      const base = `${proj.target.replace(/[\\/:*?"<>|]/g, '_')}_${stamp}`;
      const mark = (proj.paid || !plan.watermark) ? '' : `\n\n---\n本报告为体验版输出（带水印）。想要无水印导出和永久归档，39 元买 3 份次卡。\n`;
      const md = proj.markdown + mark;
      let fname;
      if (format === 'html' || format === 'doc') {
        const html = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>${proj.target} 拆解报告</title>
<style>body{font-family:"Microsoft YaHei",system-ui;max-width:820px;margin:40px auto;line-height:1.75;color:#1a1a1a}h1{border-bottom:3px solid #c62828;padding-bottom:10px}h2{margin-top:28px;border-left:4px solid #c62828;padding-left:10px}table{border-collapse:collapse;width:100%;margin:12px 0;font-size:14px}td,th{border:1px solid #ddd;padding:8px;text-align:left}th{background:#f5f1e8}blockquote{border-left:3px solid #999;color:#666;margin:12px 0;padding:6px 12px;background:#faf8f4}</style>
</head><body>${mdToHtml(md)}</body></html>`;
        fname = format === 'doc' ? `${base}.doc` : `${base}.html`;
        fs.writeFileSync(path.join(OUT_DIR, fname), html, 'utf8');
      } else {
        fname = `${base}.md`;
        fs.writeFileSync(path.join(OUT_DIR, fname), md, 'utf8');
      }
      return send(res, 200, { url: `/output/${encodeURIComponent(fname)}`, filename: fname });
    }

    return send(res, 404, { error: 'Not Found' });
  } catch (e) {
    return send(res, 500, { error: e.message });
  }
});

// 极简 Markdown -> HTML（够导出用）
function mdToHtml(md) {
  const esc = s => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const lines = md.split('\n');
  let out = '', inTable = false, inList = false;
  const inline = s => esc(s).replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>').replace(/`(.+?)`/g, '<code>$1</code>');
  for (const raw of lines) {
    const line = raw.trimEnd();
    if (/^\|/.test(line)) {
      const cells = line.replace(/^\||\|$/g, '').split('|').map(c => c.trim());
      if (/^[\s|:-]+$/.test(line)) continue;
      if (!inTable) { out += '<table>'; inTable = true; }
      const tag = out.endsWith('<table>') ? 'th' : 'td';
      out += '<tr>' + cells.map(c => `<${tag}>${inline(c)}</${tag}>`).join('') + '</tr>';
      continue;
    }
    if (inTable) { out += '</table>'; inTable = false; }
    if (/^-\s+/.test(line)) {
      if (!inList) { out += '<ul>'; inList = true; }
      out += `<li>${inline(line.replace(/^-\s+/, ''))}</li>`; continue;
    }
    if (inList) { out += '</ul>'; inList = false; }
    const h = line.match(/^(#{1,4})\s+(.*)$/);
    if (h) { out += `<h${h[1].length}>${inline(h[2])}</h${h[1].length}>`; continue; }
    if (/^>\s?/.test(line)) { out += `<blockquote>${inline(line.replace(/^>\s?/, ''))}</blockquote>`; continue; }
    if (/^---+$/.test(line)) { out += '<hr>'; continue; }
    if (line) out += `<p>${inline(line)}</p>`;
  }
  if (inTable) out += '</table>';
  if (inList) out += '</ul>';
  return out;
}

const escapeHtml = (s) => String(s == null ? '' : s)
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;').replace(/'/g, '&#39;');

// 公开只读分享页：不登录即可看，用于把报告发给客户/合伙人
function renderSharePage(proj) {
  const plan = PLANS[proj.plan] || PLANS.free;
  const paid = proj.paid || !plan.watermark;
  const wm = paid ? '' : '<div class="wm">本报告为体验版输出（带水印）。想要无水印版本和永久归档，见页面底部。</div>';
  const title = `${proj.target} · 行业拆解报告`;
  const date = new Date(proj.createdAt).toISOString().slice(0, 10);
  const words = Math.max(1, Math.round(String(proj.markdown || '').length / 1000));
  return `<!doctype html>
<html lang="zh-CN"><head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escapeHtml(title)}</title>
<meta name="description" content="${escapeHtml(proj.target)} 的八段行业拆解：谁在赚钱、从哪切、要多少钱、怎么验证。">
<meta property="og:title" content="${escapeHtml(title)}">
<meta property="og:description" content="八段拆解 · 谁在赚钱 / 从哪切 / 要多少钱 / 怎么验证">
<style>
:root{--red:#c62828;--ink:#141414;--paper:#f5f1e8;--line:#d8d2c4;--muted:#6f6a60}
*{box-sizing:border-box;margin:0;padding:0}
body{font-family:"Inter","Microsoft YaHei",system-ui,sans-serif;background:var(--paper);color:var(--ink);line-height:1.75;-webkit-font-smoothing:antialiased}
.wrap{max-width:800px;margin:0 auto;padding:0 22px}
header{border-bottom:1px solid var(--line);background:var(--paper);position:sticky;top:0;z-index:9}
.hd{display:flex;align-items:center;justify-content:space-between;height:58px;max-width:800px;margin:0 auto;padding:0 22px}
.logo{font-weight:800;font-size:15px;display:flex;align-items:center;gap:8px;letter-spacing:-.3px}
.logo i{width:9px;height:9px;background:var(--red);display:block}
.hd a{font-size:12.5px;color:var(--red);text-decoration:none;font-weight:700;border-bottom:1px solid rgba(198,40,40,.35);padding-bottom:1px}
.head{padding:38px 0 22px}
.head .k{font-size:11px;letter-spacing:2px;color:var(--muted);text-transform:uppercase}
.head h1{font-size:34px;line-height:1.18;letter-spacing:-1px;font-weight:850;margin-top:8px}
.head .meta{font-size:12.5px;color:var(--muted);margin-top:10px}
.wm{background:#fff6e5;border-left:3px solid #e0a100;padding:11px 14px;font-size:12.5px;color:#6b5000;margin-bottom:16px}
.report{background:#fff;border:1px solid var(--line);padding:34px 34px 28px;margin-bottom:26px}
.report h1{font-size:23px;letter-spacing:-.5px;border-bottom:3px solid var(--red);padding-bottom:10px;margin:0 0 18px}
.report h2{font-size:16.5px;margin:26px 0 9px;border-left:4px solid var(--red);padding-left:9px}
.report h3{font-size:14.5px;margin:18px 0 7px}
.report h4{font-size:13.5px;margin:14px 0 6px;color:#333}
.report p{margin:8px 0;font-size:14px}
.report ul{margin:8px 0 8px 20px;font-size:14px}
.report li{margin:3px 0}
.report blockquote{border-left:3px solid #c9c2b3;color:#5d574d;margin:12px 0;padding:6px 14px;background:#faf8f3;font-size:13.5px}
.report strong{font-weight:750}
.report hr{border:0;border-top:1px solid var(--line);margin:20px 0}
.report table{border-collapse:collapse;width:100%;margin:12px 0;font-size:13.5px;display:block;overflow-x:auto;white-space:nowrap}
.report th,.report td{border:1px solid var(--line);padding:8px 10px;text-align:left}
.report th{background:#f7f3e9;font-weight:700}
.foot{background:#141414;color:#f5f1e8;padding:26px 24px;margin-bottom:40px}
.foot .t{font-size:16px;font-weight:800;letter-spacing:-.3px}
.foot .d{font-size:13px;color:#b9b3a8;margin-top:8px;line-height:1.7}
.foot a{display:inline-block;margin-top:16px;background:var(--red);color:#fff;text-decoration:none;padding:11px 20px;font-size:13.5px;font-weight:700}
.by{font-size:11.5px;color:var(--muted);text-align:center;padding-bottom:34px}
@media(max-width:640px){
  .head h1{font-size:25px}
  .report{padding:22px 16px}
  .report h1{font-size:19px}
  .hd a{font-size:11.5px}
  .report table{display:table;white-space:normal;font-size:12.5px;width:100%}
  .report th,.report td{padding:6px 7px;word-break:break-word}
}
</style>
</head><body>
<header><div class="hd"><div class="logo"><i></i>AI 行业拆解工作台</div><a href="/">我也拆一个 →</a></div></header>
<main class="wrap">
  <div class="head">
    <div class="k">行业拆解报告</div>
    <h1>${escapeHtml(proj.target)}</h1>
    <div class="meta">生成于 ${date} · 八段结构 · 约 ${words} 千字${proj.engine === 'manual' ? ' · 网页版协作生成' : ''}</div>
  </div>
  ${wm}
  <article class="report">${mdToHtml(String(proj.markdown || ''))}</article>
  <div class="foot">
    <div class="t">想要一份属于你自己生意的拆解？</div>
    <div class="d">把行业、预算、几个人干告诉我，90 秒出一份同样结构的报告。<br>数据查不到的地方会标「待人工核验」，不拿假数字充数。</div>
    <a href="/">去看看 →</a>
  </div>
  <div class="by">本报告由 AI 生成，数据存在滞后，不构成投资、签约依据。</div>
</main>
</body></html>`;
}

initDB().finally(() => {
  server.listen(PORT, () => {
    console.log(`[SRS] http://localhost:${PORT}`);
    console.log(`[SRS] 引擎: ${API_KEY ? 'LLM 已接入 ' + MODEL : '框架模式（未配置密钥，可正常运行）'}`);
    console.log(`[SRS] 套餐: ${Object.entries(PLANS).map(([k, v]) => `${v.name} ${v.price}元/${v.quota === Infinity ? '不限' : v.quota + '份'}`).join(' | ')}`);
  });
});