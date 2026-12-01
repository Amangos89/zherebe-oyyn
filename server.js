// Жеребе ойын - сервер (Node.js, без внешних библиотек).
// Поддерживает работу как в локальной сети (Wi-Fi), так и через интернет в разных комнатах (?room=CODE).
const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { exec } = require('child_process');

const PORT = parseInt(process.env.PORT || '3000', 10);
const HTML = path.join(__dirname, 'quiz-game.html');
const ROOM_TTL_MS = 6 * 60 * 60 * 1000; // удаляем неактивные комнаты через 6 часов

const rooms = new Map(); // roomCode -> roomObj

function cleanId(v) {
  return String(v == null ? '' : v).slice(0, 24);
}

function cleanRoom(v) {
  return String(v == null ? '' : v)
    .toUpperCase()
    .replace(/[^A-Z0-9_-]/g, '')
    .slice(0, 16);
}

function generateRoomCode() {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let code = '';
  for (let i = 0; i < 6; i++) {
    code += alphabet[crypto.randomInt(0, alphabet.length)];
  }
  return rooms.has(code) ? generateRoomCode() : code;
}

function createRoom(code) {
  const room = {
    code,
    updatedAt: Date.now(),
    state: { teams: [], open: false, locked: [], queue: [], question: null },
    questionMedia: null,
    seen: new Map(),        // clientId -> { team, ts }
    assignments: new Map(), // clientId -> pinned teamId
  };
  rooms.set(code, room);
  return room;
}

function cleanupRooms() {
  const now = Date.now();
  for (const [code, room] of rooms) {
    if (now - room.updatedAt > ROOM_TTL_MS) {
      rooms.delete(code);
    }
  }
}

function getOrCreateRoom(rawCode) {
  cleanupRooms();
  const code = cleanRoom(rawCode) || generateRoomCode();
  let room = rooms.get(code);
  if (!room) room = createRoom(code);
  room.updatedAt = Date.now();
  return room;
}

function lanIps() {
  const out = [];
  const nets = os.networkInterfaces();
  for (const name of Object.keys(nets)) {
    for (const a of nets[name] || []) {
      if (a.family === 'IPv4' && !a.internal) out.push(a.address);
    }
  }
  const pref = out.filter((ip) => /^(192\.168\.|10\.|172\.(1[6-9]|2\d|3[01])\.)/.test(ip));
  return pref.length ? pref.concat(out.filter((ip) => !pref.includes(ip))) : out;
}

const IPS = lanIps();
function primaryLanIp() { return IPS[0] || '127.0.0.1'; }
function lanUrl() { return 'http://' + primaryLanIp() + ':' + PORT; }

function snapshot(room) {
  const now = Date.now();
  room.updatedAt = now;
  for (const [k, v] of room.seen) {
    if (now - v.ts > 6000) room.seen.delete(k);
  }
  return {
    now,
    room: room.code,
    teams: room.state.teams,
    open: room.state.open,
    locked: room.state.locked,
    queue: room.state.queue,
    phones: Array.from(room.seen.values()).map((v) => v.team),
    question: room.state.question,
  };
}

function sendJson(res, obj, code) {
  const data = Buffer.from(JSON.stringify(obj), 'utf-8');
  res.writeHead(code || 200, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': data.length,
  });
  res.end(data);
}

function readBody(req, cb) {
  let size = 0;
  const chunks = [];
  req.on('data', (c) => {
    size += c.length;
    if (size > 262144) { req.destroy(); return; }
    chunks.push(c);
  });
  req.on('end', () => {
    try {
      const b = JSON.parse(Buffer.concat(chunks).toString('utf-8') || '{}');
      cb(b && typeof b === 'object' ? b : {});
    } catch (e) { cb({}); }
  });
}

const server = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://localhost');
  const p = u.pathname;

  if (req.method === 'GET' && (p === '/' || p === '/index.html' || p === '/quiz-game.html')) {
    fs.readFile(HTML, (err, data) => {
      if (err) return sendJson(res, { error: 'quiz-game.html не найден рядом с server.js' }, 500);
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
        'Content-Length': data.length,
      });
      res.end(data);
    });
    return;
  }

  if (req.method === 'GET' && p === '/api/question-image') {
    const room = getOrCreateRoom(u.searchParams.get('room'));
    if (!room.state.question || !room.questionMedia || room.state.question.imageId !== room.questionMedia.id) {
      res.writeHead(404); res.end(); return;
    }
    res.writeHead(200, {
      'Content-Type': room.questionMedia.type,
      'Cache-Control': 'no-store',
      'Content-Length': room.questionMedia.data.length,
    });
    res.end(room.questionMedia.data);
    return;
  }

  if (req.method === 'POST' && p === '/api/question-image') {
    const room = getOrCreateRoom(u.searchParams.get('room'));
    const id = cleanId(u.searchParams.get('id'));
    const type = req.headers['content-type'] || '';
    if (!id || !/^image\/(png|jpeg|gif|webp|avif)$/i.test(type)) {
      return sendJson(res, { error: 'unsupported image' }, 400);
    }
    let size = 0;
    const parts = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > 8 * 1024 * 1024) req.destroy();
      else parts.push(chunk);
    });
    req.on('end', () => {
      room.questionMedia = { id, type, data: Buffer.concat(parts) };
      sendJson(res, { ok: true, room: room.code });
    });
    return;
  }

  if (req.method === 'GET' && p === '/api/info') {
    const requestedRoom = cleanRoom(u.searchParams.get('room'));
    const room = requestedRoom ? getOrCreateRoom(requestedRoom) : null;
    return sendJson(res, {
      zh: 1,
      room: room ? room.code : '',
      lan: lanUrl(),
      ips: lanIps(),
    });
  }

  if (req.method === 'GET' && p === '/api/state') {
    const room = getOrCreateRoom(u.searchParams.get('room'));
    const cid = cleanId(u.searchParams.get('c'));
    const requestedTeam = cleanId(u.searchParams.get('t'));
    const validTeams = room.state.teams.map((t) => t.id);

    if (cid) {
      if (!room.assignments.has(cid) && validTeams.includes(requestedTeam)) {
        room.assignments.set(cid, requestedTeam);
      }
      const assignedTeam = room.assignments.get(cid) || '';
      room.seen.set(cid, { team: assignedTeam, ts: Date.now() });
      return sendJson(res, { ...snapshot(room), myTeam: assignedTeam });
    }
    return sendJson(res, snapshot(room));
  }

  if (req.method === 'POST' && p === '/api/host') {
    return readBody(req, (b) => {
      const room = getOrCreateRoom(b.room || u.searchParams.get('room'));

      if (Array.isArray(b.teams)) {
        room.state.teams = b.teams
          .filter((t) => t && t.id)
          .slice(0, 16)
          .map((t) => ({ id: cleanId(t.id), name: String(t.name || '').slice(0, 40) }));
        for (const [cid, tid] of room.assignments) {
          if (!room.state.teams.some((t) => t.id === tid)) room.assignments.delete(cid);
        }
      }

      if ('question' in b) {
        const q = b.question;
        room.state.question = q && typeof q === 'object' ? {
          id: cleanId(q.id),
          category: String(q.category || '').slice(0, 100),
          text: String(q.text || '').slice(0, 6000),
          imageId: cleanId(q.imageId || ''),
        } : null;
      }

      if ('open' in b) {
        room.state.open = !!b.open;
      }

      if (Array.isArray(b.locked)) {
        room.state.locked = b.locked.slice(0, 16).map(cleanId);
      }

      for (const op of Array.isArray(b.ops) ? b.ops : []) {
        if (!op) continue;
        if (op.op === 'clear') room.state.queue = [];
        else if (op.op === 'remove') {
          const tid = cleanId(op.teamId);
          room.state.queue = room.state.queue.filter((x) => x !== tid);
        }
      }

      if (!room.state.open) room.state.queue = [];
      sendJson(res, snapshot(room));
    });
  }

  if (req.method === 'POST' && p === '/api/buzz') {
    return readBody(req, (b) => {
      const room = getOrCreateRoom(b.room || u.searchParams.get('room'));
      const cid = cleanId(b.clientId);
      const assignedTeam = room.assignments.get(cid);
      const tid = assignedTeam || '';
      const ids = room.state.teams.map((t) => t.id);

      if (
        cid &&
        room.state.open &&
        ids.includes(tid) &&
        !room.state.locked.includes(tid) &&
        !room.state.queue.includes(tid)
      ) {
        room.state.queue.push(tid);
      }
      sendJson(res, snapshot(room));
    });
  }

  sendJson(res, { error: 'not found' }, 404);
});

server.on('error', (e) => {
  if (e.code === 'EADDRINUSE') {
    console.log('Порт ' + PORT + ' занят. Закройте другое окно сервера или запустите с другим портом.');
  } else {
    console.log('Ошибка сервера:', e.message);
  }
  process.exit(1);
});

if (!fs.existsSync(HTML)) {
  console.log('Ошибка: положите quiz-game.html в одну папку с server.js');
  process.exit(1);
}

server.listen(PORT, '0.0.0.0', () => {
  const host = 'http://localhost:' + PORT + '/?role=host';
  console.log('='.repeat(60));
  console.log(' Жеребе ойын - сервер запущен (поддержка комнат)');
  console.log(' Локально (ТВ): ' + host);
  console.log(' Локальная сеть: ' + lanUrl() + '/?role=player');
  if (IPS.length > 1) console.log(' Другие IP: ' + IPS.slice(1).join(', '));
  console.log(' Остановить: Ctrl+C или закрыть это окно');
  console.log('='.repeat(60));
  if (!process.env.NO_OPEN && process.env.NODE_ENV !== 'production') {
    const cmd = process.platform === 'win32' ? 'start "" "' + host + '"'
      : process.platform === 'darwin' ? 'open "' + host + '"' : 'xdg-open "' + host + '"';
    exec(cmd, () => {});
  }
});
