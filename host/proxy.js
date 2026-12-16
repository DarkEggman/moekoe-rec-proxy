/**
 * MoeKoe Music 推荐增强代理 —— v2（口味感知）
 * ------------------------------------------------------------------
 * v1 的问题：混了 18 个风格批次，纯随机采样，把「因人而异」的个性
 *             化信号彻底冲掉了 —— 歌变多了，但不对味。
 * v2 的做法：把酷狗自己的原版每日推荐当作「口味基准」，
 *             其余歌曲按和基准的风格相似度加权采样，
 *             再用你实际播放过的歌反向加强画像。
 *
 * 算法：每首歌打分
 *   score = 0.65 * tag 余弦相似度(歌, 口味画像)     ← 主信号
 *         + 0.25 * 歌手命中
 *         + 0.10 * 语言匹配
 *         + 0.30 * (来自同歌手扩源)                  ← 保证精准扩源不亏
 *   tag 权重用 IDF：像「蝰蛇全景声」这种人人都有、毫无区分度的标签
 *   会被自动压到最低，「网络流行 / 抒情伤怀」这类才有发言权。
 *
 * 选歌：40% 直接给原版推荐里的歌（熟悉且准），
 *       60% 从 score >= minScore 的候选里按 softmax 温度采样（新鲜但同口味）。
 *
 * 另外仍然保留：每次请求换一批、最近 7 天不重复、同歌手最多 2 首。
 * ------------------------------------------------------------------
 */

const http = require('http');
const fs = require('fs');
const path = require('path');

const ROOT = __dirname;

// 被 MoeKoe 作为 native host 托管时，stdout 必须保持干净：
// MoeKoe 会把 stdout 当 JSON Lines 解析，非 JSON 内容会刷进它的警告日志。
const NATIVE_HOST = process.argv.includes('--native-host');

// ============================ 配置 ============================
const CONFIG = {
  port: 6530,
  upstreamPorts: [6520, 6521, 3000],
  upstreamHost: '127.0.0.1',

  dailyCount: 30,
  cardCount: 30,

  // true = 每次请求都推进一轮（刷新即换歌）
  // false = 同一天内固定，只跨天变化
  rotateOnEachRequest: true,

  recentDays: 7,
  // 每批里同一位歌手最多几首（1 = 绝不扎堆）
  maxPerSinger: 1,

  // 「原版推荐」的歌用更短的冷却窗口：它们是精准的核心，
  // 跟其它歌一样压 7 天的话，连着刷几次就再也出不来了
  seedRecentDays: 1,

  // ===================== 口味算法 =====================
  tasteAware: true,

  // 每批里「原版推荐」的歌占多少。
  // 酷狗的推荐是拿你账号行为算出来的，比任何自建混池都准，所以给足配额。
  seedRatio: 0.55,

  // ===================== 精选模式 =====================
  // false = 以酷狗推荐为主体，风格批次做补充（推荐）
  // true  = 只用收藏歌手的作品（太窄，会失去发现感）
  curatedOnly: false,
  curatedArtistTopN: 40,
  curatedMinPool: 80,
  // 池子低于这个数就当构建失败，不缓存（避免"空池被缓存一整天"）
  minPoolSize: 30,
  // 你听的是《伯虎说》原版，而推荐里塞的是《伯虎说DJ (remix0.9)》。
  // 这里把「改编/魔改」类直接挡在池子外。
  filterJunk: true,
  // 连普通括号后缀（「(我不爱无聊人间)」「(重生版)」）也一并挡掉
  strictTitle: true,
  // 标签命中即丢弃（"电音/夜店"没放进来：它们本身是正常风格，你收藏里就有）
  junkTagPattern: /未细分DJ|\bDJ\b|Remix|抖音|快手|车载|广场舞|喊麦|高燃|硬曲|电摇|蹦迪|慢摇|抖腿|重低音/i,
  // 歌手名：只匹配独立前缀（DJ小栖、MC王子文）。
  // 不能匹配任意含 dj 的名字 —— Django Reinhardt 会被误杀。
  junkArtistPattern: /^(dj|mc)(?![a-z])|^various\s*artists|^群星$|喊麦/i,
  // 标题里的"歌单式"垃圾词 + 裸 DJ/MC。
  // 不要放"催眠"：王菲有首歌就叫《催眠》。
  junkWordPattern: /\bDJ\b|\bMC\b|^DJ|^MC|重低音|低音炮|顶级|重量级|毁灭性|空灵|绝美|超燃|高燃|硬曲|必听|私藏|车载|助眠|慢摇|夜店|蹦迪|嗨曲|串烧|BGM|喊麦/i,
  // 只有出现在括号里、或 "- xxx" 后缀里的改编词才算（避免误杀 DJ Got Us Fallin' In Love 这种原名）
  junkVersionPattern: /[（(\[【][^）)\]】]*(dj|remix|高燃|硬曲|电摇|蹦迪|慢摇|抖腿|喊麦|广场舞|车载|3d|环绕|氛围版|释怀版|压迫感|节奏版|降速|加速|降调|升调|变速|变奏|串烧|伴奏|纯享|片段|铃声)[^）)\]】]*[）)\]】]|\s*[-—–]\s*(dj|remix|高燃|车载)[^-—–]*$/i,

  // 低于这个分数不进候选池。0.30 ≈ 「国语 + 流行」级别的匹配度，
  // 能把边界上的外语/爵士/纯音乐挡在外面
  minScore: 0.30,

  // softmax 温度。越小越集中在最高分，越大越随机（0.5 以上就开始发散）
  temperature: 0.32,

  // 用原版推荐里的歌手去拉他们的其它歌（精准扩源）
  artistExpansion: true,
  // 扩源：把每位歌手的作品多拉一些（pagesize 支持到 100），
  // 否则大牌歌手只拿到第一页 30 首，翻来覆去就那几首。
  artistTopN: 40,
  artistPerPage: 100,

  // 探索配额：每批留这个比例给「没收藏过、但风格匹配」的歌手，
  // 避免只推收藏歌手造成信息茧房。
  exploreRatio: 0.15,

  // 收藏变化后是否自动重建池子（每 5 分钟最多查一次）
  autoRefreshOnLiked: true,

  // 30 秒内切歌算「跳过」→ 负反馈，降权
  skipMs: 30000,

  // 你实际播放过的歌，在画像里占多少权重。
  // 低是因为「请求过播放地址」不等于「听了、喜欢了」——
  // 重试、预加载、试听后切歌都会触发。
  playedWeight: 0.15,
  seedWeight: 1.0,
  playedKeep: 400,       // 最多记多少条播放记录

  // 每天第一次启动要重建池子（约 20~40 秒）。这段时间里的请求
  // 最多等这么久就拿原版结果透传，避免客户端首页卡空白
  firstLoadWaitMs: 6000,

  // 参与混池的风格批次
  styleTags: [
    'S0',  // 华语流行
    'S2',  // 国风
    'S3',  // 电子
    'S4',  // 嘻哈
    'S5',  // 民谣
    'S6',  // 爵士
    'S7',  // R&B
    'S8',  // 乡村
    'S9',  // DJ
    'S10', // ACG
    'S11', // 摇滚
    'S12', // 古典乐
    'S15', // 粤语流行
    'S16', // 韩语流行
    'S17', // 日语流行
    'S18', // 英语流行
    'S19', // 网络流行
    'S20', // 纯音乐
  ],
};

// 卡片主题对应的风格批次（只用于给卡片组选候选，不决定画像）
const CARD_TAGS = {
  1: null,
  2: ['S0', 'S5', 'S15', 'S12'],
  3: ['S19', 'S0', 'S7'],
  4: ['S2', 'S3', 'S4', 'S6', 'S9', 'S20'],
  6: ['S18', 'S17', 'S16', 'S7', 'S8'],
};

const JSON_HEADERS = { 'content-type': 'application/json; charset=utf-8' };

// ============================ 基础工具 ============================
const STATE_FILE = path.join(ROOT, 'state.json');
const RUN_LOG = path.join(ROOT, 'proxy-run.log');

function log(...a) {
  const line = [new Date().toLocaleTimeString('zh-CN'), ...a].join(' ');
  if (!NATIVE_HOST) console.log(line);
  try {
    if (fs.existsSync(RUN_LOG) && fs.statSync(RUN_LOG).size > 2 * 1024 * 1024) fs.writeFileSync(RUN_LOG, '');
    fs.appendFileSync(RUN_LOG, line + '\n');
  } catch { /* 忽略 */ }
}

function todayStr() {
  const d = new Date();
  const p = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}`;
}

function fnv1a(str) {
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

function mulberry32(a) {
  return function () {
    a |= 0; a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function shuffle(arr, rnd) {
  const a = arr.slice();
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(rnd() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

function readJSON(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}
function writeJSON(file, obj) {
  const tmp = file + '.tmp';
  try {
    fs.writeFileSync(tmp, JSON.stringify(obj), 'utf8');
    fs.renameSync(tmp, file);
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch { /* 忽略 */ }
    log('写文件失败:', file, e.message);
  }
}

function tagNames(s) {
  const raw = s?.tags;
  const arr = Array.isArray(raw) ? raw : (raw && typeof raw === 'object' ? [raw] : []);
  return arr.map(t => t?.tag_name).filter(Boolean);
}

function artistNames(s) {
  // 各接口的 singerinfo 不保证是数组（有的是单个对象），这里统一容错
  const raw = s?.singerinfo;
  const arr = Array.isArray(raw) ? raw : (raw && typeof raw === 'object' ? [raw] : []);
  const names = arr.map(a => a?.name).filter(Boolean);
  if (names.length) return names;
  return String(s?.author_name || '').split(/[、,&／/]+/).map(x => x.trim()).filter(Boolean);
}

/**
 * 任何括号后缀都不要 —— 这是用户的明确要求。
 * 「错过的情人 (粤语版)」「昨夜风今宵月 (我不爱无聊人间)」「老男孩 (重生版)」
 * 这类不管括号里是一句歌词还是"XX版"，一律不进推荐。
 * 唯一放行的是 feat. / ft. / with 这种合作标注。
 */
/**
 * 标题过滤：只砍「改编版」和「括号里那句歌词」，不再一刀切。
 *
 * 砍掉的：  老男孩 (重生版) / 错过的情人 (粤语版) / 春庭雪 (DJ默涵版)
 *           昨夜风今宵月 (我不爱无聊人间)   ← 括号里是 8 个汉字，像歌词
 *           伯虎说 (feat.唐伯虎Annie)(无鼠...) ← 省略号 = 片段
 * 保留的：  你是对的人 / Hello (feat. Adele) / 孤勇者 (Live) / 年轮说
 *
 * 早先「任何括号都杀」把酷狗 30 首推荐里的 24 首全砍了，
 * 剩下的标签画像只剩几首歌，才导致后面越推越歪。
 */
const PAREN_RE = /[（(\[【]([^）)\]】]*)[）)\]】]/g;
// 放行：合作标注、现场版、OST 标注
const ALLOW_PAREN = /^(feat\b|ft\b|with\b|prod\b|live|ost|theme|from\b|original|acoustic|instrumental|demo|edit)/i;
// 改编版特征
const VERSION_WORD = /版|remix|mix|降速|加速|降调|升调|变调|调速|伴奏|纯享|片段|铃声|dj/i;

function hasBadSuffix(title) {
  const t = String(title || '');
  if (!/[（(\[【]/.test(t)) return false;

  // 主歌名（去掉括号部分）是不是中文歌
  const main = t.replace(/[（(\[【][^）)\]】]*[）)\]】]/g, '');
  const mainHasCJK = /[\u4e00-\u9fa5]/.test(main);

  PAREN_RE.lastIndex = 0;
  let m;
  while ((m = PAREN_RE.exec(t)) !== null) {
    const inner = (m[1] || '').trim();
    if (!inner) continue;
    if (ALLOW_PAREN.test(inner)) continue;
    if (VERSION_WORD.test(inner)) return true;          // XX版 / DJ / remix / 伴奏
    if (/\.{2,}|…/.test(inner)) return true;            // 省略号 = 片段
    const cn = inner.replace(/[^\u4e00-\u9fa5]/g, '');
    // 外文歌名 + 中文括号 = 译名/备注（モエチャッカファイア (有点冷淡的鲨鱼娘)），放行。
    // 只有中文歌名后面跟一长串中文，才当歌词砍（昨夜风今宵月 (我不爱无聊人间)）。
    if (mainHasCJK && cn.length >= 6) return true;
  }
  return false;
}

/**
 * 口水歌 / 改编版判定。
 * tag 命中改编类标签、歌名带任何非 feat. 的括号后缀，直接不进池。
 */
/**
 * 口水歌 / 改编版判定。
 * 以下任一命中就整首丢掉：
 *   - 改编类标签（DJ/抖音/车载/喊麦…）
 *   - 歌手名带 DJ/MC/喊麦（DJ小栖、MC王子文）
 *   - 标题里的"歌单式"垃圾词（MIX顶级重低音、重量级毁灭性重低音、空灵绝美女声）
 *   - 任何非 feat. 的括号后缀
 */
function isJunk(s) {
  if (!CONFIG.filterJunk) return false;
  if (CONFIG.junkTagPattern.test(tagNames(s).join('/'))) return true;
  if (bannedTags.length && tagNames(s).some(t => bannedTags.includes(t))) return true;

  const artist = String(s.author_name || '') || artistNames(s).join('、');
  if (CONFIG.junkArtistPattern.test(artist)) return true;

  const title = String(s.songname || s.ori_audio_name || '');
  if (CONFIG.junkWordPattern.test(title)) return true;
  if (bannedTitleRe && bannedTitleRe.test(title)) return true;

  // 严格模式：任何非 feat. 的括号后缀都不要
  if (CONFIG.strictTitle) return hasBadSuffix(title);

  return CONFIG.junkVersionPattern.test(title);
}

/**
 * 把「歌名 (DJ版)」「歌名 (0.9降速版)」「歌名 - Live」这类变体归一，
 * 用来避免同一首歌的多个版本挤进同一批推荐。
 */
function baseTitle(s) {
  const name = typeof s === 'string'
    ? s
    : (s?.ori_audio_name || s?.songname || s?.audio_name || '');
  return String(name)
    .replace(/[（(\[【][^）)\]】]*[）)\]】]/g, '')
    .replace(/\s*[-—–]\s*(dj|降速|加速|remix|live|伴奏|纯享|片段|版|版).*$/i, '')
    .replace(/\s+/g, '')
    .toLowerCase()
    .trim();
}

// ============================ 状态 ============================
let state = readJSON(STATE_FILE, { used: {}, round: {}, history: [], played: [] });
state.used = state.used || {};
state.round = state.round || {};
state.history = state.history || [];
state.played = state.played || [];

function saveState() {
  const keep = CONFIG.recentDays + 3;
  const days = new Set();
  const d = new Date();
  const p = n => String(n).padStart(2, '0');
  for (let i = 0; i < keep; i++) {
    days.add(`${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}`);
    d.setDate(d.getDate() - 1);
  }
  state.history = (state.history || []).filter(h => days.has(h.day));
  for (const key of Object.keys(state.used || {})) {
    for (const day of Object.keys(state.used[key])) {
      if (!days.has(day)) delete state.used[key][day];
    }
  }
  writeJSON(STATE_FILE, state);
}

function recentHashes() {
  // 严格按 recentDays 过滤（早先这里合并了 saveState 保留的 10 天，
  // 导致「7 天」实际是 10 天）
  return recentHashesDays(CONFIG.recentDays);
}

/** 只统计最近 N 天内推过的歌（用于「原版基准」这种不能压太久的歌） */
function recentHashesDays(days) {
  const p = n => String(n).padStart(2, '0');
  const keep = new Set();
  const d = new Date();
  for (let i = 0; i < days; i++) {
    keep.add(`${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}`);
    d.setDate(d.getDate() - 1);
  }
  const set = new Set();
  for (const h of state.history || []) {
    if (!keep.has(h.day)) continue;
    for (const hash of h.hashes || []) set.add(hash);
  }
  return set;
}

/** 记录用户真实播放过的歌（隐式正反馈） */
function recordPlayed(hash) {
  if (!hash || typeof hash !== 'string' || hash.length < 8) return;
  const now = Date.now();
  const prev = state.played[0];

  // 负反馈：上一首在 30 秒内就被切走，说明不想听。
  // 「请求播放地址」本身不等于喜欢（重试/预加载都会触发），
  // 但「很快就换掉」是个可信的"不喜欢"信号。
  if (prev && prev.hash !== hash && now - prev.ts < CONFIG.skipMs) {
    state.skipped = state.skipped || [];
    if (!state.skipped.includes(prev.hash)) {
      state.skipped.unshift(prev.hash);
      if (state.skipped.length > 300) state.skipped.length = 300;
    }
  }

  if (prev?.hash === hash) return;
  state.played.unshift({ hash, ts: now });
  if (state.played.length > CONFIG.playedKeep) state.played.length = CONFIG.playedKeep;
  saveState();
}

// ============================ 上游请求 ============================
let UPSTREAM = null;
let upstreamDownUntil = 0;

// 客户端每次请求都会带完整登录态（token/userid/dfid…），
// 代理顺手记下来并落盘，重启后不用等客户端请求就能读收藏。
let lastAuth = null;
const AUTH_FILE = path.join(ROOT, 'auth.json');
{
  const saved = readJSON(AUTH_FILE, null);
  if (saved?.auth) lastAuth = saved.auth;
}

function rememberAuth(auth) {
  if (!auth || auth === lastAuth) return;
  const prevUid = userIdFromAuth(lastAuth);
  const newUid = userIdFromAuth(auth);
  lastAuth = auth;
  try { writeJSON(AUTH_FILE, { auth, at: Date.now() }); } catch { /* 忽略 */ }

  // 换账号：旧账号的收藏、去重记录、跳过记录全部作废，
  // 否则新账号会继承上一个账号的口味（跨账号污染）
  if (prevUid && newUid && prevUid !== newUid) {
    log(`账号切换 ${prevUid} → ${newUid}，清空旧账号的画像数据`);
    state.used = {};
    state.round = {};
    state.history = [];
    state.played = [];
    state.skipped = [];
    state.seedCache = null;
    state.likedSig = null;
    saveState();
    poolCache = null;
    poolBuilding = null;
    profileCache = null;
    try { fs.unlinkSync(poolFile()); } catch { /* 可能不存在 */ }
  }
}

/**
 * 从登录态里抠出 userid。
 *
 * 这是整套东西最关键的一处：酷狗的 /everyday/recommend 只认 ?userid= 参数，
 * Authorization 头它完全无视（实测带/不带返回一模一样）。
 * 不传 userid 拿到的是「通用投放」——网络流行、DJ、地方宣传歌那种；
 * 传了 userid 才是真正按你账号算的推荐（交集为 0，完全是另一批歌）。
 */
function userIdFromAuth(auth) {
  const m = /userid=(\d+)/.exec(auth || '');
  return m ? m[1] : null;
}

/** 给上游路径补上 userid，让它返回个性化结果 */
function withUser(pathAndQuery) {
  const uid = userIdFromAuth(lastAuth);
  if (!uid) return pathAndQuery;
  if (/[?&]userid=/.test(pathAndQuery)) return pathAndQuery;
  return pathAndQuery + (pathAndQuery.includes('?') ? '&' : '?') + 'userid=' + uid;
}

function detectUpstream(perTryTimeout = 4000) {
  return new Promise(resolve => {
    let i = 0;
    const tryNext = () => {
      if (i >= CONFIG.upstreamPorts.length) return resolve(null);
      const port = CONFIG.upstreamPorts[i++];
      const req = http.get({ host: CONFIG.upstreamHost, port, path: '/everyday/recommend', timeout: perTryTimeout }, res => {
        res.resume();
        if (res.statusCode === 200) {
          UPSTREAM = `http://${CONFIG.upstreamHost}:${port}`;
          resolve(UPSTREAM);
        } else tryNext();
      });
      req.on('error', tryNext);
      req.on('timeout', () => { req.destroy(); tryNext(); });
    };
    tryNext();
  });
}

async function ensureUpstream(waitMs = 9000) {
  if (UPSTREAM) return UPSTREAM;
  if (Date.now() < upstreamDownUntil) {
    throw new Error('上游 API 暂不可用（MoeKoe Music 还没启动？）');
  }
  const deadline = Date.now() + waitMs;
  let first = true;
  while (true) {
    const u = await detectUpstream(first ? 2500 : 1200);
    first = false;
    if (u) { upstreamDownUntil = 0; log('上游 API 已连接：', u); return u; }
    if (Date.now() + 1200 > deadline) break;
    await sleep(600);
  }
  upstreamDownUntil = Date.now() + 10000;
  throw new Error('上游 API 暂不可用（MoeKoe Music 还没启动？）');
}

function requestUpstream(pathAndQuery, opts = {}) {
  const { method = 'GET', headers = {}, body = null } = opts;
  return new Promise((resolve, reject) => {
    if (!UPSTREAM) return reject(new Error('上游未就绪'));
    const u = new URL(pathAndQuery, UPSTREAM);
    const h = { ...headers };
    h['accept-encoding'] = 'identity';
    if (body) h['content-length'] = Buffer.byteLength(body);
    const req = http.request({
      host: u.hostname, port: u.port, path: u.pathname + u.search,
      method, headers: h, timeout: 25000,
    }, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on('error', reject);
    req.on('timeout', () => req.destroy(new Error('上游超时')));
    if (body) req.write(body);
    req.end();
  });
}

async function getJSON(pathAndQuery) {
  const p = withUser(pathAndQuery);
  try {
    const r = await requestUpstream(p);
    return JSON.parse(r.body.toString('utf8'));
  } catch (e) {
    log('  拉取失败:', p, e.message);
    return null;
  }
}

/** 带上用户登录态请求上游 */
async function getJSONAuth(pathAndQuery, auth = lastAuth) {
  if (!auth) return null;
  try {
    const r = await requestUpstream(pathAndQuery, { headers: { Authorization: auth } });
    return JSON.parse(r.body.toString('utf8'));
  } catch (e) {
    log('  拉取失败(需登录):', pathAndQuery, e.message);
    return null;
  }
}

// ============================ 你的收藏 ============================
/** 把「歌单内歌曲」结构映射成客户端认识的形状 */
function normalizeLikedSong(raw) {
  if (!raw?.hash || !raw?.name) return null;
  const singers = (raw.singerinfo || []).map(a => a.name).filter(Boolean);
  const full = String(raw.name);
  // name 是 "歌手 - 歌名" 的完整形式，按歌手名精确剥离前缀
  let title = full;
  const bySinger = singers.length ? singers.join('、') + ' - ' : '';
  if (bySinger && full.startsWith(bySinger)) {
    title = full.slice(bySinger.length);
  } else {
    const i = full.indexOf(' - ');
    if (i > 0) title = full.slice(i + 3);
  }
  const cover = raw.trans_param?.union_cover || raw.cover || '';
  if (!cover) return null;
  const author = singers.join('、') || '';
  return {
    hash: raw.hash,
    songid: raw.audio_id,
    songname: title,
    ori_audio_name: title,
    official_songname: title,
    filename: full,
    author_name: author,
    album_name: raw.albuminfo?.name || '',
    time_length: raw.timelen ? Math.round(raw.timelen / 1000) : 0,
    sizable_cover: cover,
    language: raw.language || '',
    singerinfo: (raw.singerinfo || []).map(a => ({ name: a.name, id: String(a.id || '') })),
    collectTime: raw.collecttime || 0,     // 收藏时间（秒），用于时间衰减
    tags: [],
    __source: 'liked',
  };
}

/**
 * 收藏时间衰减：真正的半衰期曲线。
 * w(d) = e^(-ln2 · d / T)，T=120 天：90 天 0.594、120 天 0.5、365 天 0.122。
 * （早先写成 e^(-d/120) 是"时间常数 120 天"，120 天时只有 0.368，与文档不符。）
 */
const DECAY_HALF_LIFE_DAYS = 120;
const DECAY_K = Math.LN2 / DECAY_HALF_LIFE_DAYS;
function timeDecay(ts) {
  if (!ts) return 0.35;                      // 拿不到时间的给个中间值
  const days = Math.max(0, (Date.now() / 1000 - ts) / 86400);
  return Math.exp(-days * DECAY_K);
}

// ============================ 收藏变化检测 ============================
let likedCheckAt = 0;

/**
 * 收藏有变化就重建池子 —— 否则新收藏要等到第二天才进画像。
 * /user/playlist 里「我喜欢」带 update_time 和 count，用这两个当签名。
 * 每 5 分钟最多查一次，避免每个请求都打一遍上游。
 */
async function maybeRefreshForLiked() {
  if (!CONFIG.autoRefreshOnLiked || !lastAuth) return false;
  const now = Date.now();
  if (now - likedCheckAt < 5 * 60 * 1000) return false;
  likedCheckAt = now;

  const pl = await getJSONAuth('/user/playlist?pagesize=100');
  const info = Array.isArray(pl?.data?.info) ? pl.data.info : [];
  if (!info.length) return false;
  const liked = info.find(x => x.name === '我喜欢') || info[0];
  if (!liked) return false;

  const sig = `${liked.m_count ?? liked.count ?? 0}|${liked.update_time ?? 0}`;
  const prev = state.likedSig;

  if (!prev) {                       // 首次只记录基线
    state.likedSig = sig;
    saveState();
    return false;
  }
  if (prev === sig) return false;

  state.likedSig = sig;
  saveState();
  log(`收藏有变化（${prev} → ${sig}），准备重建池子`);
  poolCache = null;
  poolBuilding = null;
  try { fs.unlinkSync(poolFile()); } catch { /* 文件可能不存在 */ }
  return true;
}

const LIKED_CACHE = path.join(ROOT, 'liked-cache.json');

/** 收藏样本落盘：登录态失效时还能沿用上次读到的口味 */
function saveLikedCache(list) {
  try {
    const slim = list.map(s => ({
      hash: s.hash,
      name: s.name,
      language: s.language,
      timelen: s.timelen,
      collecttime: s.collecttime,     // 必须保留：否则缓存回退后时间加权全失效
      albuminfo: s.albuminfo,
      singerinfo: s.singerinfo,
      trans_param: s.trans_param ? { union_cover: s.trans_param.union_cover } : undefined,
      cover: s.cover,
    }));
    writeJSON(LIKED_CACHE, { date: todayStr(), at: Date.now(), list: slim });
  } catch (e) {
    log('  写收藏缓存失败:', e.message);
  }
}

function loadLikedCache() {
  const c = readJSON(LIKED_CACHE, null);
  if (!Array.isArray(c?.list) || !c.list.length) return [];
  return c.list;
}

/**
 * 从「我喜欢」里读歌 —— 这是最准的口味信号。
 * 客户端每次请求都带 Authorization，代理拿到后就能自己去查。
 */
async function fetchLikedSongs() {
  if (!lastAuth) {
    log('  还没拿到登录态，本次不读收藏（打开一次首页后就会自动读到）');
    return [];
  }

  const pl = await getJSONAuth('/user/playlist?pagesize=100');
  const info = Array.isArray(pl?.data?.info) ? pl.data.info : [];
  if (!info.length) {
    log('  拉取歌单列表失败:', JSON.stringify(pl).slice(0, 160));
    return [];
  }

  const liked = info.find(x => x.name === '我喜欢')
    || info.find(x => String(x.name || '').includes('喜欢'))
    || info[0];
  // 必须用 global_collection_id（形如 collection_3_<uid>_2_0），
  // 只传数字 listid 会拿到空列表
  const gid = liked?.global_collection_id || liked?.list_create_gid || liked?.listid;
  if (!gid) return [];
  log(`  「我喜欢」 gid=${gid}，歌曲数=${liked.m_count ?? liked.count ?? '?'}`);

  const out = [];
  const seen = new Set();
  for (let page = 1; page <= 8; page++) {
    const r = await getJSONAuth(`/playlist/track/all?id=${encodeURIComponent(gid)}&page=${page}&pagesize=100`);
    const arr = r?.data?.songs || [];
    if (!arr.length) break;
    for (const s of arr) {
      if (!s?.hash || seen.has(s.hash)) continue;
      seen.add(s.hash);
      out.push(s);
    }
    if (arr.length < 100) break;
  }
  log(`  收藏读取完成：${out.length} 首`);
  return out;
}

// ============================ 口味画像 ============================
let idfCache = null;

/** tag 的 IDF：人人都有、没有区分度的标签会被压到最低 */
function computeIdf(pool) {
  if (idfCache && idfCache.n === pool.count) return idfCache.map;
  const df = new Map();
  for (const h of pool.groups.all) {
    const s = pool.songs[h];
    for (const t of new Set(tagNames(s))) df.set(t, (df.get(t) || 0) + 1);
  }
  const N = pool.groups.all.length || 1;
  const map = new Map();
  for (const [t, c] of df) map.set(t, Math.log((N + 1) / (c + 1)) + 1);
  idfCache = { n: pool.count, map };
  return map;
}

/** 原版每日推荐 —— 必须直连上游，不能用自己生成的列表，否则画像会自我强化漂移 */
async function getSeedHashes() {
  const day = todayStr();
  const uid = userIdFromAuth(lastAuth) || '0';
  // 缓存要绑定 userid：不带 userid 拿到的是「通用投放」，和个性化推荐完全是两批歌
  if (state.seedCache?.date === day && state.seedCache.uid === uid && state.seedCache.hashes?.length) {
    return state.seedCache.hashes;
  }
  const j = await getJSON('/everyday/recommend');
  const list = j?.data?.song_list || [];
  const hashes = list.map(s => s.hash).filter(Boolean);
  if (hashes.length) {
    state.seedCache = { date: day, uid, hashes };
    saveState();
    log(`  口味基准已刷新：原版每日推荐 ${hashes.length} 首（userid=${uid}）`);
  }
  return hashes;
}

let profileCache = null;

async function getTasteProfile(pool, force = false) {
  if (!force && profileCache && profileCache.day === todayStr() && profileCache.poolN === pool.count) {
    return profileCache;
  }

  const idf = computeIdf(pool);
  const seedHashes = await getSeedHashes();
  const seeds = seedHashes.map(h => pool.songs[h]).filter(Boolean);

  // ---------- 歌手标签质心 ----------
  // 收藏歌和扩源歌都没有 tags，但同一个歌手在池子里往往有带标签的作品。
  // 把这些作品的标签汇总起来，就能推断「这个歌手的歌大概是什么风格」。
  const artistTagCount = new Map();   // artist -> Map<tag, count>
  for (const h of pool.groups.all) {
    const s = pool.songs[h];
    const tags = tagNames(s);
    if (!tags.length) continue;
    for (const a of artistNames(s)) {
      let m = artistTagCount.get(a);
      if (!m) { m = new Map(); artistTagCount.set(a, m); }
      for (const t of tags) m.set(t, (m.get(t) || 0) + 1);
    }
  }

  // 某首歌的标签：自己有就用；没有就借同歌手的质心
  const inferredTags = (s) => {
    const own = tagNames(s);
    if (own.length) return own;
    const out = new Set();
    for (const a of artistNames(s)) {
      const m = artistTagCount.get(a);
      if (!m) continue;
      for (const [t, c] of m) if (c >= 2) out.add(t);
    }
    return [...out];
  };

  const tagScore = new Map();
  const artistAcc = new Map();   // artist -> sum of time-decayed 收藏权重
  const langAcc = new Map();

  const addSource = (list, weight) => {
    for (const s of list || []) {
      for (const t of new Set(inferredTags(s))) tagScore.set(t, (tagScore.get(t) || 0) + weight);
      const L = String(s.language || '').trim();
      if (L) langAcc.set(L, (langAcc.get(L) || 0) + weight);
    }
  };

  // 收藏：最强信号，按时间衰减
  const liked = Array.isArray(pool.likedSamples) ? pool.likedSamples : [];
  for (const s of liked) {
    const w = timeDecay(s.collectTime);
    addSource([s], 3 * w);
    for (const a of artistNames(s)) artistAcc.set(a, (artistAcc.get(a) || 0) + w);
  }

  // 原版推荐：平台基准（它的标签是可信的）
  const seedWeight = liked.length >= 50 ? 0.35 : CONFIG.seedWeight;
  addSource(seeds, seedWeight);

  // 播放：弱信号（请求播放地址 ≠ 听过、喜欢）
  const played = [];
  for (const p of state.played) {
    const s = pool.songs[p.hash];
    if (s) played.push(s);
    if (played.length >= 120) break;
  }
  addSource(played, CONFIG.playedWeight);

  // 歌手权重：饱和求和（频次 + 新鲜度），0..1
  // 用 sum 而不是 max：收藏 10 首的歌手权重高于只收藏 1 首的
  const artistWeight = new Map();
  for (const [a, v] of artistAcc) artistWeight.set(a, v / (1 + v));

  // 语言分布（归一化，不是「出现过就加 1」）
  let langTotal = 0;
  for (const v of langAcc.values()) langTotal += v;
  const langDist = new Map();
  for (const [k, v] of langAcc) langDist.set(k, langTotal ? v / langTotal : 0);

  // 标签向量
  const vec = new Map();
  for (const [t, c] of tagScore) vec.set(t, c * (idf.get(t) || 1));
  let norm = 0;
  for (const w of vec.values()) norm += w * w;
  norm = Math.sqrt(norm) || 1;

  const skipSet = new Set(state.skipped || []);

  profileCache = {
    day: todayStr(),
    poolN: pool.count,
    seeds,
    seedSet: new Set(seedHashes),
    vec, norm, idf,
    artistWeight,          // 歌手 -> 0..1（饱和求和，含时间衰减）
    langDist,              // 语言 -> 比例
    artistTagCount,
    inferredTags,
    skipSet,               // 快速跳过（负反馈）
    hasLiked: liked.length >= 50,
    stats: {
      seeds: seeds.length, played: played.length, liked: liked.length,
      tags: vec.size, artists: artistWeight.size, skipped: skipSet.size,
    },
  };
  log(`  口味画像：收藏 ${liked.length} + 基准 ${seeds.length} + 播放 ${played.length}，歌手 ${artistWeight.size}，标签 ${vec.size}，负反馈 ${skipSet.size}`);
  return profileCache;
}

/** 单曲口味分 */
function scoreSong(s, profile) {
  // 没标签的歌（收藏/扩源）用歌手质心推断出来的标签
  const tags = [...new Set(
    typeof profile.inferredTags === 'function' ? profile.inferredTags(s) : tagNames(s)
  )];
  let dot = 0, tnorm = 0;
  for (const t of tags) {
    const w = profile.vec.get(t);
    const iw = profile.idf.get(t) || 1;
    tnorm += iw * iw;
    if (w) dot += w * iw;
  }
  const tagSim = dot / ((Math.sqrt(tnorm) || 1) * profile.norm);

  // 歌手权重（饱和求和 0..1，已含时间衰减与频次）
  let artistScore = 0;
  for (const a of artistNames(s)) {
    const w = profile.artistWeight?.get(a) || 0;
    if (w > artistScore) artistScore = w;
  }

  // 语言：归一化分布，不是「出现过就 +1」
  const L = String(s.language || '').trim();
  const langScore = profile.langDist?.get(L) || 0;

  // 来源：扩源来的歌是「这个歌手」的作品，已经由 artistScore 表达，
  // 这里只留一点点，避免同一个人被重复计分后压死新歌手
  const sourceBonus = s.__source === 'played' ? 0.10
    : s.__source === 'artist' ? 0.05
      : 0;

  // 负反馈：30 秒内被切掉的歌降权
  const skipPenalty = profile.skipSet?.has(s.hash) ? 0.35 : 0;

  // taste.json 里显式写下的偏好
  const likedArtistHit = likedArtists.size && artistNames(s).some(a => likedArtists.has(a)) ? 1 : 0;
  let likedTagHits = 0;
  if (likedTags.size) {
    for (const t of tags) if (likedTags.has(t)) likedTagHits++;
  }

  return 0.55 * tagSim
    + 0.30 * artistScore
    + 0.10 * langScore
    + sourceBonus
    - skipPenalty
    + 0.60 * likedArtistHit
    + 0.10 * Math.min(likedTagHits, 3);
}

// ============================ 池子 ============================
function poolFile() { return path.join(ROOT, `pool-${todayStr()}.json`); }

/** 只保留当天的候选池；历史 pool-YYYYMMDD.json 不会再被读取，启动时清掉 */
function cleanupOldPools() {
  let removed = 0;
  try {
    const today = todayStr();
    for (const name of fs.readdirSync(ROOT)) {
      const m = /^pool-(\d{8})\.json$/.exec(name);
      if (!m || m[1] === today) continue;
      try { fs.unlinkSync(path.join(ROOT, name)); removed++; } catch { /* 可能正被占用 */ }
    }
  } catch { /* 目录读不到就算了 */ }
  return removed;
}

function isComplete(s) {
  return s && s.hash && s.songname && s.ori_audio_name && s.author_name
    && s.time_length && s.sizable_cover;
}

/** 歌手作品接口的字段和推荐接口不一样，这里映射成客户端认识的形状 */
function normalizeArtistSong(raw, artistName) {
  const name = raw?.audio_name;
  if (!raw?.hash || !name) return null;
  const author = raw.author_name || artistName || '';
  const cover = raw.trans_param?.union_cover || '';
  if (!cover) return null;
  return {
    hash: raw.hash,
    songid: raw.songid,
    songname: name,
    ori_audio_name: name,
    official_songname: name,
    filename: `${author} - ${name}`,
    author_name: author,
    album_name: raw.album_name || '',
    time_length: raw.timelength || 0,
    sizable_cover: cover,
    language: raw.trans_param?.language || '',
    singerinfo: [{ name: author, id: raw.trans_param?.singer_id || '' }],
    tags: [],
    __source: 'artist',
  };
}

/** 权限接口返回的歌（用来把你真正播过的歌补进池子） */
function normalizePlayedSong(raw) {
  if (!raw?.hash || !raw?.name) return null;
  const full = String(raw.name);
  const idx = full.indexOf(' - ');
  const title = idx > 0 ? full.slice(idx + 3) : full;
  const cover = raw.info?.image;
  if (!cover) return null;
  return {
    hash: raw.hash,
    songname: title,
    ori_audio_name: title,
    official_songname: title,
    filename: full,
    author_name: raw.singername || '',
    album_name: raw.albumname || '',
    time_length: raw.info?.duration ? Math.round(raw.info.duration / 1000) : 0,
    sizable_cover: cover,
    language: '',
    singerinfo: [],
    tags: [],
    __source: 'played',
  };
}

/**
 * 把你实际播放过的歌补进池子。
 * 这是最可信的口味信号 —— 你愿意点开听，就说明至少不讨厌。
 */
async function addPlayedSongs(songs, groups) {
  const hashes = [];
  for (const p of state.played) {
    if (!songs[p.hash] && !hashes.includes(p.hash)) hashes.push(p.hash);
    if (hashes.length >= 40) break;
  }
  if (!hashes.length) return 0;

  let added = 0;
  let dropped = 0;
  // 分批查，避免 URL 过长
  for (let i = 0; i < hashes.length; i += 10) {
    const chunk = hashes.slice(i, i + 10);
    const r = await getJSON('/privilege/lite?hash=' + chunk.join(','));
    const list = Array.isArray(r?.data) ? r.data : [];
    for (const raw of list) {
      const s = normalizePlayedSong(raw);
      if (!s || songs[s.hash]) continue;
      // 播放记录同样要过口水歌过滤 —— 你可能只是点开听了几秒就切了
      if (isJunk(s)) { dropped++; continue; }
      songs[s.hash] = s;
      groups.all.push(s.hash);
      groups.card1.push(s.hash);
      added++;
    }
  }
  return added;
}

// ============================ 显式口味配置 ============================
/**
 * taste.json —— 把你的偏好直接写下来，比任何算法都准。
 * 填了 likedArtists，就优先推这些歌手以及他们的同风格作品。
 */
const TASTE_FILE = path.join(ROOT, 'taste.json');
const TASTE = readJSON(TASTE_FILE, {});

const likedArtists = new Set(
  (Array.isArray(TASTE.likedArtists) ? TASTE.likedArtists : []).map(x => String(x).trim()).filter(Boolean)
);
const likedTags = new Set(
  (Array.isArray(TASTE.likedTags) ? TASTE.likedTags : []).map(x => String(x).trim()).filter(Boolean)
);
const bannedTags = (Array.isArray(TASTE.bannedTags) ? TASTE.bannedTags : [])
  .map(x => String(x).trim()).filter(Boolean);
let bannedTitleRe = null;
try {
  if (TASTE.bannedTitlePattern) bannedTitleRe = new RegExp(TASTE.bannedTitlePattern, 'i');
} catch (e) {
  log('taste.json 里的 bannedTitlePattern 不是合法正则:', e.message);
}

if (likedArtists.size || likedTags.size || bannedTags.length) {
  log(`口味配置已加载：喜欢 ${likedArtists.size} 位歌手 / ${likedTags.size} 个标签，屏蔽 ${bannedTags.length} 个标签`);
}

async function expandByArtist(seedList, songs, groups) {
  // 统计歌手权重：收藏时间越近，该歌手越优先扩源
  const freq = new Map();   // id -> { name, weight }
  for (const s of seedList) {
    const w = s.collectTime ? timeDecay(s.collectTime) : 0.5;
    for (const a of s.singerinfo || []) {
      if (!a?.id) continue;
      const id = String(a.id);
      const rec = freq.get(id) || { name: a.name || '', weight: 0 };
      rec.weight += w;
      freq.set(id, rec);
    }
  }

  // taste.json 里点名的歌手优先
  const likedIds = [];
  if (likedArtists.size) {
    for (const h of groups.all) {
      const s = songs[h];
      for (const a of s.singerinfo || []) {
        const name = a?.name || '';
        if (a?.id && likedArtists.has(name) && !freq.has(String(a.id))) {
          freq.set(String(a.id), { name, weight: 999 });
          likedIds.push(String(a.id));
        }
      }
    }
    log(`  口味配置里的歌手命中 ${likedIds.length} 位`);
  }

  const all = [...freq.entries()].sort((x, y) => y[1].weight - x[1].weight);
  const topN = CONFIG.curatedOnly ? CONFIG.curatedArtistTopN : CONFIG.artistTopN;
  const chosen = all.slice(0, topN);
  log(`  同歌手扩源：从 ${all.length} 位歌手里取权重最高的 ${chosen.length} 位`);
  let total = 0;
  let dropped = 0;
  for (const [id, meta] of chosen) {
    const name = meta.name;
    const r = await getJSON(`/artist/audios?id=${encodeURIComponent(id)}&page=1&pagesize=${CONFIG.artistPerPage}`);
    const list = Array.isArray(r?.data) ? r.data : [];
    let added = 0;
    for (const raw of list) {
      const s = normalizeArtistSong(raw, name);
      if (!s || songs[s.hash]) continue;
      // 歌手作品里同样混着 DJ/车载/改编版，一样要挡掉
      if (isJunk(s)) { dropped++; continue; }
      songs[s.hash] = s;
      groups.all.push(s.hash);
      groups.card1.push(s.hash);
      added++;
    }
    total += added;
    if (added) log(`    ${name} (权重${meta.weight.toFixed(1)}): ${list.length} 首 → 新增 ${added}`);
  }
  log(`  同歌手扩源合计新增 ${total} 首${dropped ? `（另挡掉改编版 ${dropped} 首）` : ''}`);
  return total;
}

async function buildPool() {
  log('开始抓取推荐池…');
  const songs = {};
  const groups = { all: [], card1: [], card2: [], card3: [], card4: [], card6: [] };

  let junkDropped = 0;
  const add = (list, groupTags) => {
    let n = 0;
    for (const s of list || []) {
      if (!isComplete(s)) continue;
      if (isJunk(s)) { junkDropped++; continue; }
      if (!songs[s.hash]) { songs[s.hash] = s; groups.all.push(s.hash); n++; }
      for (const g of groupTags) {
        if (groups[g] && !groups[g].includes(s.hash)) groups[g].push(s.hash);
      }
    }
    return n;
  };

  for (const tag of CONFIG.styleTags) {
    if (CONFIG.curatedOnly) break;   // 精选模式：不掺任何风格批次
    const j = await getJSON(`/everyday/style/recommend?tagids=${tag}`);
    const list = j?.data?.song_list || [];
    const n = add(list, ['card1']);
    for (const [card, tags] of Object.entries(CARD_TAGS)) {
      if (!tags || !tags.includes(tag)) continue;
      const g = 'card' + card;
      for (const s of list) {
        if (songs[s.hash] && !groups[g].includes(s.hash)) groups[g].push(s.hash);
      }
    }
    log(`  风格 ${tag}: ${list.length} 首，新增 ${n}`);
  }

  const plain = [
    ['/everyday/recommend', ['card1', 'card3']],
    ['/recommend/songs', ['card1', 'card3']],
    ['/top/card?card_id=1', ['card1']],
    ['/top/card?card_id=2', ['card2']],
    ['/top/card?card_id=3', ['card3']],
    ['/top/card?card_id=4', ['card4']],
    ['/top/card?card_id=6', ['card6']],
  ];
  let seedList = [];
  for (const [p, tags] of plain) {
    if (CONFIG.curatedOnly && p !== '/everyday/recommend') continue;
    const j = await getJSON(p);
    const list = j?.data?.song_list || [];
    if (p === '/everyday/recommend') seedList = list;
    if (CONFIG.curatedOnly) {
      // 精选模式只用它当「基准」参考，不进池
      log(`  ${p}: ${list.length} 首（仅作口味基准，不入池）`);
      continue;
    }
    const n = add(list, ['card1', ...tags]);
    log(`  ${p}: ${list.length} 首，新增 ${n}`);
  }

  // 先把「我播过的」和「我收藏的」读进来，这样同歌手扩源能覆盖到你真正喜欢的人
  const playedAdded = await addPlayedSongs(songs, groups);
  if (playedAdded) log(`  你播放过的歌补进池子：${playedAdded} 首`);

  // 收藏只当「口味输入」，不进推荐候选 —— 你已经有的歌没必要再推给你。
  // 单独存样本，不塞进 songs：否则同一 hash 从别的源来时会被这里的精简对象占位，
  // 导致候选里出现缺字段的歌。
  const likedHashes = [];
  const likedSamples = [];
  try {
    let liked = await fetchLikedSongs();
    if (!liked.length) {
      const cached = loadLikedCache();
      if (cached.length) {
        log(`  收藏读取失败，沿用上次的样本：${cached.length} 首`);
        liked = cached;
      }
    } else {
      saveLikedCache(liked);
    }

    for (const raw of liked) {
      const s = normalizeLikedSong(raw);
      if (!s) continue;
      if (isJunk(s)) { junkDropped++; continue; }
      likedHashes.push(s.hash);
      // 画像只需要歌手和语言，存精简版控制体积
      likedSamples.push({
        hash: s.hash,
        songname: s.songname,
        author_name: s.author_name,
        language: s.language,
        singerinfo: s.singerinfo,
        collectTime: s.collectTime,
        tags: [],
        __source: 'liked',
      });
    }
    if (likedHashes.length) log(`  收藏读作口味样本：${likedHashes.length} 首（只参与画像，不参与推荐）`);
  } catch (e) {
    log('  读收藏失败:', e.message);
  }

  // 扩源目标：精选模式下只认你收藏的歌手（不掺平台推荐的歌手）
  if (CONFIG.artistExpansion) {
    const artistsFrom = CONFIG.curatedOnly ? likedSamples : [...seedList, ...likedSamples];
    if (artistsFrom.length) {
      const n = await expandByArtist(artistsFrom, songs, groups);
      log(`  同歌手扩源合计新增 ${n} 首`);
    }
  }

  // 精选池小得离谱时才拿原版推荐兜底（正常情况下不该触发）
  if (CONFIG.curatedOnly && groups.all.length < CONFIG.curatedMinPool && seedList.length) {
    const before = groups.all.length;
    const n = add(seedList, ['card1']);
    log(`  ⚠ 精选池只有 ${before} 首，补入原版推荐 ${n} 首兜底`);
  }

  // 池子太小视为构建失败，交给上层重试，不要缓存一个残废池
  if (groups.all.length < CONFIG.minPoolSize) {
    log(`  ⚠ 池子只有 ${groups.all.length} 首，低于下限 ${CONFIG.minPoolSize}，本次不算成功`);
  }

  if (junkDropped) log(`  口水歌/改编版已过滤：${junkDropped} 首`);

  for (const card of [1, 2, 3, 4, 6]) {
    const g = 'card' + card;
    if (!groups[g] || groups[g].length < 40) groups[g] = groups.all.slice();
  }

  for (const h of groups.all) groups.card1.push(h);
  groups.card1 = [...new Set(groups.card1)];

  const pool = {
    date: todayStr(),
    songs,
    groups,
    likedHashes,                       // 只用于排除：这些歌不再推荐
    likedSamples,                      // 只用于画像和扩源
    count: groups.all.length,          // 可推荐数量（不含收藏样本）
  };
  writeJSON(poolFile(), pool);
  idfCache = null;
  profileCache = null;
  log(`池子构建完成：去重 ${pool.count} 首`);
  return pool;
}

let poolCache = null;
let poolBuilding = null;      // 正在构建的 Promise<{ok, pool}>
let poolBuildAt = 0;
let poolBuildError = null;

async function getPool(forceRebuild = false) {
  // 跨天同样要作废，否则进程连着开几天就会一直用第一天的池子
  if (!forceRebuild && poolCache && poolCache.date === todayStr()) return poolCache;
  if (!forceRebuild && poolCache && poolCache.date !== todayStr()) poolCache = null;
  if (!forceRebuild) {
    const cached = readJSON(poolFile(), null);
    if (cached && cached.date === todayStr() && cached.count > 50) {
      log(`复用今日池子缓存：${cached.count} 首`);
      poolCache = cached;
      return cached;
    }
  }
  const built = await buildPool();
  // 空池 / 残缺池绝不能进缓存：否则后续 waitForPool 会直接返回它，
  // 推荐接口就永远返回空列表，直到进程重启。
  if (!built || built.count < CONFIG.minPoolSize) {
    throw new Error(`池子构建结果不可用（${built?.count ?? 0} 首 < ${CONFIG.minPoolSize}）`);
  }
  poolCache = built;
  return poolCache;
}

function startBuild() {
  if (poolBuilding) return poolBuilding;
  poolBuildAt = Date.now();
  poolBuildError = null;
  poolBuilding = getPool()
    .then(pool => ({ ok: true, pool }))
    .catch(e => {
      poolBuildError = e.message;
      log('池子构建失败:', e.message);
      return { ok: false };
    });
  return poolBuilding;
}

/**
 * 最多等 maxWaitMs 拿池子。池子还在构建（每天首次启动要 20~60 秒）
 * 就返回 null，让调用方把原版结果透传出去，别让客户端卡着。
 * 构建失败时要清掉引用，否则会永久卡在透传、再也不重试。
 */
async function waitForPool(maxWaitMs = CONFIG.firstLoadWaitMs) {
  // 跨天必须作废：内存里的池子是昨天建的，而口味基准每天会换，
  // 两者对不上号，种子匹配率会跌到个位数（这就是"信息茧房"的诱因）。
  if (poolCache && poolCache.date === todayStr()) return poolCache;
  if (poolCache) {
    log(`池子日期 ${poolCache.date} 已过期，今日重建`);
    poolCache = null;
    poolBuilding = null;
  }

  const cached = readJSON(poolFile(), null);
  if (cached && cached.date === todayStr() && cached.count > 50) {
    poolCache = cached;
    return cached;
  }

  // 失败后 30 秒内不反复重试，避免每个请求都打一遍上游
  if (!poolBuilding && poolBuildError && Date.now() - poolBuildAt < 30000) return null;

  const job = startBuild();
  const raced = await Promise.race([job, sleep(maxWaitMs).then(() => 'timeout')]);

  if (raced === 'timeout') return null;          // 还在建，下次继续等同一个 job
  if (!raced.ok) { poolBuilding = null; return null; }   // 失败：清引用，允许稍后重试
  poolBuilding = null;
  return raced.pool;
}

// ============================ 选歌 ============================
/** 加权无放回采样（Efraimidis–Spirakis），按口味分做 softmax 权重 */
function weightedSample(cands, k, seedStr) {
  const rnd = mulberry32(fnv1a(seedStr));
  const maxScore = cands.reduce((m, c) => Math.max(m, c.score), 0);
  const T = Math.max(0.05, CONFIG.temperature);
  const items = cands.map(c => {
    const w = Math.exp((c.score - maxScore) / T);
    return { ...c, key: Math.pow(rnd(), 1 / Math.max(w, 1e-12)) };
  });
  items.sort((a, b) => b.key - a.key);
  return items.map(x => x.song);
}

function selectSongs(pool, hashList, key, n, profile) {
  const day = todayStr();
  state.used[key] = state.used[key] || {};
  // --same-day 时「同一天固定」：当天已推过的歌仍可再出现，
  // 由固定的随机种子保证返回同一批；否则按当天已用排除。
  const usedToday = CONFIG.rotateOnEachRequest
    ? new Set(state.used[key][day] || [])
    : new Set();
  const recent = recentHashes();
  const recentSeed = recentHashesDays(CONFIG.seedRecentDays);
  const roundNo = CONFIG.rotateOnEachRequest ? (state.round[key] = (state.round[key] || 0) + 1) : 1;

  // 你已经收藏过的歌不再推荐 —— 收藏是口味输入，不是推荐结果
  const likedSet = new Set(pool.likedHashes || []);

  const picked = [];
  const taken = new Set();
  const takenTitles = new Set();

  // 全局歌手计数：所有阶段共用，绝不允许任何一个阶段绕过上限。
  // （之前每个阶段各建一个 Map，导致同一歌手最多能被选 4 次。）
  const singerCount = new Map();
  const singerOf = s => (artistNames(s)[0] || s.author_name || '?').trim();

  const push = (s, maxPerSinger) => {
    if (!s || taken.has(s.hash) || usedToday.has(s.hash)) return false;
    if (likedSet.has(s.hash)) return false;

    const singer = singerOf(s);
    const used = singerCount.get(singer) || 0;
    if (used >= maxPerSinger) return false;

    // 同一首歌的不同版本（DJ版/降速版/现场版…）只留一个
    const t = baseTitle(s);
    if (t && takenTitles.has(t)) return false;

    taken.add(s.hash);
    if (t) takenTitles.add(t);
    singerCount.set(singer, used + 1);
    picked.push(s);
    return true;
  };

  const range = new Set(hashList);

  // 先构建候选池（这里不做 taken 过滤，留给各阶段自己筛）
  const allCands = [];
  for (const h of hashList) {
    if (recent.has(h) || likedSet.has(h)) continue;
    const s = pool.songs[h];
    if (!s) continue;
    const score = profile ? scoreSong(s, profile) : 1;
    if (CONFIG.tasteAware && score < CONFIG.minScore) continue;
    allCands.push({ song: s, score });
  }

  // ---- 第一段：原版推荐里的歌，但也要过口味打分 ----
  // 酷狗的推荐整体可信，但它把「试听」也当成了喜欢，会混进
  // 魔鬼邂逅 / 唐山等你来 / Reaykil(高燃硬曲) 这种你并不听的。
  // 所以这里不是照单全收，而是先排序、只在较高分的一批里轮转。
  if (profile && CONFIG.seedRatio > 0) {
    const seedInRange = profile.seeds
      .filter(s => range.has(s.hash) && !recentSeed.has(s.hash) && !likedSet.has(s.hash))
      .map(s => ({ s, score: scoreSong(s, profile) }))
      .sort((a, b) => b.score - a.score);

    const nSeed = Math.min(Math.round(n * CONFIG.seedRatio), seedInRange.length);
    const pool2 = seedInRange.slice(0, Math.max(nSeed * 2, nSeed));
    const rnd = mulberry32(fnv1a(`${day}|seed|${key}|${roundNo}`));
    for (const { s } of shuffle(pool2, rnd)) {
      if (picked.length >= nSeed) break;
      push(s, CONFIG.maxPerSinger);
    }
  }

  // ---- 探索位：给「没收藏过、但风格匹配」的歌手留位置 ----
  // 没有这一段的话，推荐会长期收敛到收藏歌手那几十个人身上。
  // 这些歌仍然要过 minScore，所以不是乱推，只是在同一口味下换人。
  if (profile && CONFIG.exploreRatio > 0 && profile.artistWeight?.size) {
    const quota = Math.max(1, Math.round(n * CONFIG.exploreRatio));
    const isExplore = c => {
      const singer = (artistNames(c.song)[0] || c.song.author_name || '').trim();
      return !((profile.artistWeight?.get(singer) || 0) > 0);
    };
    const exploreCands = allCands.filter(c => !taken.has(c.song.hash) && isExplore(c));
    if (exploreCands.length) {
      const pickedExplore = weightedSample(
        exploreCands, exploreCands.length, `${day}|explore|${key}|${roundNo}`
      );
      for (const s of pickedExplore) {
        if (picked.length >= quota) break;
        push(s, CONFIG.maxPerSinger);
      }
    }
  }

  // 种子配额要精确：选完后把整批种子都排除出后续候选，
  // 否则第二阶段会把没选中的种子再捡回来，55% 就不是真的 55%。
  if (profile) for (const s of profile.seeds) taken.add(s.hash);

  // ---- 第二段：口味打分 + 温度采样 ----
  const cands = allCands.filter(c => !taken.has(c.song.hash));

  const sampled = weightedSample(cands, cands.length, `${day}|${key}|${roundNo}|sample`);
  for (const s of sampled) {
    if (picked.length >= n) break;
    push(s, CONFIG.maxPerSinger);
  }

  // ---- 第三段：还不够，先放宽歌手上限（同一歌手最多 2 首）----
  // 仍然守住：分数门槛、最近不重复、收藏排除。
  if (picked.length < n) {
    for (const s of sampled) {
      if (picked.length >= n) break;
      push(s, 2);
    }
  }

  // ---- 第四段：仍然不够，才按「最久没推过」回收旧歌 ----
  // 明确的一条降级链，而不是随机放宽一堆约束。
  if (picked.length < n) {
    const fallback = [];
    for (const h of hashList) {
      if (taken.has(h) || likedSet.has(h)) continue;
      const s = pool.songs[h];
      if (!s) continue;
      if (CONFIG.tasteAware && profile && scoreSong(s, profile) < CONFIG.minScore) continue;
      fallback.push(s);
    }
    const rnd = mulberry32(fnv1a(`${day}|${key}|${roundNo}|relax`));
    for (const s of shuffle(fallback, rnd)) {
      if (picked.length >= n) break;
      push(s, 2);
    }
  }

  const out = picked.slice(0, n);

  state.used[key][day] = (state.used[key][day] || []).concat(out.map(s => s.hash));
  state.history.push({ day, key, hashes: out.map(s => s.hash) });
  saveState();

  return out;
}

// ============================ 业务处理 ============================
function injectSongs(json, songs) {
  if (!json || !json.data) return json;
  json.data.song_list = songs;
  json.data.song_list_size = songs.length;
  return json;
}

function replaceBody(base, json) {
  return {
    ...base,
    body: Buffer.from(JSON.stringify(json), 'utf8'),
    headers: { ...base.headers, ...JSON_HEADERS },
  };
}

async function handleEveryday(pool, reqHeaders) {
  const upstreamPath = withUser('/everyday/recommend');
  const base = await requestUpstream(upstreamPath, { headers: reqHeaders });
  let json;
  try { json = JSON.parse(base.body.toString('utf8')); } catch { return base; }
  if (json?.status !== 1) return base;

  const profile = CONFIG.tasteAware ? await getTasteProfile(pool) : null;
  const songs = selectSongs(pool, pool.groups.all, 'daily', CONFIG.dailyCount, profile);
  const seedHits = profile ? songs.filter(s => profile.seedSet.has(s.hash)).length : 0;
  json = injectSongs(json, songs);
  log(`  /everyday/recommend → ${songs.length} 首（其中原版基准 ${seedHits} 首 / 池 ${pool.groups.all.length}）`);
  return replaceBody(base, json);
}

async function handleTopCard(pool, cardId, reqHeaders) {
  const upstreamPath = withUser('/top/card?card_id=' + cardId);
  const base = await requestUpstream(upstreamPath, { headers: reqHeaders });
  let json;
  try { json = JSON.parse(base.body.toString('utf8')); } catch { return base; }
  if (json?.status !== 1) return base;

  const profile = CONFIG.tasteAware ? await getTasteProfile(pool) : null;
  const group = pool.groups['card' + cardId] || pool.groups.all;
  const songs = selectSongs(pool, group, 'card' + cardId, CONFIG.cardCount, profile);
  const seedHits = profile ? songs.filter(s => profile.seedSet.has(s.hash)).length : 0;
  json = injectSongs(json, songs);
  log(`  /top/card?card_id=${cardId} → ${songs.length} 首（原版基准 ${seedHits} 首 / 池 ${group.length}）`);
  return replaceBody(base, json);
}

// ============================ 服务 ============================
function collectBody(req) {
  return new Promise(resolve => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks)));
  });
}

/** 原样转发给上游（用于非拦截路径，以及池子还没就绪时的降级） */
/** 这些接口没有 userid 就是「游客通用投放」，降级转发时也必须补上 */
const NEEDS_USER = /^\/(everyday\/recommend|top\/card)\b/;
const REC_STATS = { count: 0, lastAt: 0 };

async function passThrough(req, res) {
  const body = await collectBody(req);
  const headers = { ...req.headers };
  delete headers.host;
  // 关键：降级透传时也要带 userid，否则池子构建期间用户看到的是
  // 游客推荐（网络流行/DJ/地方宣传歌），正是整套东西想规避的东西。
  const target = NEEDS_USER.test(req.url) ? withUser(req.url) : req.url;
  const out = await requestUpstream(target, { method: req.method, headers, body: body.length ? body : null });
  const resHeaders = { ...out.headers };
  delete resHeaders['content-length'];
  delete resHeaders['transfer-encoding'];
  delete resHeaders['content-encoding'];
  res.writeHead(out.status, resHeaders);
  res.end(out.body);
}

function startServer() {
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    const p = url.pathname;
    if (p === '/everyday/recommend' || p === '/top/card') {
      REC_STATS.count += 1;
      REC_STATS.lastAt = Date.now();
    }

    try {
      // 客户端带过来的登录态，留着后面读「我喜欢」用
      if (req.headers.authorization) rememberAuth(req.headers.authorization);

      // ---------- 调试：用你的登录态转发任意上游接口 ----------
      // 只允许相对路径，且最终 origin 必须等于上游，避免被 //host/ 这类
      // 网络路径引用把登录态转发到别的主机。
      if (p.startsWith('/__proxy/up/')) {
        const target = req.url.replace('/__proxy/up', '');
        let ok = target.startsWith('/') && !target.startsWith('//');
        if (ok && UPSTREAM) {
          try {
            ok = new URL(target, UPSTREAM).origin === new URL(UPSTREAM).origin;
          } catch { ok = false; }
        }
        if (!ok) {
          res.writeHead(400, JSON_HEADERS);
          return res.end(JSON.stringify({ error: 'bad path' }));
        }
        const out = await requestUpstream(target, {
          headers: { Authorization: lastAuth || '', 'content-type': 'application/json' },
        });
        res.writeHead(out.status, JSON_HEADERS);
        return res.end(out.body);
      }

      // ---------- 健康检查 / 调试 ----------
      if (p === '/__proxy/health') {
        let pool = null, profile = null;
        try {
          pool = await getPool();
          profile = CONFIG.tasteAware ? await getTasteProfile(pool) : null;
        } catch { /* 上游没起来 */ }
        res.writeHead(200, JSON_HEADERS);
        return res.end(JSON.stringify({
          ok: !!UPSTREAM,
          upstream: UPSTREAM || '未就绪（MoeKoe Music 没启动？）',
          poolSize: pool?.count ?? 0,
          groups: pool ? Object.fromEntries(Object.entries(pool.groups).map(([k, v]) => [k, v.length])) : {},
          // 登录态是否已抓到、收藏读进来多少首
          hasAuth: !!lastAuth,
          likedSongs: pool?.likedHashes?.length ?? 0,
          playedSongs: pool ? pool.groups.all.filter(h => pool.songs[h]?.__source === 'played').length : 0,
          recRequests: REC_STATS.count,
          lastRecAt: REC_STATS.lastAt,
          building: !!poolBuilding,
          buildError: poolBuildError || null,
          taste: profile ? {
            seedSongs: profile.stats.seeds,
            playedSongs: profile.stats.played,
            tagDimensions: profile.stats.tags,
            seedRatio: CONFIG.seedRatio,
            minScore: CONFIG.minScore,
            temperature: CONFIG.temperature,
            topTags: topTags(profile, 12),
            topArtists: [...profile.artistWeight.entries()]
              .sort((a, b) => b[1] - a[1])
              .slice(0, 12)
              .map(([n, w]) => `${n}(${w.toFixed(2)})`),
            topLanguages: [...profile.langDist.entries()]
              .sort((a, b) => b[1] - a[1])
              .slice(0, 4)
              .map(([n, w]) => `${n}(${(w * 100).toFixed(0)}%)`),
            skippedSongs: profile.stats.skipped,
          } : '已关闭',
          config: CONFIG,
          today: todayStr(),
        }, null, 2));
      }

      // ---------- 记录真实播放（隐式反馈）----------
      if (p === '/song/url' || p === '/song/url/new') {
        const h = url.searchParams.get('hash');
        if (h) recordPlayed(h);
      }

      await ensureUpstream();

      // ---------- 拦截：每日推荐 ----------
      if (p === '/everyday/recommend') {
        await maybeRefreshForLiked();
        const pool = await waitForPool();
        if (!pool) {
          log('  池子还在构建中，先透传原版结果');
          return passThrough(req, res);
        }
        const out = await handleEveryday(pool, req.headers);
        res.writeHead(out.status, JSON_HEADERS);
        return res.end(out.body);
      }

      // ---------- 拦截：私人好歌推荐卡片 ----------
      if (p === '/top/card') {
        const cardId = Number(url.searchParams.get('card_id') || 1);
        await maybeRefreshForLiked();
        const pool = await waitForPool();
        if (!pool) {
          log('  池子还在构建中，先透传原版结果');
          return passThrough(req, res);
        }
        const out = await handleTopCard(pool, cardId, req.headers);
        res.writeHead(out.status, JSON_HEADERS);
        return res.end(out.body);
      }

      // ---------- 其它：原样透传 ----------
      return passThrough(req, res);
    } catch (e) {
      log('请求出错:', p, '-', e.message);
      if (!res.headersSent) res.writeHead(502, JSON_HEADERS);
      res.end(JSON.stringify({ status: 0, error: 'proxy: ' + e.message }));
    }
  });

  server.on('error', e => {
    if (e.code === 'EADDRINUSE') {
      const probe = http.get({ host: '127.0.0.1', port: CONFIG.port, path: '/__proxy/health', timeout: 2500 }, res2 => {
        let d = '';
        res2.on('data', c => d += c);
        res2.on('end', () => {
          if (d.includes('"poolSize"')) {
            log(`端口 ${CONFIG.port} 上已有代理在运行，本实例退出`);
            process.exit(0);
          }
          console.error(`端口 ${CONFIG.port} 被其它程序占用，请用 --port 换一个。`);
          process.exit(1);
        });
      });
      probe.on('error', () => { console.error(`端口 ${CONFIG.port} 被占用`); process.exit(1); });
      probe.on('timeout', () => { probe.destroy(); process.exit(1); });
      return;
    }
    console.error('服务错误:', e);
  });

  server.listen(CONFIG.port, '127.0.0.1', () => {
    log(`推荐增强代理 v2 已启动： http://127.0.0.1:${CONFIG.port}`);
    log(`上游 API： ${UPSTREAM || '尚未就绪，等待客户端启动'}`);
  });
}

function topTags(profile, n) {
  return [...profile.vec.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, n)
    .map(([t, w]) => `${t}(${w.toFixed(1)})`);
}

// ============================ native host 协议 ============================
function listenNativeHostStdin() {
  process.stdin.setEncoding('utf8');
  let buf = '';
  process.stdin.on('data', d => {
    buf += d;
    let i;
    while ((i = buf.indexOf('\n')) !== -1) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (!line) continue;
      try {
        const msg = JSON.parse(line);
        if (msg?.type === 'shutdown') {
          log('收到 MoeKoe 的 shutdown 指令，退出');
          process.exit(0);
        }
      } catch { /* 忽略 */ }
    }
  });
  process.stdin.on('end', () => { log('stdin 已关闭，退出'); process.exit(0); });
  process.stdin.on('error', () => process.exit(0));
  process.stdin.resume();
}

// ============================ 自测 ============================
/** 离线验证核心规则，不需要上游、不需要登录 */
function runSelfTest() {
  // 测试会调用 selectSongs（它会写 state），所以先快照、跑完还原，
  // 保证自测幂等、且不污染真实去重记录。
  const snapshot = JSON.stringify(state);
  const restore = () => {
    state = JSON.parse(snapshot);
    writeJSON(STATE_FILE, state);
  };

  let pass = 0, fail = 0;
  const ok = (cond, msg, extra) => {
    if (cond) { pass++; console.log('  ✓ ' + msg); }
    else {
      fail++;
      if (!ok.lastFail) ok.lastFail = msg;
      console.log('  ✗ ' + msg + (extra !== undefined ? '  → ' + JSON.stringify(extra) : ''));
    }
  };

  console.log('\n[1] 标题过滤：任何非 feat. 括号都要拦下');
  const bad = [
    '错过的情人 (粤语版)',
    '老男孩 (重生版)',
    '你答应我的事 (伤情版)',
    '梦里梦外都是你 (治愈版)',
    '昨夜风今宵月 (我不爱无聊人间)',
    '风经过，唱离合 (风经过告诉我说...)',
    '深海回响 (原神填词版)',
    '忘川彼岸 (DJ名龙版)',
    '伯虎说 (feat.唐伯虎Annie)(无鼠...)',
    '四季予你【DJ动感版】',
  ];
  for (const t of bad) ok(hasBadSuffix(t) === true, '拦截：' + t);

  console.log('\n[2] 不该误杀的');
  const good = [
    '你是对的人',
    '年轮说',
    '江南',
    'Jealousy',
    "DEMON'S SHOT (feat. DEMONDICE)",
    'Hello (with Adele)',
  ];
  for (const t of good) ok(hasBadSuffix(t) === false, '放行：' + t);

  console.log('\n[3] 收藏歌绝不进入推荐结果');
  {
    const songs = {};
    const all = [];
    const mk = (hash, name, singer) => ({
      hash, songname: name, ori_audio_name: name, filename: singer + ' - ' + name,
      author_name: singer, time_length: 200, sizable_cover: 'http://x/{size}/a.jpg',
      language: '国语', singerinfo: [{ name: singer, id: '1' }], tags: [],
    });
    // 12 首普通歌 + 2 首收藏歌（故意也放进 all，模拟脏数据）
    for (let i = 0; i < 12; i++) { const s = mk('N' + i, '普通歌' + i, '歌手' + i); songs[s.hash] = s; all.push(s.hash); }
    for (let i = 0; i < 2; i++) { const s = mk('LIKED' + i, '收藏歌' + i, '收藏歌手' + i); songs[s.hash] = s; all.push(s.hash); }

    const pool = { songs, groups: { all, card1: all }, likedHashes: ['LIKED0', 'LIKED1'], likedSamples: [], count: all.length };
    const out = selectSongs(pool, all, 'selftest', 10, null);
    ok(out.length === 10, '返回 10 首', out.length);
    ok(!out.some(s => s.hash.startsWith('LIKED')), '结果里没有收藏歌', out.map(s => s.hash).filter(h => h.startsWith('LIKED')));
    const dupSinger = out.length - new Set(out.map(s => s.author_name)).size;
    ok(dupSinger === 0, '同歌手不重复（maxPerSinger=1）', dupSinger);
    // 清理测试痕迹
    delete state.used.selftest; delete state.round.selftest;
    state.history = state.history.filter(h => h.key !== 'selftest');
  }

  console.log('\n[4] 同名不同版本只留一个（即使在白名单里）');
  {
    const songs = {}, all = [];
    const mk = (hash, name, singer) => ({
      hash, songname: name, ori_audio_name: name, filename: singer + ' - ' + name,
      author_name: singer, time_length: 200, sizable_cover: 'http://x/{size}/a.jpg',
      language: '国语', singerinfo: [{ name: singer, id: '1' }], tags: [],
    });
    ['成都', '成都 (Live)', '成都 (伴奏)'].forEach((n, i) => { const s = mk('T' + i, n, '赵雷' + i); songs[s.hash] = s; all.push(s.hash); });
    const pool = { songs, groups: { all, card1: all }, likedHashes: [], likedSamples: [], count: all.length };
    const out = selectSongs(pool, all, 'selftest2', 3, null);
    ok(out.length === 1, '「成都」三个版本只留 1 首（另两首已被标题过滤）', out.length);
    delete state.used.selftest2; delete state.round.selftest2;
    state.history = state.history.filter(h => h.key !== 'selftest2');
  }

  console.log('\n[5] 基础工具函数');
  ok(baseTitle('成都 (Live)') === '成都', 'baseTitle 去括号', baseTitle('成都 (Live)'));
  ok(fnv1a('abc') === fnv1a('abc'), '种子稳定');
  ok(mulberry32(1)() >= 0 && mulberry32(1)() < 1, '随机数在 [0,1)');

  console.log('\n[6] 歌手名 / 歌单式标题（你截图里那批）');
  const junkSongs = [
    { author_name: 'DJ小栖', songname: '深夜大爆炸' },
    { author_name: 'MC王子文、苏6', songname: '重量级毁灭性重低音' },
    { author_name: 'Skelet0N', songname: 'MIX顶级重低音' },
    { author_name: '耳朵不打样', songname: '空灵绝美女声' },
    { author_name: '某某', songname: '车载必备重低音' },
  ];
  for (const s of junkSongs) ok(isJunk({ ...s, tags: [] }) === true, '拦截：' + s.author_name + ' — ' + s.songname);

  const goodSongs = [
    { author_name: '陈奕迅', songname: '孤勇者' },
    { author_name: '吴青峰', songname: '年轮说' },
    { author_name: '王力宏', songname: '心跳' },
    { author_name: '方大同', songname: '特别的人' },
  ];
  for (const s of goodSongs) ok(isJunk({ ...s, tags: [] }) === false, '放行：' + s.author_name + ' — ' + s.songname);

  console.log('\n[7] 收藏时间衰减（真半衰期）');
  {
    const now = Math.floor(Date.now() / 1000);
    const d = days => now - days * 86400;
    const w1 = timeDecay(d(7)), w2 = timeDecay(d(120)), w3 = timeDecay(d(730));
    ok(w1 > w2 && w2 > w3, '越近收藏权重越高', { 一周: +w1.toFixed(2), 四个月: +w2.toFixed(2), 两年: +w3.toFixed(2) });
    ok(w1 > 0.9, '一周内收藏权重接近 1', +w1.toFixed(2));
    ok(timeDecay(0) > 0 && timeDecay(0) < 0.5, '拿不到时间给中间值', +timeDecay(0).toFixed(2));
    // 半衰期必须是真半衰期：120 天正好 0.5，90 天约 0.594
    ok(Math.abs(w2 - 0.5) < 0.01, '120 天 = 0.5（半衰期定义）', +w2.toFixed(3));
    const w90 = timeDecay(d(90));
    ok(Math.abs(w90 - 0.594) < 0.01, '90 天 ≈ 0.594', +w90.toFixed(3));
    const w240 = timeDecay(d(240));
    ok(Math.abs(w240 - 0.25) < 0.01, '240 天 = 0.25（两个半衰期）', +w240.toFixed(3));
  }

  console.log('\n[8] 歌手上限跨阶段生效（审查指出的漏洞）');
  {
    const songs = {}, all = [];
    const mk = (hash, name) => ({
      hash, songname: name, ori_audio_name: name, filename: '同一歌手 - ' + name,
      author_name: '同一歌手', time_length: 200, sizable_cover: 'http://x/{size}/a.jpg',
      language: '国语', singerinfo: [{ name: '同一歌手', id: '1' }], tags: [],
    });
    for (let i = 0; i < 12; i++) { const s = mk('S' + i, '同名歌手歌' + i); songs[s.hash] = s; all.push(s.hash); }
    const pool = { songs, groups: { all, card1: all }, likedHashes: [], likedSamples: [], count: all.length };
    const out = selectSongs(pool, all, 'selftest3', 10, null);
    const bySinger = {};
    for (const s of out) bySinger[s.author_name] = (bySinger[s.author_name] || 0) + 1;
    ok(out.length > 0, '能返回结果', out.length);
    ok(Math.max(...Object.values(bySinger)) <= 2, '同一歌手最多 2 首（放宽后上限）', bySinger);
    delete state.used.selftest3; delete state.round.selftest3;
    state.history = state.history.filter(h => h.key !== 'selftest3');
  }

  console.log('\n[9] 审查指出的误杀案例');
  {
    ok(/^(dj|mc)(?![a-z])/i.test('DJ默涵') === true, 'DJ默涵 应被歌手规则命中');
    ok(/^(dj|mc)(?![a-z])/i.test('Django Reinhardt') === false, 'Django Reinhardt 不该被误杀');
    ok(CONFIG.junkWordPattern.test('催眠') === false, '王菲《催眠》不该被误杀');
    ok(isJunk({ author_name: '王菲', songname: '催眠', tags: [] }) === false, '《催眠》整首放行');
    ok(isJunk({ author_name: 'Django Reinhardt', songname: 'Nuages', tags: [] }) === false, 'Django 的歌放行');
  }

  console.log('\n[10] 降级路径必须带 userid');
  {
    ok(NEEDS_USER.test('/everyday/recommend') === true, '/everyday/recommend 需要 userid');
    ok(NEEDS_USER.test('/top/card?card_id=1') === true, '/top/card 需要 userid');
    ok(NEEDS_USER.test('/song/url?hash=x') === false, '/song/url 不需要');
    // withUser 依赖 lastAuth，模拟一下
    const bak = lastAuth;
    lastAuth = 'token=abc; userid=999; dfid=x';
    ok(withUser('/everyday/recommend') === '/everyday/recommend?userid=999', 'withUser 补上参数', withUser('/everyday/recommend'));
    ok(withUser('/top/card?card_id=1') === '/top/card?card_id=1&userid=999', '已有 query 用 & 连接', withUser('/top/card?card_id=1'));
    ok(withUser('/everyday/recommend?userid=5') === '/everyday/recommend?userid=5', '不重复追加');
    lastAuth = bak;
  }

  console.log('\n[11] 探索配额：给没收藏过的歌手留位置');
  {
    const songs = {}, all = [];
    const mk = (hash, name, singer) => ({
      hash, songname: name, ori_audio_name: name,
      filename: singer + ' - ' + name, author_name: singer,
      time_length: 200, sizable_cover: 'http://x/{size}/a.jpg',
      language: '国语', singerinfo: [{ name: singer, id: '1' }],
      tags: [{ tag_name: '国语' }, { tag_name: '流行' }],
    });
    for (let i = 0; i < 20; i++) { const s = mk('L' + i, '老歌' + i, '老歌手' + i); songs[s.hash] = s; all.push(s.hash); }
    for (let i = 0; i < 20; i++) { const s = mk('N' + i, '新歌' + i, '新歌手' + i); songs[s.hash] = s; all.push(s.hash); }

    const pool = { songs, groups: { all, card1: all }, likedHashes: [], likedSamples: [], count: all.length };
    const profile = {
      seeds: [], seedSet: new Set(),
      vec: new Map([['国语', 1], ['流行', 1]]), norm: Math.sqrt(2),
      artistWeight: new Map(Array.from({ length: 20 }, (_, i) => ['老歌手' + i, 1])),
      langDist: new Map([['国语', 1]]),
      idf: new Map([['国语', 1], ['流行', 1]]),
      skipSet: new Set(),
      hasLiked: true,
      stats: { seeds: 0, played: 0, liked: 20, tags: 2, artists: 20, skipped: 0 },
    };

    const out = selectSongs(pool, all, 'selftest4', 20, profile);
    const isLiked = s => profile.artistWeight.has(s.author_name);
    const nExplore = out.filter(s => !isLiked(s)).length;
    ok(out.length === 20, '返回 20 首', out.length);
    ok(nExplore >= 3, '至少 3 首来自没收藏过的歌手（15% 探索配额）', nExplore);
    ok(out.filter(s => isLiked(s)).length <= 17, '收藏歌手不超过 17 首', out.filter(s => isLiked(s)).length);

    delete state.used.selftest4; delete state.round.selftest4;
    state.history = state.history.filter(h => h.key !== 'selftest4');
  }

  console.log('\n[12] 负反馈：快速切歌记为跳过');
  {
    const now = Date.now();
    state.played = [{ hash: 'SKIP_A_1234567890', ts: now - 5000 }];
    state.skipped = [];
    recordPlayed('SKIP_B_1234567890');
    ok((state.skipped || []).includes('SKIP_A_1234567890'), '30 秒内切歌 → 上一首进跳过列表', state.skipped);

    state.played = [{ hash: 'KEEP_A_1234567890', ts: now - 120000 }];
    state.skipped = [];
    recordPlayed('KEEP_B_1234567890');
    ok(!(state.skipped || []).includes('KEEP_A_1234567890'), '听了 2 分钟再切 → 不算跳过', state.skipped);
  }

  console.log('\n[13] 标签推断：无标签的歌借同歌手的质心');
  {
    // 复刻 getTasteProfile 里的逻辑：歌手质心至少出现 2 次才采纳
    const artistTagCount = new Map();
    const songs = [
      { hash: 'x1', author_name: '某歌手', tags: [{ tag_name: '民谣' }, { tag_name: '国语' }] },
      { hash: 'x2', author_name: '某歌手', tags: [{ tag_name: '民谣' }] },
      { hash: 'x3', author_name: '某歌手', tags: [] },
    ];
    for (const s of songs) {
      for (const a of [s.author_name]) {
        let m = artistTagCount.get(a);
        if (!m) { m = new Map(); artistTagCount.set(a, m); }
        for (const t of tagNames(s)) m.set(t, (m.get(t) || 0) + 1);
      }
    }
    const inferred = s => {
      const own = tagNames(s);
      if (own.length) return own;
      const out = new Set();
      const m = artistTagCount.get(s.author_name);
      if (m) for (const [t, c] of m) if (c >= 2) out.add(t);
      return [...out];
    };
    ok(inferred(songs[2]).includes('民谣') === true, '无标签歌借到「民谣」', inferred(songs[2]));
    ok(inferred(songs[0]).includes('国语') === true, '有标签的歌用自己的标签');
  }

  console.log(`\n========== ${pass} 通过 / ${fail} 失败 ==========\n`);
  if (fail > 0 && typeof ok.lastFail !== 'undefined') console.log('首个失败：', ok.lastFail);
  restore();
  return fail === 0;
}

// ============================ 入口 ============================
(async () => {
  const args = process.argv.slice(2);

  const pi = args.indexOf('--port');
  if (pi !== -1 && args[pi + 1]) CONFIG.port = Number(args[pi + 1]);
  if (args.includes('--same-day')) CONFIG.rotateOnEachRequest = false;
  if (args.includes('--no-taste')) CONFIG.tasteAware = false;
  if (args.includes('--no-artist')) CONFIG.artistExpansion = false;
  if (args.includes('--seed-ratio')) {
    const v = Number(args[args.indexOf('--seed-ratio') + 1]);
    if (v >= 0 && v <= 1) CONFIG.seedRatio = v;
  }

  UPSTREAM = await detectUpstream();
  if (UPSTREAM) log('上游 API =', UPSTREAM);
  else log('上游 API 尚未就绪 —— 客户端启动后会自动重连');

  // 离线自测：不需要上游、不需要登录
  if (args.includes('--selftest')) {
    const pass = runSelfTest();
    process.exit(pass ? 0 : 1);
  }

  if (args.includes('--test')) {
    if (!UPSTREAM) {
      console.error('--test 需要上游 API 可用');
      process.exit(1);
    }
    const pool = await getPool(args.includes('--rebuild'));
    console.log('\n池子大小:', pool.count, '首');
    console.log('各组:', Object.fromEntries(Object.entries(pool.groups).map(([k, v]) => [k, v.length])));

    const profile = await getTasteProfile(pool, true);
    console.log('\n口味画像:');
    console.log('  基准(原版每日推荐):', profile.stats.seeds, '首');
    console.log('  播放历史:', profile.stats.played, '首');
    console.log('  标签维度:', profile.stats.tags);
    console.log('  权重最高的标签:', topTags(profile, 12).join(', '));
    console.log('  语言:', [...profile.langDist.entries()].sort((a, b) => b[1] - a[1]).map(([k, v]) => `${k}(${(v * 100).toFixed(0)}%)`).join(', '));

    // 分数分布
    const scored = pool.groups.all.map(h => pool.songs[h]).filter(Boolean)
      .map(s => ({ s, score: scoreSong(s, profile) }))
      .sort((a, b) => b.score - a.score);
    const buckets = [0, 0, 0, 0, 0];
    for (const x of scored) buckets[Math.min(4, Math.floor(x.score / 0.2))]++;
    console.log('\n分数分布 (0-.2/.2-.4/.4-.6/.6-.8/.8+):', buckets);
    console.log('  达标(>= ' + CONFIG.minScore + '):', scored.filter(x => x.score >= CONFIG.minScore).length, '首');

    for (let i = 0; i < 2; i++) {
      const list = selectSongs(pool, pool.groups.all, 'daily', CONFIG.dailyCount, profile);
      console.log(`\n第 ${i + 1} 批 /everyday/recommend（${list.length} 首）:`);
      list.forEach((s, k) => {
        const seed = profile.seedSet.has(s.hash) ? '★' : ' ';
        const sc = scoreSong(s, profile).toFixed(2);
        const tags = tagNames(s).slice(0, 3).join('/');
        console.log(`  ${seed} ${String(k + 1).padStart(2)}. [${sc}] ${(s.filename || '').slice(0, 30).padEnd(32)} [${tags}]`);
      });
    }
    return;
  }

  // 不在启动时预构建：要等客户端带来登录态，才能把「我喜欢」一起读进来。
  // 首次请求会触发构建（6 秒内没建完就先透传原版结果，不会卡住客户端）。
  const cleanedPools = cleanupOldPools();
  if (cleanedPools) log(`已清理 ${cleanedPools} 个过期候选池缓存`);
  if (NATIVE_HOST) listenNativeHostStdin();
  startServer();
})();
