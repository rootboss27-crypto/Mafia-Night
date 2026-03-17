const http = require("http");
const path = require("path");
const fs = require("fs");
const { WebSocketServer } = require("ws");

const PORT = process.env.PORT ? Number(process.env.PORT) : 3000;
const PUBLIC_DIR = path.join(__dirname, "public");

function sendJson(ws, type, payload) {
  if (ws.readyState !== ws.OPEN) return;
  ws.send(JSON.stringify({ type, payload }));
}

function broadcast(room, type, payload, exceptWs = null) {
  for (const ws of room.sockets) {
    if (ws !== exceptWs) sendJson(ws, type, payload);
  }
}

function nowMs() {
  return Date.now();
}

function randomId(len = 8) {
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  let out = "";
  for (let i = 0; i < len; i++) out += alphabet[Math.floor(Math.random() * alphabet.length)];
  return out;
}

function shuffle(arr) {
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

function roleCounts(n) {
  // Spec example expects 15 -> 2 mafia. Use ceil(n/10).
  const mafia = Math.ceil(n / 10);
  const doctor = n >= 4 ? 1 : 0;
  const bomber = n >= 4 ? 1 : 0;
  const god = n >= 4 ? 1 : 0;
  const villagers = Math.max(0, n - mafia - doctor - bomber - god);
  return { mafia, doctor, bomber, god, villagers };
}

const GameState = {
  WAITING: "WAITING",
  ROLE_ASSIGNMENT: "ROLE_ASSIGNMENT",
  NIGHT_PHASE: "NIGHT_PHASE",
  DISCUSSION_PHASE: "DISCUSSION_PHASE",
  VOTING_PHASE: "VOTING_PHASE",
  RESULT_PHASE: "RESULT_PHASE",
  GAME_OVER: "GAME_OVER"
};

function createRoom(hostWs, hostName) {
  const roomId = randomId(6);
  const room = {
    id: roomId,
    createdAt: nowMs(),
    sockets: new Set(),
    players: new Map(), // playerId -> player
    hostPlayerId: null,
    state: GameState.WAITING,
    phaseEndsAt: null,
    dayNumber: 0,
    lastResult: [],
    config: {
      discussionSeconds: 10 * 60,
      votingSeconds: 2 * 60,
      nightSeconds: 60
    },
    night: null,
    votes: null
  };
  joinRoom(room, hostWs, hostName, true);
  return room;
}

function publicPlayer(p) {
  return {
    id: p.id,
    name: p.name,
    alive: p.alive,
    connected: p.connected,
    eliminatedBy: p.eliminatedBy || null
  };
}

function roomSnapshot(room) {
  return {
    id: room.id,
    hostPlayerId: room.hostPlayerId,
    state: room.state,
    phaseEndsAt: room.phaseEndsAt,
    dayNumber: room.dayNumber,
    lastResult: room.lastResult,
    config: room.config,
    players: Array.from(room.players.values()).map(publicPlayer)
  };
}

function joinRoom(room, ws, name, asHost = false) {
  const playerId = randomId(10);
  const player = {
    id: playerId,
    name: String(name || "Player").slice(0, 20),
    alive: true,
    connected: true,
    role: null,
    ws,
    eliminatedBy: null,
    pendingBomberChoice: null
  };
  ws.__playerId = playerId;
  ws.__roomId = room.id;
  room.sockets.add(ws);
  room.players.set(playerId, player);
  if (asHost || !room.hostPlayerId) room.hostPlayerId = playerId;

  sendJson(ws, "WELCOME", { playerId, roomId: room.id, snapshot: roomSnapshot(room) });
  broadcast(room, "ROOM_UPDATE", { snapshot: roomSnapshot(room) }, ws);
}

function getAlivePlayers(room) {
  return Array.from(room.players.values()).filter((p) => p.alive);
}

function getPlayersByRole(room, role) {
  return Array.from(room.players.values()).filter((p) => p.role === role && p.alive);
}

function startGame(room) {
  const alive = getAlivePlayers(room);
  if (alive.length < 4) throw new Error("Need at least 4 players to start.");

  room.state = GameState.ROLE_ASSIGNMENT;
  room.dayNumber = 0;
  room.lastResult = [];
  room.night = null;
  room.votes = null;

  // Reset player statuses
  for (const p of room.players.values()) {
    p.alive = true;
    p.eliminatedBy = null;
    p.pendingBomberChoice = null;
    p.role = null;
  }

  const ids = alive.map((p) => p.id);
  shuffle(ids);
  const counts = roleCounts(ids.length);

  const take = (k) => ids.splice(0, k);
  const mafiaIds = take(counts.mafia);
  const doctorIds = take(counts.doctor);
  const bomberIds = take(counts.bomber);
  const godIds = take(counts.god);

  const roleById = new Map();
  for (const id of mafiaIds) roleById.set(id, "Mafia");
  for (const id of doctorIds) roleById.set(id, "Doctor");
  for (const id of bomberIds) roleById.set(id, "Bomber");
  for (const id of godIds) roleById.set(id, "God");
  for (const id of ids) roleById.set(id, "Villager");

  for (const [id, role] of roleById.entries()) {
    const p = room.players.get(id);
    if (!p) continue;
    p.role = role;
  }

  // Send private roles
  for (const p of room.players.values()) {
    if (!p.ws) continue;
    sendJson(p.ws, "ROLE", { role: p.role });
  }

  broadcast(room, "ROOM_UPDATE", { snapshot: roomSnapshot(room) });
  startNight(room);
}

function startNight(room) {
  room.state = GameState.NIGHT_PHASE;
  room.dayNumber += 1;
  room.lastResult = [];
  const alive = getAlivePlayers(room);

  room.night = {
    mafiaTargets: [], // up to 2
    doctorTarget: null,
    godTriggered: false,
    godMechanic: null, // { categories, mafiaCategoryById, mafiaGodCategory, godChoice }
    killLimit: alive.length >= 15 ? 2 : 1
  };

  room.phaseEndsAt = nowMs() + room.config.nightSeconds * 1000;
  broadcast(room, "PHASE", { state: room.state, phaseEndsAt: room.phaseEndsAt, dayNumber: room.dayNumber });
  broadcast(room, "ROOM_UPDATE", { snapshot: roomSnapshot(room) });
}

function startDiscussion(room, resultLines) {
  room.state = GameState.DISCUSSION_PHASE;
  room.lastResult = resultLines || [];
  room.phaseEndsAt = nowMs() + room.config.discussionSeconds * 1000;
  broadcast(room, "PHASE", { state: room.state, phaseEndsAt: room.phaseEndsAt, dayNumber: room.dayNumber, lastResult: room.lastResult });
  broadcast(room, "ROOM_UPDATE", { snapshot: roomSnapshot(room) });
}

function startVoting(room) {
  room.state = GameState.VOTING_PHASE;
  room.votes = new Map(); // voterId -> targetId
  room.phaseEndsAt = nowMs() + room.config.votingSeconds * 1000;
  broadcast(room, "PHASE", { state: room.state, phaseEndsAt: room.phaseEndsAt, dayNumber: room.dayNumber });
  broadcast(room, "ROOM_UPDATE", { snapshot: roomSnapshot(room) });
}

function startResult(room, resultLines) {
  room.state = GameState.RESULT_PHASE;
  room.lastResult = resultLines || [];
  room.phaseEndsAt = nowMs() + 12_000;
  broadcast(room, "PHASE", { state: room.state, phaseEndsAt: room.phaseEndsAt, dayNumber: room.dayNumber, lastResult: room.lastResult });
  broadcast(room, "ROOM_UPDATE", { snapshot: roomSnapshot(room) });
}

function isGameOver(room) {
  const alive = getAlivePlayers(room);
  const mafiaAlive = alive.filter((p) => p.role === "Mafia").length;
  const nonMafiaAlive = alive.length - mafiaAlive;
  if (mafiaAlive <= 0) return { over: true, winner: "Villagers" };
  if (mafiaAlive >= nonMafiaAlive) return { over: true, winner: "Mafia" };
  return { over: false, winner: null };
}

function endGame(room, winner) {
  room.state = GameState.GAME_OVER;
  room.phaseEndsAt = null;
  room.lastResult = [`Game Over — ${winner} win!`];
  broadcast(room, "PHASE", { state: room.state, phaseEndsAt: null, dayNumber: room.dayNumber, lastResult: room.lastResult, winner });
  broadcast(room, "ROOM_UPDATE", { snapshot: roomSnapshot(room) });
}

function eliminate(room, playerId, reason) {
  const p = room.players.get(playerId);
  if (!p || !p.alive) return false;
  p.alive = false;
  p.eliminatedBy = reason || "eliminated";
  return true;
}

function triggerBomberIfNeeded(room, bomberId, cause) {
  const bomber = room.players.get(bomberId);
  if (!bomber) return null;
  if (bomber.role !== "Bomber") return null;
  if (bomber.alive) return null;

  const aliveTargets = getAlivePlayers(room).filter((p) => p.id !== bomberId);
  if (aliveTargets.length === 0) return null;

  bomber.pendingBomberChoice = {
    cause: cause || "eliminated",
    choice: null
  };
  if (bomber.ws) {
    sendJson(bomber.ws, "BOMBER_PICK", {
      options: aliveTargets.map(publicPlayer),
      cause: bomber.pendingBomberChoice.cause
    });
    return "awaiting";
  }

  // If disconnected, choose random
  const chosen = aliveTargets[Math.floor(Math.random() * aliveTargets.length)];
  bomber.pendingBomberChoice.choice = chosen.id;
  eliminate(room, chosen.id, "bomber_explosion");
  return chosen.id;
}

function resolveBomberChoice(room, bomberId, targetId) {
  const bomber = room.players.get(bomberId);
  if (!bomber || bomber.role !== "Bomber") return { ok: false, error: "Not bomber." };
  if (!bomber.pendingBomberChoice || bomber.pendingBomberChoice.choice) return { ok: false, error: "No pending bomber choice." };
  const target = room.players.get(targetId);
  if (!target || !target.alive) return { ok: false, error: "Invalid target." };
  bomber.pendingBomberChoice.choice = targetId;
  eliminate(room, targetId, "bomber_explosion");
  return { ok: true };
}

function resolveGodMechanic(room) {
  // Called only when god was targeted by mafia and not saved.
  const mafia = getPlayersByRole(room, "Mafia");
  if (mafia.length === 0) return { lines: ["God mechanic failed (no mafia alive)."], eliminatedMafiaId: null };

  const categories = ["A", "B", "C", "D"];
  const mafiaCategoryById = {};
  for (const m of mafia) mafiaCategoryById[m.id] = categories[Math.floor(Math.random() * categories.length)];

  // Pick a secret "mafia god" category (can be shared by multiple mafia, but we also track one specific member)
  const mafiaGodMember = mafia[Math.floor(Math.random() * mafia.length)];
  const mafiaGodCategory = mafiaCategoryById[mafiaGodMember.id];

  room.night.godMechanic = {
    categories,
    mafiaCategoryById,
    mafiaGodCategory,
    godChoice: null
  };

  // Ask god to choose a category (private UI)
  const god = getPlayersByRole(room, "God")[0]; // god is already eliminated by now; we still ask the same player if connected
  // If god is already dead, we can't ask. Use random.
  const choice = categories[Math.floor(Math.random() * categories.length)];
  room.night.godMechanic.godChoice = choice;

  if (choice === mafiaGodCategory) {
    // God stays dead; result message only
    return {
      lines: [`God chose category ${choice}. It was Mafia-God — God remains eliminated.`],
      eliminatedMafiaId: null
    };
  }

  // Eliminate one mafia whose category matches choice (if none, nothing happens)
  const victims = mafia.filter((m) => mafiaCategoryById[m.id] === choice);
  if (victims.length === 0) {
    return {
      lines: [`God chose category ${choice}. No mafia were in that category.`],
      eliminatedMafiaId: null
    };
  }
  const victim = victims[Math.floor(Math.random() * victims.length)];
  eliminate(room, victim.id, "god_judgment");
  return {
    lines: [`God chose category ${choice}. A Mafia was judged and eliminated.`],
    eliminatedMafiaId: victim.id
  };
}

function resolveNight(room) {
  const lines = [];
  const night = room.night;
  const alive = getAlivePlayers(room);
  const doctor = getPlayersByRole(room, "Doctor")[0] || null;
  const god = getPlayersByRole(room, "God")[0] || null;

  if (!night) return lines;

  const uniqueTargets = Array.from(new Set(night.mafiaTargets)).filter(Boolean);
  const toKill = uniqueTargets.slice(0, night.killLimit);

  if (toKill.length === 0) {
    lines.push("Night passed quietly. No one was targeted.");
    return lines;
  }

  const saved = night.doctorTarget;

  const killedIds = [];
  for (const targetId of toKill) {
    const target = room.players.get(targetId);
    if (!target || !target.alive) continue;
    if (saved && saved === targetId) {
      lines.push(`${target.name} was attacked, but the Doctor saved them.`);
      continue;
    }
    eliminate(room, targetId, "mafia_kill");
    killedIds.push(targetId);
  }

  if (killedIds.length === 0) return lines;

  for (const id of killedIds) {
    const p = room.players.get(id);
    if (!p) continue;
    lines.push(`${p.name} was eliminated during the night.`);
  }

  // Bomber trigger for any bomber killed at night
  for (const id of killedIds) {
    const p = room.players.get(id);
    if (p && p.role === "Bomber") {
      const status = triggerBomberIfNeeded(room, id, "killed_at_night");
      if (status === "awaiting") lines.push(`${p.name} (Bomber) is choosing someone to take down...`);
      else if (typeof status === "string") {
        const q = room.players.get(status);
        if (q) lines.push(`${p.name} (Bomber) exploded and eliminated ${q.name} too.`);
      }
    }
  }

  // God mechanic if God was killed by mafia (and not saved)
  const godKilled = killedIds.includes(god ? god.id : "__none__") || killedIds.some((id) => (room.players.get(id)?.role === "God"));
  if (godKilled) {
    const res = resolveGodMechanic(room);
    lines.push(...res.lines);
  }

  return lines;
}

function resolveVotes(room) {
  const lines = [];
  const alive = getAlivePlayers(room);
  if (!room.votes) return lines;

  const tally = new Map(); // targetId -> count
  for (const [voterId, targetId] of room.votes.entries()) {
    const voter = room.players.get(voterId);
    const target = room.players.get(targetId);
    if (!voter || !target) continue;
    if (!voter.alive) continue;
    if (!target.alive) continue;
    tally.set(targetId, (tally.get(targetId) || 0) + 1);
  }

  if (tally.size === 0) {
    lines.push("No votes were cast. No one is eliminated.");
    return lines;
  }

  const sorted = Array.from(tally.entries()).sort((a, b) => b[1] - a[1]);
  const topCount = sorted[0][1];
  const top = sorted.filter(([, c]) => c === topCount);
  if (top.length > 1) {
    lines.push("Vote was a tie. No one is eliminated.");
    return lines;
  }

  const [victimId] = top[0];
  eliminate(room, victimId, "vote");
  const victim = room.players.get(victimId);
  if (victim) lines.push(`${victim.name} was voted out.`);

  if (victim && victim.role === "Bomber") {
    const status = triggerBomberIfNeeded(room, victimId, "voted_out");
    if (status === "awaiting") lines.push(`${victim.name} (Bomber) is choosing someone to take down...`);
    else if (typeof status === "string") {
      const q = room.players.get(status);
      if (q) lines.push(`${victim.name} (Bomber) exploded and eliminated ${q.name} too.`);
    }
  }

  return lines;
}

function tickRoom(room) {
  if (!room.phaseEndsAt) return;
  if (nowMs() < room.phaseEndsAt) return;

  if (room.state === GameState.NIGHT_PHASE) {
    const lines = resolveNight(room);
    startDiscussion(room, lines);
    return;
  }
  if (room.state === GameState.DISCUSSION_PHASE) {
    startVoting(room);
    return;
  }
  if (room.state === GameState.VOTING_PHASE) {
    const lines = resolveVotes(room);
    startResult(room, lines);
    return;
  }
  if (room.state === GameState.RESULT_PHASE) {
    const over = isGameOver(room);
    if (over.over) endGame(room, over.winner);
    else startNight(room);
  }
}

function ensureHost(room) {
  const host = room.players.get(room.hostPlayerId);
  if (host && host.connected) return;
  const connected = Array.from(room.players.values()).filter((p) => p.connected);
  if (connected.length) room.hostPlayerId = connected[0].id;
}

const rooms = new Map(); // roomId -> room

// HTTP server (static files)
const server = http.createServer((req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);
  let pathname = url.pathname;
  if (pathname === "/") pathname = "/index.html";
  const filePath = path.join(PUBLIC_DIR, pathname);

  if (!filePath.startsWith(PUBLIC_DIR)) {
    res.writeHead(403);
    res.end("Forbidden");
    return;
  }

  fs.readFile(filePath, (err, data) => {
    if (err) {
      res.writeHead(404);
      res.end("Not found");
      return;
    }
    const ext = path.extname(filePath).toLowerCase();
    const contentType =
      ext === ".html" ? "text/html" :
      ext === ".css" ? "text/css" :
      ext === ".js" ? "application/javascript" :
      "application/octet-stream";
    res.writeHead(200, { "Content-Type": contentType });
    res.end(data);
  });
});

const wss = new WebSocketServer({ server });

function requireRoom(ws) {
  const roomId = ws.__roomId;
  const room = roomId ? rooms.get(roomId) : null;
  if (!room) throw new Error("Not in a room.");
  return room;
}

function requirePlayer(ws, room) {
  const pid = ws.__playerId;
  const player = pid ? room.players.get(pid) : null;
  if (!player) throw new Error("No player.");
  return player;
}

function canAct(room, player) {
  return player.alive && room.state === GameState.NIGHT_PHASE;
}

wss.on("connection", (ws) => {
  ws.on("message", (raw) => {
    let msg;
    try {
      msg = JSON.parse(String(raw));
    } catch {
      return;
    }
    const { type, payload } = msg || {};

    try {
      if (type === "CREATE_ROOM") {
        const name = payload?.name || "Host";
        const room = createRoom(ws, name);
        rooms.set(room.id, room);
        return;
      }

      if (type === "JOIN_ROOM") {
        const roomId = String(payload?.roomId || "").toUpperCase();
        const name = payload?.name || "Player";
        const room = rooms.get(roomId);
        if (!room) {
          sendJson(ws, "ERROR", { message: "Room not found." });
          return;
        }
        joinRoom(room, ws, name, false);
        return;
      }

      if (type === "CHAT") {
        const room = requireRoom(ws);
        const player = requirePlayer(ws, room);
        const text = String(payload?.text || "").slice(0, 500);
        if (!text.trim()) return;
        broadcast(room, "CHAT", {
          from: { id: player.id, name: player.name },
          text,
          at: nowMs()
        });
        return;
      }

      if (type === "HOST_START") {
        const room = requireRoom(ws);
        const player = requirePlayer(ws, room);
        if (player.id !== room.hostPlayerId) throw new Error("Host only.");
        startGame(room);
        return;
      }

      if (type === "HOST_FORCE_NEXT") {
        const room = requireRoom(ws);
        const player = requirePlayer(ws, room);
        if (player.id !== room.hostPlayerId) throw new Error("Host only.");
        room.phaseEndsAt = nowMs() - 1;
        tickRoom(room);
        return;
      }

      if (type === "NIGHT_MAFIA_TARGET") {
        const room = requireRoom(ws);
        const player = requirePlayer(ws, room);
        if (!canAct(room, player)) return;
        if (player.role !== "Mafia") throw new Error("Not mafia.");
        const targetId = payload?.targetId;
        const target = room.players.get(targetId);
        if (!target || !target.alive) throw new Error("Bad target.");
        const night = room.night;
        if (!night) throw new Error("No night.");
        if (night.mafiaTargets.length >= night.killLimit) throw new Error("Kill limit reached.");
        if (night.mafiaTargets.includes(targetId)) return;
        night.mafiaTargets.push(targetId);
        sendJson(ws, "ACK", { ok: true });
        return;
      }

      if (type === "NIGHT_DOCTOR_SAVE") {
        const room = requireRoom(ws);
        const player = requirePlayer(ws, room);
        if (!canAct(room, player)) return;
        if (player.role !== "Doctor") throw new Error("Not doctor.");
        const targetId = payload?.targetId;
        const target = room.players.get(targetId);
        if (!target || !target.alive) throw new Error("Bad target.");
        if (!room.night) throw new Error("No night.");
        room.night.doctorTarget = targetId;
        sendJson(ws, "ACK", { ok: true });
        return;
      }

      if (type === "VOTE") {
        const room = requireRoom(ws);
        const player = requirePlayer(ws, room);
        if (room.state !== GameState.VOTING_PHASE) throw new Error("Not voting.");
        if (!player.alive) throw new Error("Dead players can't vote.");
        const targetId = payload?.targetId;
        const target = room.players.get(targetId);
        if (!target || !target.alive) throw new Error("Bad target.");
        room.votes.set(player.id, targetId);
        sendJson(ws, "ACK", { ok: true });
        return;
      }

      if (type === "BOMBER_CHOICE") {
        const room = requireRoom(ws);
        const player = requirePlayer(ws, room);
        const targetId = payload?.targetId;
        const res = resolveBomberChoice(room, player.id, targetId);
        if (!res.ok) throw new Error(res.error);
        broadcast(room, "ROOM_UPDATE", { snapshot: roomSnapshot(room) });
        sendJson(ws, "ACK", { ok: true });
        return;
      }

      if (type === "PING") {
        sendJson(ws, "PONG", { t: nowMs() });
        return;
      }
    } catch (e) {
      sendJson(ws, "ERROR", { message: e?.message || "Error" });
    }
  });

  ws.on("close", () => {
    const roomId = ws.__roomId;
    const playerId = ws.__playerId;
    if (!roomId || !playerId) return;
    const room = rooms.get(roomId);
    if (!room) return;
    const p = room.players.get(playerId);
    if (p) {
      p.connected = false;
      p.ws = null;
    }
    room.sockets.delete(ws);
    ensureHost(room);
    broadcast(room, "ROOM_UPDATE", { snapshot: roomSnapshot(room) });
  });
});

setInterval(() => {
  for (const room of rooms.values()) tickRoom(room);
}, 500);

server.listen(PORT, () => {
  console.log(`Mafia Night running on http://localhost:${PORT}`);
});

