/**
 * 《皇帝牌》E-Card Cloudflare Worker + Durable Object (ECardRoom)
 *
 * 零資料庫架構（無 D1 / KV）：所有房間狀態、雙方手牌與蓋牌皆存於
 * ECardRoom Durable Object 記憶體與 ctx.storage，並支援 WebSocket Hibernation
 * 與 ctx.storage.setAlarm() 15 秒限時自動出牌。
 */

const TOTAL_GAMES = 12;
const SWAP_INTERVAL = 3;
const TURN_DURATION_MS = 15000;
const REVEAL_DELAY_MS = 2400;
const SWAP_BANNER_DELAY_MS = 1800;
const DISCONNECT_GRACE_MS = 6000;
const ROOM_IDLE_CLEANUP_MS = 30 * 60 * 1000;

const ROOM_CODE_ALPHABET = '0123456789';
const VALID_ROOM_CODE = /^\d{4}$/;

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Upgrade',
};

function jsonResponse(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      ...CORS_HEADERS,
    },
  });
}

function generateRoomCode() {
  const bytes = new Uint8Array(4);
  crypto.getRandomValues(bytes);
  let code = '';
  for (let i = 0; i < 4; i++) {
    code += ROOM_CODE_ALPHABET[bytes[i] % ROOM_CODE_ALPHABET.length];
  }
  return code;
}

function buildHandForRole(role) {
  if (role === 'emperor') {
    return ['emperor', 'citizen', 'citizen', 'citizen', 'citizen'];
  }
  return ['slave', 'citizen', 'citizen', 'citizen', 'citizen'];
}

function resolveClash(emperorCard, slaveCard) {
  if (emperorCard === 'citizen' && slaveCard === 'citizen') {
    return {
      winnerRole: 'draw',
      points: 0,
      isSlaveUpset: false,
    };
  }
  if (emperorCard === 'emperor' && slaveCard === 'slave') {
    return {
      winnerRole: 'slave',
      points: 5,
      isSlaveUpset: true,
    };
  }
  // emperor vs citizen OR citizen vs slave -> emperor side wins 1 pt
  return {
    winnerRole: 'emperor',
    points: 1,
    isSlaveUpset: false,
  };
}

function otherSeat(seat) {
  return seat === 'p1' ? 'p2' : 'p1';
}

function createEmptyStats() {
  return {
    wins: 0,
    losses: 0,
    draws: 0,
    slaveUpsets: 0,
    emperorWins: 0,
  };
}

function createInitialState(roomCode) {
  return {
    roomCode,
    status: 'empty', // empty | waiting | playing | revealing | finished
    players: {
      p1: null, // { id }
      p2: null,
    },
    roles: {
      p1: 'emperor',
      p2: 'slave',
    },
    scores: {
      p1: 0,
      p2: 0,
    },
    stats: {
      p1: createEmptyStats(),
      p2: createEmptyStats(),
    },
    gameNumber: 1,
    turnNumber: 1,
    hands: {
      p1: [],
      p2: [],
    },
    graveyards: {
      p1: [],
      p2: [],
    },
    locked: {
      p1: null,
      p2: null,
    },
    turnDeadline: null,
    nextStepAt: null,
    nextStepKind: null, // 'next_turn' | 'next_game' | 'finish_match'
    pendingSwap: false,
    lastReveal: null,
    disconnectDeadlines: {
      p1: null,
      p2: null,
    },
    rematchVotes: {
      p1: false,
      p2: false,
    },
    finishReason: null,
    winnerSeat: null,
    updatedAt: Date.now(),
  };
}

export default {
  async fetch(request, env) {
    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }

    const url = new URL(request.url);
    const { pathname } = url;

    if (request.method === 'GET' && (pathname === '/' || pathname === '/health' || pathname === '/api/health')) {
      return jsonResponse({ ok: true, service: 'emperor-card-worker', timestamp: Date.now() });
    }

    if (pathname === '/api/room/create' && request.method === 'POST') {
      // Find an available 4-digit room code
      for (let attempt = 0; attempt < 8; attempt++) {
        const roomCode = generateRoomCode();
        const id = env.ECARD_ROOM.idFromName(roomCode);
        const stub = env.ECARD_ROOM.get(id);
        const checkResp = await stub.fetch(new Request(`https://ecard.internal/internal/status?code=${roomCode}`));
        const info = await checkResp.json();
        if (info.status === 'empty' || info.status === 'finished') {
          return jsonResponse({ roomCode });
        }
      }
      return jsonResponse({ roomCode: generateRoomCode() });
    }

    const statusMatch = pathname.match(/^\/api\/room\/(\d{4})$/);
    if (statusMatch && request.method === 'GET') {
      const code = statusMatch[1];
      const id = env.ECARD_ROOM.idFromName(code);
      const stub = env.ECARD_ROOM.get(id);
      const resp = await stub.fetch(new Request(`https://ecard.internal/internal/status?code=${code}`));
      const data = await resp.json();
      return jsonResponse(data);
    }

    const wsMatch = pathname.match(/^\/ws\/room\/(\d{4})$/);
    if (wsMatch) {
      const code = wsMatch[1];
      if (!VALID_ROOM_CODE.test(code)) {
        return jsonResponse({ error: 'INVALID_ROOM_CODE' }, 400);
      }
      if (request.headers.get('Upgrade')?.toLowerCase() !== 'websocket') {
        return jsonResponse({ error: 'EXPECTED_WEBSOCKET' }, 426);
      }
      const id = env.ECARD_ROOM.idFromName(code);
      const stub = env.ECARD_ROOM.get(id);
      const forwardUrl = new URL(request.url);
      forwardUrl.searchParams.set('code', code);
      return stub.fetch(new Request(forwardUrl.toString(), request));
    }

    return jsonResponse({ error: 'NOT_FOUND' }, 404);
  },
};

export class ECardRoom {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
    this.state = null;
  }

  async ensureState(roomCode = 'XXXX') {
    if (!this.state) {
      const stored = await this.ctx.storage.get('room_state');
      if (stored) {
        this.state = stored;
      } else {
        this.state = createInitialState(roomCode);
      }
    }
    if (roomCode && roomCode !== 'XXXX' && this.state.roomCode === 'XXXX') {
      this.state.roomCode = roomCode;
    }
    return this.state;
  }

  async persistState() {
    if (!this.state) return;
    this.state.updatedAt = Date.now();
    await this.ctx.storage.put('room_state', this.state);
    await this.scheduleNextAlarm();
  }

  async scheduleNextAlarm() {
    if (!this.state) return;
    const candidates = [];

    if (this.state.status === 'playing' && this.state.turnDeadline) {
      candidates.push(this.state.turnDeadline);
    }
    if (this.state.status === 'revealing' && this.state.nextStepAt) {
      candidates.push(this.state.nextStepAt);
    }
    if (this.state.disconnectDeadlines.p1) {
      candidates.push(this.state.disconnectDeadlines.p1);
    }
    if (this.state.disconnectDeadlines.p2) {
      candidates.push(this.state.disconnectDeadlines.p2);
    }

    if (candidates.length > 0) {
      const nextAt = Math.min(...candidates);
      await this.ctx.storage.setAlarm(nextAt);
    } else if (this.state.status !== 'empty') {
      // Idle room cleanup after 30 min
      await this.ctx.storage.setAlarm(Date.now() + ROOM_IDLE_CLEANUP_MS);
    }
  }

  getSocketForSeat(seat) {
    const sockets = this.ctx.getWebSockets();
    for (const ws of sockets) {
      const meta = ws.deserializeAttachment();
      if (meta && meta.seat === seat) {
        return ws;
      }
    }
    return null;
  }

  sendToSocket(ws, payload) {
    if (!ws) return;
    try {
      ws.send(JSON.stringify(payload));
    } catch (_) {
      // Socket may already be closing
    }
  }

  sendToSeat(seat, payload) {
    const ws = this.getSocketForSeat(seat);
    this.sendToSocket(ws, payload);
  }

  buildPlayerView(seat) {
    const s = this.state;
    const opp = otherSeat(seat);
    const gamesUntilSwap = SWAP_INTERVAL - ((s.gameNumber - 1) % SWAP_INTERVAL);

    const view = {
      type: 'STATE_SYNC',
      roomCode: s.roomCode,
      status: s.status,
      mySeat: seat,
      myRole: s.roles[seat],
      opponentRole: s.roles[opp],
      myScore: s.scores[seat],
      opponentScore: s.scores[opp],
      myHand: [...s.hands[seat]],
      opponentHandCount: s.hands[opp].length,
      myGraveyard: [...s.graveyards[seat]],
      opponentGraveyard: [...s.graveyards[opp]],
      myLocked: s.locked[seat] !== null,
      opponentLocked: s.locked[opp] !== null,
      opponentConnected: Boolean(s.players[opp] && !s.disconnectDeadlines[opp]),
      gameNumber: s.gameNumber,
      totalGames: TOTAL_GAMES,
      turnNumber: s.turnNumber,
      gamesUntilSwap,
      turnDeadline: s.turnDeadline,
      serverNow: Date.now(),
      stats: {
        my: s.stats[seat],
        opponent: s.stats[opp],
      },
      rematchVotes: {
        my: s.rematchVotes[seat],
        opponent: s.rematchVotes[opp],
      },
      finishReason: s.finishReason,
      winner: s.winnerSeat === null ? null : s.winnerSeat === 'draw' ? 'draw' : s.winnerSeat === seat ? 'me' : 'opponent',
    };

    // Only expose revealed cards during/after reveal phase
    if (s.status === 'revealing' && s.lastReveal) {
      view.lastReveal = {
        myCard: s.lastReveal.cards[seat],
        opponentCard: s.lastReveal.cards[opp],
        winner: s.lastReveal.winnerSeat === 'draw' ? 'draw' : s.lastReveal.winnerSeat === seat ? 'me' : 'opponent',
        winnerRole: s.lastReveal.winnerRole,
        points: s.lastReveal.points,
        isSlaveUpset: s.lastReveal.isSlaveUpset,
        swapUpcoming: s.pendingSwap,
      };
    }

    return view;
  }

  broadcastStateSync() {
    for (const seat of ['p1', 'p2']) {
      if (this.state.players[seat]) {
        this.sendToSeat(seat, this.buildPlayerView(seat));
      }
    }
  }

  startNewMatch() {
    const s = this.state;
    const p1StartsEmperor = Math.random() < 0.5;
    s.status = 'playing';
    s.roles = {
      p1: p1StartsEmperor ? 'emperor' : 'slave',
      p2: p1StartsEmperor ? 'slave' : 'emperor',
    };
    s.scores = { p1: 0, p2: 0 };
    s.stats = {
      p1: createEmptyStats(),
      p2: createEmptyStats(),
    };
    s.gameNumber = 1;
    s.turnNumber = 1;
    s.hands = {
      p1: buildHandForRole(s.roles.p1),
      p2: buildHandForRole(s.roles.p2),
    };
    s.graveyards = { p1: [], p2: [] };
    s.locked = { p1: null, p2: null };
    s.turnDeadline = Date.now() + TURN_DURATION_MS;
    s.nextStepAt = null;
    s.nextStepKind = null;
    s.pendingSwap = false;
    s.lastReveal = null;
    s.rematchVotes = { p1: false, p2: false };
    s.finishReason = null;
    s.winnerSeat = null;
  }

  startNextGame() {
    const s = this.state;
    s.gameNumber += 1;
    s.turnNumber = 1;
    if ((s.gameNumber - 1) % SWAP_INTERVAL === 0) {
      const prevP1 = s.roles.p1;
      s.roles.p1 = s.roles.p2;
      s.roles.p2 = prevP1;
    }
    s.hands = {
      p1: buildHandForRole(s.roles.p1),
      p2: buildHandForRole(s.roles.p2),
    };
    s.graveyards = { p1: [], p2: [] };
    s.locked = { p1: null, p2: null };
    s.lastReveal = null;
    s.pendingSwap = false;
    s.status = 'playing';
    s.turnDeadline = Date.now() + TURN_DURATION_MS;
    s.nextStepAt = null;
    s.nextStepKind = null;
  }

  startNextTurn() {
    const s = this.state;
    s.turnNumber += 1;
    s.locked = { p1: null, p2: null };
    s.lastReveal = null;
    s.status = 'playing';
    s.turnDeadline = Date.now() + TURN_DURATION_MS;
    s.nextStepAt = null;
    s.nextStepKind = null;
  }

  finishMatch(reason, forcedWinnerSeat = null) {
    const s = this.state;
    s.status = 'finished';
    s.turnDeadline = null;
    s.nextStepAt = null;
    s.nextStepKind = null;
    s.finishReason = reason;
    s.rematchVotes = { p1: false, p2: false };

    if (forcedWinnerSeat) {
      s.winnerSeat = forcedWinnerSeat;
    } else if (s.scores.p1 > s.scores.p2) {
      s.winnerSeat = 'p1';
    } else if (s.scores.p2 > s.scores.p1) {
      s.winnerSeat = 'p2';
    } else {
      s.winnerSeat = 'draw';
    }
  }

  async resolveTurnAndReveal(timedOutSeats = []) {
    const s = this.state;
    const emperorSeat = s.roles.p1 === 'emperor' ? 'p1' : 'p2';
    const slaveSeat = otherSeat(emperorSeat);

    const emperorCard = s.locked[emperorSeat];
    const slaveCard = s.locked[slaveSeat];
    const clash = resolveClash(emperorCard, slaveCard);

    let winnerSeat = 'draw';
    if (clash.winnerRole === 'draw') {
      s.graveyards.p1.push('citizen');
      s.graveyards.p2.push('citizen');
      s.stats.p1.draws += 1;
      s.stats.p2.draws += 1;
      s.nextStepKind = 'next_turn';
      s.pendingSwap = false;
    } else {
      winnerSeat = clash.winnerRole === 'emperor' ? emperorSeat : slaveSeat;
      const loserSeat = otherSeat(winnerSeat);
      s.scores[winnerSeat] += clash.points;
      s.stats[winnerSeat].wins += 1;
      s.stats[loserSeat].losses += 1;
      if (clash.isSlaveUpset) {
        s.stats[winnerSeat].slaveUpsets += 1;
      } else if (clash.winnerRole === 'emperor') {
        s.stats[winnerSeat].emperorWins += 1;
      }

      if (s.gameNumber >= TOTAL_GAMES) {
        s.nextStepKind = 'finish_match';
        s.pendingSwap = false;
      } else {
        s.nextStepKind = 'next_game';
        s.pendingSwap = s.gameNumber % SWAP_INTERVAL === 0;
      }
    }

    s.status = 'revealing';
    s.turnDeadline = null;
    s.nextStepAt = Date.now() + (s.pendingSwap ? REVEAL_DELAY_MS + SWAP_BANNER_DELAY_MS : REVEAL_DELAY_MS);
    s.lastReveal = {
      cards: { p1: s.locked.p1, p2: s.locked.p2 },
      winnerSeat,
      winnerRole: clash.winnerRole,
      points: clash.points,
      isSlaveUpset: clash.isSlaveUpset,
      timedOutSeats,
    };

    await this.persistState();

    // Broadcast REVEAL to both players with their own perspective
    for (const seat of ['p1', 'p2']) {
      const opp = otherSeat(seat);
      this.sendToSeat(seat, {
        type: 'REVEAL',
        myCard: s.locked[seat],
        opponentCard: s.locked[opp],
        winner: winnerSeat === 'draw' ? 'draw' : winnerSeat === seat ? 'me' : 'opponent',
        winnerRole: clash.winnerRole,
        points: clash.points,
        isSlaveUpset: clash.isSlaveUpset,
        myScore: s.scores[seat],
        opponentScore: s.scores[opp],
        myHand: [...s.hands[seat]],
        opponentHandCount: s.hands[opp].length,
        myGraveyard: [...s.graveyards[seat]],
        opponentGraveyard: [...s.graveyards[opp]],
        gameNumber: s.gameNumber,
        turnNumber: s.turnNumber,
        nextStepKind: s.nextStepKind,
        swapUpcoming: s.pendingSwap,
        timedOutMe: timedOutSeats.includes(seat),
        timedOutOpponent: timedOutSeats.includes(opp),
      });
    }
  }

  async fetch(request) {
    const url = new URL(request.url);
    const code = (url.searchParams.get('code') || 'XXXX').toUpperCase();
    const s = await this.ensureState(code);

    if (url.pathname === '/internal/status') {
      const playerCount = (s.players.p1 ? 1 : 0) + (s.players.p2 ? 1 : 0);
      return jsonResponse({
        roomCode: s.roomCode,
        status: s.status,
        playerCount,
        joinable: s.status === 'waiting' && playerCount === 1,
      });
    }

    if (request.headers.get('Upgrade')?.toLowerCase() !== 'websocket') {
      return jsonResponse({ error: 'EXPECTED_WEBSOCKET' }, 426);
    }

    const action = url.searchParams.get('action') || 'join';
    const requestedPlayerId = url.searchParams.get('playerId') || crypto.randomUUID();

    // Check if this is a reconnect for an existing seat
    let assignedSeat = null;
    if (s.players.p1 && s.players.p1.id === requestedPlayerId) {
      assignedSeat = 'p1';
    } else if (s.players.p2 && s.players.p2.id === requestedPlayerId) {
      assignedSeat = 'p2';
    } else {
      // Fresh join / create
      if (action === 'create') {
        if (s.status === 'empty' || s.status === 'finished') {
          this.state = createInitialState(code);
          this.state.status = 'waiting';
          this.state.players.p1 = { id: requestedPlayerId };
          assignedSeat = 'p1';
        } else {
          return jsonResponse({ error: 'ROOM_ALREADY_ACTIVE' }, 409);
        }
      } else {
        // action === 'join'
        if (s.status === 'empty') {
          return jsonResponse({ error: 'ROOM_NOT_FOUND' }, 404);
        }
        if (s.status === 'waiting' && !s.players.p2) {
          s.players.p2 = { id: requestedPlayerId };
          assignedSeat = 'p2';
        } else {
          return jsonResponse({ error: 'ROOM_FULL' }, 409);
        }
      }
    }

    // Close any stale WebSocket previously attached to this seat
    const prevSocket = this.getSocketForSeat(assignedSeat);
    if (prevSocket) {
      try {
        prevSocket.close(1000, 'Replaced by new connection');
      } catch (_) {}
    }

    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);

    this.ctx.acceptWebSocket(server);
    server.serializeAttachment({
      seat: assignedSeat,
      playerId: requestedPlayerId,
      roomCode: code,
    });

    // Clear disconnect grace timer if reconnecting
    this.state.disconnectDeadlines[assignedSeat] = null;

    if (this.state.status === 'waiting' && this.state.players.p1 && this.state.players.p2) {
      this.startNewMatch();
    }

    await this.persistState();

    // Notify connected player(s)
    this.sendToSocket(server, {
      type: 'CONNECTED',
      roomCode: this.state.roomCode,
      seat: assignedSeat,
      playerId: requestedPlayerId,
    });

    this.broadcastStateSync();

    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(ws, rawMessage) {
    const meta = ws.deserializeAttachment();
    if (!meta || !meta.seat) return;

    const s = await this.ensureState(meta.roomCode);
    const seat = meta.seat;
    const opp = otherSeat(seat);

    let msg;
    try {
      msg = JSON.parse(typeof rawMessage === 'string' ? rawMessage : new TextDecoder().decode(rawMessage));
    } catch (_) {
      this.sendToSocket(ws, { type: 'ERROR', code: 'INVALID_JSON' });
      return;
    }

    if (msg.type === 'PING') {
      this.sendToSocket(ws, { type: 'PONG', serverNow: Date.now() });
      return;
    }

    if (msg.type === 'PLAY_CARD') {
      if (s.status !== 'playing') {
        this.sendToSocket(ws, { type: 'ERROR', code: 'NOT_IN_PLAYING_PHASE' });
        return;
      }
      if (s.locked[seat] !== null) {
        this.sendToSocket(ws, { type: 'ERROR', code: 'ALREADY_LOCKED' });
        return;
      }
      const cardType = msg.card;
      const hand = s.hands[seat];
      const idx = hand.indexOf(cardType);
      if (idx === -1) {
        this.sendToSocket(ws, { type: 'ERROR', code: 'INVALID_CARD' });
        return;
      }

      // Remove card from server-side hand & lock it secretly
      hand.splice(idx, 1);
      s.locked[seat] = cardType;

      // Inform locker of own lock & updated hand, and notify opponent WITHOUT leaking card identity
      this.sendToSeat(seat, {
        type: 'SELF_LOCKED',
        myHand: [...hand],
      });
      this.sendToSeat(opp, {
        type: 'OPPONENT_LOCKED',
      });

      if (s.locked.p1 !== null && s.locked.p2 !== null) {
        await this.resolveTurnAndReveal([]);
      } else {
        await this.persistState();
      }
      return;
    }

    if (msg.type === 'SURRENDER') {
      if (s.status === 'playing' || s.status === 'revealing') {
        this.finishMatch('surrender', opp);
        await this.persistState();
        this.broadcastStateSync();
      }
      return;
    }

    if (msg.type === 'REMATCH_REQUEST') {
      if (s.status !== 'finished') return;
      s.rematchVotes[seat] = true;
      if (s.rematchVotes.p1 && s.rematchVotes.p2) {
        this.startNewMatch();
      }
      await this.persistState();
      this.broadcastStateSync();
      return;
    }
  }

  async webSocketClose(ws) {
    await this.handleSocketDisconnect(ws);
  }

  async webSocketError(ws) {
    await this.handleSocketDisconnect(ws);
  }

  async handleSocketDisconnect(ws) {
    const meta = ws.deserializeAttachment();
    if (!meta || !meta.seat) return;

    const s = await this.ensureState(meta.roomCode);
    const seat = meta.seat;

    // Ignore if another active socket already replaced this seat
    const active = this.getSocketForSeat(seat);
    if (active && active !== ws) return;

    if (s.status === 'waiting') {
      // Host left before anyone joined -> reset room
      this.state = createInitialState(s.roomCode);
      await this.persistState();
      return;
    }

    if (s.status === 'playing' || s.status === 'revealing') {
      s.disconnectDeadlines[seat] = Date.now() + DISCONNECT_GRACE_MS;
      await this.persistState();
      this.sendToSeat(otherSeat(seat), {
        type: 'OPPONENT_DISCONNECTED',
        graceMs: DISCONNECT_GRACE_MS,
      });
      return;
    }

    if (s.status === 'finished') {
      s.rematchVotes[seat] = false;
      this.sendToSeat(otherSeat(seat), {
        type: 'OPPONENT_LEFT',
      });
      await this.persistState();
    }
  }

  async alarm() {
    const s = await this.ensureState();
    const now = Date.now();

    // 1. Check disconnect grace expiration
    for (const seat of ['p1', 'p2']) {
      const deadline = s.disconnectDeadlines[seat];
      if (deadline && now >= deadline) {
        s.disconnectDeadlines[seat] = null;
        if (s.status === 'playing' || s.status === 'revealing') {
          this.finishMatch('disconnect', otherSeat(seat));
          await this.persistState();
          this.broadcastStateSync();
          return;
        }
      }
    }

    // 2. Check 15-second turn timeout -> auto-play a random valid card for unlocked player(s)
    if (s.status === 'playing' && s.turnDeadline && now >= s.turnDeadline) {
      const timedOutSeats = [];
      for (const seat of ['p1', 'p2']) {
        if (s.locked[seat] === null && s.hands[seat].length > 0) {
          const randIdx = Math.floor(Math.random() * s.hands[seat].length);
          const [autoCard] = s.hands[seat].splice(randIdx, 1);
          s.locked[seat] = autoCard;
          timedOutSeats.push(seat);
        }
      }
      if (s.locked.p1 !== null && s.locked.p2 !== null) {
        await this.resolveTurnAndReveal(timedOutSeats);
        return;
      }
    }

    // 3. Check reveal transition -> next turn / next game / match finish
    if (s.status === 'revealing' && s.nextStepAt && now >= s.nextStepAt) {
      if (s.nextStepKind === 'next_turn') {
        this.startNextTurn();
      } else if (s.nextStepKind === 'next_game') {
        this.startNextGame();
      } else if (s.nextStepKind === 'finish_match') {
        this.finishMatch('completed');
      }
      await this.persistState();
      this.broadcastStateSync();
      return;
    }

    // 4. Idle cleanup
    if (s.status !== 'empty' && now - s.updatedAt >= ROOM_IDLE_CLEANUP_MS) {
      this.state = createInitialState(s.roomCode);
      await this.ctx.storage.delete('room_state');
      return;
    }

    // Re-arm for any remaining future deadline
    await this.scheduleNextAlarm();
  }
}
