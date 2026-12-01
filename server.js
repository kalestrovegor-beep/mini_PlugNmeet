const path = require('path');
const { createServer } = require('http');
const express = require('express');
const { Server } = require('socket.io');

const PORT = process.env.PORT || 3000;

const app = express();
app.use(express.static(path.join(__dirname, 'public')));

const httpServer = createServer(app);
const io = new Server(httpServer, {
  maxHttpBufferSize: 2 * 1024 * 1024, // для доски
});

// Реестр комнат: roomId -> { name, password, users: Map<socketId, user> }
const rooms = new Map();

function makeId(length = 6) {
  const chars = 'abcdefghijklmnopqrstuvwxyz0123456789';
  let id = '';
  for (let i = 0; i < length; i++) id += chars[Math.floor(Math.random() * chars.length)];
  return id;
}

function safeName(raw, fallback = 'Гость') {
  return typeof raw === 'string' && raw.trim() ? raw.trim().slice(0, 40) : fallback;
}

function publicUsers(room) {
  const list = [];
  for (const user of room.users.values()) {
    list.push({
      id: user.id,
      name: user.name,
      isLeader: user.isLeader,
      isAudioOn: user.isAudioOn,
      isVideoOn: user.isVideoOn,
      isScreenOn: user.isScreenOn,
      isHandRaised: user.isHandRaised,
      isMutedByModerator: user.isMutedByModerator,
    });
  }
  return list;
}

function emitRoomState(room) {
  io.to(room.id).emit('room-state', { users: publicUsers(room) });
}

io.on('connection', (socket) => {
  socket.data.room = null;
  socket.data.user = null;

  // ---- Вход в комнату ----
  socket.on('create-room', (data, ack) => {
    const name = safeName(data && data.name);
    let roomId = makeId();
    while (rooms.has(roomId)) roomId = makeId();
    const password = data && data.password ? String(data.password) : '';
    const room = { id: roomId, name: name, password, users: new Map() };
    rooms.set(roomId, room);
    joinRoom(socket, room, name, true);
    if (typeof ack === 'function') ack({ ok: true, roomId });
  });

  socket.on('join-room', (data, ack) => {
    const roomId = data && data.roomId ? String(data.roomId).toLowerCase() : '';
    let room = rooms.get(roomId);
    if (!room && /^[a-z0-9]{4,8}$/.test(roomId)) {
      room = { id: roomId, name: 'Комната ' + roomId.toUpperCase(), password: '', users: new Map() };
      rooms.set(roomId, room);
    }
    if (!room) {
      if (typeof ack === 'function') ack({ ok: false, error: 'Комната не найдена' });
      return;
    }
    if (room.password && (!data || data.password !== room.password)) {
      if (typeof ack === 'function') ack({ ok: false, error: 'Неверный пароль' });
      return;
    }
    const name = safeName(data && data.name, room.name);
    joinRoom(socket, room, name, room.users.size === 0);
    if (typeof ack === 'function') ack({ ok: true, roomId });
  });

  function joinRoom(socket, room, name, isLeader) {
    socket.data.room = room;
    const user = {
      id: socket.id,
      name,
      isLeader,
      isAudioOn: false,
      isVideoOn: false,
      isScreenOn: false,
      isHandRaised: false,
      isMutedByModerator: false,
    };
    socket.data.user = user;
    room.users.set(socket.id, user);
    socket.join(room.id);
    socket.emit('self-info', { id: socket.id, name, isLeader });
    socket.to(room.id).emit('user-joined', { id: user.id, name: user.name });
    emitRoomState(room);
  }

  // ---- WebRTC signaling ----
  socket.on('signal', (data) => {
    if (!data || !roomFor(socket)) return;
    const target = data.to;
    if (roomFor(socket).users.has(target)) {
      io.to(target).emit('signal', { from: socket.id, type: data.type, data: data.data });
    }
  });

  // Броадкаст всем остальным что этот участник начал/закончил трансляцию
  socket.on('media-ready', (data) => {
    const u = socket.data.user;
    if (!u) return;
    if (data && data.type === 'screen') u.isScreenOn = !!data.on;
    if (data && data.type === 'video') u.isVideoOn = !!data.on;
    if (data && data.type === 'audio') u.isAudioOn = !!data.on;
    if (data && typeof data.on === 'boolean' && !data.type) {
      u.isAudioOn = data.on === true ? u.isAudioOn : u.isAudioOn;
    }
    emitRoomState(roomFor(socket));
  });

  socket.on('media-state', (data) => {
    const u = socket.data.user;
    const room = roomFor(socket);
    if (!u || !room) return;
    if (data && data.type === 'audio') u.isAudioOn = !!data.on;
    if (data && data.type === 'video') u.isVideoOn = !!data.on;
    if (data && data.type === 'screen') u.isScreenOn = !!data.on;
    emitRoomState(room);
  });

  // ---- Поднятие руки / чат / комнаты ----
  socket.on('raise-hand', () => {
    const u = socket.data.user;
    if (!u) return;
    u.isHandRaised = !u.isHandRaised;
    emitRoomState(roomFor(socket));
  });

  socket.on('chat-msg', (data) => {
    const u = socket.data.user, room = roomFor(socket);
    if (!u || !room) return;
    const text = typeof data === 'string' ? data : (data && data.text);
    if (!text || !String(text).trim()) return;
    const msg = { id: makeId(8), from: u.name, fromId: u.id, text: String(text).slice(0, 1000), ts: Date.now() };
    io.to(room.id).emit('chat-msg', msg);
  });

  // ---- Вкладки медиа (YouTube / ссылка) ----
  socket.on('media-tab', (data) => {
    const u = socket.data.user, room = roomFor(socket);
    if (!u || !room) return;
    const url = data && typeof data.url === 'string' ? sanitizeUrl(data.url) : null;
    io.to(room.id).emit('media-tab', { url, fromName: u.name });
  });

  // ---- Доска ----
  socket.on('board-part', (data) => {
    const room = roomFor(socket);
    if (!room) return;
    socket.to(room.id).emit('board-part', data);
  });
  socket.on('board-clear', () => {
    const room = roomFor(socket);
    if (!room) return;
    socket.to(room.id).emit('board-clear');
  });

  // ---- Управление участниками ----
  socket.on('control', (data) => {
    const sender = socket.data.user;
    const room = roomFor(socket);
    if (!sender || !room || !sender.isLeader || !data) return;
    const target = room.users.get(data.target);
    if (!target) return;

    switch (data.action) {
      case 'mute':
        target.isMutedByModerator = true;
        target.isAudioOn = false;
        io.to(target.id).emit('forced-mute');
        emitRoomState(room);
        break;
      case 'unmute':
        target.isMutedByModerator = false;
        emitRoomState(room);
        break;
      case 'remove':
        io.to(target.id).emit('kicked');
        target.socketLeave && target.socketLeave(room.id);
        break;
      case 'make-leader':
        target.isLeader = true;
        sender.isLeader = false;
        io.to(target.id).emit('you-leader');
        emitRoomState(room);
        break;
      default:
        break;
    }
  });

  function roomFor(socket) {
    return socket.data.room;
  }

  // ---- Выход / отключение ----
  socket.on('leave-room', () => { leave(socket); });
  socket.on('disconnect', () => { leave(socket); });

  function leave(socket) {
    const room = socket.data.room;
    const user = socket.data.user;
    if (!room || !user) return;
    room.users.delete(socket.id);
    socket.leave(room.id);
    socket.to(room.id).emit('user-left', { id: user.id });

    // если ушёл лидер — передаём роль следующему
    if (user.isLeader) {
      const next = room.users.values().next().value;
      if (next) {
        next.isLeader = true;
        io.to(next.id).emit('you-leader');
      }
    }

    if (room.users.size === 0) {
      rooms.delete(room.id);
      return;
    }
    emitRoomState(room);
    socket.data.room = null;
    socket.data.user = null;
  }
});

function sanitizeUrl(url) {
  try {
    const parsed = new URL(url);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') return parsed.href;
  } catch (_) {}
  return null;
}

httpServer.listen(PORT, () => {
  console.log('MT Meet running on http://localhost:' + PORT);
});