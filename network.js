/**
 * 《皇帝牌》雙人連線 WebSocket 客戶端模組 (network.js)
 *
 * 對接 Cloudflare Workers + ECardRoom Durable Object：
 * - 自動偵測同源或設定中的 Worker 伺服器網址
 * - 支援建立 4 碼房號、加入房號、斷線重連與心跳保活
 */

(function (global) {
  'use strict';

  const PLAYER_ID_KEY = 'emperor_card_player_id';
  const SETTINGS_KEY = 'emperor_card_settings';
  const ROOM_CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

  function getOrCreatePlayerId() {
    try {
      let id = global.sessionStorage.getItem(PLAYER_ID_KEY);
      if (!id) {
        id = (global.crypto && global.crypto.randomUUID)
          ? global.crypto.randomUUID()
          : `p_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
        global.sessionStorage.setItem(PLAYER_ID_KEY, id);
      }
      return id;
    } catch (_) {
      return `p_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
    }
  }

  function generateLocalRoomCode() {
    let code = '';
    for (let i = 0; i < 4; i++) {
      code += ROOM_CODE_ALPHABET[Math.floor(Math.random() * ROOM_CODE_ALPHABET.length)];
    }
    return code;
  }

  function getConfiguredServerOrigin() {
    // 1. Check global override
    if (global.ECARD_SERVER_URL && typeof global.ECARD_SERVER_URL === 'string') {
      return global.ECARD_SERVER_URL.replace(/\/+$/, '');
    }
    // 2. Check meta tag <meta name="ecard-server-url" content="https://...">
    if (typeof document !== 'undefined') {
      const meta = document.querySelector('meta[name="ecard-server-url"]');
      if (meta && meta.content && meta.content.trim()) {
        return meta.content.trim().replace(/\/+$/, '');
      }
    }
    // 3. Check saved custom server in localStorage settings
    try {
      const raw = global.localStorage.getItem(SETTINGS_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (parsed.serverUrl && typeof parsed.serverUrl === 'string' && parsed.serverUrl.trim()) {
          return parsed.serverUrl.trim().replace(/\/+$/, '');
        }
      }
    } catch (_) {}

    // 4. Default to same origin
    if (global.location && global.location.origin && global.location.origin !== 'null') {
      return global.location.origin;
    }
    return '';
  }

  function toWebSocketBase(httpOrigin) {
    if (!httpOrigin) return '';
    if (httpOrigin.startsWith('ws://') || httpOrigin.startsWith('wss://')) {
      return httpOrigin;
    }
    if (httpOrigin.startsWith('https://')) {
      return 'wss://' + httpOrigin.slice('https://'.length);
    }
    if (httpOrigin.startsWith('http://')) {
      return 'ws://' + httpOrigin.slice('http://'.length);
    }
    return `wss://${httpOrigin}`;
  }

  class NetworkClient {
    constructor() {
      this.ws = null;
      this.roomCode = null;
      this.playerId = getOrCreatePlayerId();
      this.pingTimer = null;
      this.handlers = {};
      this.manualClose = false;
    }

    on(event, fn) {
      this.handlers[event] = fn;
    }

    emit(event, payload) {
      if (typeof this.handlers[event] === 'function') {
        this.handlers[event](payload);
      }
    }

    getServerOrigin() {
      return getConfiguredServerOrigin();
    }

    async requestNewRoomCode() {
      const origin = this.getServerOrigin();
      if (!origin) {
        return generateLocalRoomCode();
      }
      try {
        const resp = await fetch(`${origin}/api/room/create`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
        });
        if (resp.ok) {
          const data = await resp.json();
          if (data && data.roomCode) {
            return String(data.roomCode).toUpperCase();
          }
        }
      } catch (_) {
        // Fallback to local code if worker uses direct WS create or is unreachable
      }
      return generateLocalRoomCode();
    }

    connect(roomCode, action = 'join') {
      this.disconnect();
      const code = String(roomCode || '').trim().toUpperCase();
      if (!/^[A-Z0-9]{4}$/.test(code)) {
        this.emit('error', { message: '請輸入正確的 4 碼英數房號。' });
        return;
      }

      const origin = this.getServerOrigin();
      const wsBase = toWebSocketBase(origin);
      if (!wsBase) {
        this.emit('error', { message: '尚未設定連線伺服器位址，請於系統設定填入 Cloudflare Worker 網址。' });
        return;
      }

      this.roomCode = code;
      this.manualClose = false;

      const wsUrl = `${wsBase}/ws/room/${encodeURIComponent(code)}?action=${encodeURIComponent(action)}&playerId=${encodeURIComponent(this.playerId)}`;

      let socket;
      try {
        socket = new WebSocket(wsUrl);
      } catch (err) {
        this.emit('error', { message: '無法建立 WebSocket 連線，請確認伺服器設定。' });
        return;
      }

      this.ws = socket;
      let opened = false;

      const connectTimeout = setTimeout(() => {
        if (!opened && this.ws === socket) {
          try {
            socket.close();
          } catch (_) {}
          this.emit('error', {
            message: '連線逾時。請確認 Cloudflare Worker 後端已部署，或在「系統設定」填寫 Worker 伺服器網址。',
          });
        }
      }, 7000);

      socket.addEventListener('open', () => {
        opened = true;
        clearTimeout(connectTimeout);
        this.emit('open', { roomCode: code });
        this._startHeartbeat();
      });

      socket.addEventListener('message', (ev) => {
        let msg;
        try {
          msg = JSON.parse(ev.data);
        } catch (_) {
          return;
        }
        this.emit('message', msg);
      });

      socket.addEventListener('error', () => {
        clearTimeout(connectTimeout);
        if (!opened) {
          this.emit('error', {
            message: '無法連上對戰房間（房間不存在、已滿，或尚未部署 Cloudflare Worker 伺服器）。',
          });
        }
      });

      socket.addEventListener('close', (ev) => {
        clearTimeout(connectTimeout);
        this._stopHeartbeat();
        if (this.ws === socket) {
          this.ws = null;
        }
        if (!this.manualClose && opened) {
          this.emit('close', { code: ev.code, reason: ev.reason });
        }
      });
    }

    send(payload) {
      if (this.ws && this.ws.readyState === WebSocket.OPEN) {
        this.ws.send(JSON.stringify(payload));
        return true;
      }
      return false;
    }

    playCard(cardType) {
      return this.send({ type: 'PLAY_CARD', card: cardType });
    }

    surrender() {
      return this.send({ type: 'SURRENDER' });
    }

    requestRematch() {
      return this.send({ type: 'REMATCH_REQUEST' });
    }

    disconnect() {
      this.manualClose = true;
      this._stopHeartbeat();
      if (this.ws) {
        try {
          this.ws.close(1000, 'Client disconnected');
        } catch (_) {}
        this.ws = null;
      }
      this.roomCode = null;
    }

    _startHeartbeat() {
      this._stopHeartbeat();
      this.pingTimer = setInterval(() => {
        this.send({ type: 'PING' });
      }, 20000);
    }

    _stopHeartbeat() {
      if (this.pingTimer) {
        clearInterval(this.pingTimer);
        this.pingTimer = null;
      }
    }
  }

  global.ECardNetwork = new NetworkClient();
})(typeof window !== 'undefined' ? window : globalThis);
