// ===== MT Meet client =====
const socket = io();

const $ = (id) => document.getElementById(id);
const el = (tag, cls, html) => {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (html !== undefined) e.innerHTML = html;
  return e;
};

// ------ Состояние ------
const state = {
  roomId: null,
  myId: null,
  myName: '',
  isLeader: false,
  audioStream: null,
  videoStream: null,
  screenStream: null,
  audioEnabled: true,
  videoEnabled: true,
  screenShared: false,
  mediaMutedByModerator: false,
  peers: new Map(), // peerId -> RTCPeerConnection
  users: new Map(), // id -> {name,...}
  boardColor: '#000',
  boardSize: 2,
  drawing: { active: false, lastX: 0, lastY: 0 },
  pipUserId: null,
};

const gridLayout = () => {
  const n = [...state.users.keys()].length;
  if (n <= 1) return '1fr';
  if (n === 2) return '1fr 1fr';
  if (n <= 4) return '1fr 1fr';
  if (n <= 6) return 'repeat(2, 1fr)';
  return 'repeat(auto-fill, minmax(200px, 1fr))';
};

// ===== Вход =====
$('tab-join').onclick = () => switchTab('join');
$('tab-create').onclick = () => switchTab('create');
function switchTab(t) {
  const isJoin = t === 'join';
  $('tab-join').classList.toggle('active', isJoin);
  $('tab-create').classList.toggle('active', !isJoin);
  $('form-join').style.display = isJoin ? '' : 'none';
  $('form-create').style.display = isJoin ? 'none' : '';
}

$('btn-join').onclick = () => {
  const name = $('j-name').value.trim();
  const roomId = $('j-room').value.trim();
  const pass = $('j-pass').value;
  if (!name) return showErr('join-error', 'Введите имя');
  if (!roomId) return showErr('join-error', 'Введите код комнаты');
  socket.emit('join-room', { name, roomId, password: pass }, (res) => {
    if (!res.ok) return showErr('join-error', res.error || 'Ошибка');
    enterMeet(res.roomId, name, roomId, pass);
  });
};

$('btn-create').onclick = () => {
  const name = $('c-name').value.trim();
  const pass = $('c-pass').value;
  if (!name) return showErr('create-error', 'Введите имя');
  socket.emit('create-room', { name, password: pass }, (res) => {
    if (!res.ok) return showErr('create-error', 'Ошибка');
    enterMeet(res.roomId, name, res.roomId, pass);
  });
};

function showErr(id, msg) { $(id).textContent = msg; }

// ===== WebRTC signalling =====
socket.on('signal', async (msg) => {
  const pc = state.peers.get(msg.from);
  if (!pc) return;
  try {
    if (msg.type === 'offer') {
      await pc.setRemoteDescription(msg.data);
      const answer = await pc.createAnswer();
      await pc.setLocalDescription(answer);
      socket.emit('signal', { to: msg.from, type: 'answer', data: pc.localDescription });
    } else if (msg.type === 'answer') {
      await pc.setRemoteDescription(msg.data);
    } else if (msg.type === 'ice') {
      await pc.addIceCandidate(msg.data);
    }
  } catch (err) { console.warn('signal error', msg.type, err); }
});

function makePeer(peerId, initiator) {
  const cfg = { iceServers: [{ urls: 'stun:stun.l.google.com:19302' }] };
  const pc = new RTCPeerConnection(cfg);
  state.peers.set(peerId, pc);

  for (const s of [state.audioStream, state.videoStream, state.screenStream]) {
    if (s && s.getTracks().length) s.getTracks().forEach((t) => pc.addTrack(t, s));
  }

  pc.onicecandidate = (e) => {
    if (e.candidate) socket.emit('signal', { to: peerId, type: 'ice', data: e.candidate });
  };
  pc.ontrack = (e) => {
    attachRemoteStream(peerId, e.streams[0]);
  };
  pc.onconnectionstatechange = () => {
    if (['failed', 'closed', 'disconnected'].includes(pc.connectionState)) cleanupPeer(peerId);
  };
  if (initiator) {
    pc.createOffer().then((o) => pc.setLocalDescription(o))
      .then(() => socket.emit('signal', { to: peerId, type: 'offer', data: pc.localDescription }));
  }
  return pc;
}

function cleanupPeer(id) {
  const pc = state.peers.get(id);
  if (!pc) return;
  pc.onicecandidate = null; pc.ontrack = null; pc.onconnectionstatechange = null;
  pc.close();
  state.peers.delete(id);
  const card = document.querySelector(`.vid-card[data-id="${id}"] .video-el`);
  if (card) { card.srcObject = null; }
  renderStage();
}

// ===== Вход в комнату и отображение =====
function enterMeet(roomId, myName, inputRoomId, pass) {
  state.myId = socket.id;
  state.roomId = roomId;
  state.myName = myName;
  $('join-screen').style.display = 'none';
  $('meet').style.display = 'flex';
  $('room-code-input').value = roomId;
  updateRoomLink();
  startLocalMedia();
}

socket.on('self-info', (info) => {
  state.myId = info.id;
  state.myName = info.name;
  state.isLeader = info.isLeader;
  updateLeaderUI();
});

socket.on('room-state', (data) => {
  const prev = state.users;
  const had = (id) => prev.has(id);
  const wasLeader = (id) => prev.get(id) && prev.get(id).isLeader;
  for (const u of data.users) {
    state.users.set(u.id, u);
    if (state.myId === u.id) { state.isLeader = u.isLeader; }
    // новые участники — создаём P2P соединение
    if (u.id !== state.myId && !state.peers.has(u.id) && !had(u.id)) {
      makePeer(u.id, true);
    }
  }
  // удалённые участники
  const alive = new Set(data.users.map((u) => u.id));
  for (const id of [...state.users.keys()]) {
    if (id !== state.myId && !alive.has(id)) {
      state.users.delete(id);
      cleanupPeer(id);
    }
  }
  renderStage();
  renderParticipants();
  if (state.isLeader) updateLeaderUI();
  handleEdgeCaseLeadership();
});

socket.on('user-joined', (u) => {
  const card = el('div', 'vid-card', `<div class="avatar">${u.name[0]}</div>
    <div class="vid-label">${esc(u.name)}</div>`);
  card.dataset.id = u.id;
  card.classList.add('avatar-only');
  appendVidCard(card, u.id);
  if (!state.peers.has(u.id)) makePeer(u.id, false);
});
socket.on('user-left', (u) => {
  state.users.delete(u.id);
  cleanupPeer(u.id);
});

// ===== Локальные медиа =====
async function startLocalMedia() {
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ video: { width: 1280 }, audio: true });
    state.audioStream = stream;
    state.videoStream = stream;
    state.audioEnabled = true;
    state.videoEnabled = true;
    renderMyCard();
    broadcastMedia();
    const card = document.querySelector('.vid-card[data-id="' + state.myId + '"] .video-el');
    if (card) card.srcObject = stream;
    // подключить к существующим пирам
    for (const pc of state.peers.values()) {
      stream.getTracks().forEach((t) => pc.addTrack(t, stream));
    }
  } catch (e) {
    console.warn('media error', e);
    renderMyCard();
  }
}

function broadcastMedia() {
  socket.emit('media-state', { type: 'audio', on: state.audioEnabled });
  socket.emit('media-state', { type: 'video', on: state.videoEnabled });
}

// ===== Управление камерой/микрофоном =====
function setMic(on) {
  if (state.mediaMutedByModerator) {
    state.audioEnabled = false;
    $('btn-mic').classList.add('off');
    return;
  }
  state.audioEnabled = on;
  const tracks = state.audioStream ? state.audioStream.getAudioTracks() : [];
  tracks.forEach((t) => (t.enabled = on));
  $('btn-mic').classList.toggle('off', !on);
  socket.emit('media-state', { type: 'audio', on });
  renderMyCard();
}
function setCam(on) {
  state.videoEnabled = on;
  const tracks = state.videoStream ? state.videoStream.getVideoTracks() : [];
  tracks.forEach((t) => (t.enabled = on));
  $('btn-cam').classList.toggle('off', !on);
  socket.emit('media-state', { type: 'video', on });
  renderMyCard();
}

$('btn-mic').onclick = () => setMic(!state.audioEnabled);
$('btn-cam').onclick = () => setCam(!state.videoEnabled);

socket.on('forced-mute', () => {
  state.mediaMutedByModerator = true;
  state.audioEnabled = false;
  if (state.audioStream) state.audioStream.getAudioTracks().forEach((t) => (t.enabled = false));
  $('btn-mic').classList.add('off');
  flashNotice('Модератор выключил ваш микрофон');
});

// ===== Демонстрация экрана =====
$('btn-screen').onclick = async () => {
  if (state.screenShared) return stopShare();
  try {
    const stream = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: true });
    state.screenStream = stream;
    state.screenShared = true;
    $('btn-screen').classList.add('active-tool');
    for (const pc of state.peers.values()) {
      stream.getVideoTracks().forEach((t) => pc.addTrack(t, stream));
    }
    socket.emit('media-state', { type: 'screen', on: true });
    renderMyCard();
    stream.getVideoTracks()[0].addEventListener('ended', stopShare);
  } catch (e) { console.warn('screen share denied'); }
};
function stopShare() {
  if (!state.screenStream) return;
  state.screenStream.getTracks().forEach((t) => t.stop());
  state.screenStream = null;
  state.screenShared = false;
  $('btn-screen').classList.remove('active-tool');
  socket.emit('media-state', { type: 'screen', on: false });
  renderMyCard();
  // пересоздать соединения чтобы убрать экранный трек
  for (const id of state.peers.keys()) { cleanupPeer(id); makePeer(id, true); }
}
function localHasScreen(i) { return true; }

// ===== Отрисовка сцены =====
function renderMyCard() {
  let my = state.users.get(state.myId);
  if (!my) my = { id: state.myId, name: state.myName, isLeader: state.isLeader, isAudioOn: state.audioEnabled, isVideoOn: state.videoEnabled, isScreenOn: state.screenShared, isHandRaised: false };
  const card = document.querySelector('.vid-card[data-id="' + state.myId + '"]');
  if (card) card.remove();
  const c = buildVidCard(my, true);
  appendVidCard(c, state.myId);
}

function buildVidCard(user, isMe) {
  const showAvatar = !user.isVideoOn && !user.isScreenOn;
  let inner;
  if (user.isScreenOn) {
    inner = `<video class="video-el" autoplay playsinline muted></video>
      <div class="vid-label">${esc(user.name)} — экран</div>`;
  } else if (isMe && state.videoStream) {
    inner = `<video class="video-el" autoplay playsinline muted></video>
      <div class="vid-label">${esc(user.name)} (вы)</div>`;
  } else if (showAvatar) {
    inner = `<div class="avatar">${esc((user.name||'?')[0])}</div>
      <div class="vid-label">${esc(user.name)}${isMe ? ' (вы)' : ''}</div>`;
  } else {
    inner = `<video class="video-el" autoplay playsinline></video>
      <div class="vid-label">${esc(user.name)}</div>`;
  }
  const badges = [];
  if (user.isLeader) badges.push('<span class="badge lead">👑</span>');
  if (user.isHandRaised) badges.push('<span class="badge hand">✋</span>');
  const card = el('div', 'vid-card' + (isMe ? ' you' : ''),
    inner + `<div class="vid-badge">${badges.join('')}</div>`);
  card.dataset.id = user.id;
  card.title = (user.name||'') + (user.isLeader ? ' (лидер)' : '');
  return card;
}

function appendVidCard(card, id) {
  const stage = $('stage');
  const existing = document.querySelector(`.vid-card[data-id="${id}"]`);
  if (existing) existing.replaceWith(card);
  else stage.appendChild(card);
  const video = card.querySelector('.video-el');
  if (video) {
    if (id === state.myId) {
      if (state.videoStream) video.srcObject = state.videoStream;
    } else {
      const pc = state.peers.get(id);
      // потоки приходят через ontrack
    }
  }
}

function renderStage() {
  // собраем карточки по текущему состоянию
  const renderedIds = new Set([...state.users.keys(), state.myId]);
  // удаляем карточки несуществующих
  document.querySelectorAll('.vid-card').forEach((c) => {
    if (!renderedIds.has(c.dataset.id)) c.remove();
  });
  // обновить/создать карточки
  const me = { id: state.myId, name: state.myName, isLeader: state.isLeader, isAudioOn: state.audioEnabled, isVideoOn: state.videoEnabled, isScreenOn: state.screenShared, isHandRaised: state.handRaised };
  let container = $('stage');
  // пересоздать сетку
  container.style.gridTemplateColumns = gridLayout();
  container.innerHTML = '';
  const allUsers = [me, ...[...state.users.values()].filter((u) => u.id !== state.myId)];
  for (const u of allUsers) {
    const isMe = u.id === state.myId;
    let card;
    if (isMe) card = buildVidCard(me, true);
    else card = buildVidCard(u, false);
    container.appendChild(card);
    const video = card.querySelector('.video-el');
    if (video) {
      if (isMe && state.videoStream) {
        video.srcObject = state.videoStream;
      }
      // remote video: streams are attached via ontrack -> attachRemoteStream which updates srcObject
    }
  }
}

function attachRemoteStream(peerId, stream) {
  // найти видео в карточке peer
  const card = document.querySelector(`.vid-card[data-id="${peerId}"]`);
  if (!card) return;
  card.querySelectorAll('video').forEach((v) => { if (!v.srcObject) v.srcObject = stream; });
  const user = state.users.get(peerId);
  if (user) {
    const hasVideo = stream.getVideoTracks().length > 0;
    if (hasVideo && !card.classList.contains('has-video')) {
      card.classList.remove('avatar-only');
    }
  }
}

// ===== Участники =====
function renderParticipants() {
  const cont = $('participants-panel');
  $('participant-count').textContent = state.users.size + 1;
  cont.innerHTML = '';
  const me = { id: state.myId, name: state.myName, isLeader: state.isLeader, isAudioOn: state.audioEnabled, isVideoOn: state.videoEnabled, isScreenOn: state.screenShared, isHandRaised: state.handRaised };
  const all = [me, ...[...state.users.values()].filter((u) => u.id !== state.myId)];
  for (const u of all) {
    const item = el('div', 'p-item' + (u.id === state.myId ? ' me' : ''));
    const icons = [];
    icons.push(u.isAudioOn ? '🎤' : '🔇');
    if (u.isVideoOn === false) icons.push('📷off');
    if (u.isScreenOn) icons.push('🖥');
    if (u.isHandRaised) icons.push('✋');
    const name = esc(u.name || '?') + (u.id === state.myId ? ' (вы)' : '') + (u.isLeader ? ' 👑' : '');
    item.innerHTML = `<div class="p-avatar">${esc((u.name||'?')[0])}</div>
      <div class="p-name">${name}</div>
      <div class="p-icons">${icons.map((i) => `<span class="${i==='🔇'?'muted':''}">${i}</span>`).join('')}</div>`;
    if (state.isLeader && u.id !== state.myId) {
      const actions = el('div', 'p-actions');
      const mute = el('button', '', '🔇'); mute.title = 'Мьют';
      mute.onclick = () => socket.emit('control', { action: 'mute', target: u.id });
      const kick = el('button', '', '⛔'); kick.title = 'Удалить';
      kick.onclick = () => socket.emit('control', { action: 'remove', target: u.id });
      const lead = el('button', '', '👑'); lead.title = 'Сделать лидером';
      lead.onclick = () => socket.emit('control', { action: 'make-leader', target: u.id });
      actions.append(mute, kick, lead);
      item.appendChild(actions);
    }
    cont.appendChild(item);
  }
}

function updateLeaderUI() {
  if (!state.isLeader) {
    document.querySelectorAll('.p-actions').forEach((e) => e.remove());
  }
  renderParticipants();
}
function handleEdgeCaseLeadership() { /* при необходимости */ }

// ===== Поднятие руки =====
socket.on('you-leader', () => {
  state.isLeader = true;
  flashNotice('Теперь вы лидер комнаты');
  renderParticipants();
});
$('btn-hand').onclick = () => {
  state.handRaised = !state.handRaised;
  $('btn-hand').classList.toggle('raised', state.handRaised);
  socket.emit('raise-hand');
};

// ===== Чат =====
$('btn-chat').onclick = () => { openSide('chat'); };
function openSide(p) {
  $('tab-participants').classList.toggle('active', p === 'participants');
  $('tab-chat').classList.toggle('active', p === 'chat');
  $('participants-panel').style.display = p === 'participants' ? '' : 'none';
  $('chat-panel').style.display = p === 'chat' ? '' : 'none';
}
$('tab-participants').onclick = () => openSide('participants');
$('tab-chat').onclick = () => openSide('chat');

$('btn-send-chat').onclick = sendChat;
$('chat-text').addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); sendChat(); } });
function sendChat() {
  const t = $('chat-text').value.trim();
  if (!t) return;
  socket.emit('chat-msg', { text: t });
  $('chat-text').value = '';
}
socket.on('chat-msg', (m) => {
  const msg = el('div', 'msg' + (m.fromId === state.myId ? ' me' : ''),
    `<div class="m-from">${esc(m.from)}</div><div class="m-text">${esc(m.text)}</div>`);
  const box = $('chat-messages');
  box.appendChild(msg);
  box.scrollTop = box.scrollHeight;
  if ($('chat-panel').style.display === 'none') openSide('chat');
});

// ===== Уведомления =====
let noticeEl = null;
function flashNotice(text) {
  if (!noticeEl) {
    noticeEl = el('div');
    noticeEl.style.cssText = 'position:fixed;top:70px;right:20px;z-index:100;background:#3d4470;padding:12px 18px;border-radius:10px;box-shadow:0 8px 24px rgba(0,0,0,.4);transition:opacity .3s';
    noticeEl.textContent = text;
    document.body.appendChild(noticeEl);
  } else { noticeEl.textContent = text; }
  noticeEl.style.opacity = 1;
  clearTimeout(noticeEl._t);
  noticeEl._t = setTimeout(() => (noticeEl.style.opacity = 0), 3000);
}

// ===== Медиа-панель (YouTube/ссылки) =====
$('btn-present').onclick = () => togglePanel('media');
$('mp-close').onclick = () => togglePanel('media', true);
function togglePanel(which, forceClose) {
  const media = $('media-panel'), board = $('board-panel');
  const myBoard = $('btn-board');
  if (which === 'media') {
    const willShow = forceClose ? false : media.style.display !== 'flex';
    media.style.display = willShow ? 'flex' : 'none';
    if (willShow) { board.style.display = 'none'; myBoard.classList.remove('active-tool'); }
  } else if (which === 'board') {
    const show = forceClose ? false : board.style.display !== 'flex';
    board.style.display = show ? 'flex' : 'none';
    myBoard.classList.toggle('active-tool', show);
    if (show) { media.style.display = 'none'; setTimeout(fitBoard, 40); }
  }
}
$('mp-go').onclick = () => showMedia();
$('mp-url').addEventListener('keydown', (e) => { if (e.key === 'Enter') showMedia(); });
document.querySelectorAll('.mp-tabs button').forEach((b) => {
  b.onclick = () => {
    document.querySelectorAll('.mp-tabs button').forEach((x) => x.classList.remove('active'));
    b.classList.add('active');
    const t = b.dataset.mt;
    $('mp-url').placeholder = t === 'youtube' ? 'Вставьте ссылку или код видео' : 'Вставьте ссылку на сайт/видео';
  };
});
function showMedia() {
  const input = $('mp-url').value.trim();
  if (!input) return;
  const active = document.querySelector('.mp-tabs button.active').dataset.mt;
  let url = input;
  if (!/^https?:\/\//.test(url)) url = 'https://' + url;
  let out = url;
  if (active === 'youtube') {
    const vid = extractYouTubeId(input);
    if (vid) out = 'https://www.youtube.com/embed/' + vid;
  }
  socket.emit('media-tab', { url: out });
  renderMediaTab(out);
}
function extractYouTubeId(s) {
  const m = s.match(/(?:youtube\.com\/(?:watch\?v=|embed\/|shorts\/)|youtu\.be\/)([\w-]{11})/);
  return m ? m[1] : null;
}
socket.on('media-tab', (d) => { if (d.url) renderMediaTab(d.url, d.fromName); });
function renderMediaTab(url, fromName) {
  $('media-panel').style.display = 'flex';
  togglePanel('media');
  const wrap = $('mp-frame-wrap');
  wrap.innerHTML = '';
  wrap.appendChild(elIframe(url));
}
function elIframe(url) { const f = el('iframe'); f.src = url; f.allowFullscreen = true; f.setAttribute('allow', 'autoplay; encrypted-media; fullscreen'); return f; }

// ===== Доска =====
$('btn-board').onclick = () => { togglePanel('board'); };
$('board-close').onclick = () => { $('board-panel').style.display = 'none'; $('btn-board').classList.remove('active-tool'); };

const canvas = $('board-canvas');
const ctx = canvas.getContext('2d');
function fitBoard() {
  const wrap = $('board-panel');
  canvas.width = wrap.clientWidth;
  canvas.height = Math.max(300, wrap.clientHeight - 60);
  ctx.lineCap = 'round'; ctx.lineJoin = 'round';
  clearLocalBoard();
}
function redraw() {
  clearLocalBoard();
  for (const stroke of boardStrokes) drawStroke(stroke);
}
const boardStrokes = [];
const currentStroke = [];
canvas.addEventListener('pointerdown', (e) => {
  const r = canvas.getBoundingClientRect();
  const x = e.clientX - r.left, y = e.clientY - r.top;
  state.drawing = { active: true, lastX: x, lastY: y };
  currentStroke.length = 0;
  currentStroke.push({ x, y });
  drawDot(x, y);
});
canvas.addEventListener('pointermove', (e) => {
  if (!state.drawing.active) return;
  const r = canvas.getBoundingClientRect();
  const x = e.clientX - r.left, y = e.clientY - r.top;
  ctx.strokeStyle = state.boardColor; ctx.lineWidth = state.boardSize;
  ctx.beginPath(); ctx.moveTo(state.drawing.lastX, state.drawing.lastY); ctx.lineTo(x, y); ctx.stroke();
  currentStroke.push({ x, y });
  state.drawing.lastX = x; state.drawing.lastY = y;
});
canvas.addEventListener('pointerup', (e) => {
  if (!state.drawing.active) return;
  state.drawing.active = false;
  if (currentStroke.length) {
    const s = { color: state.boardColor, size: state.boardSize, points: currentStroke.slice() };
    boardStrokes.push(s);
    socket.emit('board-part', s);
  }
});
function drawStroke(s) {
  if (!s.points.length) return;
  ctx.strokeStyle = s.color; ctx.lineWidth = s.size;
  ctx.beginPath();
  ctx.moveTo(s.points[0].x, s.points[0].y);
  for (let i = 1; i < s.points.length; i++) ctx.lineTo(s.points[i].x, s.points[i].y);
  ctx.stroke();
}
function drawDot(x, y) {
  ctx.fillStyle = state.boardColor;
  ctx.beginPath(); ctx.arc(x, y, state.boardSize / 2, 0, Math.PI * 2); ctx.fill();
}
socket.on('board-part', (s) => { boardStrokes.push(s); drawStroke(s); });
socket.on('board-clear', () => { boardStrokes.length = 0; clearLocalBoard(); });
function clearLocalBoard() {
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  if (state.boardBg) { ctx.fillStyle = state.boardBg; ctx.fillRect(0, 0, canvas.width, canvas.height); }
}
document.querySelectorAll('.sw').forEach((b) => {
  b.onclick = () => { document.querySelectorAll('.sw').forEach((x) => x.classList.remove('active')); b.classList.add('active'); state.boardColor = b.dataset.color; };
});
document.querySelectorAll('.sz').forEach((b) => {
  b.onclick = () => { document.querySelectorAll('.sz').forEach((x) => x.classList.remove('active')); b.classList.add('active'); state.boardSize = +b.dataset.size; };
});
$('b-undo').onclick = () => { boardStrokes.pop(); redraw(); };
$('b-clear').onclick = () => { boardStrokes.length = 0; socket.emit('board-clear'); clearLocalBoard(); };

// ===== Глазок (PiP) =====
$('btn-pip').onclick = () => {
  // PiP на первый не-свой поток
  const remote = [...state.users.keys()].find((id) => id !== state.myId);
  if (!remote) { flashNotice('Нет других участников'); return; }
  state.pipUserId = remote;
  const pip = $('pip');
  pip.innerHTML = '<button class="pip-close">✕</button><video></video>';
  pip.style.display = 'block';
  pip.querySelector('.pip-close').onclick = () => { pip.style.display = 'none'; pip.innerHTML = ''; state.pipUserId = null; };
  const card = document.querySelector(`.vid-card[data-id="${remote}"] .video-el`);
  if (card && card.srcObject) pip.querySelector('video').srcObject = card.srcObject;
};

// ===== Ссылка / приглашение =====
function updateRoomLink() {
  const url = location.origin + '/?room=' + state.roomId;
  window._roomLink = url;
}
$('copy-link').onclick = () => { copyText(window._roomLink); };
$('btn-invite').onclick = () => { copyText(window._roomLink); };
function copyText(t) {
  navigator.clipboard.writeText(t).then(() => flashNotice('Ссылка скопирована')).catch(() => prompt('Скопируйте ссылку:', t));
}

// ---------- Выход ----------
function leave() {
  if (state.screenStream) state.screenStream.getTracks().forEach((t) => t.stop());
  socket.emit('leave-room');
  location.reload();
}
$('btn-leave').onclick = leave;
$('btn-leave-main').onclick = leave;

// ===== Обработка параметра ?room= =====
function initFromUrl() {
  const params = new URLSearchParams(location.search);
  const room = params.get('room');
  if (room) { $('j-room').value = room; }
}
// ===== Авто-опрос участников для подключения к уже существующим =====
socket.on('self-info', () => { /* handled */ });
socket.on('connect', () => { /* reconnected */ });

window.addEventListener('beforeunload', () => {
  if (state.screenStream) state.screenStream.getTracks().forEach((t) => t.stop());
});

// helpers
function esc(s) { return String(s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;'); }

initFromUrl();