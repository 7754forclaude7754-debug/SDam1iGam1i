const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const zlib = require('zlib');
const { WebSocketServer } = require('ws');
const { Pool, types } = require('pg');

// PostgreSQL отдаёт большие целые и суммы строками: переводим в числа
types.setTypeParser(20, v => parseInt(v, 10));
types.setTypeParser(1700, v => parseFloat(v));

const PORT = process.env.PORT || 3000;
const BOT_TOKEN = process.env.BOT_TOKEN; // задаётся в Render, не в коде
const BOT_TOKEN_OLD = process.env.BOT_TOKEN_OLD; // токен прежнего бота: игроки переходят постепенно
const DATABASE_URL = process.env.DATABASE_URL; // строка подключения Neon, задаётся в Render
const APP_URL = process.env.APP_URL || process.env.RENDER_EXTERNAL_URL || 'https://sdam1igam1i.onrender.com';
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD; // задаётся в Render
const WEBHOOK_PATH = '/tg/' + crypto.createHash('sha256').update(BOT_TOKEN || 'dev').digest('hex').slice(0, 24);
const adminTokens = new Map(); // token -> время окончания

const START_TEXT = `Привет! 👋 Добро пожаловать в MEZHDUHODIE.

Одиннадцать игр: заходите компанией по коду комнаты или играйте с ботом.

💰 Монополия — 2–4 игрока или бот
🏰 Арена башен — карты, эликсир и три башни
🪨 Камень-ножницы-бумага
❌ Крестики-нолики
⚓ Морской бой — скрытые флоты, выстрел за выстрелом
🃏 Уно — вдвоём или на троих, «+2» и «+4» соседу
🁣 Домино — камни 0–6, базар и «рыба»
🐍 Змейка-дуэль — кто кого переползёт, таблица рекордов
♞ Шахматы
⛂ Шашки
💣 Сапёр вдвоём — открывайте клетки по очереди

Нажмите «Играть»: меню разбито на вкладки внизу экрана.
🎮 Игры — главная: одиннадцать игр и вход по коду комнаты.
👥 Позвать друга проще ссылкой: в комнате нажмите «Позвать друга».
🏅 Достижения — серия заходов, победы и рекорды.
🏆 Рейтинг — кто сколько партий выиграл во всех играх.
✨ Вкладки листаются свайпом или перетаскиванием панели внизу:
лента тянется за пальцем, бегунок едет следом.
🤖 Сложность ботов выбирается на главной: нажмите или проведите пальцем.
🔊 Звук и вибрацию можно выключить кнопкой в шапке.
🌀 Оформление «Порталы»: каждая игра — фиолетовый вихрь с искрами.
📱 Прокрутка на телефоне стала плавнее: тяжёлые эффекты и лишние слои отключены.
Заходите каждый день: неделя и месяц подряд тоже считаются.

👨‍💻 Автор: @SDam1iG
📅 Версия: 1.56
💬 Есть идея или нашли ошибку? Напишите автору.`;

if (!DATABASE_URL) {
  console.error('DATABASE_URL не задан: добавьте строку подключения Neon в Environment на Render');
  process.exit(1);
}
if (!BOT_TOKEN) console.warn('BOT_TOKEN не задан: проверка Telegram отключена (только для разработки)');

// ---- База данных (PostgreSQL) ----
// ssl из строки подключения важнее объекта опций: pg кладёт разбор DATABASE_URL
// поверх переданного. Поэтому объект ssl задаём только когда в URL нет sslmode —
// иначе он молча игнорируется, а pg пишет в лог SECURITY WARNING.
const SSL_MODE = (DATABASE_URL.match(/[?&]sslmode=([a-z-]+)/) || [])[1] || '';
const pool = new Pool(Object.assign(
  { connectionString: DATABASE_URL, max: 5 },
  SSL_MODE ? {} : { ssl: { rejectUnauthorized: false } }
));
if (SSL_MODE) console.log(`База: TLS из DATABASE_URL, sslmode=${SSL_MODE}`);
else console.warn('База: в DATABASE_URL нет sslmode, проверка сертификата выключена — лучше sslmode=verify-full');
const q = (text, params = []) => pool.query(text, params).then(r => r.rows);
const one = async (text, params) => (await q(text, params))[0];
const unix = () => Math.floor(Date.now() / 1000);

async function initDb() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS users (
      id BIGINT PRIMARY KEY,
      name TEXT NOT NULL,
      last_seen BIGINT
    );
    CREATE TABLE IF NOT EXISTS results (
      id SERIAL PRIMARY KEY,
      game TEXT NOT NULL,
      player_id BIGINT NOT NULL,
      outcome TEXT NOT NULL,
      played_at BIGINT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS chats (
      user_id BIGINT PRIMARY KEY,
      chat_id BIGINT NOT NULL,
      first_seen BIGINT NOT NULL,
      blocked INT NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS visits (
      user_id BIGINT NOT NULL,
      day INT NOT NULL,
      PRIMARY KEY (user_id, day)
    );
    CREATE TABLE IF NOT EXISTS snake_scores (
      id SERIAL PRIMARY KEY,
      player_id BIGINT NOT NULL,
      name TEXT NOT NULL,
      score INT NOT NULL,
      played_at BIGINT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS broadcasts (
      id SERIAL PRIMARY KEY,
      created_at BIGINT NOT NULL,
      text TEXT NOT NULL,
      with_button INT NOT NULL,
      status TEXT NOT NULL,
      total INT NOT NULL DEFAULT 0,
      sent INT NOT NULL DEFAULT 0,
      failed INT NOT NULL DEFAULT 0
    );
  `);
  await pool.query('ALTER TABLE users ADD COLUMN IF NOT EXISTS banned INT NOT NULL DEFAULT 0');
  await pool.query('ALTER TABLE broadcasts ADD COLUMN IF NOT EXISTS scheduled_at BIGINT');
  await pool.query('CREATE INDEX IF NOT EXISTS snake_scores_best ON snake_scores (score DESC)');
}

// Названия игр для сообщений бота (в интерфейсе свой список)
const GAME_TITLES = {
  monopoly: 'Монополия', arena: 'Арена башен', rps: 'Камень-ножницы-бумага', ttt: 'Крестики-нолики',
  sea: 'Морской бой', uno: 'Уно', domino: 'Домино', snake: 'Змейка-дуэль',
  chess: 'Шахматы', checkers: 'Шашки', mines: 'Сапёр вдвоём'
};

// ---- Достижения и серии заходов ----
// День считаем по Москве: у аудитории один часовой пояс, и «заходил каждый
// день» не должно сбиваться из-за UTC.
const ACH_DAY_MS = 86400000;
const ACH_TZ_SHIFT = 3 * 3600000;
const achDay = (ts = Date.now()) => Math.floor((ts + ACH_TZ_SHIFT) / ACH_DAY_MS);

// Серия заходов: текущая (день сегодня или вчера), лучшая и всего дней
function achStreaks(dayList, today = achDay()) {
  const days = [...new Set(dayList.map(Number))].filter(d => Number.isFinite(d)).sort((a, b) => a - b);
  const total = days.length;
  if (!total) return { current: 0, best: 0, total: 0, last: null };
  let best = 1, run = 1;
  for (let i = 1; i < days.length; i++) {
    if (days[i] === days[i - 1]) continue;
    run = days[i] === days[i - 1] + 1 ? run + 1 : 1;
    if (run > best) best = run;
  }
  const last = days[total - 1];
  let current = 0;
  // серия не рвётся, если сегодня ещё не заходил, а вчера был
  if (last === today || last === today - 1) {
    current = 1;
    for (let i = total - 1; i > 0; i--) {
      if (days[i] === days[i - 1]) continue;
      if (days[i] === days[i - 1] + 1) current++;
      else break;
    }
  }
  return { current, best: Math.max(best, current), total, last };
}

// Самая длинная серия побед подряд по истории партий
function achWinStreak(results) {
  let best = 0, run = 0;
  for (const r of results) {
    run = r.outcome === 'win' ? run + 1 : 0;
    if (run > best) best = run;
  }
  return best;
}

// Витрина: у каждой награды метрика, цель и подпись
const ACH_LIST = [
  { id: 'first_day', icon: '🌱', title: 'Первый заход', desc: 'Зайти в бота хотя бы раз', metric: 'days', goal: 1 },
  { id: 'week', icon: '🔥', title: 'Неделя подряд', desc: 'Заходить 7 дней подряд', metric: 'streak', goal: 7 },
  { id: 'month', icon: '🗓️', title: 'Месяц подряд', desc: 'Заходить 30 дней подряд', metric: 'streak', goal: 30 },
  { id: 'hundred_days', icon: '📆', title: 'Сотый день', desc: 'Провести в играх 100 дней', metric: 'days', goal: 100 },
  { id: 'first_game', icon: '🎮', title: 'Первая партия', desc: 'Сыграть одну партию', metric: 'games', goal: 1 },
  { id: 'ten_games', icon: '🎲', title: 'Десяток партий', desc: 'Сыграть 10 партий', metric: 'games', goal: 10 },
  { id: 'fifty_games', icon: '💯', title: 'Полсотни партий', desc: 'Сыграть 50 партий', metric: 'games', goal: 50 },
  { id: 'first_win', icon: '🎯', title: 'Первая победа', desc: 'Выиграть партию', metric: 'wins', goal: 1 },
  { id: 'ten_wins', icon: '🏅', title: 'Десять побед', desc: 'Выиграть 10 партий', metric: 'wins', goal: 10 },
  { id: 'fifty_wins', icon: '🏆', title: 'Пятьдесят побед', desc: 'Выиграть 50 партий', metric: 'wins', goal: 50 },
  { id: 'win_streak', icon: '⚡', title: 'Три подряд', desc: 'Выиграть три партии подряд', metric: 'winStreak', goal: 3 },
  { id: 'all_games', icon: '🧩', title: 'Мастер на все руки', desc: 'Сыграть в 6 разных играх', metric: 'gamesPlayed', goal: 6 },
  { id: 'snake_gourmet', icon: '🐍', title: 'Змейка-гурман', desc: 'Съесть 15 яблок за одну партию', metric: 'snakeBest', goal: 15 }
];

// Превращаем цифры в витрину: что открыто и сколько осталось
function achEvaluate(stats) {
  const src = stats || {};
  return ACH_LIST.map(a => {
    const value = Math.max(0, Number(src[a.metric]) || 0);
    const unlocked = value >= a.goal;
    return {
      id: a.id, icon: a.icon, title: a.title, desc: a.desc,
      value: Math.min(value, a.goal), raw: value, goal: a.goal,
      progress: Math.min(1, a.goal ? value / a.goal : 1),
      unlocked
    };
  });
}

// ---- Telegram ----
async function tgApi(method, body) {
  if (!BOT_TOKEN) return null;
  const r = await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/${method}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  });
  return r.json().catch(() => null);
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

// ---- Вебхук Telegram ----
// Render иногда не пускает запрос наружу с первого раза (ETIMEDOUT на старте),
// поэтому ставим вебхук с повторами, а дальше изредка сверяем, что он на месте.
const WEBHOOK_URL = APP_URL + WEBHOOK_PATH;
const WEBHOOK_RETRY_MS = [1000, 3000, 10000];
const WEBHOOK_CHECK_MS = 5 * 60 * 1000;

// У fetch причина сбоя живёт глубже: TypeError('fetch failed') → cause.code = 'ETIMEDOUT'
function webhookReason(err, body) {
  if (err) {
    const cause = err.cause && (err.cause.code || err.cause.message);
    return err.code || cause || err.message || String(err);
  }
  if (body && body.ok === false) return body.description || 'отказ без описания';
  return 'нет ответа';
}

// ---- Личность бота ----
// username нужен, чтобы строить ссылки-приглашения (t.me/<бот>?start=joinКОД).
let botUsername = null;
async function loadBotIdentity() {
  if (!BOT_TOKEN) return null;
  try {
    const r = await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/getMe`);
    const j = await r.json();
    const name = j && j.ok && j.result && j.result.username;
    if (name) { botUsername = name; console.log('Бот: @' + name); }
    else console.error('getMe: Telegram не вернул username');
  } catch (e) { console.error('getMe:', e.message); }
  return botUsername;
}

async function registerWebhook() {
  if (!BOT_TOKEN) return false;
  for (let attempt = 0; ; attempt++) {
    let body = null;
    let err = null;
    try {
      body = await tgApi('setWebhook', { url: WEBHOOK_URL, allowed_updates: ['message'] });
    } catch (e) {
      err = e;
    }
    if (!err && body && body.ok === true) {
      console.log('Вебхук Telegram: ' + WEBHOOK_URL);
      return true;
    }
    // Telegram ответил, но не принял: обычно дело в токене, повторять бессмысленно
    if (!err && body && body.ok === false) {
      console.error('Вебхук Telegram: Telegram не принял адрес — ' + webhookReason(err, body));
      return false;
    }
    const wait = WEBHOOK_RETRY_MS[attempt];
    if (wait === undefined) {
      console.error('Вебхук Telegram: не зарегистрирован после ' + (attempt + 1) + ' попыток (' +
        webhookReason(err, body) + '), проверю позже сама');
      return false;
    }
    console.error('Вебхук Telegram: попытка ' + (attempt + 1) + ' не удалась (' +
      webhookReason(err, body) + '), повтор через ' + (wait / 1000) + 'с');
    await sleep(wait);
  }
}

async function checkWebhook() {
  if (!BOT_TOKEN) return false;
  let body = null;
  try {
    body = await tgApi('getWebhookInfo', {});
  } catch (e) {
    console.error('Вебхук Telegram: самопроверка не удалась (' + webhookReason(e) + ')');
    return false;
  }
  const info = body && body.ok === true ? (body.result || {}) : null;
  if (!info) {
    console.error('Вебхук Telegram: самопроверка — Telegram не ответил');
    return false;
  }
  if (info.url !== WEBHOOK_URL) {
    console.error('Вебхук Telegram: адрес не тот (' + (info.url || 'пусто') + '), ставлю заново');
    return registerWebhook();
  }
  if (info.last_error_message) {
    console.error('Вебхук Telegram: Telegram сообщает о сбое доставки — ' + info.last_error_message);
    return false;
  }
  // всё в порядке — молчим, чтобы не забивать лог каждые 10 минут
  return true;
}

async function handleUpdate(update) {
  const msg = update.message;
  if (!msg || msg.chat.type !== 'private' || !msg.from) return;
  // запоминаем чат, чтобы потом отправлять рассылку
  await q(`INSERT INTO chats (user_id, chat_id, first_seen) VALUES ($1, $2, $3)
    ON CONFLICT (user_id) DO UPDATE SET chat_id = EXCLUDED.chat_id, blocked = 0`,
    [msg.from.id, msg.chat.id, unix()]);
  if (!msg.text) return;
  if (!/^\/start(@\w+)?(\s|$)/.test(msg.text)) return;
  // «/start joinAB12» — приглашение в комнату: кнопка открывает её сразу
  const payload = (msg.text.match(/^\/start(@\w+)?\s+(\S+)/) || [])[2] || '';
  const join = /^join([A-Z0-9]{3,8})$/i.exec(payload);
  if (join) {
    const code = join[1].toUpperCase();
    await tgApi('sendMessage', {
      chat_id: msg.chat.id,
      text: `Вас пригласили в комнату ${code}. Нажмите «Играть» — попадёте прямо в неё.`,
      reply_markup: { inline_keyboard: [[{ text: '🎮 Играть', web_app: { url: appUrlFor(code) } }]] }
    });
    return;
  }
  await tgApi('sendMessage', {
    chat_id: msg.chat.id,
    text: START_TEXT,
    reply_markup: { inline_keyboard: [[{ text: '🎮 Играть', web_app: { url: APP_URL } }]] }
  });
}

// Проверка initData по официальной схеме Telegram Mini Apps
function verifyInitData(initData) {
  // режим разработки: токена нет — вход не проверяем
  const tokens = [BOT_TOKEN, BOT_TOKEN_OLD].filter(Boolean);
  if (!tokens.length) return null;
  const params = new URLSearchParams(initData || '');
  const hash = params.get('hash');
  if (!hash) return null;
  params.delete('hash');
  const dataCheck = [...params.entries()].map(([k, v]) => `${k}=${v}`).sort().join('\n');
  // подходит любой из токенов: игроки со старым ботом ещё какое-то время заходят
  const signed = tokens.some(token => {
    const secret = crypto.createHmac('sha256', 'WebAppData').update(token).digest();
    return crypto.createHmac('sha256', secret).update(dataCheck).digest('hex') === hash;
  });
  if (!signed) return null;
  if (Date.now() / 1000 - Number(params.get('auth_date')) > 86400) return null;
  const user = JSON.parse(params.get('user') || 'null');
  return user && user.id ? { id: user.id, name: user.first_name || user.username || String(user.id) } : null;
}

// ---- HTTP ----
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'application/javascript', '.css': 'text/css' };
const COMPRESSIBLE = /^(text\/|application\/(javascript|json))/;
const staticCache = new Map();     // путь -> { buf, gz, br, etag, type }
function staticEntry(full) {
  const hit = staticCache.get(full);
  if (hit) return hit;
  const buf = fs.readFileSync(full);
  const type = MIME[path.extname(full)] || 'application/octet-stream';
  const entry = { buf, type, etag: '"' + crypto.createHash('sha1').update(buf).digest('base64url').slice(0, 20) + '"' };
  // мелочь сжимать смысла нет: заголовки съедят выигрыш
  if (COMPRESSIBLE.test(type) && buf.length > 1024) {
    entry.gz = zlib.gzipSync(buf, { level: 9 });
    try { entry.br = zlib.brotliCompressSync(buf, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 9 } }); } catch (e) { entry.br = null; }
  }
  staticCache.set(full, entry);
  return entry;
}
const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://x');

  // healthz: крошечный ответ для пингеров, которые не дают Render уснуть.
  // Ни базы, ни статики — поэтому пинг не нагружает ни Postgres, ни логи.
  if (url.pathname === '/healthz') {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    return res.end(req.method === 'HEAD' ? undefined : JSON.stringify({ ok: true, uptime: Math.round(process.uptime()) }));
  }

  if (url.pathname === '/api/stats') {
    return q(`
      SELECT u.id AS id, u.name AS name, r.game AS game,
        SUM(CASE WHEN r.outcome = 'win' THEN 1 ELSE 0 END) AS wins,
        SUM(CASE WHEN r.outcome = 'loss' THEN 1 ELSE 0 END) AS losses,
        SUM(CASE WHEN r.outcome = 'draw' THEN 1 ELSE 0 END) AS draws
      FROM results r JOIN users u ON u.id = r.player_id
      GROUP BY u.id, u.name, r.game ORDER BY wins DESC LIMIT 100`)
      .then(rows => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(rows)); })
      .catch(e => { console.error('stats', e); res.writeHead(500, { 'Content-Type': 'application/json' }); res.end('[]'); });
  }

  // Сезон: победы за текущую неделю (с понедельника по UTC)
  if (url.pathname === '/api/season') {
    return seasonRows()
      .then(data => { res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' }); res.end(JSON.stringify(data)); })
      .catch(e => { console.error('season', e); res.writeHead(500, { 'Content-Type': 'application/json' }); res.end('{"rows":[]}'); });
  }

  // Рекорды Змейки: лучший результат каждого игрока
  if (url.pathname === '/api/snake/top') {
    return q(`
      SELECT u.name AS name, MAX(s.score) AS score
      FROM snake_scores s LEFT JOIN users u ON u.id = s.player_id
      GROUP BY s.player_id, u.name
      ORDER BY score DESC, MAX(s.played_at) ASC LIMIT 10`)
      .then(rows => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ top: rows })); })
      .catch(e => { console.error('snake top', e); res.writeHead(500, { 'Content-Type': 'application/json' }); res.end('{"top":[]}'); });
  }

  if (url.pathname.startsWith('/admin/api/')) {
    return handleAdminApi(req, res, url).catch(e => {
      console.error('admin api', e);
      if (!res.headersSent) { res.writeHead(500, { 'Content-Type': 'application/json' }); res.end('{"error":"server"}'); }
    });
  }

  if (req.method === 'POST' && url.pathname === WEBHOOK_PATH) {
    let body = '';
    req.on('data', chunk => { body += chunk; if (body.length > 1e6) req.destroy(); });
    req.on('end', () => {
      res.writeHead(200); res.end('ok'); // отвечаем сразу, чтобы Telegram не повторял запрос
      try { handleUpdate(JSON.parse(body)).catch(e => console.error('handleUpdate', e)); } catch (e) { console.error('bad update', e); }
    });
    return;
  }

  let file = url.pathname === '/' ? '/index.html' : url.pathname;
  if (file === '/admin' || file === '/admin/') file = '/admin/index.html';
  const full = path.join(__dirname, 'public', path.normalize(file));
  if (!full.startsWith(path.join(__dirname, 'public'))) { res.writeHead(403); return res.end(); }

  // Статика: сжимаем один раз и держим в памяти. index.html — 218 КБ, gzip даёт
  // 57 КБ (в 3,8 раза меньше), brotli — ещё меньше. Раньше файл уходил как есть.
  let entry;
  try { entry = staticEntry(full); } catch (e) { res.writeHead(404); return res.end('Not found'); }
  const headers = {
    'Content-Type': entry.type,
    'ETag': entry.etag,
    'Cache-Control': 'no-cache',      // браузер перепроверяет, но не качает заново
    'Vary': 'Accept-Encoding'
  };
  if ((req.headers['if-none-match'] || '') === entry.etag) { res.writeHead(304, headers); return res.end(); }
  const ae = String(req.headers['accept-encoding'] || '');
  let body = entry.buf;
  if (entry.br && /\bbr\b/.test(ae)) { headers['Content-Encoding'] = 'br'; body = entry.br; }
  else if (entry.gz && /\bgzip\b/.test(ae)) { headers['Content-Encoding'] = 'gzip'; body = entry.gz; }
  res.writeHead(200, headers);
  res.end(req.method === 'HEAD' ? undefined : body);
});

// =====================================================
// Игровые движки. Каждый движок: init, current, legal, apply, result, bot, view
// =====================================================
const inside = (r, c) => r >= 0 && r < 8 && c >= 0 && c < 8;

// ---- Камень-ножницы-бумага ----
const RPS_WIN = { rock: 'scissors', scissors: 'paper', paper: 'rock' };
const RPS = {
  init: () => ({ moves: [null, null] }),
  current: s => [0, 1].filter(i => !s.moves[i]),
  legal: (s, seat) => (s.moves[seat] ? [] : ['rock', 'paper', 'scissors']),
  apply: (s, seat, mv) => (s.moves[seat] || !['rock', 'paper', 'scissors'].includes(mv)
    ? null : { moves: s.moves.map((m, i) => (i === seat ? mv : m)) }),
  result(s) {
    const [a, b] = s.moves;
    if (!a || !b) return null;
    if (a === b) return { winner: 'draw' };
    return { winner: RPS_WIN[a] === b ? 0 : 1 };
  },
  bot: () => ['rock', 'paper', 'scissors'][Math.floor(Math.random() * 3)],
  view: (s, over) => (over ? { moves: s.moves } : { ready: s.moves.map(Boolean) })
};

// ---- Крестики-нолики ----
const TTT_LINES = [[0,1,2],[3,4,5],[6,7,8],[0,3,6],[1,4,7],[2,5,8],[0,4,8],[2,4,6]];
function tttWinner(b) {
  for (const [a, c, d] of TTT_LINES) if (b[a] && b[a] === b[c] && b[a] === b[d]) return b[a];
  return b.every(Boolean) ? 'draw' : null;
}
// перебор всех продолжений с отсечением: так бот на «сложно» не проигрывает никогда
const tttMemo = new Map();   // позиция -> оценка, чтобы ход считался мгновенно
function tttScore(board, mark, me, alpha = -Infinity, beta = Infinity) {
  const key = board.map(v => v || '.').join('') + mark + me;   // пустая клетка — точка, иначе позиции склеиваются
  const cached = tttMemo.get(key);
  if (cached !== undefined) return cached;
  const w = tttWinner(board);
  if (w) return w === 'draw' ? 0 : (w === me ? 10 : -10);
  const empty = board.map((v, i) => (v ? null : i)).filter(i => i !== null);
  const next = mark === 'X' ? 'O' : 'X';
  let best = mark === me ? -Infinity : Infinity;
  for (const i of empty) {
    const b = board.slice();
    b[i] = mark;
    const score = tttScore(b, next, me, alpha, beta);
    if (mark === me) {
      best = Math.max(best, score);
      alpha = Math.max(alpha, best);
    } else {
      best = Math.min(best, score);
      beta = Math.min(beta, best);
    }
    if (beta <= alpha) break;   // дальше искать бессмысленно
  }
  if (beta <= alpha) return best;   // отсечённые значения не кэшируем
  if (tttMemo.size < 20000) tttMemo.set(key, best);
  return best;
}

function tttBest(s, seat) {
  const me = seat === 0 ? 'X' : 'O';
  const empty = s.board.map((v, i) => (v ? null : i)).filter(i => i !== null);
  let best = empty[0] !== undefined ? empty[0] : undefined;
  let bestScore = -Infinity;
  for (const i of empty) {
    const b = s.board.slice();
    b[i] = me;
    const score = tttScore(b, me === 'X' ? 'O' : 'X', me);
    if (score > bestScore) { bestScore = score; best = i; }
  }
  return best;
}

const TTT = {
  init: () => ({ board: Array(9).fill(null), turn: 0 }),
  current: s => (tttWinner(s.board) ? [] : [s.turn]),
  legal: (s, seat) => {
    if (s.turn !== seat || tttWinner(s.board)) return [];
    return s.board.map((v, i) => (v ? null : i)).filter(i => i !== null);
  },
  apply(s, seat, cell) {
    if (!TTT.legal(s, seat).includes(cell)) return null;
    const board = s.board.slice();
    board[cell] = seat === 0 ? 'X' : 'O';
    return { board, turn: 1 - s.turn };
  },
  result(s) {
    const w = tttWinner(s.board);
    if (!w) return null;
    return { winner: w === 'draw' ? 'draw' : (w === 'X' ? 0 : 1) };
  },
  bot(s, seat) {
    const mine = seat === 0 ? 'X' : 'O';
    const theirs = seat === 0 ? 'O' : 'X';
    const empty = s.board.map((v, i) => (v ? null : i)).filter(i => i !== null);
    for (const mark of [mine, theirs]) {
      for (const i of empty) {
        const b = s.board.slice(); b[i] = mark;
        if (tttWinner(b) === mark) return i;
      }
    }
    if (!s.board[4]) return 4;
    const corners = [0, 2, 6, 8].filter(i => !s.board[i]);
    if (corners.length) return corners[Math.floor(Math.random() * corners.length)];
    return empty[Math.floor(Math.random() * empty.length)];
  },
  // «сложно»: полный перебор вместо жадной тактики
  botMove(s, seat, level) {
    if (level === 'hard') {
      const mv = tttBest(s, seat);
      if (mv !== undefined) return mv;
    }
    return TTT.bot(s, seat);
  },
  view: s => ({ board: s.board, turn: s.turn })
};

// ---- Шахматы (с рокировкой и взятием на проходе, превращение в ферзя) ----
const CH_VAL = { p: 1, n: 3, b: 3, r: 5, q: 9, k: 0 };
const KN = [[-2,-1],[-2,1],[-1,-2],[-1,2],[1,-2],[1,2],[2,-1],[2,1]];
const KG = [[-1,-1],[-1,0],[-1,1],[0,-1],[0,1],[1,-1],[1,0],[1,1]];
const DIAG = [[-1,-1],[-1,1],[1,-1],[1,1]];
const ORTH = [[-1,0],[1,0],[0,-1],[0,1]];
const ROOK_CORNER = { 0: 'bQ', 7: 'bK', 56: 'wQ', 63: 'wK' };

const chAt = (b, r, c) => (inside(r, c) ? b[r * 8 + c] : null);

function rayAttacked(b, r, c, dr, dc, by, types) {
  let rr = r + dr, cc = c + dc;
  while (inside(rr, cc)) {
    const p = b[rr * 8 + cc];
    if (p) return p.c === by && types.includes(p.t);
    rr += dr; cc += dc;
  }
  return false;
}

function attacked(b, sq, by) {
  const r = Math.floor(sq / 8), c = sq % 8;
  const pr = by === 'w' ? r + 1 : r - 1;
  for (const dc of [-1, 1]) { const p = chAt(b, pr, c + dc); if (p && p.c === by && p.t === 'p') return true; }
  for (const [dr, dc] of KN) { const p = chAt(b, r + dr, c + dc); if (p && p.c === by && p.t === 'n') return true; }
  for (const [dr, dc] of KG) { const p = chAt(b, r + dr, c + dc); if (p && p.c === by && p.t === 'k') return true; }
  for (const [dr, dc] of DIAG) if (rayAttacked(b, r, c, dr, dc, by, ['b', 'q'])) return true;
  for (const [dr, dc] of ORTH) if (rayAttacked(b, r, c, dr, dc, by, ['r', 'q'])) return true;
  return false;
}

function kingSquare(b, col) {
  for (let i = 0; i < 64; i++) if (b[i] && b[i].c === col && b[i].t === 'k') return i;
  return -1;
}
function inCheck(b, col) {
  const k = kingSquare(b, col);
  return k >= 0 && attacked(b, k, col === 'w' ? 'b' : 'w');
}

function chPseudo(s, from) {
  const b = s.board, p = b[from], col = p.c, opp = col === 'w' ? 'b' : 'w';
  const r = Math.floor(from / 8), c = from % 8;
  const moves = [];
  const to = (tr, tc, extra) => {
    const t = chAt(b, tr, tc);
    if (inside(tr, tc) && (!t || t.c !== col)) moves.push({ from, to: tr * 8 + tc, ...extra });
  };
  const slide = (dr, dc) => {
    let rr = r + dr, cc = c + dc;
    while (inside(rr, cc)) {
      const t = b[rr * 8 + cc];
      if (t) { if (t.c === opp) moves.push({ from, to: rr * 8 + cc }); break; }
      moves.push({ from, to: rr * 8 + cc });
      rr += dr; cc += dc;
    }
  };

  if (p.t === 'p') {
    const dir = col === 'w' ? -1 : 1, startR = col === 'w' ? 6 : 1, promoR = col === 'w' ? 0 : 7;
    const push = (sq, extra) => {
      if (Math.floor(sq / 8) === promoR) for (const pp of ['q', 'r', 'b', 'n']) moves.push({ from, to: sq, promo: pp, ...extra });
      else moves.push({ from, to: sq, ...extra });
    };
    const fr = r + dir;
    if (inside(fr, c) && !b[fr * 8 + c]) {
      push(fr * 8 + c, {});
      const fr2 = r + 2 * dir;
      if (r === startR && !b[fr2 * 8 + c]) moves.push({ from, to: fr2 * 8 + c, dbl: true });
    }
    for (const dc of [-1, 1]) {
      const tr = r + dir, tc = c + dc;
      if (!inside(tr, tc)) continue;
      const t = b[tr * 8 + tc];
      if (t && t.c === opp) push(tr * 8 + tc, {});
      else if (s.ep === tr * 8 + tc) moves.push({ from, to: tr * 8 + tc, enpassant: true });
    }
    return moves;
  }
  if (p.t === 'n') for (const [dr, dc] of KN) to(r + dr, c + dc, {});
  if (p.t === 'k') {
    for (const [dr, dc] of KG) to(r + dr, c + dc, {});
    const base = col === 'w' ? 56 : 0;
    if (from === base + 4 && !attacked(b, from, opp)) {
      const rk = b[base + 7], rq = b[base];
      if (s.castle[col + 'K'] && rk && rk.t === 'r' && rk.c === col && !b[base + 5] && !b[base + 6]
        && !attacked(b, base + 5, opp) && !attacked(b, base + 6, opp))
        moves.push({ from, to: base + 6, castle: 'K' });
      if (s.castle[col + 'Q'] && rq && rq.t === 'r' && rq.c === col && !b[base + 1] && !b[base + 2] && !b[base + 3]
        && !attacked(b, base + 3, opp) && !attacked(b, base + 2, opp))
        moves.push({ from, to: base + 2, castle: 'Q' });
    }
  }
  if (p.t === 'b' || p.t === 'q') for (const [dr, dc] of DIAG) slide(dr, dc);
  if (p.t === 'r' || p.t === 'q') for (const [dr, dc] of ORTH) slide(dr, dc);
  return moves;
}

function chMake(s, mv) {
  const b = s.board.slice();
  const p = b[mv.from], col = p.c;
  b[mv.to] = p; b[mv.from] = null;
  if (mv.enpassant) b[mv.to + (col === 'w' ? 8 : -8)] = null;
  if (mv.castle) {
    const base = col === 'w' ? 56 : 0;
    if (mv.castle === 'K') { b[base + 5] = b[base + 7]; b[base + 7] = null; }
    else { b[base + 3] = b[base]; b[base] = null; }
  }
  if (mv.promo) b[mv.to] = { c: col, t: mv.promo };
  const castle = { ...s.castle };
  if (p.t === 'k') { castle[col + 'K'] = false; castle[col + 'Q'] = false; }
  for (const sq of [mv.from, mv.to]) if (ROOK_CORNER[sq]) castle[ROOK_CORNER[sq]] = false;
  return {
    board: b,
    turn: col === 'w' ? 'b' : 'w',
    castle,
    ep: mv.dbl ? (mv.from + mv.to) / 2 : null,
    idle: (p.t === 'p' || mv.enpassant || s.board[mv.to]) ? 0 : (s.idle || 0) + 1,
    last: { from: mv.from, to: mv.to }
  };
}

function chLegal(s) {
  const out = [];
  for (let i = 0; i < 64; i++) {
    const p = s.board[i];
    if (!p || p.c !== s.turn) continue;
    for (const m of chPseudo(s, i)) if (!inCheck(chMake(s, m).board, s.turn)) out.push(m);
  }
  return out;
}

const CH = {
  init: () => {
    const b = Array(64).fill(null);
    const back = ['r', 'n', 'b', 'q', 'k', 'b', 'n', 'r'];
    for (let c = 0; c < 8; c++) {
      b[c] = { c: 'b', t: back[c] }; b[8 + c] = { c: 'b', t: 'p' };
      b[48 + c] = { c: 'w', t: 'p' }; b[56 + c] = { c: 'w', t: back[c] };
    }
    return { board: b, turn: 'w', castle: { wK: true, wQ: true, bK: true, bQ: true }, ep: null, idle: 0, last: null };
  },
  current: s => [s.turn === 'w' ? 0 : 1],
  legal: (s, seat) => (seat === (s.turn === 'w' ? 0 : 1) ? chLegal(s) : []),
  apply(s, seat, mv) {
    const found = CH.legal(s, seat).find(x => JSON.stringify(x) === JSON.stringify(mv));
    return found ? chMake(s, found) : null;
  },
  result(s) {
    if (chLegal(s).length) return s.idle >= 100 ? { winner: 'draw' } : null; // правило 50 ходов
    if (inCheck(s.board, s.turn)) return { winner: s.turn === 'w' ? 1 : 0 };
    return { winner: 'draw' };
  },
  bot(s) {
    const L = chLegal(s);
    let best = null, bestScore = -Infinity;
    for (const m of L) {
      const target = s.board[m.to] || (m.enpassant ? { t: 'p' } : null);
      const score = (target ? CH_VAL[target.t] : 0) + (m.promo ? 8 : 0) + (m.castle ? 0.5 : 0) + Math.random() * 0.5;
      if (score > bestScore) { bestScore = score; best = m; }
    }
    return best;
  },

  // «сложно»: двухходовый расчёт — не подставляем фигуры под размен
  botMove(s, seat, level) {
    if (level !== 'hard') return CH.bot(s, seat);
    const L = chLegal(s);
    if (!L.length) return null;
    let best = L[0], bestScore = -Infinity;
    for (const m of L) {
      const after = chMake(s, m);
      const taken = s.board[m.to] || (m.enpassant ? { t: 'p' } : null);
      const gain = (taken ? CH_VAL[taken.t] : 0) + (m.promo ? 8 : 0);
      // насколько дорого соперник может ответить
      let risk = 0;
      for (const r of chLegal(after)) {
        const target = after.board[r.to];
        if (!target || target.c !== after.turn) continue;
        risk = Math.max(risk, CH_VAL[target.t]);
      }
      const score = gain * 2 - risk + Math.random() * 0.2;
      if (score > bestScore) { bestScore = score; best = m; }
    }
    return best;
  },
  view(s) {
    const check = inCheck(s.board, s.turn) ? kingSquare(s.board, s.turn) : null;
    return { board: s.board, turn: s.turn, check, last: s.last };
  }
};

// ---- Шашки (русские правила) ----
// Простая шашка ходит на одну клетку вперёд и бьёт в любую сторону (назад тоже).
// Дамка ходит по диагонали на любое расстояние и бьёт на любое расстояние (летающая дамка).
// Бой обязателен. Серия взятий продолжается. Превращение в дамку заканчивает ход.
// Ничья после 40 ходов без взятий.
const CK_DIAG = [[-1, -1], [-1, 1], [1, -1], [1, 1]];
const CK_FWD = { w: [[-1, -1], [-1, 1]], b: [[1, -1], [1, 1]] };
const ckPromoRow = c => (c === 'w' ? 0 : 7);

// Обычные ходы без взятия
function ckSteps(b, i, p) {
  const r = Math.floor(i / 8), c = i % 8, out = [];
  const dirs = p.k ? CK_DIAG : CK_FWD[p.c];
  for (const [dr, dc] of dirs) {
    let rr = r + dr, cc = c + dc;
    while (inside(rr, cc) && !b[rr * 8 + cc]) {
      out.push({ path: [i, rr * 8 + cc] });
      if (!p.k) break;
      rr += dr; cc += dc;
    }
  }
  return out;
}

// Варианты одного взятия из клетки from. taken — уже взятые в этом ходу фигуры (их нельзя бить второй раз)
function ckJumpOptions(b, from, p, taken) {
  const r = Math.floor(from / 8), c = from % 8, out = [];
  for (const [dr, dc] of CK_DIAG) {
    if (!p.k) {
      const r1 = r + dr, c1 = c + dc, r2 = r + 2 * dr, c2 = c + 2 * dc;
      if (!inside(r2, c2)) continue;
      const mid = b[r1 * 8 + c1];
      if (mid && mid.c !== p.c && !taken.has(r1 * 8 + c1) && !b[r2 * 8 + c2]) {
        out.push({ over: r1 * 8 + c1, land: [r2 * 8 + c2] });
      }
    } else {
      let rr = r + dr, cc = c + dc;
      while (inside(rr, cc) && !b[rr * 8 + cc]) { rr += dr; cc += dc; }
      if (!inside(rr, cc)) continue;
      const sq = rr * 8 + cc, mid = b[sq];
      if (!mid || mid.c === p.c || taken.has(sq)) continue;
      const lands = [];
      let lr = rr + dr, lc = cc + dc;
      while (inside(lr, lc) && !b[lr * 8 + lc]) { lands.push(lr * 8 + lc); lr += dr; lc += dc; }
      if (lands.length) out.push({ over: sq, land: lands });
    }
  }
  return out;
}

// Все цепочки взятий из клетки; возвращает массивы клеток пути
function ckChains(b, from, p, taken, path, out) {
  let extended = false;
  for (const opt of ckJumpOptions(b, from, p, taken)) {
    for (const land of opt.land) {
      extended = true;
      const nt = new Set(taken); nt.add(opt.over);
      if (!p.k && Math.floor(land / 8) === ckPromoRow(p.c)) {
        out.push([...path, land]); // превращение заканчивает ход
      } else {
        ckChains(b, land, p, nt, [...path, land], out);
      }
    }
  }
  if (!extended && path.length > 1) out.push(path);
}

function ckLegal(s, color) {
  const caps = [], steps = [];
  for (let i = 0; i < 64; i++) {
    const p = s.board[i];
    if (!p || p.c !== color) continue;
    const bb = s.board.slice();
    bb[i] = null;
    const found = [];
    ckChains(bb, i, p, new Set(), [i], found);
    for (const path of found) caps.push({ path, cap: true });
    steps.push(...ckSteps(s.board, i, p));
  }
  return caps.length ? caps : steps;
}

function ckMake(s, m) {
  const b = s.board.slice();
  let p = b[m.path[0]];
  b[m.path[0]] = null;
  let captured = false;
  for (let i = 0; i < m.path.length - 1; i++) {
    const a = m.path[i], z = m.path[i + 1];
    const ra = Math.floor(a / 8), ca = a % 8, rz = Math.floor(z / 8), cz = z % 8;
    const dr = Math.sign(rz - ra), dc = Math.sign(cz - ca);
    let rr = ra + dr, cc = ca + dc;
    while (rr !== rz) {
      const sq = rr * 8 + cc;
      if (b[sq]) { b[sq] = null; captured = true; break; }
      rr += dr; cc += dc;
    }
  }
  const to = m.path[m.path.length - 1];
  if (!p.k && Math.floor(to / 8) === ckPromoRow(p.c)) p = { ...p, k: true };
  b[to] = p;
  return { board: b, turn: s.turn === 'w' ? 'b' : 'w', idle: captured ? 0 : s.idle + 1, last: { path: m.path } };
}

const CK = {
  init: () => {
    const b = Array(64).fill(null);
    for (let r = 0; r < 8; r++) for (let c = 0; c < 8; c++) {
      if ((r + c) % 2 !== 1) continue;
      if (r < 3) b[r * 8 + c] = { c: 'b', k: false };
      else if (r > 4) b[r * 8 + c] = { c: 'w', k: false };
    }
    return { board: b, turn: 'w', idle: 0, last: null };
  },
  current: s => [s.turn === 'w' ? 0 : 1],
  legal: (s, seat) => (seat === (s.turn === 'w' ? 0 : 1) ? ckLegal(s, s.turn) : []),
  apply(s, seat, mv) {
    const found = CK.legal(s, seat).find(x => JSON.stringify(x) === JSON.stringify(mv));
    return found ? ckMake(s, found) : null;
  },
  result(s) {
    if (ckLegal(s, s.turn).length) return s.idle >= 40 ? { winner: 'draw' } : null;
    return { winner: s.turn === 'w' ? 1 : 0 };
  },
  // «сложно»: смотрим, кого соперник заберёт ответным боем
  botMove(s, seat, level) {
    if (level !== 'hard') return CK.bot(s, seat);
    const L = ckLegal(s, s.turn);
    if (!L.length) return undefined;
    let best = L[0], bestScore = -Infinity;
    for (const m of L) {
      const after = ckMake(s, m);
      let risk = 0;
      for (const r of ckLegal(after, after.turn)) {
        const len = r.cap ? r.path.length - 1 : 0;
        if (len > risk) risk = len;
      }
      const gain = m.cap ? m.path.length - 1 : 0;
      const score = gain * 3 - risk * 2;
      if (score > bestScore) { bestScore = score; best = m; }
    }
    return best;
  },

  bot(s) {
    const L = ckLegal(s, s.turn);
    if (!L.length) return undefined;
    // бот выбирает самое длинное взятие, иначе случайный ход
    const caps = L.filter(m => m.cap);
    if (caps.length) {
      const maxLen = Math.max(...caps.map(m => m.path.length));
      const best = caps.filter(m => m.path.length === maxLen);
      return best[Math.floor(Math.random() * best.length)];
    }
    return L[Math.floor(Math.random() * L.length)];
  },
  view: s => ({ board: s.board, turn: s.turn, last: s.last })
};

// ---- Сапёр вдвоём ----
// Поле 9x9, 10 мин. Игроки ходят по очереди, открывая клетку.
// Первая клетка всегда безопасна. Если открыта мина — игрок проигрывает.
// Пустая клетка без мин рядом открывает соседей. Когда открыты все безопасные клетки,
// побеждает тот, у кого больше открытых клеток.
const MN_COUNT = 10;
const mnNeighbors = i => {
  const r = Math.floor(i / 9), c = i % 9, out = [];
  for (let dr = -1; dr <= 1; dr++) for (let dc = -1; dc <= 1; dc++) {
    if (!dr && !dc) continue;
    const rr = r + dr, cc = c + dc;
    if (rr >= 0 && rr < 9 && cc >= 0 && cc < 9) out.push(rr * 9 + cc);
  }
  return out;
};
const mnCount = (mines, i) => mnNeighbors(i).filter(j => mines[j]).length;

function mnPlace(first) {
  const forbidden = new Set([first, ...mnNeighbors(first)]);
  const free = [];
  for (let i = 0; i < 81; i++) if (!forbidden.has(i)) free.push(i);
  const mines = Array(81).fill(false);
  for (let k = 0; k < MN_COUNT; k++) {
    const j = Math.floor(Math.random() * free.length);
    mines[free[j]] = true;
    free.splice(j, 1);
  }
  return mines;
}

const MINES = {
  init: () => ({ mines: null, open: Array(81).fill(null), turn: 0, lost: null, over: false, last: null }),
  current: s => (s.over ? [] : [s.turn]),
  legal: (s, seat) => {
    if (s.over || s.turn !== seat) return [];
    const out = [];
    for (let i = 0; i < 81; i++) if (s.open[i] === null) out.push(i);
    return out;
  },
  apply(s, seat, cell) {
    if (!MINES.legal(s, seat).includes(cell)) return null;
    const mines = s.mines || mnPlace(cell);
    const open = s.open.slice();
    let lost = s.lost;
    open[cell] = seat;
    if (mines[cell]) {
      lost = seat;
    } else if (mnCount(mines, cell) === 0) {
      // открываем всю область пустых клеток
      const queue = [cell];
      while (queue.length) {
        const i = queue.shift();
        if (mnCount(mines, i) !== 0) continue;
        for (const j of mnNeighbors(i)) {
          if (open[j] === null && !mines[j]) { open[j] = seat; queue.push(j); }
        }
      }
    }
    const unopened = open.filter(v => v === null).length;
    const over = lost !== null || unopened === MN_COUNT;
    return { mines, open, turn: 1 - s.turn, lost, over, last: cell };
  },
  result(s) {
    if (!s.over) return null;
    if (s.lost !== null) return { winner: 1 - s.lost };
    const a = s.open.filter(v => v === 0).length;
    const b = s.open.filter(v => v === 1).length;
    if (a === b) return { winner: 'draw' };
    return { winner: a > b ? 0 : 1 };
  },
  bot(s) {
    if (!s.mines) return 40; // первый ход — центр, он всегда безопасен
    const L = MINES.legal(s, s.turn);
    return L.length ? L[Math.floor(Math.random() * L.length)] : undefined;
  },
  view(s, over) {
    const score = [s.open.filter(v => v === 0).length, s.open.filter(v => v === 1).length];
    return {
      cells: s.open.map((o, i) => {
        if (o !== null) return { n: s.mines ? mnCount(s.mines, i) : 0, o, mine: !!(s.mines && s.mines[i]) };
        if (over && s.mines && s.mines[i]) return { n: 0, o: null, mine: true };
        return null;
      }),
      turn: s.turn, lost: s.lost, last: s.last, score
    };
  }
};

// ---- Морской бой: поле 10×10, флоты скрыты, попадание даёт повторный выстрел ----
// sea:start
const SEA_N = 10;
const SEA_FLEET = [4, 3, 3, 2, 2, 2, 1, 1, 1, 1];   // классический флот из 10 кораблей
const SEA_CELLS = SEA_N * SEA_N;

// соседняя клетка по шагу, либо -1 за краем поля
function seaShift(i, step) {
  if (i < 0 || i >= SEA_CELLS) return -1;
  const r = Math.floor(i / SEA_N), c = i % SEA_N;
  if (step === 1) return c < SEA_N - 1 ? i + 1 : -1;
  if (step === -1) return c > 0 ? i - 1 : -1;
  if (step === SEA_N) return r < SEA_N - 1 ? i + SEA_N : -1;
  if (step === -SEA_N) return r > 0 ? i - SEA_N : -1;
  return -1;
}

const seaNeighbors = i => {
  const r = Math.floor(i / SEA_N), c = i % SEA_N, out = [];
  for (let dr = -1; dr <= 1; dr++) {
    for (let dc = -1; dc <= 1; dc++) {
      if (!dr && !dc) continue;
      const nr = r + dr, nc = c + dc;
      if (nr >= 0 && nr < SEA_N && nc >= 0 && nc < SEA_N) out.push(nr * SEA_N + nc);
    }
  }
  return out;
};

// проверка расстановки: состав флота, прямые линии, без касаний даже углами
function seaValidFleet(ships) {
  if (!Array.isArray(ships) || ships.length !== SEA_FLEET.length) return false;
  const want = SEA_FLEET.slice().sort((a, b) => b - a).join();
  const got = ships.map(cs => (Array.isArray(cs) ? cs.length : -1)).sort((a, b) => b - a).join();
  if (got !== want) return false;
  const used = new Set();
  for (const cells of ships) {
    if (!Array.isArray(cells) || !cells.length) return false;
    if (new Set(cells).size !== cells.length) return false;
    if (!cells.every(c => Number.isInteger(c) && c >= 0 && c < SEA_CELLS)) return false;
    const sorted = cells.slice().sort((a, b) => a - b);
    const rows = new Set(sorted.map(c => Math.floor(c / SEA_N)));
    const cols = new Set(sorted.map(c => c % SEA_N));
    if (rows.size > 1 && cols.size > 1) return false;              // не линия
    const step = rows.size === 1 ? 1 : SEA_N;
    for (let i = 1; i < sorted.length; i++) if (sorted[i] - sorted[i - 1] !== step) return false;
    for (const c of sorted) { if (used.has(c)) return false; used.add(c); }
  }
  for (const cells of ships) {
    for (const c of cells) {
      for (const n of seaNeighbors(c)) if (used.has(n) && !cells.includes(n)) return false;
    }
  }
  return true;
}

// случайная корректная расстановка (используется кнопкой «Расставить случайно» и ботом)
function seaRandomFleet(rnd = Math.random) {
  for (let attempt = 0; attempt < 100; attempt++) {
    const ships = [];
    const used = new Set();
    let ok = true;
    for (const len of SEA_FLEET) {
      let placed = false;
      for (let tryN = 0; tryN < 300 && !placed; tryN++) {
        const vertical = rnd() < .5;
        const r = Math.floor(rnd() * SEA_N), c = Math.floor(rnd() * SEA_N);
        if (vertical ? r + len > SEA_N : c + len > SEA_N) continue;
        const cells = [];
        for (let k = 0; k < len; k++) cells.push(vertical ? (r + k) * SEA_N + c : r * SEA_N + c + k);
        if (cells.some(x => used.has(x) || seaNeighbors(x).some(n => used.has(n)))) continue;
        cells.forEach(x => used.add(x));
        ships.push(cells);
        placed = true;
      }
      if (!placed) { ok = false; break; }
    }
    if (ok && seaValidFleet(ships)) return ships;
  }
  return null;
}

const SEA = {
  init: () => ({
    phase: 'place', ships: [null, null], ready: [false, false],
    shots: [{}, {}], turn: 0, over: false, winner: null, last: null
  }),
  // кто сейчас может ходить: в расстановке — ещё не готовые, в бою — чья очередь
  current: s => (s.over ? [] : s.phase === 'place'
    ? s.ready.map((r, i) => (r ? null : i)).filter(i => i !== null)
    : [s.turn]),
  legal(s, seat) {
    if (s.over) return [];
    if (s.phase === 'place') return s.ready[seat] ? [] : [{ kind: 'random' }];
    if (s.turn !== seat) return [];
    // ходы описываем так же, как их принимает apply: {kind:'shot', cell}
    const out = [];
    for (let i = 0; i < SEA_CELLS; i++) if (!(i in s.shots[seat])) out.push({ kind: 'shot', cell: i });
    return out;
  },
  apply(s, seat, mv) {
    if (!mv || s.over) return null;

    if (s.phase === 'place') {
      if (s.ready[seat]) return null;
      let fleet = null;
      if (mv.kind === 'random') fleet = seaRandomFleet();
      else if (mv.kind === 'place' && seaValidFleet(mv.ships)) {
        fleet = mv.ships.map(cs => cs.slice().sort((a, b) => a - b));
      }
      if (!fleet) return null;
      const ships = s.ships.slice(); ships[seat] = fleet;
      const ready = s.ready.slice(); ready[seat] = true;
      const both = ready.every(Boolean);
      return {
        ...s, ships, ready, phase: both ? 'battle' : 'place',
        turn: both ? 0 : s.turn, last: null
      };
    }

    if (s.phase !== 'battle' || s.turn !== seat) return null;
    if (mv.kind !== 'shot') return null;
    const cell = mv.cell;
    if (!Number.isInteger(cell) || cell < 0 || cell >= SEA_CELLS) return null;
    if (cell in s.shots[seat]) return null;

    const enemy = 1 - seat;
    const fleet = s.ships[enemy] || [];
    const ship = fleet.find(cs => cs.includes(cell));
    const shots = s.shots.map(o => ({ ...o }));
    const last = { cell, hit: !!ship, sunk: false, by: seat };
    let turn = s.turn;
    let over = false, winner = s.winner;

    if (ship) {
      shots[seat][cell] = 'hit';
      if (ship.every(c => shots[seat][c])) {
        ship.forEach(c => { shots[seat][c] = 'sunk'; });
        last.sunk = true;
      }
      if (fleet.every(cs => cs.every(c => shots[seat][c] === 'sunk'))) { over = true; winner = seat; }
    } else {
      shots[seat][cell] = 'miss';
      turn = enemy;
    }
    return { ...s, shots, turn, over, winner, last, phase: over ? 'over' : 'battle' };
  },
  result: s => (s.over ? { winner: s.winner } : null),
  // бот расставляет флот сразу при старте, не дожидаясь человека
  auto: (s, seat) => SEA.apply(s, seat, { kind: 'random' }),
  // «сложно»: если два попадания стоят в линию — бьём сразу за её концом,
  // а не случайным соседом
  botMove(s, seat, level) {
    if (level !== 'hard') return SEA.bot(s, seat);
    if (s.phase === 'place') return SEA.bot(s, seat);
    const marks = s.shots[seat] || {};
    const isHit = i => marks[i] === 'hit';
    const openCells = [];
    for (let i = 0; i < SEA_CELLS; i++) if (!(i in marks)) openCells.push(i);
    if (!openCells.length) return undefined;
    const isOpen = i => i >= 0 && i < SEA_CELLS && !(i in marks);
    for (const h of Object.keys(marks).map(Number).filter(isHit)) {
      for (const step of [1, -1, SEA_N, -SEA_N]) {
        const nb = seaShift(h, step);
        if (!isHit(nb)) continue;
        // идём вдоль линии до последнего попадания и целимся следом
        let tail = nb;
        while (isHit(seaShift(tail, step))) tail = seaShift(tail, step);
        const target = seaShift(tail, step);
        if (isOpen(target)) return { kind: 'shot', cell: target };
        const back = seaShift(h, -step);
        if (isOpen(back)) return { kind: 'shot', cell: back };
      }
    }
    return SEA.bot(s, seat);
  },

  bot(s, seat) {
    if (s.phase === 'place') return { kind: 'random' };
    const marks = s.shots[seat] || {};
    const open = [];
    for (let i = 0; i < SEA_CELLS; i++) if (!(i in marks)) open.push(i);
    if (!open.length) return undefined;
    // добиваем подбитые корабли: ищем соседей попаданий (без подглядывания в чужой флот)
    const wounded = Object.keys(marks).map(Number).filter(i => marks[i] === 'hit');
    if (wounded.length) {
      const cand = [];
      for (const i of wounded) {
        const r = Math.floor(i / SEA_N), c = i % SEA_N;
        if (r > 0) cand.push(i - SEA_N);
        if (r < SEA_N - 1) cand.push(i + SEA_N);
        if (c > 0) cand.push(i - 1);
        if (c < SEA_N - 1) cand.push(i + 1);
      }
      const free = cand.filter(i => !(i in marks));
      if (free.length) return { kind: 'shot', cell: free[Math.floor(Math.random() * free.length)] };
    }
    // иначе обстреливаем в шахматном порядке — так эффективнее
    const parity = open.filter(i => (Math.floor(i / SEA_N) + i % SEA_N) % 2 === 0);
    const pool = parity.length ? parity : open;
    return { kind: 'shot', cell: pool[Math.floor(Math.random() * pool.length)] };
  },
  view(s, over, seat = 0) {
    const enemy = 1 - seat;
    const myFleet = s.ships[seat] || [];
    const enemyFleet = s.ships[enemy] || [];
    const incoming = s.shots[enemy] || {};   // выстрелы соперника по моему полю
    const outgoing = s.shots[seat] || {};    // мои выстрелы по чужому
    const aliveOf = (fleet, marks) => fleet.filter(cs => !cs.every(c => marks[c] === 'sunk')).length;
    return {
      phase: s.phase,
      turn: s.turn,
      ready: s.ready,
      last: s.last,
      my: { ships: myFleet, marks: incoming, alive: aliveOf(myFleet, incoming) },
      enemy: {
        marks: outgoing,
        alive: aliveOf(enemyFleet, outgoing),
        // чужой флот раскрываем только после конца партии
        ships: s.over || over ? enemyFleet : null
      },
      total: SEA_FLEET.length
    };
  }
};
// sea:end

// ---- Уно: колода 108 карт, скрытые руки, выбор цвета после «дикой» карты ----
// uno:start
const UNO_COLORS = ['r', 'y', 'g', 'b'];
const UNO_COLOR_NAMES = { r: 'красный', y: 'жёлтый', g: 'зелёный', b: 'синий' };
const UNO_START = 7;                    // карт на руки

// полная колода: 0 по одной, 1–9 по две, действия по две на цвет, 4 «диких» и 4 «+4»
function unoDeck() {
  const deck = [];
  for (const c of UNO_COLORS) {
    deck.push({ c, v: '0' });
    for (let n = 1; n <= 9; n++) { deck.push({ c, v: String(n) }); deck.push({ c, v: String(n) }); }
    for (const v of ['skip', 'rev', 'd2']) { deck.push({ c, v }); deck.push({ c, v }); }
  }
  for (let i = 0; i < 4; i++) { deck.push({ c: 'w', v: 'wild' }); deck.push({ c: 'w', v: 'wd4' }); }
  return deck;
}

function unoShuffle(arr, rnd = Math.random) {
  const a = arr.slice();
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(rnd() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

const unoTop = s => s.discard[s.discard.length - 1];
// карту можно положить, если она «дикая», совпала по цвету или по значению
function unoCanPlay(card, s) {
  if (!card) return false;
  if (card.c === 'w') return true;
  if (card.c === s.color) return true;
  const top = unoTop(s);
  return top.c !== 'w' && card.v === top.v;
}

// добрать из колоды; если она кончилась — тасуем сброс, оставляя верхнюю карту
function unoTake(s, n) {
  let deck = s.deck.slice(), discard = s.discard.slice();
  const cards = [];
  for (let i = 0; i < n; i++) {
    if (!deck.length) {
      if (discard.length <= 1) break;
      const top = discard[discard.length - 1];
      deck = unoShuffle(discard.slice(0, -1));
      discard = [top];
    }
    cards.push(deck.pop());
  }
  return { deck, discard, cards };
}

// сколько мест за столом (2 или 3): по числу рук
const unoSeats = s => s.hands.length || 2;
// следующий игрок по кругу с учётом направления («разворот» меняет его)
function unoStep(s, from, k = 1) {
  const n = unoSeats(s);
  return ((from + s.dir * k) % n + n) % n;
}
const unoOthers = (s, seat) => s.hands.map((_, i) => i).filter(i => i !== seat);

const UNO = {
  // мест за столом: двое или трое
  init: (n = 2) => {
    const seats = Math.max(2, Math.min(3, Math.round(Number(n)) || 2));
    const deck = unoShuffle(unoDeck());
    // стартовая карта — только число, чтобы первый ход был понятным
    let at = deck.length - 1;
    while (at > 0 && !/^[0-9]$/.test(deck[at].v)) at--;
    const first = deck[at];
    const rest = deck.slice(0, at).concat(deck.slice(at + 1));
    let st = {
      deck: rest, discard: [first], hands: [], color: first.c, dir: 1,
      turn: 0, drew: null, pendingColor: null, over: false, winner: null, last: null
    };
    for (let seat = 0; seat < seats; seat++) {
      const r = unoTake(st, UNO_START);
      st.deck = r.deck; st.discard = r.discard;
      st.hands = st.hands.concat([r.cards]);
    }
    return st;
  },

  current: s => (s.over ? [] : [s.turn]),

  legal(s, seat) {
    if (s.over) return [];
    if (s.pendingColor !== null) return seat === s.turn ? UNO_COLORS.map(color => ({ kind: 'color', color })) : [];
    if (s.turn !== seat) return [];
    const hand = s.hands[seat];
    const out = [];
    if (s.drew !== null) {
      // после добора играем только взятой картой или пропускаем
      if (unoCanPlay(hand[s.drew], s)) out.push({ kind: 'play', i: s.drew });
      out.push({ kind: 'pass' });
      return out;
    }
    hand.forEach((card, i) => { if (unoCanPlay(card, s)) out.push({ kind: 'play', i }); });
    if (!out.length) out.push({ kind: 'draw' });
    return out;
  },

  apply(s, seat, mv) {
    if (!mv || s.over) return null;
    const seats = unoSeats(s);

    // выбор цвета после «дикой» карты
    if (s.pendingColor !== null) {
      if (seat !== s.turn || mv.kind !== 'color' || !UNO_COLORS.includes(mv.color)) return null;
      let st = { ...s, color: mv.color, pendingColor: null, drew: null };
      if (unoTop(st).v === 'wd4') {
        // следующий по кругу берёт четыре карты и пропускает ход
        const victim = unoStep(st, seat, 1);
        const r = unoTake(st, 4);
        const hands = st.hands.slice();
        hands[victim] = st.hands[victim].concat(r.cards);
        st = { ...st, deck: r.deck, discard: r.discard, hands, extra: { seat: victim, cards: r.cards.length } };
        st.turn = unoStep(st, seat, 2);
      } else {
        st.turn = unoStep(st, seat, 1);
      }
      st.last = { ...st.last, color: mv.color };
      return st;
    }

    if (s.turn !== seat) return null;

    if (mv.kind === 'draw') {
      if (s.drew !== null) return null;
      if (s.hands[seat].some(card => unoCanPlay(card, s))) return null;   // есть чем играть — брать нельзя
      const r = unoTake(s, 1);
      if (!r.cards.length) return null;
      const hand = s.hands[seat].concat(r.cards);
      const hands = s.hands.slice(); hands[seat] = hand;
      let st = { ...s, deck: r.deck, discard: r.discard, hands, drew: hand.length - 1, last: { actor: seat, card: r.cards[0], drawn: true } };
      if (!unoCanPlay(r.cards[0], st)) return { ...st, drew: null, turn: unoStep(st, seat, 1) };
      return st;
    }

    if (mv.kind === 'pass') {
      if (s.drew === null) return null;
      return { ...s, drew: null, turn: unoStep(s, seat, 1) };
    }

    if (mv.kind !== 'play') return null;
    const i = mv.i;
    const card = s.hands[seat][i];
    if (!card || !unoCanPlay(card, s)) return null;
    if (s.drew !== null && i !== s.drew) return null;

    const hand = s.hands[seat].slice(0, i).concat(s.hands[seat].slice(i + 1));
    const hands = s.hands.slice(); hands[seat] = hand;
    let st = {
      ...s, hands,
      discard: s.discard.concat([card]),
      color: card.c === 'w' ? s.color : card.c,
      drew: null,
      last: { actor: seat, card }
    };
    if (!hand.length) return { ...st, over: true, winner: seat };

    if (card.c === 'w') {
      // цвет ещё не выбран: сначала выбор, эффект «+4» — после него
      return { ...st, pendingColor: seat, turn: seat };
    }
    if (card.v === 'd2') {
      const victim = unoStep(st, seat, 1);
      const r = unoTake(st, 2);
      const handsN = st.hands.slice();
      handsN[victim] = st.hands[victim].concat(r.cards);
      return { ...st, deck: r.deck, discard: r.discard, hands: handsN, turn: unoStep(st, seat, 2), extra: { seat: victim, cards: r.cards.length } };
    }
    if (card.v === 'skip') return { ...st, turn: unoStep(st, seat, 2) };
    if (card.v === 'rev') {
      // на двоих «разворот» означает пропуск хода, на троих — смену направления
      const turned = { ...st, dir: -s.dir };
      return { ...turned, turn: seats === 2 ? seat : unoStep(turned, seat, 1) };
    }
    return { ...st, turn: unoStep(st, seat, 1) };
  },

  result: s => (s.over ? { winner: s.winner } : null),

  bot(s, seat) {
    if (s.over) return undefined;
    if (s.pendingColor !== null) {
      const counts = {};
      for (const c of UNO_COLORS) counts[c] = 0;
      s.hands[seat].forEach(card => { if (card.c !== 'w') counts[card.c]++; });
      const color = UNO_COLORS.slice().sort((a, b) => counts[b] - counts[a])[0];
      return { kind: 'color', color };
    }
    const hand = s.hands[seat];
    const options = [];
    hand.forEach((card, i) => { if (unoCanPlay(card, s)) options.push({ i, card }); });
    if (s.drew !== null) {
      const drawn = options.find(o => o.i === s.drew);
      return drawn ? { kind: 'play', i: drawn.i } : { kind: 'pass' };
    }
    if (!options.length) return { kind: 'draw' };
    // самый опасный соперник — тот, у кого меньше всех карт
    const enemyLeft = Math.min(...unoOthers(s, seat).map(i => s.hands[i].length));
    // приоритет: прижать соперника, когда у него мало карт, иначе сбрасывать числа
    const score = o => {
      const v = o.card.v;
      if (enemyLeft <= 2 && (v === 'd2' || v === 'wd4')) return 100;
      if (v === 'd2') return 40;
      if (v === 'skip' || v === 'rev') return 30;
      if (v === 'wd4') return 20;
      if (v === 'wild') return 10;
      return 50 - Number(v);
    };
    options.sort((a, b) => score(b) - score(a));
    return { kind: 'play', i: options[0].i };
  },

  view(s, over, seat = 0) {
    const hand = s.hands[seat] || [];
    const others = unoOthers(s, seat);
    const counts = s.hands.map(h => h.length);
    let playable = [];
    if (!s.over && s.turn === seat && s.pendingColor === null) {
      if (s.drew !== null) {
        if (unoCanPlay(hand[s.drew], s)) playable = [s.drew];
      } else {
        hand.forEach((card, i) => { if (unoCanPlay(card, s)) playable.push(i); });
      }
    }
    return {
      hand,
      playable,
      myCount: hand.length,
      count: counts,
      // главный соперник — ближайший по кругу; втроём ещё и второй
      enemyCount: counts[others[0]] || 0,
      opponents: others.map(i => ({ seat: i, count: counts[i] })),
      seats: unoSeats(s),
      dir: s.dir,
      top: unoTop(s),
      color: s.color,
      turn: s.turn,
      drew: s.drew !== null && s.turn === seat ? s.drew : null,
      picking: s.pendingColor !== null && s.pendingColor === seat,
      last: s.last,
      extra: s.extra || null,
      deckCount: s.deck.length,
      over: s.over,
      winner: s.winner
    };
  }
};
// uno:end

// ---- Домино: набор 0–6 (28 камней), базар, «рыба» ----
// domino:start
const DOM_MAX = 6;                                  // камни 0–0 … 6–6
const DOM_HAND = 7;                                  // по семь камней на руки

function dominoSet() {
  const set = [];
  for (let a = 0; a <= DOM_MAX; a++) for (let b = a; b <= DOM_MAX; b++) set.push({ a, b });
  return set;
}

function dominoShuffle(arr, rnd = Math.random) {
  const a = arr.slice();
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(rnd() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

const domPips = tiles => tiles.reduce((sum, t) => sum + t.a + t.b, 0);
// какие концы подходят камню: пустой стол принимает любой камень
function dominoEndsFor(tile, s) {
  if (!s.board.length) return ['l'];
  const out = [];
  if (tile.a === s.ends[0] || tile.b === s.ends[0]) out.push('l');
  if (tile.a === s.ends[1] || tile.b === s.ends[1]) out.push('r');
  return out;
}

const DOMINO = {
  init: () => {
    const deck = dominoShuffle(dominoSet());
    const hands = [deck.slice(0, DOM_HAND), deck.slice(DOM_HAND, DOM_HAND * 2)];
    return {
      board: [], ends: [null, null],
      hands, boneyard: deck.slice(DOM_HAND * 2),
      turn: 0, over: false, winner: null, last: null
    };
  },

  current: s => (s.over ? [] : [s.turn]),

  legal(s, seat) {
    if (s.over || s.turn !== seat) return [];
    const out = [];
    s.hands[seat].forEach((tile, i) => {
      for (const end of dominoEndsFor(tile, s)) out.push({ kind: 'play', i, end });
    });
    if (out.length) return out;
    // нечем ходить: сначала базар, когда он пуст — пропуск
    return s.boneyard.length ? [{ kind: 'draw' }] : [{ kind: 'pass' }];
  },

  apply(s, seat, mv) {
    if (!mv || s.over || s.turn !== seat) return null;
    const other = 1 - seat;

    if (mv.kind === 'draw') {
      if (s.boneyard.length === 0) return null;
      if (DOMINO.legal(s, seat).some(m => m.kind === 'play')) return null;   // есть чем играть — базар не нужен
      const boneyard = s.boneyard.slice();
      const tile = boneyard.pop();
      const hands = s.hands.slice();
      hands[seat] = s.hands[seat].concat([tile]);
      return { ...s, boneyard, hands, last: { seat, tile, drawn: true } };
    }

    if (mv.kind === 'pass') {
      if (s.boneyard.length) return null;                                  // пока есть базар, пропускать нельзя
      if (DOMINO.legal(s, seat).some(m => m.kind === 'play')) return null;
      // «рыба»: если и сопернику нечем ходить — считаем очки
      const blocked = !DOMINO.legal({ ...s, turn: other }, other).some(m => m.kind === 'play');
      if (blocked) {
        const mine = domPips(s.hands[seat]), theirs = domPips(s.hands[other]);
        const winner = mine === theirs ? 'draw' : (mine < theirs ? seat : other);
        return { ...s, over: true, winner, last: { seat, pass: true } };
      }
      return { ...s, turn: other, last: { seat, pass: true } };
    }

    if (mv.kind !== 'play') return null;
    const tile = s.hands[seat][mv.i];
    if (!tile) return null;
    const ends = dominoEndsFor(tile, s);
    if (!ends.includes(mv.end)) return null;

    const hand = s.hands[seat].slice(0, mv.i).concat(s.hands[seat].slice(mv.i + 1));
    const hands = s.hands.slice();
    hands[seat] = hand;

    let board = s.board.slice();
    let [left, right] = s.board.length ? s.ends : [null, null];
    let placed;
    if (!s.board.length) {
      placed = { a: tile.a, b: tile.b };
      board = [placed];
      left = tile.a; right = tile.b;
    } else if (mv.end === 'l') {
      // приставляем слева: к концу должен смотреть один из камней, наружу — второй
      const out = tile.a === left ? tile.b : tile.a;
      placed = { a: out, b: left };
      board = [placed].concat(board);
      left = out;
    } else {
      const out = tile.a === right ? tile.b : tile.a;
      placed = { a: right, b: out };
      board = board.concat([placed]);
      right = out;
    }

    const st = { ...s, board, ends: [left, right], hands, turn: other, last: { seat, tile: placed, end: s.board.length ? mv.end : 'l' } };
    if (!hand.length) return { ...st, over: true, winner: seat };
    return st;
  },

  result: s => (s.over ? { winner: s.winner } : null),

  bot(s, seat) {
    if (s.over) return undefined;
    const legal = DOMINO.legal(s, seat);
    const play = legal.filter(m => m.kind === 'play');
    if (!play.length) return legal[0];                 // добор или пропуск
    // сбрасываем самые тяжёлые камни, при равенстве — первый подходящий
    play.sort((x, y) => {
      const tx = s.hands[seat][x.i], ty = s.hands[seat][y.i];
      return (ty.a + ty.b) - (tx.a + tx.b);
    });
    return play[0];
  },

  view(s, over, seat = 0) {
    const other = 1 - seat;
    const hand = s.hands[seat] || [];
    const myLegal = s.over ? [] : DOMINO.legal(s, seat);
    return {
      board: s.board,
      ends: s.ends,
      hand,
      playable: myLegal.filter(m => m.kind === 'play'),
      canDraw: myLegal.some(m => m.kind === 'draw'),
      canPass: myLegal.some(m => m.kind === 'pass'),
      myCount: hand.length,
      enemyCount: s.hands[other].length,
      myPips: domPips(hand),
      enemyPips: domPips(s.hands[other]),
      boneyardCount: s.boneyard.length,
      turn: s.turn,
      last: s.last,
      over: s.over,
      winner: s.winner
    };
  }
};
// domino:end

// ---- Змейка-дуэль: реальное время, серверный тик, столкновения ----
// snake:start
const SNAKE_W = 21, SNAKE_H = 21;          // поле 21×21
const SNAKE_START = 3;                     // стартовая длина
const SNAKE_FOOD = 3;                      // яблок на поле
const SNAKE_SPEED = 130;                   // мс на шаг
const SNAKE_DIRS = { up: { x: 0, y: -1 }, down: { x: 0, y: 1 }, left: { x: -1, y: 0 }, right: { x: 1, y: 0 } };
const SNAKE_OPPOSITE = { up: 'down', down: 'up', left: 'right', right: 'left' };

const snakeKey = c => c.y * SNAKE_W + c.x;
const snakeFree = (cells, food) => {
  const used = new Set(cells.map(snakeKey));
  for (const f of food) used.add(snakeKey(f));
  const free = [];
  for (let i = 0; i < SNAKE_W * SNAKE_H; i++) {
    if (used.has(i)) continue;
    free.push({ x: i % SNAKE_W, y: Math.floor(i / SNAKE_W) });
  }
  return free;
};

// одно яблоко в случайную свободную клетку
function snakeAddFood(cells, food, rnd = Math.random) {
  const free = snakeFree(cells, food);
  if (!free.length) return null;
  return free[Math.floor(rnd() * free.length)];
}

function snakeStartCells(seat) {
  const y = Math.floor(SNAKE_H / 2);
  const cells = [];
  for (let k = 0; k < SNAKE_START; k++) {
    cells.push(seat === 0 ? { x: 2 - k, y } : { x: SNAKE_W - 3 + k, y });
  }
  return cells;                            // [голова, ..., хвост]
}

// сколько свободных клеток доступно из точки (чтобы не залезть в карман)
function snakeSpace(s, blocked, start) {
  const seen = new Set([snakeKey(start)]);
  const queue = [start];
  let count = 0;
  while (queue.length && count < 80) {
    const c = queue.shift();
    count++;
    for (const d of Object.values(SNAKE_DIRS)) {
      const n = { x: c.x + d.x, y: c.y + d.y };
      if (n.x < 0 || n.y < 0 || n.x >= s.w || n.y >= s.h) continue;
      const k = snakeKey(n);
      if (seen.has(k) || blocked.has(k)) continue;
      seen.add(k);
      queue.push(n);
    }
  }
  return count;
}

const SNAKE = {
  speed: SNAKE_SPEED,

  init: () => {
    const snakes = [0, 1].map(seat => ({
      cells: snakeStartCells(seat),
      dir: seat === 0 ? 'right' : 'left',
      pending: null,
      alive: true,
      score: 0
    }));
    const cells = snakes.flatMap(sn => sn.cells);
    const food = [];
    for (let i = 0; i < SNAKE_FOOD; i++) {
      const at = snakeAddFood(cells.concat(food), food);
      if (at) food.push(at);
    }
    return { w: SNAKE_W, h: SNAKE_H, snakes, food, over: false, winner: null, steps: 0, deaths: [] };
  },

  current: s => (s.over ? [] : s.snakes.map((sn, i) => (sn.alive ? i : -1)).filter(i => i >= 0)),

  legal(s, seat) {
    if (s.over) return [];
    const sn = s.snakes[seat];
    if (!sn || !sn.alive) return [];
    return Object.keys(SNAKE_DIRS)
      .filter(dir => dir !== SNAKE_OPPOSITE[sn.dir])
      .map(dir => ({ kind: 'dir', dir }));
  },

  // смена направления: применяется на ближайшем тике, разворот запрещён
  apply(s, seat, mv) {
    if (!mv || s.over || mv.kind !== 'dir') return null;
    const sn = s.snakes[seat];
    if (!sn || !sn.alive) return null;
    if (!SNAKE_DIRS[mv.dir]) return null;
    const base = sn.pending || sn.dir;
    if (mv.dir === SNAKE_OPPOSITE[base]) return null;          // разворот запрещён
    if (mv.dir === base) return { ...s };                       // то же направление — просто ничего не меняем
    const snakes = s.snakes.slice();
    snakes[seat] = { ...sn, pending: mv.dir };
    return { ...s, snakes };
  },

  // шаг мира: сначала боты выбирают поворот, потом двигаем обе змейки разом
  tick(s, botSeats = [], level = 'normal') {
    if (s.over) return s;
    let st = { ...s, snakes: s.snakes.map(sn => ({ ...sn, cells: sn.cells.map(c => ({ ...c })) })) };

    for (const seat of botSeats) {
      if (!st.snakes[seat] || !st.snakes[seat].alive) continue;
      // сложность бота задаёт его поворот: наугад, обычная логика или безопасная
      const mv = level === 'easy'
        ? (randomMove(SNAKE, st, seat) || SNAKE.bot(st, seat))
        : SNAKE.botMove(st, seat, level);
      if (!mv) continue;
      const ns = SNAKE.apply(st, seat, mv);
      if (ns) st = ns;
    }

    // фиксируем повороты и считаем головы
    const snakes = st.snakes.map(sn => {
      const dir = sn.pending && sn.pending !== SNAKE_OPPOSITE[sn.dir] ? sn.pending : sn.dir;
      const d = SNAKE_DIRS[dir];
      return { ...sn, dir, pending: null, next: { x: sn.cells[0].x + d.x, y: sn.cells[0].y + d.y } };
    });

    const eats = snakes.map(sn => sn.alive && st.food.some(f => f.x === sn.next.x && f.y === sn.next.y));
    // тела после шага: хвост уходит, если змейка не растёт
    const bodies = snakes.map((sn, i) => {
      if (!sn.alive) return [];
      const keep = eats[i] ? sn.cells.length : sn.cells.length - 1;
      return sn.cells.slice(0, Math.max(keep, 1));
    });

    const dead = [false, false];
    for (let i = 0; i < 2; i++) {
      if (!snakes[i].alive) continue;
      const h = snakes[i].next;
      if (h.x < 0 || h.y < 0 || h.x >= st.w || h.y >= st.h) { dead[i] = true; continue; }
      for (let j = 0; j < 2; j++) {
        if (bodies[j].some(c => c.x === h.x && c.y === h.y)) { dead[i] = true; break; }
      }
    }
    const bothAlive = snakes[0].alive && snakes[1].alive;
    if (bothAlive && snakes[0].next.x === snakes[1].next.x && snakes[0].next.y === snakes[1].next.y) {
      dead[0] = true; dead[1] = true;
    }

    let food = st.food.slice();
    const out = snakes.map((sn, i) => {
      if (!sn.alive) return { ...sn, next: undefined };
      if (dead[i]) return { ...sn, alive: false, next: undefined };
      const grown = eats[i];
      const cells = [sn.next].concat(grown ? sn.cells : sn.cells.slice(0, -1));
      if (grown) food = food.filter(f => !(f.x === sn.next.x && f.y === sn.next.y));
      return { ...sn, cells, score: sn.score + (grown ? 1 : 0), next: undefined };
    });

    // подкладываем яблоки до нормы
    while (food.length < SNAKE_FOOD) {
      const at = snakeAddFood(out.filter(x => x.alive).flatMap(x => x.cells), food);
      if (!at) break;
      food.push(at);
    }

    const aliveNow = out.filter(sn => sn.alive).map((_, i) => i);
    const anyDead = dead[0] || dead[1];
    let winner = st.winner;
    let over = st.over;
    if (anyDead) {
      const still = [];
      for (let i = 0; i < 2; i++) if (snakes[i].alive && !dead[i]) still.push(i);
      winner = still.length === 1 ? still[0] : 'draw';
      over = true;
    }

    return {
      ...st, snakes: out, food, over, winner,
      steps: st.steps + 1,
      deaths: anyDead ? dead.map((d, i) => (d ? i : null)).filter(i => i !== null) : []
    };
  },

  result: s => (s.over ? { winner: s.winner } : null),

  // «сложно»: кроме еды ценим свободное место — в тесный карман не лезем
  botMove(s, seat, level) {
    if (level !== 'hard') return SNAKE.bot(s, seat);
    const me = s.snakes[seat];
    if (!me || !me.alive || s.over) return undefined;
    const dirs = Object.keys(SNAKE_DIRS).filter(d => d !== SNAKE_OPPOSITE[me.dir]);
    const blocked = new Set();
    s.snakes.forEach(sn => {
      if (!sn.alive) return;
      const growing = s.food.some(f => f.x === sn.cells[0].x && f.y === sn.cells[0].y);
      sn.cells.forEach((c, i) => {
        if (!growing && i === sn.cells.length - 1) return;   // хвост уползёт
        blocked.add(snakeKey(c));
      });
    });
    const target = s.food.slice().sort((a, b) => {
      const da = Math.abs(a.x - me.cells[0].x) + Math.abs(a.y - me.cells[0].y);
      const db = Math.abs(b.x - me.cells[0].x) + Math.abs(b.y - me.cells[0].y);
      return da - db;
    })[0];
    let best = null, bestScore = -Infinity;
    for (const dir of dirs) {
      const d = SNAKE_DIRS[dir];
      const h = { x: me.cells[0].x + d.x, y: me.cells[0].y + d.y };
      if (h.x < 0 || h.y < 0 || h.x >= s.w || h.y >= s.h) continue;
      if (blocked.has(snakeKey(h))) continue;
      const space = snakeSpace(s, blocked, h);
      const dist = target ? Math.abs(target.x - h.x) + Math.abs(target.y - h.y) : 0;
      const score = Math.min(space, 40) * 2 - dist;
      if (score > bestScore) { bestScore = score; best = dir; }
    }
    return best ? { kind: 'dir', dir: best } : SNAKE.bot(s, seat);
  },

  bot(s, seat) {
    const me = s.snakes[seat];
    if (!me || !me.alive || s.over) return undefined;
    const dirs = Object.keys(SNAKE_DIRS).filter(d => d !== SNAKE_OPPOSITE[me.dir]);
    const blocked = new Set();
    s.snakes.forEach(sn => {
      if (!sn.alive) return;
      // хвост сдвинется, если змейка не растёт — считаем его свободным
      const tail = sn.cells[sn.cells.length - 1];
      const growing = s.food.some(f => f.x === sn.cells[0].x && f.y === sn.cells[0].y);
      sn.cells.forEach((c, i) => {
        if (!growing && i === sn.cells.length - 1) return;
        blocked.add(snakeKey(c));
      });
      if (tail && !growing) blocked.delete(snakeKey(tail));
    });
    const target = s.food.slice().sort((a, b) => {
      const da = Math.abs(a.x - me.cells[0].x) + Math.abs(a.y - me.cells[0].y);
      const db = Math.abs(b.x - me.cells[0].x) + Math.abs(b.y - me.cells[0].y);
      return da - db;
    })[0];
    let best = null, bestScore = -Infinity;
    for (const dir of dirs) {
      const d = SNAKE_DIRS[dir];
      const h = { x: me.cells[0].x + d.x, y: me.cells[0].y + d.y };
      if (h.x < 0 || h.y < 0 || h.x >= s.w || h.y >= s.h) continue;
      if (blocked.has(snakeKey(h))) continue;
      let score = 0;
      if (target) score -= Math.abs(target.x - h.x) + Math.abs(target.y - h.y);
      if (dir === me.dir) score += 0.4;
      if (score > bestScore) { bestScore = score; best = dir; }
    }
    if (!best) return { kind: 'dir', dir: me.dir };
    if (best === me.dir) return { kind: 'dir', dir: best === 'up' ? 'up' : best };   // повтор своего направления применится как «без изменений»
    return { kind: 'dir', dir: best };
  },

  view(s, over, seat = 0) {
    return {
      w: s.w, h: s.h,
      snakes: s.snakes.map(sn => ({ cells: sn.cells, dir: sn.dir, alive: sn.alive, score: sn.score })),
      food: s.food,
      you: seat,
      steps: s.steps,
      over: s.over,
      winner: s.winner,
      myLen: s.snakes[seat].cells.length,
      enemyLen: s.snakes[1 - seat].cells.length,
      myScore: s.snakes[seat].score,
      enemyScore: s.snakes[1 - seat].score,
      deaths: s.deaths
    };
  }
};
// snake:end

// ---- Арена башен: карточная битва на поле 9x16 ----
// У каждого игрока три башни: главная (king) и две боковые (princess).
// Игрок ставит карту на свою половину поля, бойцы идут к башням соперника и атакуют.
// Башни стреляют сами. Побеждает тот, кто разрушит главную башню соперника.
// После лимита ходов — у кого больше суммарного HP башен.
const AR_W = 9, AR_H = 16, AR_MAX_TURNS = 80, AR_MAX_ELIXIR = 10;
const AR_CARDS = {
  knight:   { name: 'Рыцарь', icon: '⚔️', cost: 3, hp: 6, dmg: 2, range: 1, speed: 1, kind: 'unit' },
  archer:   { name: 'Лучник', icon: '🏹', cost: 2, hp: 3, dmg: 1, range: 3, speed: 1, kind: 'unit' },
  giant:    { name: 'Громила', icon: '🗿', cost: 5, hp: 12, dmg: 3, range: 1, speed: 1, kind: 'unit' },
  goblin:   { name: 'Гоблин', icon: '👺', cost: 1, hp: 2, dmg: 1, range: 1, speed: 2, kind: 'unit' },
  fireball: { name: 'Огненный шар', icon: '🔥', cost: 4, dmg: 4, radius: 1, kind: 'spell' }
};
const arCheb = (a, b) => Math.max(Math.abs(a.x - b.x), Math.abs(a.y - b.y));

function arTowers() {
  return [
    { id: 'k0', owner: 0, kind: 'king', x: 4, y: 15, hp: 200, range: 3, dmg: 2 },
    { id: 'a0', owner: 0, kind: 'princess', x: 2, y: 12, hp: 100, range: 3, dmg: 2 },
    { id: 'b0', owner: 0, kind: 'princess', x: 6, y: 12, hp: 100, range: 3, dmg: 2 },
    { id: 'k1', owner: 1, kind: 'king', x: 4, y: 0, hp: 200, range: 3, dmg: 2 },
    { id: 'a1', owner: 1, kind: 'princess', x: 2, y: 3, hp: 100, range: 3, dmg: 2 },
    { id: 'b1', owner: 1, kind: 'princess', x: 6, y: 3, hp: 100, range: 3, dmg: 2 }
  ];
}

// Клетка свободна: внутри поля, без живого бойца (кроме self) и без живой башни
function arFree(units, towers, x, y, self) {
  if (x < 0 || x >= AR_W || y < 0 || y >= AR_H) return false;
  if (units.some(u => u !== self && u.hp > 0 && u.x === x && u.y === y)) return false;
  if (towers.some(t => t.hp > 0 && t.x === x && t.y === y)) return false;
  return true;
}

// Один ход боя: сначала бойцы, потом башни
function arTick(units, towers) {
  const order = units.slice().sort((a, b) => a.owner - b.owner || a.id - b.id);
  for (const u of order) {
    if (u.hp <= 0) continue;
    const card = AR_CARDS[u.type];
    const enemy = 1 - u.owner;
    // 1) атакуем ближайшего вражеского бойца в радиусе
    let target = null, bd = Infinity;
    for (const e of units) {
      if (e.owner !== enemy || e.hp <= 0) continue;
      const d = arCheb(u, e);
      if (d <= card.range && d < bd) { bd = d; target = e; }
    }
    if (target) { target.hp -= card.dmg; continue; }
    // 2) иначе атакуем вражескую башню в радиусе
    let tower = null; bd = Infinity;
    for (const t of towers) {
      if (t.owner !== enemy || t.hp <= 0) continue;
      const d = arCheb(u, t);
      if (d <= card.range && d < bd) { bd = d; tower = t; }
    }
    if (tower) { tower.hp -= card.dmg; continue; }
    // 3) иначе идём к ближайшей вражеской цели
    let goal = null, gd = Infinity;
    for (const e of [...units.filter(e => e.owner === enemy && e.hp > 0), ...towers.filter(t => t.owner === enemy && t.hp > 0)]) {
      const d = arCheb(u, e);
      if (d < gd) { gd = d; goal = e; }
    }
    if (!goal) continue;
    for (let st = 0; st < card.speed; st++) {
      const dx = Math.sign(goal.x - u.x), dy = Math.sign(goal.y - u.y);
      let moved = false;
      for (const [ox, oy] of [[dx, dy], [0, dy], [dx, 0]]) {
        if (!ox && !oy) continue;
        if (arFree(units, towers, u.x + ox, u.y + oy, u)) {
          u.x += ox; u.y += oy; moved = true; break;
        }
      }
      if (!moved) break;
    }
  }
  // башни стреляют по ближайшему вражескому бойцу в радиусе
  for (const t of towers) {
    if (t.hp <= 0) continue;
    const enemy = 1 - t.owner;
    let target = null, bd = Infinity;
    for (const e of units) {
      if (e.owner !== enemy || e.hp <= 0) continue;
      const d = arCheb(t, e);
      if (d <= t.range && d < bd) { bd = d; target = e; }
    }
    if (target) target.hp -= t.dmg;
  }
  for (let i = units.length - 1; i >= 0; i--) if (units[i].hp <= 0) units.splice(i, 1);
}

const ARENA = {
  init: () => ({ units: [], towers: arTowers(), elixir: [5, 5], turn: 0, turnNo: 0, nextId: 1, over: false, last: null }),
  current: s => (s.over ? [] : [s.turn]),
  legal(s, seat) {
    if (s.over || s.turn !== seat) return [];
    const out = [{ pass: true }];
    const rows = seat === 0 ? [9, 10, 11, 12, 13, 14, 15] : [0, 1, 2, 3, 4, 5, 6];
    for (const key of Object.keys(AR_CARDS)) {
      const card = AR_CARDS[key];
      if (s.elixir[seat] < card.cost) continue;
      if (card.kind === 'spell') {
        for (let y = 0; y < AR_H; y++) for (let x = 0; x < AR_W; x++) out.push({ card: key, x, y });
      } else {
        for (const y of rows) for (let x = 0; x < AR_W; x++) {
          if (arFree(s.units, s.towers, x, y, null)) out.push({ card: key, x, y });
        }
      }
    }
    return out;
  },
  apply(s, seat, act) {
    if (!ARENA.legal(s, seat).some(m => JSON.stringify(m) === JSON.stringify(act))) return null;
    let units = s.units.map(u => ({ ...u }));
    const towers = s.towers.map(t => ({ ...t }));
    const elixir = s.elixir.slice();
    let nextId = s.nextId;
    if (!act.pass) {
      const card = AR_CARDS[act.card];
      elixir[seat] -= card.cost;
      if (card.kind === 'spell') {
        units = units
          .map(u => (arCheb(u, act) <= card.radius ? { ...u, hp: u.hp - card.dmg } : u))
          .filter(u => u.hp > 0);
      } else {
        units.push({ id: nextId++, owner: seat, type: act.card, x: act.x, y: act.y, hp: card.hp });
      }
    }
    arTick(units, towers);
    const next = 1 - seat;
    elixir[next] = Math.min(AR_MAX_ELIXIR, elixir[next] + 1);
    const turnNo = s.turnNo + 1;
    const kingDown = towers.some(t => t.kind === 'king' && t.hp <= 0);
    const over = kingDown || turnNo >= AR_MAX_TURNS;
    return { units, towers, elixir, turn: next, turnNo, nextId, over, last: act };
  },
  result(s) {
    if (!s.over) return null;
    const kingDead = o => s.towers.some(t => t.kind === 'king' && t.owner === o && t.hp <= 0);
    const k0 = kingDead(0), k1 = kingDead(1);
    if (k0 || k1) {
      // причина: разрушена главная башня
      if (k0 && k1) return { winner: 'draw', reason: 'king' };
      return { winner: k0 ? 1 : 0, reason: 'king' };
    }
    // причина: лимит ходов, побеждает тот, у кого больше суммарного HP башен
    const sum = o => s.towers.filter(t => t.owner === o && t.hp > 0).reduce((a, t) => a + t.hp, 0);
    const a = sum(0), b = sum(1);
    if (a === b) return { winner: 'draw', reason: 'limit' };
    return { winner: a > b ? 0 : 1, reason: 'limit' };
  },
  bot(s, seat) {
    const L = ARENA.legal(s, seat);
    const plays = L.filter(m => !m.pass);
    if (plays.length && Math.random() < 0.8) return plays[Math.floor(Math.random() * plays.length)];
    return { pass: true };
  },
  view(s) {
    return {
      units: s.units.map(u => ({ id: u.id, owner: u.owner, type: u.type, x: u.x, y: u.y, hp: u.hp })),
      towers: s.towers.map(t => ({ id: t.id, owner: t.owner, kind: t.kind, x: t.x, y: t.y, hp: Math.max(0, t.hp), max: t.kind === 'king' ? 200 : 100 })),
      elixir: s.elixir,
      turn: s.turn,
      turnNo: s.turnNo,
      maxTurns: AR_MAX_TURNS,
      last: s.last
    };
  }
};

// ---- Монополия: 2–4 игрока, кольцо из 24 клеток, бот вместо любого игрока ----
const MON_SIZE = 24;
const MON_CASH = 1500;
const MON_SALARY = 100;
const MON_JAIL = 7;
const MON_MAX_TURNS = 90;
const MON_RAIL_RENT = 50;
const MON_GROUPS = { A: 'bg', B: 'pink', C: 'orange', D: 'green', E: 'violet' };
const MON_TILES = [
  { t: 'start', name: 'Старт' },
  { t: 'prop', name: 'Сосновая', group: 'A', price: 60, rent: 70 },
  { t: 'chance', name: 'Шанс' },
  { t: 'prop', name: 'Берёзовая', group: 'A', price: 60, rent: 80 },
  { t: 'tax', name: 'Налог', amount: 100 },
  { t: 'rail', name: 'Вокзал Север', group: 'rail', price: 200 },
  { t: 'prop', name: 'Речная', group: 'B', price: 100, rent: 120 },
  { t: 'jail', name: 'Тюрьма' },
  { t: 'prop', name: 'Кленовая', group: 'B', price: 100, rent: 130 },
  { t: 'chance', name: 'Шанс' },
  { t: 'prop', name: 'Дубовая', group: 'C', price: 120, rent: 150 },
  { t: 'util', name: 'Электро', group: 'util', price: 150 },
  { t: 'rest', name: 'Парковка' },
  { t: 'prop', name: 'Липовая', group: 'C', price: 140, rent: 170 },
  { t: 'chance', name: 'Шанс' },
  { t: 'rail', name: 'Вокзал Юг', group: 'rail', price: 200 },
  { t: 'prop', name: 'Садовая', group: 'D', price: 160, rent: 190 },
  { t: 'tax', name: 'Налог', amount: 150 },
  { t: 'gojail', name: 'В тюрьму' },
  { t: 'prop', name: 'Рябиновая', group: 'D', price: 180, rent: 210 },
  { t: 'chance', name: 'Шанс' },
  { t: 'util', name: 'Водоканал', group: 'util', price: 150 },
  { t: 'prop', name: 'Парковая', group: 'E', price: 200, rent: 240 },
  { t: 'prop', name: 'Земляничная', group: 'E', price: 220, rent: 260 }
];

const MON_CHANCES = [
  { text: 'Дивиденды по акциям', money: 100 },
  { text: 'Штраф за парковку', money: -75 },
  { text: 'Ремонт крыши', money: -50 },
  { text: 'Наследство от тётушки', money: 200 },
  { text: 'Выигрыш в лотерею', money: 150 },
  { text: 'Долги за коммуналку', money: -120 },
  { text: 'Попутка до Старта', move: 0 },
  { text: 'Полиция: в тюрьму', jail: true }
];

const monClone = s => JSON.parse(JSON.stringify(s));
const monBuyable = t => t.price != null;
const monAlive = s => s.players.filter(p => p.alive);

function monLog(s, text, seat) {
  s.log.push({ t: text, s: seat == null ? null : seat });
  if (s.log.length > 24) s.log.shift();
}

function monAdd(s, p, amount, why) {
  p.money += amount;
  if (why) monLog(s, (amount >= 0 ? '+' : '') + amount + ' ₽: ' + why, p.seat);
}

// Платёж игрока: сначала банку (to = null), затем другому игроку. Нехватка — банкротство.
function monPay(s, from, amount, to, why) {
  const pay = Math.max(0, Math.min(from.money, amount));
  from.money -= pay;
  if (to != null) s.players[to].money += pay;
  monLog(s, (to != null ? 'Платит ' + pay + ' ₽ игроку ' + (to + 1) : 'Платит ' + pay + ' ₽ банку') +
    (why ? ' — ' + why : ''), from.seat);
  if (pay < amount) monBankrupt(s, from);
  return pay;
}

function monBankrupt(s, p) {
  if (!p.alive) return;
  p.alive = false;
  p.money = 0;
  for (let i = 0; i < MON_SIZE; i++) if (s.owned[i] === p.seat) s.owned[i] = null;
  monLog(s, 'Банкрот: игрок ' + (p.seat + 1) + ' выбывает', p.seat);
  if (monAlive(s).length <= 1) monEndBankrupt(s);
}

function monEndBankrupt(s) {
  if (s.over) return;
  const left = monAlive(s);
  s.over = true;
  s.phase = 'over';
  s.reason = 'bankrupt';
  s.winner = left.length ? left[0].seat : 'draw';
  monLog(s, 'Игра окончена: ' + (left.length ? 'победа игрока ' + (left[0].seat + 1) : 'ничья'));
}

function monEndLimit(s) {
  if (s.over) return;
  const left = monAlive(s).slice().sort((a, b) => b.money - a.money);
  s.over = true;
  s.phase = 'over';
  s.reason = 'limit';
  if (left.length > 1 && left[0].money === left[1].money) {
    s.winner = 'draw';
    monLog(s, 'Лимит ходов: ничья по деньгам');
  } else {
    s.winner = left[0].seat;
    monLog(s, 'Лимит ходов: побеждает игрок ' + (left[0].seat + 1) + ' по деньгам');
  }
}

function monGroupCount(s, seat, group) {
  let n = 0;
  MON_TILES.forEach((t, i) => { if (t.group === group && s.owned[i] === seat) n++; });
  return n;
}

function monRent(s, i, diceSum) {
  const tile = MON_TILES[i];
  const owner = s.owned[i];
  if (owner == null || !monBuyable(tile)) return 0;
  if (tile.t === 'rail') return MON_RAIL_RENT * Math.max(1, monGroupCount(s, owner, 'rail'));
  if (tile.t === 'util') {
    const n = monGroupCount(s, owner, 'util');
    return (n >= 2 ? 20 : 8) * Math.max(2, diceSum);
  }
  const full = MON_TILES.filter(t => t.group === tile.group).length === monGroupCount(s, owner, tile.group);
  return full ? tile.rent * 2 : tile.rent;
}

function monChance(s, p) {
  const c = MON_CHANCES[Math.floor(Math.random() * MON_CHANCES.length)];
  monLog(s, 'Шанс: ' + c.text, p.seat);
  if (c.jail) {
    p.pos = MON_JAIL;
    p.jail = 1;
    return;
  }
  if (c.move != null) {
    p.pos = c.move;
    s.landed = c.move;
    monAdd(s, p, MON_SALARY, 'возврат на Старт');
    return;
  }
  if (c.money > 0) monAdd(s, p, c.money, c.text);
  else monPay(s, p, -c.money, null, c.text);
}

// Что происходит на клетке. Возвращает true, если ход переходит в фазу покупки.
function monLand(s, p, i, diceSum) {
  const tile = MON_TILES[i];
  s.landed = i;
  if (tile.t === 'start') {
    monAdd(s, p, MON_SALARY, 'остановился на Старте');
  } else if (tile.t === 'tax') {
    monPay(s, p, tile.amount, null, 'налог');
  } else if (tile.t === 'chance') {
    monChance(s, p);
  } else if (tile.t === 'gojail') {
    p.pos = MON_JAIL;
    p.jail = 1;
    s.landed = MON_JAIL;
    monLog(s, 'Отправляется в тюрьму', p.seat);
  } else if (monBuyable(tile)) {
    const owner = s.owned[i];
    if (owner == null) {
      if (p.money >= tile.price) {
        s.phase = 'buy';
        monLog(s, 'Может купить «' + tile.name + '» за ' + tile.price + ' ₽', p.seat);
        return true;
      }
      monLog(s, 'Не хватает денег на «' + tile.name + '»', p.seat);
    } else if (owner === p.seat) {
      monLog(s, 'Своя недвижимость: «' + tile.name + '»', p.seat);
    } else {
      const rent = monRent(s, i, diceSum);
      monPay(s, p, rent, owner, 'аренда «' + tile.name + '»');
    }
  }
  return false;
}

function monStartTurn(s) {
  const p = s.players[s.turn];
  s.landed = null;
  s.phase = p.jail > 0 ? 'jail' : 'roll';
  if (s.phase === 'jail') monLog(s, 'Пропускает ход: в тюрьме', p.seat);
}

function monFinishTurn(s, p, noExtra) {
  if (s.over) return;
  s.turns++;
  if (monAlive(s).length <= 1) return monEndBankrupt(s);
  if (s.turns >= MON_MAX_TURNS) return monEndLimit(s);
  const dbl = s.dice[0] === s.dice[1] && s.dice[0] > 0;
  if (!noExtra && dbl && p.alive && p.jail === 0) {
    s.phase = 'roll';
    s.landed = null;
    monLog(s, 'Дубль — бросает ещё раз', p.seat);
    return;
  }
  s.doubles = 0;
  let seat = p.seat;
  for (let k = 0; k < s.players.length; k++) {
    seat = (seat + 1) % s.players.length;
    if (s.players[seat].alive) break;
  }
  s.turn = seat;
  monStartTurn(s);
}

const MON = {
  init(n = 2) {
    const count = Math.max(2, Math.min(4, n | 0 || 2));
    const players = [];
    for (let i = 0; i < count; i++) players.push({ seat: i, money: MON_CASH, pos: 0, jail: 0, alive: true });
    return {
      players,
      owned: Array(MON_SIZE).fill(null),
      turn: 0, phase: 'roll', dice: [0, 0], doubles: 0,
      landed: null, turns: 0, over: false, winner: null, reason: null,
      log: [{ t: 'Игра началась: игроков — ' + count + '. У каждого ' + MON_CASH + ' ₽', s: null }]
    };
  },

  current: s => (s.over ? [] : [s.turn]),

  legal(s, seat) {
    if (s.over || s.turn !== seat) return [];
    const p = s.players[seat];
    if (!p || !p.alive) return [];
    if (s.phase === 'buy') {
      const tile = MON_TILES[s.landed];
      const out = [{ pass: true }];
      if (tile && monBuyable(tile) && p.money >= tile.price) out.unshift({ buy: true });
      return out;
    }
    if (s.phase === 'jail') return [{ pass: true }];
    return [{ roll: true }];
  },

  apply(state, seat, mv) {
    if (!mv || typeof mv !== 'object') return null;
    if (!MON.legal(state, seat).length) return null;
    const s = monClone(state);
    const p = s.players[seat];

    if (mv.roll) {
      if (s.phase !== 'roll') return null;
      const d1 = 1 + Math.floor(Math.random() * 6);
      const d2 = 1 + Math.floor(Math.random() * 6);
      s.dice = [d1, d2];
      const sum = d1 + d2;
      s.doubles = d1 === d2 ? s.doubles + 1 : 0;
      monLog(s, 'Бросок: ' + d1 + ' + ' + d2 + ' = ' + sum, seat);
      if (s.doubles >= 3) {
        p.pos = MON_JAIL;
        p.jail = 1;
        s.landed = MON_JAIL;
        monLog(s, 'Три дубля подряд — в тюрьму', seat);
        monFinishTurn(s, p, true);
        return s;
      }
      const from = p.pos;
      p.pos = (p.pos + sum) % MON_SIZE;
      if (p.pos < from) monAdd(s, p, MON_SALARY, 'прошёл Старт');
      monLand(s, p, p.pos, sum);
      if (!s.over && s.phase !== 'buy') monFinishTurn(s, p);
      return s;
    }

    if (mv.buy) {
      if (s.phase !== 'buy') return null;
      const tile = MON_TILES[s.landed];
      if (!monBuyable(tile) || p.money < tile.price) return null;
      p.money -= tile.price;
      s.owned[s.landed] = seat;
      monLog(s, 'Купил «' + tile.name + '» за ' + tile.price + ' ₽', seat);
      s.phase = s.phase === 'buy' ? 'roll' : s.phase;
      monFinishTurn(s, p);
      return s;
    }

    if (mv.pass) {
      if (s.phase === 'buy') {
        monLog(s, 'Отказался от покупки «' + MON_TILES[s.landed].name + '»', seat);
        monFinishTurn(s, p);
        return s;
      }
      if (s.phase === 'jail') {
        p.jail = Math.max(0, p.jail - 1);
        monLog(s, 'Пропустил ход', seat);
        s.dice = [0, 0];
        monFinishTurn(s, p, true);
        return s;
      }
      return null;
    }

    return null;
  },

  result(s) {
    if (!s.over) return null;
    return { winner: s.winner, reason: s.reason };
  },

  bot(s, seat) {
    if (!MON.legal(s, seat).length) return undefined;
    const p = s.players[seat];
    if (s.phase === 'buy') {
      const tile = MON_TILES[s.landed];
      const group = MON_TILES.filter(t => t.group === tile.group).length;
      const own = monGroupCount(s, seat, tile.group);
      const completes = group > 1 && own === group - 1;
      const spare = p.money - tile.price;
      if (spare >= 120 || (completes && spare >= 0)) return { buy: true };
      return { pass: true };
    }
    if (s.phase === 'jail') return { pass: true };
    return { roll: true };
  },

  // Игрок вышел из игры: выбывает, его недвижимость освобождается
  drop(state, seat) {
    const s = monClone(state);
    const p = s.players[seat];
    if (!p || !p.alive) return s;
    p.alive = false;
    p.money = 0;
    for (let i = 0; i < MON_SIZE; i++) if (s.owned[i] === seat) s.owned[i] = null;
    monLog(s, 'Игрок ' + (seat + 1) + ' вышел из игры', seat);
    if (monAlive(s).length <= 1) { monEndBankrupt(s); return s; }
    if (s.turn === seat) monFinishTurn(s, p, true);
    return s;
  },

  view(s) {
    const props = seat => s.owned.map((o, i) => (o === seat ? i : -1)).filter(i => i >= 0);
    return {
      players: s.players.map(p => ({
        seat: p.seat, money: p.money, pos: p.pos, jail: p.jail, alive: p.alive, props: props(p.seat)
      })),
      tiles: MON_TILES.map((t, i) => ({
        i, name: t.name, type: t.t, group: t.group || null,
        price: t.price || 0, rent: t.rent || 0, amount: t.amount || 0, owner: s.owned[i]
      })),
      turn: s.turn, phase: s.phase, dice: s.dice, landed: s.landed,
      turns: s.turns, maxTurns: MON_MAX_TURNS,
      groups: MON_GROUPS,
      log: s.log.slice(-8)
    };
  }
};

const ENGINES = { rps: RPS, ttt: TTT, chess: CH, checkers: CK, mines: MINES, arena: ARENA, monopoly: MON, sea: SEA, uno: UNO, domino: DOMINO, snake: SNAKE };
// Сколько игроков помещается в комнату (монополия — до четырёх, уно — до трёх)
const MAX_SEATS = { monopoly: 4, uno: 3 };
// фигурки для монополии: по ним видно, кто где стоит на поле
const MON_TOKENS = ['hat', 'car', 'paw', 'ship', 'boot', 'gem'];
const maxSeats = game => MAX_SEATS[game] || 2;
const BOTS_IN_GAME = 3; // «С ботом» в монополии: человек + три бота

// Уровень ботов: «легко» — ход почти наугад, «обычно» — прежняя логика,
// «сложно» — усиленная (движок может задать свою через botMove).
const BOT_LEVELS = ['easy', 'normal', 'hard'];
const BOT_THINK = { easy: 950, normal: 700, hard: 480 };   // пауза перед ходом бота, мс
const normLevel = v => (BOT_LEVELS.includes(v) ? v : 'normal');

// случайный допустимый ход — основа «лёгкого» уровня
function randomMove(eng, state, seat) {
  const all = (eng.legal ? eng.legal(state, seat) : []) || [];
  const pool = all.filter(m => m && m.kind !== 'pass');
  const use = pool.length ? pool : all;
  if (!use.length) return undefined;
  return use[Math.floor(Math.random() * use.length)];
}

function botMove(eng, state, seat, level) {
  // «легко» — ход почти наугад, дальше движок может вмешаться своей сложной логикой
  if (level === 'easy') {
    const mv = randomMove(eng, state, seat);
    if (mv !== undefined) return mv;
  }
  if (eng.botMove) return eng.botMove(state, seat, level);
  return eng.bot(state, seat);
}
const GAME_NAMES = Object.keys(ENGINES);

// =====================================================
// Комнаты, рассылка состояний, бот, статистика
// =====================================================
// =====================================================
// Комнаты, рассылка состояний, бот, статистика
// =====================================================
const BOT_USER = { id: -1, name: 'Бот' };
const BOT_NAMES = ['Бот Аня', 'Бот Марк', 'Бот Лиза'];
// за одним столом боты должны различаться по имени
const botUser = i => ({ id: BOT_USER.id, name: BOT_NAMES[i % BOT_NAMES.length] });
const rooms = new Map();    // code -> room
const sessions = new Map(); // ws -> { user, roomCode }

function send(ws, msg) { if (ws && ws.readyState === 1) ws.send(JSON.stringify(msg)); }

// что сейчас происходит на сервере: столы, люди, боты — для админки
function liveTables() {
  const tables = [];
  for (const r of rooms.values()) {
    const humans = r.players.filter(p => !p.bot).length;
    const eng = ENGINES[r.game];
    const cur = eng && r.state && !r.over ? eng.current(r.state) : [];
    tables.push({
      code: r.code, game: r.game, mode: r.solo ? 'с ботом' : 'по коду',
      humans, bots: r.players.length - humans,
      started: !!r.started, over: !!r.over,
      turn: cur.length ? cur[0] : null,
      names: r.players.map(p => p.user.name)
    });
  }
  const byGame = {};
  for (const t of tables) byGame[t.game] = (byGame[t.game] || 0) + 1;
  return {
    total: tables.length,
    humans: tables.reduce((n, t) => n + t.humans, 0),
    bots: tables.reduce((n, t) => n + t.bots, 0),
    waiting: tables.filter(t => !t.started).length,
    playing: tables.filter(t => t.started && !t.over).length,
    finished: tables.filter(t => t.over).length,
    byGame, tables
  };
}

// отметить сегодняшний заход (повторный в тот же день ничего не меняет)
async function registerVisit(userId) {
  const day = achDay();
  await q('INSERT INTO visits (user_id, day) VALUES ($1, $2) ON CONFLICT DO NOTHING', [userId, day])
    .catch(e => console.error('visit', e));
  return day;
}

// всё, что нужно витрине: серия заходов, партии, победы, рекорд змейки
async function computeAchievements(userId) {
  const [visitRows, resultRows, snakeRow] = await Promise.all([
    q('SELECT day FROM visits WHERE user_id = $1 ORDER BY day ASC', [userId]),
    q('SELECT game, outcome, played_at FROM results WHERE player_id = $1 ORDER BY played_at ASC LIMIT 5000', [userId]),
    one('SELECT MAX(score) AS best FROM snake_scores WHERE player_id = $1', [userId])
  ]);
  const streak = achStreaks(visitRows.map(r => r.day));
  const games = resultRows.length;
  const wins = resultRows.filter(r => r.outcome === 'win').length;
  const gamesPlayed = new Set(resultRows.map(r => r.game)).size;
  const stats = {
    days: streak.total, streak: streak.current, bestStreak: streak.best,
    games, wins, gamesPlayed,
    winStreak: achWinStreak(resultRows),
    snakeBest: Number((snakeRow && snakeRow.best) || 0)
  };
  const dayStart = Math.floor(unix() / 86400) * 86400;
  const wonToday = resultRows.filter(r => r.outcome === 'win' && r.played_at >= dayStart).length;
  const daily = { goal: DAILY_GOAL, have: wonToday, done: wonToday >= DAILY_GOAL };
  return { stats, list: achEvaluate(stats), day: achDay(), daily };
}

// Дневная цель: три победы за сутки. Ничего не храним — считаем по results,
// поэтому цель «перезагружается» сама в полночь по UTC.
const DAILY_GOAL = 3;

// Сезон — неделя с понедельника по UTC. Номер считается от первого понедельника
// 2026 года, чтобы «Сезон 52» был понятным ориентиром, а не случайным числом.
const SEASON_EPOCH = Date.UTC(2026, 0, 5) / 1000;
function seasonInfo() {
  const d = new Date();
  const shift = (d.getUTCDay() + 6) % 7;                 // понедельник = 0
  const start = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() - shift) / 1000;
  return { start, end: start + 7 * 86400, number: Math.max(1, Math.floor((start - SEASON_EPOCH) / 604800) + 1) };
}
async function seasonRows() {
  const season = seasonInfo();
  const rows = await q(`
    SELECT u.name AS name, COUNT(*) AS games,
      SUM(CASE WHEN r.outcome = 'win' THEN 1 ELSE 0 END) AS wins
    FROM results r JOIN users u ON u.id = r.player_id
    WHERE r.played_at >= $1
    GROUP BY u.id, u.name
    ORDER BY wins DESC, games ASC
    LIMIT 10`, [season.start]);
  return { season, rows: rows.map(r => ({ name: r.name, games: +r.games, wins: +r.wins })) };
}

// Профиль игрока: по каким играм сколько, последние партии, рекорд в змейке
async function computeProfile(userId) {
  const [byGame, recent, snake] = await Promise.all([
    q(`SELECT game, COUNT(*) AS games,
        SUM(CASE WHEN outcome = 'win' THEN 1 ELSE 0 END) AS wins,
        SUM(CASE WHEN outcome = 'loss' THEN 1 ELSE 0 END) AS losses,
        SUM(CASE WHEN outcome = 'draw' THEN 1 ELSE 0 END) AS draws,
        MAX(played_at) AS last
      FROM results WHERE player_id = $1
      GROUP BY game ORDER BY games DESC, game ASC`, [userId]),
    q('SELECT game, outcome, played_at FROM results WHERE player_id = $1 ORDER BY played_at DESC LIMIT 10', [userId]),
    one('SELECT MAX(score) AS best FROM snake_scores WHERE player_id = $1', [userId])
  ]);
  return {
    byGame: (byGame || []).map(r => ({
      game: r.game, games: +r.games, wins: +r.wins, losses: +r.losses, draws: +r.draws, last: +r.last
    })),
    recent: (recent || []).map(r => ({ game: r.game, outcome: r.outcome, at: +r.played_at })),
    snakeBest: Number((snake && snake.best) || 0)
  };
}

async function sendProfile(ws, userId) {
  if (!ws) return;
  try { send(ws, { type: 'profile', ...(await computeProfile(userId)) }); }
  catch (e) { console.error('profile', e); }
}

async function sendAchievements(ws, userId) {
  if (!ws) return;
  try {
    send(ws, { type: 'achievements', ...(await computeAchievements(userId)) });
  } catch (e) {
    console.error('achievements', e);
  }
}

async function recordOutcome(room, res) {
  const t = unix();
  for (const p of room.players) {
    if (p.bot) continue;
    const outcome = res.winner === 'draw' ? 'draw' : (res.winner === p.seat ? 'win' : 'loss');
    await q(`INSERT INTO users (id, name, last_seen) VALUES ($1, $2, $3)
      ON CONFLICT (id) DO UPDATE SET name = EXCLUDED.name`, [p.user.id, p.user.name, t]);
    await q('INSERT INTO results (game, player_id, outcome, played_at) VALUES ($1, $2, $3, $4)',
      [room.game, p.user.id, outcome, t]);
    // Змейка: в таблицу рекордов идёт число съеденных яблок
    if (room.game === 'snake') {
      const snake = room.state && room.state.snakes && room.state.snakes[p.seat];
      const score = snake ? snake.score : 0;
      if (score > 0) {
        await q('INSERT INTO snake_scores (player_id, name, score, played_at) VALUES ($1, $2, $3, $4)',
          [p.user.id, p.user.name, score, t]).catch(e => console.error('snake score', e));
      }
    }
  }
  // витрина достижений обновляется сразу после партии — новые награды
  // прилетают игроку, пока он ещё смотрит на итог
  for (const p of room.players) {
    if (!p.bot && p.ws) sendAchievements(p.ws, p.user.id).catch(() => {});
  }
}

// свободная фигурка: предпочтение игрока, иначе первая незанятая
function pickToken(room, prefer) {
  const used = new Set((room.tokens || []).filter(Boolean));
  if (prefer && MON_TOKENS.includes(prefer) && !used.has(prefer)) return prefer;
  return MON_TOKENS.find(t => !used.has(t)) || MON_TOKENS[0];
}

// добавить игрока за стол и выдать ему фигурку
function seatPlayer(room, player) {
  room.tokens = room.tokens || [];
  player.seat = room.players.length;
  room.tokens[player.seat] = pickToken(room);
  room.players.push(player);
  return player;
}

// места после выхода игрока могут идти с пропусками (0 и 2) —
// перед новой партией уплотняем их, иначе движок ждёт мест 0..n-1
function reseat(room) {
  const order = room.players.slice().sort((a, b) => a.seat - b.seat);
  const tokens = room.tokens || [];
  const next = [];
  order.forEach((p, i) => {
    next[i] = tokens[p.seat] || pickToken({ tokens: next });
    p.seat = i;
  });
  room.tokens = next;
  room.players = order;
  room.rematch.clear();
}

// Ссылка-приглашение: друг открывает бота, бот присылает кнопку «Играть»,
// которая запускает приложение уже с ?room=КОД — входить по коду не надо.
function inviteFor(code) {
  if (!code) return null;
  return { code, url: botUsername ? `https://t.me/${botUsername}?start=join_${code}` : null };
}

function appUrlFor(code) {
  try {
    const u = new URL(APP_URL);
    u.searchParams.set('room', code);
    return u.toString();
  } catch (e) {
    const sep = APP_URL.includes('?') ? '&' : '?';
    return APP_URL + sep + 'room=' + encodeURIComponent(code);
  }
}

function sendRoomInfo(room) {
  const names = [];
  room.players.forEach(p => { names[p.seat] = p.user.name; });
  const tokens = room.tokens || [];
  const seats = room.players.map(p => ({ seat: p.seat, name: p.user.name, bot: !!p.bot, online: p.bot || !!p.ws, token: tokens[p.seat] || null }));
  for (const p of room.players) {
    if (p.bot) continue;
    send(p.ws, {
      type: 'room', code: room.code, game: room.game, seat: p.seat,
      waiting: !room.started, names, seats, tokens,
      max: maxSeats(room.game), started: !!room.started, host: room.players[0] ? room.players[0].seat : 0,
      invite: room.started ? null : inviteFor(room.code)
    });
  }
}

function sendState(room) {
  const eng = ENGINES[room.game];
  const names = [];
  room.players.forEach(p => { names[p.seat] = p.user.name; });
  const tokens = room.tokens || [];
  const res = room.over ? eng.result(room.state) : null;
  const humans = room.players.filter(p => !p.bot).length;
  for (const p of room.players) {
    if (p.bot) continue;
    const outcome = res ? (res.winner === 'draw' ? 'draw' : (res.winner === p.seat ? 'win' : 'loss')) : null;
    send(p.ws, {
      type: 'state',
      game: room.game,
      seat: p.seat,
      names,
      seats: room.players.map(pl => ({ seat: pl.seat, name: pl.user.name, bot: !!pl.bot, token: tokens[pl.seat] || null })),
      tokens,
      view: eng.view(room.state, room.over, p.seat),
      legal: room.over ? [] : eng.legal(room.state, p.seat),
      myTurn: !room.over && eng.current(room.state).includes(p.seat),
      over: room.over,
      outcome,
      level: room.bot ? normLevel(room.level) : null,
      rematchVotes: room.rematch.size,
      needed: humans,
      reason: res && res.reason ? res.reason : null
    });
  }
  notifyTurn(room).catch(e => console.error('notifyTurn', e));
}

// «Ваш ход»: если игрок сейчас не в приложении, бот пишет ему в личку кнопку
// с комнатой — партия не теряется, когда мини-апп закрыт. Не чаще раза в минуту.
const TURN_NOTIFY_MS = 60 * 1000;
async function notifyTurn(room) {
  if (!BOT_TOKEN || !room.started || room.over) return;
  const eng = ENGINES[room.game];
  if (!eng || !eng.current) return;
  for (const seat of eng.current(room.state) || []) {
    const p = room.players.find(x => x.seat === seat);
    if (!p || p.bot || p.ws) continue;                 // бот или игрок на связи
    room.notified = room.notified || {};
    if (Date.now() - (room.notified[seat] || 0) < TURN_NOTIFY_MS) continue;
    room.notified[seat] = Date.now();
    const chat = await one('SELECT chat_id FROM chats WHERE user_id = $1 AND blocked = 0', [p.user.id]);
    if (!chat) continue;
    await tgApi('sendMessage', {
      chat_id: chat.chat_id,
      text: `Ваш ход в игре «${GAME_TITLES[room.game] || room.game}». Комната ${room.code} ждёт вас.`,
      reply_markup: { inline_keyboard: [[{ text: '🎮 Ваш ход', web_app: { url: appUrlFor(room.code) } }]] }
    });
  }
}

// ---- Игры в реальном времени: серверный тик ----
function stopTicker(room) {
  if (room.timer) { clearInterval(room.timer); room.timer = null; }
}

function startTicker(room) {
  stopTicker(room);
  const eng = ENGINES[room.game];
  if (!eng || !eng.tick) return;
  room.timer = setInterval(() => {
    if (rooms.get(room.code) !== room || room.over) { stopTicker(room); return; }
    const bots = room.players.filter(p => p.bot).map(p => p.seat);
    try {
      room.state = eng.tick(room.state, bots, normLevel(room.level));
    } catch (e) {
      console.error('tick', e);
      stopTicker(room);
      room.over = true;
      return sendState(room);
    }
    const res = eng.result(room.state);
    if (res) {
      room.over = true;
      stopTicker(room);
      recordOutcome(room, res).catch(e => console.error('recordOutcome', e));
    }
    sendState(room);
  }, eng.speed || 120);
}

async function afterChange(room) {
  const res = ENGINES[room.game].result(room.state);
  if (res) {
    room.over = true;
    stopTicker(room);
    await recordOutcome(room, res).catch(e => console.error('recordOutcome', e));
  }
  sendState(room);
  if (!res) scheduleBot(room);
}

function scheduleBot(room) {
  if (!room.bot || room.over) return;
  const eng = ENGINES[room.game];
  const cur = eng.current(room.state);
  if (cur.length !== 1) return;
  const seat = cur[0];
  const player = room.players.find(p => p.seat === seat);
  if (!player || !player.bot) return;
  setTimeout(() => {
    if (rooms.get(room.code) !== room || room.over) return;
    if (!eng.current(room.state).includes(seat)) return;
    const mv = botMove(eng, room.state, seat, normLevel(room.level));
    if (mv === undefined) return;
    const ns = eng.apply(room.state, seat, mv);
    if (!ns) return;
    room.state = ns;
    afterChange(room).catch(e => console.error('afterChange', e));
  }, BOT_THINK[normLevel(room.level)]);
}

function startGame(room) {
  reseat(room);
  const eng = ENGINES[room.game];
  room.state = eng.init(room.players.length);
  // движок может сам сделать стартовый ход за ботов (морской бой: расстановка флота)
  if (eng.auto) {
    for (const p of room.players) {
      if (!p.bot) continue;
      const ns = eng.auto(room.state, p.seat);
      if (ns) room.state = ns;
    }
  }
  room.over = false;
  room.rematch.clear();
  room.started = true;
  room.startedAt = Date.now();
  room.notified = {};
  sendRoomInfo(room);
  sendState(room);
  scheduleBot(room);
  startTicker(room);
}

function leaveRoom(ws) {
  const sess = sessions.get(ws);
  if (!sess || !sess.roomCode) return;
  const room = rooms.get(sess.roomCode);
  sess.roomCode = null;
  if (!room) return;
  const me = room.players.find(p => p.ws === ws);
  // Монополия: за столом до четырёх игроков, поэтому партия продолжается без вышедшего
  const others = me ? room.players.filter(p => p !== me) : room.players;
  const keepGoing = room.started && room.game === 'monopoly' && !room.over && me &&
    others.length >= 2 && others.some(p => !p.bot);
  if (keepGoing) {
    room.players = room.players.filter(p => p !== me);
    room.rematch.delete(me.seat);
    room.state = ENGINES.monopoly.drop(room.state, me.seat);
    const res = ENGINES.monopoly.result(room.state);
    if (res) room.over = true;
    sendRoomInfo(room);
    afterChange(room).catch(e => console.error('afterChange', e));
    return;
  }
  // Партия идёт, а в комнате остался живой соперник: стол не разбираем.
  // Место выходит из игры, но ждёт возвращения — по коду комнаты или по ссылке,
  // а о своём ходе игроку напомнит бот.
  if (me && room.started && !room.over && !room.solo && others.some(p => !p.bot && p.ws)) {
    me.ws = null;
    me.offlineAt = Date.now();
    room.rematch.delete(me.seat);
    sendRoomInfo(room);
    afterChange(room).catch(e => console.error('afterChange', e));
    return;
  }
  stopTicker(room);
  rooms.delete(room.code);
  for (const p of room.players) if (!p.bot && p.ws !== ws) send(p.ws, { type: 'opponent_left' });
}

function handleRematch(room, seat) {
  if (!room.over) return;
  room.rematch.add(seat);
  for (const p of room.players) if (p.bot) room.rematch.add(p.seat);
  const humanSeats = room.players.filter(p => !p.bot).map(p => p.seat);
  if (humanSeats.every(s => room.rematch.has(s))) {
    room.state = ENGINES[room.game].init(room.players.length);
    room.over = false;
    room.rematch.clear();
    startGame(room);
  } else {
    sendState(room);
  }
}

async function handleMessage(ws, raw) {
  let msg;
  try { msg = JSON.parse(raw); } catch { return; }

  if (msg.type === 'auth') {
    const user = verifyInitData(msg.initData);
    if (!user) return send(ws, { type: 'error', message: 'Не удалось подтвердить вход через Telegram' });
    await q(`INSERT INTO users (id, name, last_seen) VALUES ($1, $2, $3)
      ON CONFLICT (id) DO UPDATE SET name = EXCLUDED.name, last_seen = EXCLUDED.last_seen`,
      [user.id, user.name, unix()]);
    const row = await one('SELECT banned FROM users WHERE id = $1', [user.id]);
    if (row && row.banned) return send(ws, { type: 'error', message: 'Доступ к играм закрыт администратором' });
    sessions.set(ws, { user, roomCode: null });
    await registerVisit(user.id);
    const achievements = await computeAchievements(user.id).catch(e => {
      console.error('achievements', e);
      return null;
    });
    return send(ws, { type: 'authed', user, achievements });
  }

  const sess = sessions.get(ws);
  if (!sess) return send(ws, { type: 'error', message: 'Сначала войдите' });

  if (msg.type === 'create_room' || msg.type === 'play_bot') {
    if (!ENGINES[msg.game]) return;
    leaveRoom(ws);
    const code = crypto.randomBytes(3).toString('hex');
    const withBot = msg.type === 'play_bot';
    const room = {
      code, game: msg.game, bot: withBot, solo: withBot, level: normLevel(msg.level),
      players: [], tokens: [],
      state: ENGINES[msg.game].init(1), over: false, rematch: new Set(), started: false
    };
    seatPlayer(room, { ws, user: sess.user, bot: false });
    // Где за столом больше двух мест, «с ботом» занимает их все (монополия — три бота,
    // уно — два), в остальных играх один бот
    const bots = withBot ? (maxSeats(msg.game) > 2 ? Math.min(BOTS_IN_GAME, maxSeats(msg.game) - 1) : 1) : 0;
    for (let i = 1; i <= bots; i++) seatPlayer(room, { ws: null, user: botUser(i - 1), bot: true });
    rooms.set(code, room);
    sess.roomCode = code;
    if (withBot) startGame(room);
    else sendRoomInfo(room);
    return;
  }

  if (msg.type === 'join_room') {
    const joinCode = String(msg.code || '').toLowerCase();
    const room = rooms.get(joinCode);
    // возврат в идущую партию: своё место ждёт, если игрок выходил из приложения
    if (room && room.started && !room.over) {
      const spot = room.players.find(p => !p.bot && !p.ws && p.user.id === sess.user.id);
      if (spot) {
        leaveRoom(ws);
        spot.ws = ws;
        spot.offlineAt = 0;
        sess.roomCode = room.code;
        sendRoomInfo(room);
        return sendState(room);
      }
    }
    if (!room || room.solo || room.started || room.players.length >= maxSeats(room.game)) {
      return send(ws, { type: 'error', message: 'Комната не найдена или заполнена' });
    }
    leaveRoom(ws);
    seatPlayer(room, { ws, user: sess.user, bot: false });
    sess.roomCode = room.code;
    // в многоместных играх (монополия, уно) создатель сам нажимает «Начать игру»,
    // чтобы собрать полный стол
    if (maxSeats(room.game) > 2) return sendRoomInfo(room);
    return startGame(room);
  }

  if (msg.type === 'leave') return leaveRoom(ws);

  if (msg.type === 'achievements') return sendAchievements(ws, sess.user.id);
  if (msg.type === 'profile') return sendProfile(ws, sess.user.id);

  const room = rooms.get(sess.roomCode);
  if (!room) return send(ws, { type: 'error', message: 'Вы не в комнате' });
  const me = room.players.find(p => p.ws === ws);
  if (!me) return;

  if (msg.type === 'rematch') return handleRematch(room, me.seat);

  if (msg.type === 'set_token') {
    if (room.game !== 'monopoly') return;
    if (room.started) return send(ws, { type: 'error', message: 'Фигурку выбирают до начала партии' });
    const token = String(msg.token || '');
    if (!MON_TOKENS.includes(token)) return;
    const taken = (room.tokens || []).some((t, seat) => t === token && seat !== me.seat);
    if (taken) return send(ws, { type: 'error', message: 'Эта фигурка уже занята' });
    room.tokens = room.tokens || [];
    room.tokens[me.seat] = token;
    return sendRoomInfo(room);
  }

  if (msg.type === 'add_bot') {
    if (maxSeats(room.game) <= 2) return;
    if (room.started) return send(ws, { type: 'error', message: 'Партия уже началась' });
    if (me.seat !== room.players[0].seat) return send(ws, { type: 'error', message: 'Место добивает создатель комнаты' });
    const max = maxSeats(room.game);
    if (room.players.length >= max) return send(ws, { type: 'error', message: 'Свободных мест нет' });
    seatPlayer(room, { ws: null, user: botUser(room.players.length - 1), bot: true });
    room.bot = true;
    return sendRoomInfo(room);
  }

  if (msg.type === 'start_game') {
    if (room.started) return;
    if (me.seat !== room.players[0].seat) return send(ws, { type: 'error', message: 'Игру начинает создатель комнаты' });
    if (room.players.length < 2) return send(ws, { type: 'error', message: 'Нужен хотя бы один соперник — позовите друга по коду' });
    return startGame(room);
  }

  if (msg.type === 'move') {
    if (room.players.length < 2 || room.over) return;
    const ns = ENGINES[room.game].apply(room.state, me.seat, msg.move);
    if (!ns) return send(ws, { type: 'error', message: 'Этот ход сейчас недоступен' });
    room.state = ns;
    await afterChange(room);
  }
}

// =====================================================
// Админ-панель: вход по паролю, статистика, рассылка
// =====================================================
const readJson = req => new Promise(resolve => {
  let body = '';
  req.on('data', c => { body += c; if (body.length > 1e6) req.destroy(); });
  req.on('end', () => { try { resolve(JSON.parse(body || '{}')); } catch { resolve(null); } });
  req.on('error', () => resolve(null));
});

const sha = s => crypto.createHash('sha256').update(String(s)).digest();
const passwordOk = p => typeof p === 'string' && crypto.timingSafeEqual(sha(p), sha(ADMIN_PASSWORD));

async function runBroadcast(id, text, withButton) {
  const targets = await q(`SELECT c.chat_id FROM chats c
    LEFT JOIN users u ON u.id = c.user_id
    WHERE c.blocked = 0 AND COALESCE(u.banned, 0) = 0`);
  await q('UPDATE broadcasts SET status = $1, total = $2 WHERE id = $3', ['running', targets.length, id]);
  let sent = 0, failed = 0;
  for (const t of targets) {
    const body = { chat_id: t.chat_id, text };
    if (withButton) body.reply_markup = { inline_keyboard: [[{ text: '🎮 Играть', web_app: { url: APP_URL } }]] };
    const send1 = () => tgApi('sendMessage', body).catch(() => null); // сетевой сбой не останавливает рассылку
    let r = await send1();
    if (r && !r.ok && r.parameters && r.parameters.retry_after) {
      await sleep(r.parameters.retry_after * 1000);
      r = await send1();
    }
    if (r && r.ok) sent++;
    else {
      failed++;
      // пользователь заблокировал бота: больше не отправляем
      if (r && r.error_code === 403) await q('UPDATE chats SET blocked = 1 WHERE chat_id = $1', [t.chat_id]);
    }
    if ((sent + failed) % 10 === 0) await q('UPDATE broadcasts SET sent = $1, failed = $2 WHERE id = $3', [sent, failed, id]);
    await sleep(40); // Telegram допускает около 30 сообщений в секунду
  }
  await q('UPDATE broadcasts SET status = $1, sent = $2, failed = $3 WHERE id = $4', ['done', sent, failed, id]);
}

// ---- Защита входа в админку от перебора пароля ----
const LOGIN_MAX_TRIES = 5;              // ошибок подряд
const LOGIN_WINDOW_MS = 10 * 60 * 1000; // считаем в пределах 10 минут
const LOGIN_BLOCK_MS = 15 * 60 * 1000;  // и запираем на 15
const loginFails = new Map();           // ip -> { n, reset, until }
function clientIp(req) {
  const fwd = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
  return fwd || req.socket.remoteAddress || 'unknown';
}
function blockedUntil(ip) {
  const st = loginFails.get(ip);
  if (!st || !st.until) return 0;
  const left = st.until - Date.now();
  if (left <= 0) { loginFails.delete(ip); return 0; }
  return Math.ceil(left / 1000);
}
function noteLoginFail(ip) {
  const now = Date.now();
  const st = loginFails.get(ip);
  const n = st && st.reset > now ? st.n + 1 : 1;
  const until = n >= LOGIN_MAX_TRIES ? now + LOGIN_BLOCK_MS : 0;
  loginFails.set(ip, { n, reset: now + LOGIN_WINDOW_MS, until });
  // карта не должна расти бесконечно: чистим отжившие записи
  if (loginFails.size > 500) {
    for (const [key, v] of loginFails) if (!v.until || v.until < now) loginFails.delete(key);
  }
}
function clearLoginFails(ip) { loginFails.delete(ip); }

async function handleAdminApi(req, res, url) {
  const reply = (code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' }); res.end(JSON.stringify(obj)); };
  if (!ADMIN_PASSWORD) return reply(503, { error: 'ADMIN_PASSWORD не задан в настройках Render' });
  const route = url.pathname.slice('/admin/api/'.length);

  if (req.method === 'POST' && route === 'login') {
    const body = await readJson(req);
    // перебор пароля: 5 ошибок за 10 минут — пауза 15 минут по адресу
    const ip = clientIp(req);
    const blocked = blockedUntil(ip);
    if (blocked > 0) {
      res.writeHead(429, { 'Content-Type': 'application/json; charset=utf-8', 'Retry-After': String(blocked) });
      return res.end(JSON.stringify({ error: `Слишком много попыток. Подождите ${Math.ceil(blocked / 60)} мин.` }));
    }
    if (!body || !passwordOk(body.password)) {
      noteLoginFail(ip);
      return reply(401, { error: 'Неверный пароль' });
    }
    clearLoginFails(ip);
    const token = crypto.randomBytes(24).toString('hex');
    adminTokens.set(token, Date.now() + 12 * 3600 * 1000);
    return reply(200, { token });
  }

  const token = (req.headers.authorization || '').replace('Bearer ', '');
  const exp = adminTokens.get(token);
  if (!exp || exp < Date.now()) return reply(401, { error: 'Войдите снова' });

  const t = unix();
  // фильтр по игре: ?game=monopoly|chess|... (пусто — все игры)
  const wanted = url.searchParams.get('game') || '';
  const game = ENGINES[wanted] ? wanted : '';

  if (req.method === 'GET' && route === 'tables') {
    return reply(200, liveTables());
  }

  if (req.method === 'GET' && route === 'overview') {
    const people = await one(`
      SELECT
        (SELECT COUNT(*) FROM users) AS users,
        (SELECT COUNT(*) FROM users WHERE last_seen > $1) AS "activeDay",
        (SELECT COUNT(*) FROM chats WHERE blocked = 0) AS chats,
        (SELECT COUNT(*) FROM chats WHERE blocked = 1) AS blocked`, [t - 86400]);
    const agg = await one(`
      SELECT COUNT(*) AS results,
        COALESCE(SUM(CASE WHEN outcome = 'win' THEN 1 ELSE 0 END), 0) AS wins,
        COALESCE(SUM(CASE WHEN outcome = 'loss' THEN 1 ELSE 0 END), 0) AS losses,
        COALESCE(SUM(CASE WHEN outcome = 'draw' THEN 1 ELSE 0 END), 0) AS draws
      FROM results${game ? ' WHERE game = $1' : ''}`, game ? [game] : []);
    const p0 = people || {}, a0 = agg || {};
    const totals = {
      users: p0.users ?? 0, activeDay: p0.activeDay ?? 0,
      chats: p0.chats ?? 0, blocked: p0.blocked ?? 0,
      results: a0.results ?? 0, wins: a0.wins ?? 0, losses: a0.losses ?? 0, draws: a0.draws ?? 0
    };
    const byGame = await q(`
      SELECT game, COUNT(*) AS total,
        SUM(CASE WHEN outcome = 'win' THEN 1 ELSE 0 END) AS wins,
        SUM(CASE WHEN outcome = 'loss' THEN 1 ELSE 0 END) AS losses,
        SUM(CASE WHEN outcome = 'draw' THEN 1 ELSE 0 END) AS draws
      FROM results${game ? ' WHERE game = $1' : ''} GROUP BY game`, game ? [game] : []);
    return reply(200, { totals, byGame, game, live: liveTables() });
  }

  if (req.method === 'GET' && route === 'users') {
    const rows = await q(`
      SELECT u.id, u.name, u.last_seen,
        COUNT(r.id) AS games,
        SUM(CASE WHEN r.outcome = 'win' THEN 1 ELSE 0 END) AS wins,
        SUM(CASE WHEN r.outcome = 'loss' THEN 1 ELSE 0 END) AS losses,
        SUM(CASE WHEN r.outcome = 'draw' THEN 1 ELSE 0 END) AS draws,
        COALESCE(c.blocked, 0) AS blocked,
        u.banned AS banned,
        CASE WHEN c.user_id IS NULL THEN 0 ELSE 1 END AS "hasChat"
      FROM users u
      LEFT JOIN results r ON r.player_id = u.id${game ? ' AND r.game = $1' : ''}
      LEFT JOIN chats c ON c.user_id = u.id
      GROUP BY u.id, u.name, u.last_seen, u.banned, c.user_id, c.blocked
      ORDER BY u.last_seen DESC NULLS LAST LIMIT 500`, game ? [game] : []);
    return reply(200, rows);
  }

  // подробности по плашке общей статистики
  if (req.method === 'GET' && route === 'metric') {
    const METRICS = ['users', 'active', 'chats', 'blocked', 'results', 'wins', 'losses', 'draws'];
    const name = METRICS.includes(url.searchParams.get('name')) ? url.searchParams.get('name') : '';
    if (!name) return reply(400, { error: 'Неизвестная плашка' });
    const day = t - 86400, week = t - 7 * 86400;
    const num = v => (v == null ? 0 : Number(v));
    const pct = (a, b) => (b ? Math.round((a / b) * 1000) / 10 : null);

    const resultsAgg = await one(`
      SELECT COUNT(*) AS results,
        COALESCE(SUM(CASE WHEN outcome = 'win' THEN 1 ELSE 0 END), 0) AS wins,
        COALESCE(SUM(CASE WHEN outcome = 'loss' THEN 1 ELSE 0 END), 0) AS losses,
        COALESCE(SUM(CASE WHEN outcome = 'draw' THEN 1 ELSE 0 END), 0) AS draws,
        COALESCE(SUM(CASE WHEN played_at > $${game ? 2 : 1} THEN 1 ELSE 0 END), 0) AS day,
        COALESCE(SUM(CASE WHEN played_at > $${game ? 3 : 2} THEN 1 ELSE 0 END), 0) AS week,
        COUNT(DISTINCT player_id) AS players
      FROM results${game ? ' WHERE game = $1' : ''}`,
      game ? [game, day, week] : [day, week]) || {};
    const r = {
      results: num(resultsAgg.results), wins: num(resultsAgg.wins),
      losses: num(resultsAgg.losses), draws: num(resultsAgg.draws),
      day: num(resultsAgg.day), week: num(resultsAgg.week), players: num(resultsAgg.players)
    };

    const byGame = await q(`
      SELECT game, COUNT(*) AS total,
        COALESCE(SUM(CASE WHEN outcome = 'win' THEN 1 ELSE 0 END), 0) AS wins,
        COALESCE(SUM(CASE WHEN outcome = 'loss' THEN 1 ELSE 0 END), 0) AS losses,
        COALESCE(SUM(CASE WHEN outcome = 'draw' THEN 1 ELSE 0 END), 0) AS draws
      FROM results${game ? ' WHERE game = $1' : ''}
      GROUP BY game ORDER BY total DESC`, game ? [game] : []);

    const out = { metric: name, game, value: 0, share: null, facts: [], byGame: [], top: [], list: [] };

    if (name === 'users' || name === 'active') {
      const p0 = await one(`
        SELECT COUNT(*) AS users,
          COALESCE(SUM(CASE WHEN banned = 1 THEN 1 ELSE 0 END), 0) AS banned,
          COALESCE(SUM(CASE WHEN last_seen > $1 THEN 1 ELSE 0 END), 0) AS "day",
          COALESCE(SUM(CASE WHEN last_seen > $2 THEN 1 ELSE 0 END), 0) AS "week"
        FROM users`, [day, week]) || {};
      const users = num(p0.users), activeDay = num(p0.day), activeWeek = num(p0.week), banned = num(p0.banned);
      if (name === 'users') {
        out.value = users;
        out.share = users ? pct(activeWeek, users) : null;
        out.facts = [
          { label: 'активны за неделю', value: activeWeek },
          { label: 'активны за сутки', value: activeDay },
          { label: 'играли хотя бы партию', value: r.players },
          { label: 'заблокированы', value: banned }
        ];
        out.top = await q(`
          SELECT u.name, COUNT(r.id) AS games FROM users u
            LEFT JOIN results r ON r.player_id = u.id
          GROUP BY u.id, u.name ORDER BY games DESC, u.last_seen DESC NULLS LAST LIMIT 5`).then(rows =>
          rows.map(x => ({ name: x.name, n: num(x.games) })));
      } else {
        out.value = activeDay;
        out.share = users ? pct(activeDay, users) : null;
        out.facts = [
          { label: 'активны за неделю', value: activeWeek },
          { label: 'всего игроков', value: users },
          { label: 'писали боту', value: num((await one('SELECT COUNT(*) AS n FROM chats'))?.n) }
        ];
        out.list = (await q('SELECT name, last_seen FROM users WHERE last_seen > $1 ORDER BY last_seen DESC LIMIT 10', [day]))
          .map(x => ({ name: x.name, ts: num(x.last_seen) }));
      }
    } else if (name === 'chats' || name === 'blocked') {
      const c0 = await one(`
        SELECT COUNT(*) AS chats,
          COALESCE(SUM(CASE WHEN blocked = 1 THEN 1 ELSE 0 END), 0) AS blocked
        FROM chats`) || {};
      const chats = num(c0.chats), blocked = num(c0.blocked);
      if (name === 'chats') {
        out.value = chats - blocked;
        out.share = chats ? pct(chats - blocked, chats) : null;
        out.facts = [
          { label: 'всего переписок с ботом', value: chats },
          { label: 'заблокировали бота', value: blocked },
          { label: 'заблокированы в играх', value: num((await one('SELECT COUNT(*) AS n FROM users WHERE banned = 1'))?.n) }
        ];
      } else {
        out.value = blocked;
        out.share = chats ? pct(blocked, chats) : null;
        out.facts = [
          { label: 'всего переписок с ботом', value: chats },
          { label: 'получают рассылку', value: chats - blocked }
        ];
        out.list = (await q('SELECT u.name FROM chats c JOIN users u ON u.id = c.user_id WHERE c.blocked = 1 ORDER BY u.last_seen DESC NULLS LAST LIMIT 10'))
          .map(x => ({ name: x.name, ts: null }));
      }
    } else {
      const shareBase = r.results;
      out.value = r[name];
      out.share = pct(r[name], shareBase);
      out.facts = [
        { label: 'всего записей', value: r.results },
        { label: 'за сутки', value: r.day },
        { label: 'за неделю', value: r.week },
        { label: 'в среднем за день (неделя)', value: Math.round((r.week / 7) * 10) / 10 },
        { label: 'игроков в записях', value: r.players }
      ];
      out.byGame = byGame.map(x => ({
        game: x.game, total: num(x.total), wins: num(x.wins), losses: num(x.losses), draws: num(x.draws),
        share: pct(num(x.total), shareBase)
      }));
      if (name === 'results') {
        out.top = await q(`
          SELECT u.name, COUNT(r.id) AS n FROM results r JOIN users u ON u.id = r.player_id
          ${game ? 'WHERE r.game = $1' : ''}
          GROUP BY u.id, u.name ORDER BY n DESC LIMIT 5`, game ? [game] : [])
          .then(rows => rows.map(x => ({ name: x.name, n: num(x.n) })));
      } else {
        out.top = await q(`
          SELECT u.name, COUNT(r.id) AS n FROM results r JOIN users u ON u.id = r.player_id
          WHERE r.outcome = $${game ? 2 : 1}${game ? ' AND r.game = $1' : ''}
          GROUP BY u.id, u.name ORDER BY n DESC LIMIT 5`, game ? [game, name] : [name])
          .then(rows => rows.map(x => ({ name: x.name, n: num(x.n) })));
      }
    }
    return reply(200, out);
  }

  // карточка одного игрока: разбивка по играм и последние партии
  if (req.method === 'GET' && route === 'user') {
    const id = Number(url.searchParams.get('id'));
    if (!Number.isFinite(id) || !id) return reply(400, { error: 'Нужен ID игрока' });
    const user = await one(`
      SELECT u.id, u.name, u.last_seen, u.banned,
        COALESCE(c.blocked, 0) AS blocked,
        CASE WHEN c.user_id IS NULL THEN 0 ELSE 1 END AS "hasChat"
      FROM users u LEFT JOIN chats c ON c.user_id = u.id
      WHERE u.id = $1`, [id]);
    if (!user) return reply(404, { error: 'Игрок не найден' });
    const byGame = await q(`
      SELECT game, COUNT(*) AS total,
        COALESCE(SUM(CASE WHEN outcome = 'win' THEN 1 ELSE 0 END), 0) AS wins,
        COALESCE(SUM(CASE WHEN outcome = 'loss' THEN 1 ELSE 0 END), 0) AS losses,
        COALESCE(SUM(CASE WHEN outcome = 'draw' THEN 1 ELSE 0 END), 0) AS draws
      FROM results WHERE player_id = $1${game ? ' AND game = $2' : ''}
      GROUP BY game ORDER BY total DESC`, game ? [id, game] : [id]);
    const recent = await q(`
      SELECT game, outcome, played_at FROM results
      WHERE player_id = $1${game ? ' AND game = $2' : ''}
      ORDER BY id DESC LIMIT 10`, game ? [id, game] : [id]);
    return reply(200, { user, byGame, recent, game });
  }

  if (req.method === 'GET' && route === 'recent') {
    const rows = await q(`
      SELECT r.game, r.outcome, r.played_at, u.name FROM results r
      JOIN users u ON u.id = r.player_id${game ? ' WHERE r.game = $1' : ''}
      ORDER BY r.id DESC LIMIT 100`, game ? [game] : []);
    return reply(200, rows);
  }

  if (req.method === 'GET' && route === 'broadcasts') {
    return reply(200, await q('SELECT * FROM broadcasts ORDER BY id DESC LIMIT 50'));
  }

  if (req.method === 'POST' && route === 'broadcast') {
    const body = await readJson(req);
    const text = body && typeof body.text === 'string' ? body.text.trim() : '';
    if (!text || text.length > 4000) return reply(400, { error: 'Текст от 1 до 4000 символов' });
    if (!BOT_TOKEN) return reply(400, { error: 'BOT_TOKEN не задан: рассылка недоступна' });
    const withButton = body.withButton ? 1 : 0;
    const when = Number(body.scheduledAt);
    if (Number.isFinite(when) && when > t + 30) {
      const planned = await one('INSERT INTO broadcasts (created_at, text, with_button, status, scheduled_at) VALUES ($1, $2, $3, $4, $5) RETURNING id',
        [t, text, withButton, 'scheduled', Math.floor(when)]);
      return reply(200, { id: planned.id, scheduled: true });
    }
    const row = await one('INSERT INTO broadcasts (created_at, text, with_button, status) VALUES ($1, $2, $3, $4) RETURNING id',
      [t, text, withButton, 'queued']);
    runBroadcast(row.id, text, !!withButton).catch(e => console.error('broadcast', e));
    return reply(200, { id: row.id });
  }

  if (req.method === 'POST' && route === 'message') {
    const body = await readJson(req);
    const userId = Number(body && body.userId);
    const text = body && typeof body.text === 'string' ? body.text.trim() : '';
    if (!Number.isFinite(userId) || !text || text.length > 4000) return reply(400, { error: 'Нужны ID игрока и текст до 4000 символов' });
    if (!BOT_TOKEN) return reply(400, { error: 'BOT_TOKEN не задан' });
    const chat = await one('SELECT chat_id, blocked FROM chats WHERE user_id = $1', [userId]);
    if (!chat) return reply(404, { error: 'Игрок ещё не писал боту, личное сообщение невозможно' });
    if (chat.blocked) return reply(409, { error: 'Игрок заблокировал бота' });
    const r = await tgApi('sendMessage', { chat_id: chat.chat_id, text }).catch(() => null);
    if (r && r.ok) return reply(200, { ok: true });
    if (r && r.error_code === 403) {
      await q('UPDATE chats SET blocked = 1 WHERE user_id = $1', [userId]);
      return reply(409, { error: 'Игрок заблокировал бота' });
    }
    return reply(502, { error: 'Telegram не принял сообщение: ' + (r && r.description ? r.description : 'сетевая ошибка') });
  }

  if (req.method === 'POST' && route === 'cancel') {
    const body = await readJson(req);
    const id = Number(body && body.id);
    const r = await q("UPDATE broadcasts SET status = 'cancelled' WHERE id = $1 AND status = 'scheduled' RETURNING id", [id]);
    if (!r.length) return reply(404, { error: 'Рассылка уже не запланирована' });
    return reply(200, { ok: true });
  }

  if (req.method === 'POST' && route === 'ban') {
    const body = await readJson(req);
    const id = Number(body && body.id);
    const banned = body && body.banned ? 1 : 0;
    if (!Number.isFinite(id)) return reply(400, { error: 'Нет ID пользователя' });
    const r = await q('UPDATE users SET banned = $1 WHERE id = $2 RETURNING id', [banned, id]);
    if (!r.length) return reply(404, { error: 'Пользователь не найден' });
    if (banned) {
      // закрываем уже открытые сессии этого пользователя
      for (const [sws, sess] of sessions) {
        if (sess.user && sess.user.id === id) {
          send(sws, { type: 'error', message: 'Доступ к играм закрыт администратором' });
          leaveRoom(sws);
          sws.close();
        }
      }
    }
    return reply(200, { ok: true, banned: !!banned });
  }

  return reply(404, { error: 'Нет такого раздела' });
}

const wss = new WebSocketServer({ server, path: '/ws' });
wss.on('connection', ws => {
  ws.on('message', raw => handleMessage(ws, raw.toString()).catch(e => console.error('message', e)));
  ws.on('close', () => { leaveRoom(ws); sessions.delete(ws); });
});

// Столы, брошенные всеми живыми игроками, живут 15 минут и потом убираются
const ROOM_TTL_MS = 15 * 60 * 1000;
function sweepRooms() {
  const now = Date.now();
  for (const [code, room] of rooms) {
    if (!room.started || room.over) continue;
    const humans = room.players.filter(p => !p.bot);
    if (humans.some(p => p.ws)) continue;                       // кто-то на связи
    const lastSeen = Math.max(0, ...humans.map(p => p.offlineAt || room.startedAt || 0));
    if (now - lastSeen > ROOM_TTL_MS) { stopTicker(room); rooms.delete(code); }
  }
}

async function runScheduled() {
  const due = await q("SELECT id, text, with_button FROM broadcasts WHERE status = 'scheduled' AND scheduled_at <= $1", [unix()]);
  for (const b of due) {
    // забираем рассылку, чтобы она не ушла дважды
    const claimed = await one("UPDATE broadcasts SET status = 'queued' WHERE id = $1 AND status = 'scheduled' RETURNING id", [b.id]);
    if (claimed) runBroadcast(b.id, b.text, !!b.with_button).catch(e => console.error('scheduled broadcast', e));
  }
}

initDb()
  .then(() => {
    setInterval(() => {
      sweepRooms();
      runScheduled().catch(e => console.error('scheduler', e));
    }, 30000);
    server.listen(PORT, () => {
      console.log(`Server on port ${PORT}`);
      if (BOT_TOKEN) {
        loadBotIdentity().catch(e => console.error('getMe:', e));
        registerWebhook().catch(e => console.error('Вебхук Telegram:', e));
        const watch = setInterval(() => checkWebhook().catch(e => console.error('Вебхук Telegram:', e)), WEBHOOK_CHECK_MS);
        if (watch.unref) watch.unref();
      }
    });
  })
  .catch(e => { console.error('Не удалось подготовить базу данных:', e); process.exit(1); });
