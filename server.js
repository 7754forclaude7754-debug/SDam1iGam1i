const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const Database = require('better-sqlite3');
const { WebSocketServer } = require('ws');

const PORT = process.env.PORT || 3000;
const BOT_TOKEN = process.env.BOT_TOKEN; // задаётся в Render, не в коде
const DB_PATH = process.env.DB_PATH || path.join(__dirname, 'data.db');
const APP_URL = process.env.APP_URL || process.env.RENDER_EXTERNAL_URL || 'https://sdam1igam1i.onrender.com';
// Секретный путь webhook: без токена его нельзя угадать
const WEBHOOK_PATH = '/tg/' + crypto.createHash('sha256').update(BOT_TOKEN || 'dev').digest('hex').slice(0, 24);

const START_TEXT = `Привет! 👋 Добро пожаловать в Мини-игры.

🪨 Камень-ножницы-бумага
❌ Крестики-нолики
📊 Общая статистика и таблица лидеров

Нажмите «Играть», создайте комнату и отправьте код другу.

👨‍💻 Автор: @SDam1iG
📅 Версия: 1.0
💬 Есть идея или нашли ошибку? Напишите автору.`;

// Вызов Telegram Bot API
async function tgApi(method, body) {
  if (!BOT_TOKEN) return null;
  const r = await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/${method}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  });
  return r.json().catch(() => null);
}

// Обработка обновлений от Telegram: отвечаем на /start кнопкой Web App
async function handleUpdate(update) {
  const msg = update.message;
  if (!msg || !msg.text || msg.chat.type !== 'private') return;
  if (!/^\/start(@\w+)?(\s|$)/.test(msg.text)) return;
  await tgApi('sendMessage', {
    chat_id: msg.chat.id,
    text: START_TEXT,
    reply_markup: { inline_keyboard: [[{ text: '🎮 Играть', web_app: { url: APP_URL } }]] }
  });
}

if (!BOT_TOKEN) console.warn('BOT_TOKEN не задан: проверка Telegram отключена (только для разработки)');

const db = new Database(DB_PATH);
db.exec(`
  CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY,
    name TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS results (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    game TEXT NOT NULL,
    player_id INTEGER NOT NULL,
    outcome TEXT NOT NULL,        -- win | loss | draw
    played_at INTEGER NOT NULL
  );
`);
const upsertUser = db.prepare('INSERT INTO users (id, name) VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET name = excluded.name');
const insertResult = db.prepare('INSERT INTO results (game, player_id, outcome, played_at) VALUES (?, ?, ?, ?)');

// Проверка initData по официальной схеме Telegram Mini Apps
function verifyInitData(initData) {
  if (!BOT_TOKEN) return null; // режим разработки
  const params = new URLSearchParams(initData || '');
  const hash = params.get('hash');
  if (!hash) return null;
  params.delete('hash');
  const dataCheck = [...params.entries()].map(([k, v]) => `${k}=${v}`).sort().join('\n');
  const secret = crypto.createHmac('sha256', 'WebAppData').update(BOT_TOKEN).digest();
  const calc = crypto.createHmac('sha256', secret).update(dataCheck).digest('hex');
  if (calc !== hash) return null;
  // Защита от старых данных: не старше 24 часов
  if (Date.now() / 1000 - Number(params.get('auth_date')) > 86400) return null;
  const user = JSON.parse(params.get('user') || 'null');
  return user && user.id ? { id: user.id, name: user.first_name || user.username || String(user.id) } : null;
}

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'application/javascript', '.css': 'text/css' };
const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://x');

  if (url.pathname === '/api/stats') {
    const rows = db.prepare(`
      SELECT u.name AS name, r.game AS game,
        SUM(r.outcome = 'win') AS wins, SUM(r.outcome = 'loss') AS losses, SUM(r.outcome = 'draw') AS draws
      FROM results r JOIN users u ON u.id = r.player_id
      GROUP BY r.player_id, r.game ORDER BY wins DESC LIMIT 100`).all();
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify(rows));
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
  const full = path.join(__dirname, 'public', path.normalize(file));
  if (!full.startsWith(path.join(__dirname, 'public'))) { res.writeHead(403); return res.end(); }
  fs.readFile(full, (err, data) => {
    if (err) { res.writeHead(404); return res.end('Not found'); }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(full)] || 'application/octet-stream' });
    res.end(data);
  });
});

// ---- Игровая логика ----
const BOT_USER = { id: -1, name: 'Бот' };
const RPS_WIN = { rock: 'scissors', scissors: 'paper', paper: 'rock' };
const rooms = new Map(); // code -> room
const sockets = new Map(); // ws -> { user, roomCode }

function send(ws, msg) { if (ws && ws.readyState === 1) ws.send(JSON.stringify(msg)); }
function roomPlayers(room) { return room.players.map(p => p.ws).filter(Boolean); }
function broadcast(room, msg) { roomPlayers(room).forEach(ws => send(ws, msg)); }
function makeCode() { return crypto.randomBytes(3).toString('hex'); }

function recordResult(room, game, outcomesById) {
  const now = Math.floor(Date.now() / 1000);
  db.transaction(() => {
    for (const p of room.players) {
      if (p.bot) continue;
      upsertUser.run(p.user.id, p.user.name);
      insertResult.run(game, p.user.id, outcomesById[p.user.id], now);
    }
  })();
}

function rpsOutcome(a, b) {
  if (a === b) return 'draw';
  return RPS_WIN[a] === b ? 'win' : 'loss';
}

function finishRps(room) {
  const [p1, p2] = room.players;
  const o1 = rpsOutcome(p1.move, p2.move);
  const o2 = o1 === 'draw' ? 'draw' : (o1 === 'win' ? 'loss' : 'win');
  recordResult(room, 'rps', { [p1.user.id]: o1, [p2.user.id]: o2 });
  broadcast(room, { type: 'rps_result', moves: { [p1.user.id]: p1.move, [p2.user.id]: p2.move }, outcomes: { [p1.user.id]: o1, [p2.user.id]: o2 } });
  room.players.forEach(p => { p.move = null; });
}

const LINES = [[0,1,2],[3,4,5],[6,7,8],[0,3,6],[1,4,7],[2,5,8],[0,4,8],[2,4,6]];
function tttWinner(board) {
  for (const [a, b, c] of LINES) if (board[a] && board[a] === board[b] && board[a] === board[c]) return board[a];
  return board.every(Boolean) ? 'draw' : null;
}

function handleMessage(ws, raw) {
  let msg;
  try { msg = JSON.parse(raw); } catch { return; }
  const session = sockets.get(ws);

  if (msg.type === 'auth') {
    const user = verifyInitData(msg.initData);
    if (!user) return send(ws, { type: 'error', message: 'Не удалось подтвердить вход через Telegram' });
    sockets.set(ws, { user, roomCode: null });
    return send(ws, { type: 'authed', user });
  }
  if (!session) return send(ws, { type: 'error', message: 'Сначала войдите' });

  if (msg.type === 'create_room') {
    const code = makeCode();
    const room = { code, game: msg.game === 'ttt' ? 'ttt' : 'rps', players: [{ ws, user: session.user }], board: Array(9).fill(null), turn: 0 };
    rooms.set(code, room); session.roomCode = code;
    return send(ws, { type: 'room', code, game: room.game, waiting: true, seat: 0 });
  }

  if (msg.type === 'play_bot') {
    const code = makeCode();
    const game = msg.game === 'ttt' ? 'ttt' : 'rps';
    const room = {
      code, game, bot: true,
      players: [{ ws, user: session.user }, { ws: null, user: BOT_USER, bot: true }],
      board: Array(9).fill(null), turn: 0
    };
    rooms.set(code, room); session.roomCode = code;
    return send(ws, { type: 'room', code, game, waiting: false, seat: 0, names: [session.user.name, BOT_USER.name] });
  }

  if (msg.type === 'join_room') {
    const room = rooms.get(String(msg.code || '').toLowerCase());
    if (!room || room.players.length >= 2) return send(ws, { type: 'error', message: 'Комната не найдена или заполнена' });
    room.players.push({ ws, user: session.user }); session.roomCode = room.code;
    room.players.forEach((p, i) => send(p.ws, { type: 'room', code: room.code, game: room.game, waiting: false, seat: i, names: room.players.map(x => x.user.name) }));
    return;
  }

  const room = rooms.get(session.roomCode);
  if (!room || room.players.length < 2) return send(ws, { type: 'error', message: 'Ожидайте второго игрока' });
  const idx = room.players.findIndex(p => p.ws === ws);

  if (msg.type === 'rps_move' && room.game === 'rps') {
    if (!['rock', 'paper', 'scissors'].includes(msg.move)) return;
    room.players[idx].move = msg.move;
    const botP = room.players.find(p => p.bot);
    if (botP && !botP.move) botP.move = ['rock', 'paper', 'scissors'][Math.floor(Math.random() * 3)];
    if (room.players.every(p => p.move)) finishRps(room);
    else send(ws, { type: 'waiting_move' });
  }

  if (msg.type === 'ttt_move' && room.game === 'ttt') {
    const cell = Number(msg.cell);
    if (!Number.isInteger(cell) || cell < 0 || cell > 8 || room.board[cell] || room.turn !== idx) return;
    applyTttMove(room, idx, cell);
    if (room.bot && room.board.some(Boolean) && room.turn === 1) {
      setTimeout(() => {
        if (rooms.get(room.code) !== room || room.turn !== 1) return;
        applyTttMove(room, 1, botTttMove(room.board));
      }, 500);
    }
  }
}

function applyTttMove(room, idx, cell) {
  room.board[cell] = idx === 0 ? 'X' : 'O';
  room.turn = 1 - room.turn;
  const winner = tttWinner(room.board);
  if (winner) {
    const outcomes = {};
    room.players.forEach((p, i) => {
      outcomes[p.user.id] = winner === 'draw' ? 'draw' : (winner === (i === 0 ? 'X' : 'O') ? 'win' : 'loss');
    });
    recordResult(room, 'ttt', outcomes);
    broadcast(room, { type: 'ttt_state', board: room.board, turn: null, winner, outcomes });
    room.board = Array(9).fill(null); room.turn = 0;
  } else {
    broadcast(room, { type: 'ttt_state', board: room.board, turn: room.turn, winner: null });
  }
}

// Простой бот: выигрыш, блок, центр, угол, иначе случайная клетка
function botTttMove(board) {
  const empty = board.map((v, i) => (v ? null : i)).filter(i => i !== null);
  for (const mark of ['O', 'X']) {
    for (const i of empty) {
      const b = [...board]; b[i] = mark;
      if (tttWinner(b) === mark) return i;
    }
  }
  if (!board[4]) return 4;
  const corners = [0, 2, 6, 8].filter(i => !board[i]);
  if (corners.length) return corners[Math.floor(Math.random() * corners.length)];
  return empty[Math.floor(Math.random() * empty.length)];
}

const wss = new WebSocketServer({ server, path: '/ws' });
wss.on('connection', ws => {
  ws.on('message', raw => handleMessage(ws, raw.toString()));
  ws.on('close', () => {
    const session = sockets.get(ws);
    if (session && session.roomCode) {
      const room = rooms.get(session.roomCode);
      if (room) {
        broadcast(room, { type: 'opponent_left' });
        rooms.delete(room.code);
      }
    }
    sockets.delete(ws);
  });
});

server.listen(PORT, () => {
  console.log(`Server on port ${PORT}`);
  if (BOT_TOKEN) {
    tgApi('setWebhook', { url: APP_URL + WEBHOOK_PATH, allowed_updates: ['message'] })
      .then(r => console.log('setWebhook:', JSON.stringify(r)))
      .catch(e => console.error('setWebhook error', e));
  }
});
