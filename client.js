/* global WebSocket */

const GameState = {
  WAITING: "WAITING",
  ROLE_ASSIGNMENT: "ROLE_ASSIGNMENT",
  NIGHT_PHASE: "NIGHT_PHASE",
  DISCUSSION_PHASE: "DISCUSSION_PHASE",
  VOTING_PHASE: "VOTING_PHASE",
  RESULT_PHASE: "RESULT_PHASE",
  GAME_OVER: "GAME_OVER"
};

const $ = (id) => document.getElementById(id);

const screens = {
  lobby: $("screenLobby"),
  role: $("screenRole"),
  night: $("screenNight"),
  vote: $("screenVote"),
  result: $("screenResult"),
  gameOver: $("screenGameOver")
};

const state = {
  ws: null,
  connected: false,
  roomId: null,
  playerId: null,
  role: null,
  snapshot: null,
  phaseEndsAt: null,
  phase: GameState.WAITING,
  chat: [],
  lastToastAt: 0,
  audio: {
    ctx: null,
    enabled: true
  }
};

function fmtMs(ms) {
  const s = Math.max(0, Math.ceil(ms / 1000));
  const mm = String(Math.floor(s / 60)).padStart(2, "0");
  const ss = String(s % 60).padStart(2, "0");
  return `${mm}:${ss}`;
}

function setScreen(key) {
  Object.values(screens).forEach((el) => el.classList.remove("active"));
  screens[key].classList.add("active");
}

function toast(msg, ms = 2200) {
  const t = $("toast");
  t.textContent = msg;
  t.classList.remove("hidden");
  setTimeout(() => t.classList.add("hidden"), ms);
}

function flash() {
  const el = $("flash");
  el.classList.remove("hidden");
  setTimeout(() => el.classList.add("hidden"), 900);
}

function ensureAudio() {
  if (!state.audio.enabled) return null;
  if (!state.audio.ctx) state.audio.ctx = new (window.AudioContext || window.webkitAudioContext)();
  return state.audio.ctx;
}

function beep({ freq = 440, dur = 0.09, type = "sine", gain = 0.06 } = {}) {
  const ctx = ensureAudio();
  if (!ctx) return;
  const o = ctx.createOscillator();
  const g = ctx.createGain();
  o.type = type;
  o.frequency.value = freq;
  g.gain.value = gain;
  o.connect(g).connect(ctx.destination);
  o.start();
  o.stop(ctx.currentTime + dur);
}

function sfx(kind) {
  if (kind === "start") { beep({ freq: 660, dur: 0.08 }); setTimeout(() => beep({ freq: 880, dur: 0.08 }), 90); }
  if (kind === "night") { beep({ freq: 220, dur: 0.12, type: "triangle", gain: 0.05 }); }
  if (kind === "day") { beep({ freq: 520, dur: 0.08, type: "sine", gain: 0.05 }); setTimeout(() => beep({ freq: 700, dur: 0.08, type: "sine", gain: 0.05 }), 80); }
  if (kind === "vote") { beep({ freq: 330, dur: 0.06, type: "square", gain: 0.04 }); }
  if (kind === "kill") { flash(); beep({ freq: 140, dur: 0.14, type: "sawtooth", gain: 0.06 }); }
  if (kind === "boom") { flash(); beep({ freq: 90, dur: 0.2, type: "sawtooth", gain: 0.08 }); setTimeout(() => beep({ freq: 60, dur: 0.22, type: "square", gain: 0.05 }), 60); }
  if (kind === "error") { beep({ freq: 220, dur: 0.07, type: "square", gain: 0.04 }); setTimeout(() => beep({ freq: 180, dur: 0.07, type: "square", gain: 0.04 }), 80); }
}

function roleRatioHint(n) {
  const mafia = Math.ceil(n / 10);
  const doctor = n >= 4 ? 1 : 0;
  const bomber = n >= 4 ? 1 : 0;
  const god = n >= 4 ? 1 : 0;
  const villagers = Math.max(0, n - mafia - doctor - bomber - god);
  return `Role ratio (n=${n}): Mafia ${mafia}, Doctor ${doctor}, Bomber ${bomber}, God ${god}, Villagers ${villagers}`;
}

function me() {
  if (!state.snapshot || !state.playerId) return null;
  return state.snapshot.players.find((p) => p.id === state.playerId) || null;
}

function playersAliveFirst(players) {
  return [...players].sort((a, b) => Number(b.alive) - Number(a.alive) || a.name.localeCompare(b.name));
}

function renderPlayers(listEl, players, opts = {}) {
  const { onPick = null, pickLabel = "Select", disabledIds = new Set(), showChips = true } = opts;
  listEl.innerHTML = "";
  for (const p of playersAliveFirst(players)) {
    const row = document.createElement("div");
    row.className = `player ${p.alive ? "" : "dead"}`.trim();

    const left = document.createElement("div");
    left.className = "left";
    const badge = document.createElement("div");
    badge.className = "badge";
    badge.textContent = p.name.slice(0, 1).toUpperCase();
    const nameWrap = document.createElement("div");
    const name = document.createElement("div");
    name.className = "name";
    name.textContent = p.name;
    const meta = document.createElement("div");
    meta.className = "meta";
    meta.textContent = p.alive ? "Alive" : `Eliminated (${p.eliminatedBy || "unknown"})`;
    nameWrap.appendChild(name);
    nameWrap.appendChild(meta);
    left.appendChild(badge);
    left.appendChild(nameWrap);

    const right = document.createElement("div");
    right.className = "right";
    if (showChips) {
      if (state.snapshot?.hostPlayerId === p.id) {
        const chip = document.createElement("div");
        chip.className = "chip host";
        chip.textContent = "HOST";
        right.appendChild(chip);
      }
      if (p.id === state.playerId) {
        const chip = document.createElement("div");
        chip.className = "chip me";
        chip.textContent = "YOU";
        right.appendChild(chip);
      }
      const chipConn = document.createElement("div");
      chipConn.className = `chip ${p.connected ? "" : "offline"}`.trim();
      chipConn.textContent = p.connected ? "online" : "offline";
      right.appendChild(chipConn);
      const chipLife = document.createElement("div");
      chipLife.className = `chip ${p.alive ? "alive" : "dead"}`;
      chipLife.textContent = p.alive ? "alive" : "dead";
      right.appendChild(chipLife);
    }

    if (onPick) {
      const btn = document.createElement("button");
      btn.className = "btn";
      btn.textContent = pickLabel;
      const disabled = !p.alive || disabledIds.has(p.id);
      btn.disabled = disabled;
      btn.style.opacity = disabled ? ".5" : "1";
      btn.addEventListener("click", () => onPick(p));
      right.appendChild(btn);
    }

    row.appendChild(left);
    row.appendChild(right);
    listEl.appendChild(row);
  }
}

function renderChat() {
  const log = $("chatLog");
  log.innerHTML = "";
  for (const m of state.chat.slice(-250)) {
    const el = document.createElement("div");
    el.className = "msg";
    const head = document.createElement("div");
    head.className = "msgHead";
    const from = document.createElement("div");
    from.className = "msgFrom";
    from.textContent = m.from?.name || "System";
    const at = document.createElement("div");
    at.textContent = new Date(m.at || Date.now()).toLocaleTimeString();
    head.appendChild(from);
    head.appendChild(at);
    const text = document.createElement("div");
    text.className = "msgText";
    text.textContent = m.text;
    el.appendChild(head);
    el.appendChild(text);
    log.appendChild(el);
  }
  log.scrollTop = log.scrollHeight;
}

function setRoomMeta() {
  const meta = $("roomMeta");
  if (!state.connected) meta.textContent = "Disconnected";
  else if (!state.roomId) meta.textContent = "Connected";
  else meta.textContent = `Room: ${state.roomId}`;

  const meMeta = $("meMeta");
  const mine = me();
  meMeta.textContent = mine ? `${mine.name} • ${state.role || "?"} • ${mine.alive ? "Alive" : "Dead"}` : "—";
}

function describeRole(role) {
  if (role === "Mafia") return "At night, secretly target a player to eliminate. If total players ≥ 15, the Mafia can eliminate 2 targets.";
  if (role === "Doctor") return "At night, choose one player to save. If you save the Mafia's target, nobody dies.";
  if (role === "Bomber") return "Passive role. If you are eliminated (night or vote), you choose one player to take down with you.";
  if (role === "God") return "Special role. If the Mafia kills you, a category judgment may eliminate a Mafia member (or doom you further).";
  return "Discuss, deceive, and vote to eliminate the Mafia.";
}

function renderSnapshot() {
  if (!state.snapshot) return;

  $("phasePill").textContent = state.snapshot.state;
  $("roleRatioHint").textContent = roleRatioHint(state.snapshot.players.length);
  setRoomMeta();

  renderPlayers($("playerList"), state.snapshot.players, { showChips: true });

  // Screen routing
  const gs = state.snapshot.state;
  if (!state.role) setScreen("lobby");
  if (gs === GameState.WAITING) setScreen("lobby");
  if (gs === GameState.ROLE_ASSIGNMENT) setScreen("role");
  if (gs === GameState.NIGHT_PHASE) setScreen("night");
  if (gs === GameState.DISCUSSION_PHASE) setScreen("role"); // role screen doubles as "discussion" while chat runs
  if (gs === GameState.VOTING_PHASE) setScreen("vote");
  if (gs === GameState.RESULT_PHASE) setScreen("result");
  if (gs === GameState.GAME_OVER) setScreen("gameOver");

  // Role card
  $("roleName").textContent = state.role || "—";
  $("roleDesc").textContent = state.role ? describeRole(state.role) : "—";

  // Night UI
  renderNight();
  renderVote();
  renderResults();
}

function send(type, payload) {
  if (!state.ws || state.ws.readyState !== WebSocket.OPEN) {
    toast("Not connected.");
    sfx("error");
    return;
  }
  state.ws.send(JSON.stringify({ type, payload }));
}

function renderNight() {
  if (!state.snapshot) return;
  const gs = state.snapshot.state;
  const my = me();
  $("nightPlayers").innerHTML = "";
  $("nightActions").innerHTML = "";

  if (gs !== GameState.NIGHT_PHASE) return;
  if (!my) return;

  const alive = state.snapshot.players.filter((p) => p.alive);

  renderPlayers($("nightPlayers"), alive, { showChips: true });

  const actionWrap = $("nightActions");
  const hint = $("nightHint");

  if (!my.alive) {
    hint.textContent = "You are eliminated. Watch the game unfold.";
    return;
  }

  if (state.role === "Mafia") {
    hint.textContent = "Mafia: choose a target. (If players ≥ 15, Mafia can set up to 2 unique targets.)";
    const picker = document.createElement("div");
    const used = new Set([my.id]);
    renderPlayers(picker, alive, {
      onPick: (p) => {
        sfx("night");
        send("NIGHT_MAFIA_TARGET", { targetId: p.id });
        toast(`Target selected: ${p.name}`);
      },
      pickLabel: "Mark target",
      disabledIds: used,
      showChips: true
    });
    actionWrap.appendChild(picker);
    return;
  }

  if (state.role === "Doctor") {
    hint.textContent = "Doctor: choose one player to save tonight.";
    const picker = document.createElement("div");
    renderPlayers(picker, alive, {
      onPick: (p) => {
        sfx("night");
        send("NIGHT_DOCTOR_SAVE", { targetId: p.id });
        toast(`Saving: ${p.name}`);
      },
      pickLabel: "Save",
      disabledIds: new Set(),
      showChips: true
    });
    actionWrap.appendChild(picker);
    return;
  }

  hint.textContent = "No night action for your role. Stay silent… and alive.";
}

function renderVote() {
  if (!state.snapshot) return;
  if (state.snapshot.state !== GameState.VOTING_PHASE) return;
  const my = me();
  const status = $("statusBox");
  if (!my) return;
  if (!my.alive) status.textContent = "You are eliminated. You cannot vote.";
  else status.textContent = "Tap a player to vote.";

  const aliveTargets = state.snapshot.players.filter((p) => p.alive);
  const disabled = new Set([my.id]);

  renderPlayers($("votePlayers"), aliveTargets, {
    onPick: (p) => {
      if (!my.alive) return;
      sfx("vote");
      send("VOTE", { targetId: p.id });
      toast(`Voted: ${p.name}`);
    },
    pickLabel: "Vote",
    disabledIds: disabled,
    showChips: true
  });
}

function renderResults() {
  if (!state.snapshot) return;
  if (state.snapshot.state === GameState.RESULT_PHASE) {
    const box = $("resultLines");
    box.innerHTML = "";
    const lines = state.snapshot.lastResult || [];
    if (!lines.length) lines.push("…");
    for (const line of lines) {
      const el = document.createElement("div");
      el.className = "resultLine";
      el.textContent = line;
      box.appendChild(el);
    }
  }
  if (state.snapshot.state === GameState.GAME_OVER) {
    const box = $("gameOverLines");
    box.innerHTML = "";
    const lines = state.snapshot.lastResult || [];
    if (!lines.length) lines.push("Game over.");
    for (const line of lines) {
      const el = document.createElement("div");
      el.className = "resultLine";
      el.textContent = line;
      box.appendChild(el);
    }
  }
}

function openBomberModal(options, cause) {
  const modal = $("modalBomber");
  const hint = $("bomberHint");
  hint.textContent = `You were eliminated (${cause}). Pick 1 player to eliminate with you.`;

  const targets = options || [];
  const box = $("bomberOptions");
  renderPlayers(box, targets, {
    onPick: (p) => {
      sfx("boom");
      send("BOMBER_CHOICE", { targetId: p.id });
      toast(`You chose: ${p.name}`);
      try { modal.close(); } catch {}
    },
    pickLabel: "Explode",
    disabledIds: new Set(),
    showChips: true
  });

  modal.showModal();
}

function persistSession() {
  const obj = {
    roomId: state.roomId,
    playerId: state.playerId
  };
  localStorage.setItem("mafiaNight.session", JSON.stringify(obj));
}

function loadSession() {
  try {
    return JSON.parse(localStorage.getItem("mafiaNight.session") || "null");
  } catch {
    return null;
  }
}

function connect() {
  if (state.ws && (state.ws.readyState === WebSocket.OPEN || state.ws.readyState === WebSocket.CONNECTING)) return;

  const proto = location.protocol === "https:" ? "wss" : "ws";
  state.ws = new WebSocket(`${proto}://${location.host}`);

  state.ws.addEventListener("open", () => {
    state.connected = true;
    setRoomMeta();
    toast("Connected.");
  });

  state.ws.addEventListener("close", () => {
    state.connected = false;
    setRoomMeta();
    toast("Disconnected.");
  });

  state.ws.addEventListener("message", (ev) => {
    let msg;
    try { msg = JSON.parse(ev.data); } catch { return; }
    const { type, payload } = msg;

    if (type === "WELCOME") {
      state.playerId = payload.playerId;
      state.roomId = payload.roomId;
      state.snapshot = payload.snapshot;
      state.phaseEndsAt = payload.snapshot?.phaseEndsAt || null;
      state.phase = payload.snapshot?.state || GameState.WAITING;
      persistSession();
      setRoomMeta();
      renderSnapshot();
      toast(`Joined room ${state.roomId}`);
      return;
    }

    if (type === "ROOM_UPDATE") {
      const prev = state.snapshot;
      state.snapshot = payload.snapshot;
      state.phaseEndsAt = payload.snapshot?.phaseEndsAt || null;
      state.phase = payload.snapshot?.state || GameState.WAITING;
      renderSnapshot();

      // Simple dramatic cues (best-effort based on state transitions)
      if (prev && prev.state !== state.snapshot.state) {
        if (state.snapshot.state === GameState.NIGHT_PHASE) sfx("night");
        if (state.snapshot.state === GameState.DISCUSSION_PHASE) sfx("day");
        if (state.snapshot.state === GameState.VOTING_PHASE) sfx("vote");
        if (state.snapshot.state === GameState.RESULT_PHASE) sfx("kill");
      }
      return;
    }

    if (type === "PHASE") {
      state.phase = payload.state;
      state.phaseEndsAt = payload.phaseEndsAt;
      if (state.snapshot) {
        state.snapshot.state = payload.state;
        state.snapshot.phaseEndsAt = payload.phaseEndsAt;
        if (payload.lastResult) state.snapshot.lastResult = payload.lastResult;
        state.snapshot.dayNumber = payload.dayNumber ?? state.snapshot.dayNumber;
      }
      renderSnapshot();
      return;
    }

    if (type === "ROLE") {
      state.role = payload.role;
      sfx("start");
      renderSnapshot();
      return;
    }

    if (type === "CHAT") {
      state.chat.push(payload);
      renderChat();
      return;
    }

    if (type === "BOMBER_PICK") {
      openBomberModal(payload.options, payload.cause);
      return;
    }

    if (type === "ERROR") {
      toast(payload.message || "Error");
      sfx("error");
      return;
    }
  });
}

function tickTimer() {
  const el = $("phaseTimer");
  const ends = state.phaseEndsAt;
  if (!ends) { el.textContent = "--:--"; return; }
  el.textContent = fmtMs(ends - Date.now());
}

// UI wiring
function wireUi() {
  $("btnCreate").addEventListener("click", () => {
    connect();
    const name = $("createName").value.trim() || "Host";
    send("CREATE_ROOM", { name });
  });
  $("btnJoin").addEventListener("click", () => {
    connect();
    const name = $("joinName").value.trim() || "Player";
    const roomId = $("joinRoom").value.trim().toUpperCase();
    send("JOIN_ROOM", { roomId, name });
  });

  $("btnStart").addEventListener("click", () => send("HOST_START", {}));
  $("btnNext").addEventListener("click", () => send("HOST_FORCE_NEXT", {}));

  $("btnReconnect").addEventListener("click", () => {
    connect();
    toast("Reconnecting…");
  });

  $("chatForm").addEventListener("submit", (e) => {
    e.preventDefault();
    const inp = $("chatInput");
    const text = inp.value;
    inp.value = "";
    if (!text.trim()) return;
    send("CHAT", { text });
  });

  $("btnBomberClose").addEventListener("click", () => {
    try { $("modalBomber").close(); } catch {}
  });

  // Enable audio on first user interaction (browser policy)
  window.addEventListener("pointerdown", () => {
    ensureAudio()?.resume?.().catch(() => {});
  }, { once: true });
}

wireUi();
connect();

setInterval(tickTimer, 250);

