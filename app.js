/**
 * 《皇帝牌》E-Card 核心互動與畫面控制器 (app.js)
 *
 * 統籌：
 * - 經典首頁 / 對戰牌桌 / 總結算三畫面切換
 * - 單人 12 局心理戰（整合 ECardAI、15 秒限時、每 3 局換邊、平手消耗）
 * - 雙人 4 碼房號即時連線（整合 ECardNetwork + Cloudflare DO 協定）
 * - 手機兩段式出牌防誤觸（首點浮起 16px，再點或按「確認蓋牌」鎖定）
 * - 同步 3D rotateY(180deg) 翻牌動畫、PWA 安裝提示與系統設定同步
 */

(function () {
  'use strict';

  const TOTAL_GAMES = 12;
  const SWAP_INTERVAL = 3;
  const TURN_DURATION_MS = 15000;
  const REVEAL_PAUSE_MS = 2200;
  const SWAP_BANNER_MS = 1650;
  const SETTINGS_KEY = 'emperor_card_settings';

  const Audio = window.ECardAudio;
  const Cards = window.ECardCards;
  const AI = window.ECardAI;
  const Net = window.ECardNetwork;

  const $ = (id) => document.getElementById(id);

  // ==================== DOM References ====================
  const dom = {
    viewHome: $('view-home'),
    viewBattle: $('view-battle'),
    viewResult: $('view-result'),

    btnSinglePlay: $('btn-single-play'),
    btnMultiplayer: $('btn-multiplayer'),
    btnRules: $('btn-rules'),
    btnSettingsHome: $('btn-settings-home'),
    btnInstallPwa: $('btn-install-pwa'),
    btnInstallPwaLabel: $('btn-install-pwa-label'),

    hudGameProgress: $('hud-game-progress'),
    hudSwapHint: $('hud-swap-hint'),
    hudModeTag: $('hud-mode-tag'),
    hudMyFaction: $('hud-my-faction'),
    hudOppFaction: $('hud-opp-faction'),
    hudMyScore: $('hud-my-score'),
    hudOppScore: $('hud-opp-score'),
    hudOppLabel: $('hud-opp-label'),
    btnSettingsBattle: $('btn-settings-battle'),
    btnLeaveBattle: $('btn-leave-battle'),

    turnCounterLabel: $('turn-counter-label'),
    timerSeconds: $('timer-seconds'),
    timerFill: $('timer-fill'),
    oppHandPips: $('opp-hand-pips'),

    graveyardMyCount: $('graveyard-my-count'),
    graveyardMyList: $('graveyard-my-list'),
    graveyardOppCount: $('graveyard-opp-count'),
    graveyardOppList: $('graveyard-opp-list'),

    oppStatusPill: $('opp-status-pill'),
    myStatusPill: $('my-status-pill'),
    slotOpponent: $('slot-opponent'),
    slotPlayer: $('slot-player'),
    clashBanner: $('clash-banner'),
    btnConfirmPlay: $('btn-confirm-play'),
    swapOverlay: $('swap-overlay'),
    swapDetail: $('swap-detail'),

    handHintText: $('hand-hint-text'),
    playerHand: $('player-hand'),

    resultBadge: $('result-badge'),
    resultVerdict: $('result-verdict'),
    resultReason: $('result-reason'),
    resultMyScore: $('result-my-score'),
    resultOppScore: $('result-opp-score'),
    statWins: $('stat-wins'),
    statDraws: $('stat-draws'),
    statSlaveUpsets: $('stat-slave-upsets'),
    resultRematchNote: $('result-rematch-note'),
    btnRematch: $('btn-rematch'),
    btnBackHome: $('btn-back-home'),

    modalMultiplayer: $('modal-multiplayer'),
    mpPanelLobby: $('mp-panel-lobby'),
    mpPanelWaiting: $('mp-panel-waiting'),
    mpPanelInvite: $('mp-panel-invite'),
    btnCreateRoom: $('btn-create-room'),
    formJoinRoom: $('form-join-room'),
    inputRoomCode: $('input-room-code'),
    displayRoomCode: $('display-room-code'),
    inputInviteLink: $('input-invite-link'),
    btnCopyInvite: $('btn-copy-invite'),
    btnCancelRoom: $('btn-cancel-room'),
    inviteRoomCode: $('invite-room-code'),
    btnConfirmInviteJoin: $('btn-confirm-invite-join'),
    btnDeclineInvite: $('btn-decline-invite'),
    mpErrorMsg: $('mp-error-msg'),

    modalRules: $('modal-rules'),
    modalSettings: $('modal-settings'),
    sliderBgm: $('slider-bgm'),
    valBgm: $('val-bgm'),
    sliderSfx: $('slider-sfx'),
    valSfx: $('val-sfx'),
    inputServerUrl: $('input-server-url'),

    modalLeave: $('modal-leave'),
    leaveModalDesc: $('leave-modal-desc'),
    btnConfirmLeave: $('btn-confirm-leave'),

    toast: $('toast'),
  };

  // ==================== App State ====================
  const state = {
    mode: null, // 'single' | 'multi'
    phase: 'idle', // 'idle' | 'waiting' | 'playing' | 'revealing' | 'swapping' | 'finished'
    roomCode: null,

    gameNumber: 1,
    turnNumber: 1,
    myRole: 'emperor',
    opponentRole: 'slave',
    myScore: 0,
    opponentScore: 0,

    myHand: [],
    opponentHand: [], // Only populated in single-player mode
    opponentHandCount: 5,
    myGraveyard: [],
    opponentGraveyard: [],

    selectedIndex: null,
    myLocked: false,
    opponentLocked: false,
    myLockedCard: null, // Only used locally in single-player mode
    opponentLockedCard: null, // Only used locally in single-player mode

    stats: {
      wins: 0,
      losses: 0,
      draws: 0,
      slaveUpsets: 0,
      emperorWins: 0,
    },

    // Timer tracking
    turnDeadline: null,
    serverClockOffset: 0,
    timerRafId: null,
    lastDangerSec: null,

    // Cleanup handles
    aiMoveHandle: null,
    pendingTimeouts: new Set(),

    // PWA install prompt event
    deferredInstallPrompt: null,
    pendingInviteCode: null,
    toastTimer: null,
  };

  // ==================== Utility Helpers ====================
  function scheduleTimeout(fn, delayMs) {
    const id = setTimeout(() => {
      state.pendingTimeouts.delete(id);
      fn();
    }, delayMs);
    state.pendingTimeouts.add(id);
    return id;
  }

  function clearAllTimers() {
    for (const id of state.pendingTimeouts) {
      clearTimeout(id);
    }
    state.pendingTimeouts.clear();
    if (state.aiMoveHandle) {
      state.aiMoveHandle.cancel();
      state.aiMoveHandle = null;
    }
    stopTurnTimer();
  }

  function showToast(message) {
    if (!dom.toast) return;
    dom.toast.textContent = message;
    dom.toast.classList.remove('is-hidden');
    if (state.toastTimer) clearTimeout(state.toastTimer);
    state.toastTimer = setTimeout(() => {
      dom.toast.classList.add('is-hidden');
    }, 2400);
  }

  function switchView(viewName) {
    const map = {
      home: dom.viewHome,
      battle: dom.viewBattle,
      result: dom.viewResult,
    };
    Object.entries(map).forEach(([key, el]) => {
      el.classList.toggle('is-active', key === viewName);
    });
  }

  function openModal(modalEl) {
    modalEl.classList.remove('is-hidden');
  }

  function closeModal(modalEl) {
    modalEl.classList.add('is-hidden');
  }

  function buildHandForRole(role) {
    return role === 'emperor'
      ? ['emperor', 'citizen', 'citizen', 'citizen', 'citizen']
      : ['slave', 'citizen', 'citizen', 'citizen', 'citizen'];
  }

  function resolveClashLocal(emperorCard, slaveCard) {
    if (emperorCard === 'citizen' && slaveCard === 'citizen') {
      return { winnerRole: 'draw', points: 0, isSlaveUpset: false };
    }
    if (emperorCard === 'emperor' && slaveCard === 'slave') {
      return { winnerRole: 'slave', points: 5, isSlaveUpset: true };
    }
    return { winnerRole: 'emperor', points: 1, isSlaveUpset: false };
  }

  function factionLabel(role) {
    return role === 'emperor' ? '皇帝方 ×1' : '奴隸方 ×5';
  }

  // ==================== Rendering ====================
  function renderHud() {
    dom.hudGameProgress.textContent = `第 ${state.gameNumber} / ${TOTAL_GAMES} 局`;

    const remainingInBlock = SWAP_INTERVAL - ((state.gameNumber - 1) % SWAP_INTERVAL);
    if (state.gameNumber > TOTAL_GAMES - SWAP_INTERVAL) {
      dom.hudSwapHint.textContent = '最終 3 局衝刺';
    } else if (remainingInBlock === 1) {
      dom.hudSwapHint.textContent = '本局結束後換邊';
    } else {
      dom.hudSwapHint.textContent = `距換邊剩 ${remainingInBlock} 局`;
    }

    dom.hudModeTag.textContent = state.mode === 'multi' && state.roomCode
      ? `房號 ${state.roomCode}`
      : 'AI 對決';
    dom.hudOppLabel.textContent = state.mode === 'multi' ? '對手' : 'AI';

    dom.hudMyScore.textContent = String(state.myScore);
    dom.hudOppScore.textContent = String(state.opponentScore);

    dom.hudMyFaction.textContent = factionLabel(state.myRole);
    dom.hudMyFaction.className = `faction-badge ${state.myRole === 'emperor' ? 'faction-emperor' : 'faction-slave'}`;

    dom.hudOppFaction.textContent = factionLabel(state.opponentRole);
    dom.hudOppFaction.className = `faction-badge ${state.opponentRole === 'emperor' ? 'faction-emperor' : 'faction-slave'}`;

    dom.turnCounterLabel.textContent = `第 ${state.turnNumber} 回合`;
  }

  function renderOpponentPips() {
    const total = 5;
    const remaining = Math.max(0, Math.min(total, state.opponentHandCount));
    let html = '';
    for (let i = 0; i < total; i++) {
      const spent = i >= remaining;
      html += `<span class="opp-pip ${spent ? 'is-spent' : ''}"></span>`;
    }
    dom.oppHandPips.innerHTML = html;
  }

  function renderGraveyard(listEl, countEl, cards) {
    countEl.textContent = `${cards.length}/4`;
    if (!cards.length) {
      listEl.innerHTML = '<span class="graveyard-empty-note">尚無平手消耗</span>';
      return;
    }
    listEl.innerHTML = cards
      .map(
        () => `
        <div class="graveyard-mini-card">
          ${Cards.getMiniIconSvg('citizen')}
          <span>平民</span>
        </div>
      `
      )
      .join('');
  }

  function renderGraveyards() {
    renderGraveyard(dom.graveyardMyList, dom.graveyardMyCount, state.myGraveyard);
    renderGraveyard(dom.graveyardOppList, dom.graveyardOppCount, state.opponentGraveyard);
  }

  function renderEmptySlot(slotEl, title, sub) {
    slotEl.classList.remove('is-winner');
    slotEl.innerHTML = `
      <div class="slot-empty">
        <span class="slot-empty-title">${title}</span>
        <span class="slot-empty-sub">${sub}</span>
      </div>
    `;
  }

  function renderSlotsForPlaying() {
    if (state.opponentLocked) {
      if (!dom.slotOpponent.querySelector('.ecard-flip-shell')) {
        dom.slotOpponent.innerHTML = Cards.buildFlipCardMarkup('citizen', false);
      }
      dom.oppStatusPill.textContent = '對手已蓋牌鎖定';
      dom.oppStatusPill.classList.add('is-locked');
    } else {
      renderEmptySlot(dom.slotOpponent, '對手蓋牌區', 'WAITING');
      dom.oppStatusPill.textContent = state.mode === 'multi' ? '對手思考中...' : 'AI 心理推演中...';
      dom.oppStatusPill.classList.remove('is-locked');
    }

    if (state.myLocked) {
      if (!dom.slotPlayer.querySelector('.ecard-flip-shell')) {
        dom.slotPlayer.innerHTML = Cards.buildFlipCardMarkup('citizen', false);
      }
      dom.myStatusPill.textContent = '我方已蓋牌鎖定';
      dom.myStatusPill.classList.add('is-locked');
    } else {
      renderEmptySlot(dom.slotPlayer, '我方蓋牌區', 'TAP CARD');
      dom.myStatusPill.textContent = state.selectedIndex !== null ? '已預選，請確認蓋牌' : '尚未出牌';
      dom.myStatusPill.classList.remove('is-locked');
    }

    updateClashBarForPlaying();
  }

  function updateClashBarForPlaying() {
    dom.clashBanner.className = 'clash-banner';
    if (state.myLocked) {
      dom.btnConfirmPlay.classList.add('is-hidden');
      dom.clashBanner.classList.remove('is-hidden');
      dom.clashBanner.textContent = state.opponentLocked ? '雙方已鎖定，準備翻牌！' : '已鎖定蓋牌，等待對手...';
      return;
    }

    if (state.selectedIndex !== null && state.myHand[state.selectedIndex]) {
      const cardMeta = Cards.CARD_META[state.myHand[state.selectedIndex]];
      dom.clashBanner.classList.add('is-hidden');
      dom.btnConfirmPlay.classList.remove('is-hidden');
      dom.btnConfirmPlay.textContent = `確認蓋牌（${cardMeta.name}）`;
    } else {
      dom.btnConfirmPlay.classList.add('is-hidden');
      dom.clashBanner.classList.remove('is-hidden');
      dom.clashBanner.textContent = state.opponentLocked
        ? '對手已蓋牌！請選擇你的應對卡牌'
        : '請從下方選擇一張牌蓋下';
    }
  }

  function renderPlayerHand() {
    dom.playerHand.innerHTML = '';
    const disabled = state.phase !== 'playing' || state.myLocked;

    state.myHand.forEach((cardType, idx) => {
      const btn = Cards.createHandCardElement(cardType, idx, state.myHand.length);
      btn.disabled = disabled;
      if (state.selectedIndex === idx && !disabled) {
        btn.classList.add('is-selected');
      }
      btn.addEventListener('click', () => handleHandCardTap(idx));
      dom.playerHand.appendChild(btn);
    });

    if (disabled) {
      dom.handHintText.textContent = state.myLocked ? '已蓋牌鎖定，等待同步翻牌' : '回合結算中...';
    } else if (state.selectedIndex !== null) {
      dom.handHintText.textContent = '再次點擊同一張牌，或點擊上方「確認蓋牌」立即鎖定';
    } else {
      dom.handHintText.textContent = '點擊卡牌浮起預選，再次點擊或按「確認蓋牌」即鎖定出牌';
    }
  }

  function renderAllBattleUI() {
    renderHud();
    renderOpponentPips();
    renderGraveyards();
    if (state.phase === 'playing') {
      renderSlotsForPlaying();
    }
    renderPlayerHand();
  }

  // ==================== 15-Second Countdown Timer ====================
  function stopTurnTimer() {
    if (state.timerRafId) {
      cancelAnimationFrame(state.timerRafId);
      state.timerRafId = null;
    }
    state.lastDangerSec = null;
    dom.timerFill.classList.remove('is-danger');
    dom.timerSeconds.classList.remove('is-danger');
  }

  function startTurnTimer(deadlineMs) {
    stopTurnTimer();
    state.turnDeadline = deadlineMs;

    const tick = () => {
      if (state.phase !== 'playing' || !state.turnDeadline) {
        return;
      }
      const adjustedNow = Date.now() + state.serverClockOffset;
      const remainMs = Math.max(0, state.turnDeadline - adjustedNow);
      const ratio = Math.max(0, Math.min(1, remainMs / TURN_DURATION_MS));
      const secFloat = remainMs / 1000;

      dom.timerFill.style.width = `${(ratio * 100).toFixed(2)}%`;
      dom.timerSeconds.textContent = `${secFloat.toFixed(1)}s`;

      const ceilSec = Math.ceil(secFloat);
      const isDanger = remainMs > 0 && remainMs <= 5000;
      dom.timerFill.classList.toggle('is-danger', isDanger);
      dom.timerSeconds.classList.toggle('is-danger', isDanger);

      if (isDanger && ceilSec !== state.lastDangerSec && ceilSec >= 1 && ceilSec <= 5) {
        state.lastDangerSec = ceilSec;
        Audio.play('tick');
      }

      if (remainMs <= 0) {
        if (state.mode === 'single' && !state.myLocked) {
          handleSinglePlayerTimeout();
        }
        return;
      }

      state.timerRafId = requestAnimationFrame(tick);
    };

    state.timerRafId = requestAnimationFrame(tick);
  }

  // ==================== Two-Step Card Selection & Locking ====================
  function handleHandCardTap(index) {
    Audio.unlock();
    if (state.phase !== 'playing' || state.myLocked) return;
    if (index < 0 || index >= state.myHand.length) return;

    if (state.selectedIndex === index) {
      // Second tap on the same lifted card -> confirm lock immediately
      confirmSelectedCard();
      return;
    }

    // First tap -> lift 16px and reveal "確認蓋牌"
    state.selectedIndex = index;
    Audio.play('select');
    renderPlayerHand();
    renderSlotsForPlaying();
  }

  function confirmSelectedCard() {
    Audio.unlock();
    if (state.phase !== 'playing' || state.myLocked) return;
    if (state.selectedIndex === null) return;

    const cardType = state.myHand[state.selectedIndex];
    if (!cardType) return;

    if (state.mode === 'single') {
      lockSinglePlayerCard(state.selectedIndex);
    } else if (state.mode === 'multi') {
      // Optimistically disable until server SELF_LOCKED returns
      state.myLocked = true;
      state.selectedIndex = null;
      Audio.play('lock');
      Net.playCard(cardType);
      renderSlotsForPlaying();
      renderPlayerHand();
    }
  }

  // ==================== Single-Player Match Flow ====================
  function startSinglePlayerMatch() {
    Audio.unlock();
    Audio.setBgmUrgent(false);
    Audio.playBgm('battle');
    clearAllTimers();
    Net.disconnect();

    const playerStartsEmperor = Math.random() < 0.5;
    state.mode = 'single';
    state.roomCode = null;
    state.serverClockOffset = 0;
    state.gameNumber = 1;
    state.turnNumber = 1;
    state.myRole = playerStartsEmperor ? 'emperor' : 'slave';
    state.opponentRole = playerStartsEmperor ? 'slave' : 'emperor';
    state.myScore = 0;
    state.opponentScore = 0;
    state.stats = { wins: 0, losses: 0, draws: 0, slaveUpsets: 0, emperorWins: 0 };

    dom.swapOverlay.classList.add('is-hidden');
    switchView('battle');
    beginSingleGame();
  }

  function beginSingleGame() {
    state.turnNumber = 1;
    state.myHand = buildHandForRole(state.myRole);
    state.opponentHand = buildHandForRole(state.opponentRole);
    state.opponentHandCount = state.opponentHand.length;
    state.myGraveyard = [];
    state.opponentGraveyard = [];
    // 第 10～12 局決勝局動態加速至 1.06
    Audio.setBgmUrgent(state.gameNumber >= 10);
    beginSingleTurn();
  }

  function beginSingleTurn() {
    state.phase = 'playing';
    state.selectedIndex = null;
    state.myLocked = false;
    state.opponentLocked = false;
    state.myLockedCard = null;
    state.opponentLockedCard = null;

    renderAllBattleUI();
    startTurnTimer(Date.now() + TURN_DURATION_MS);

    // Schedule AI psychological decision (0.8s ~ 2.2s)
    state.aiMoveHandle = AI.scheduleMove(
      {
        hand: state.opponentHand,
        role: state.opponentRole,
        turnNumber: state.turnNumber,
        aiScore: state.opponentScore,
        playerScore: state.myScore,
        gameNumber: state.gameNumber,
      },
      (chosenCard) => {
        if (state.phase !== 'playing' || state.opponentLocked) return;
        const idx = state.opponentHand.indexOf(chosenCard);
        if (idx !== -1) {
          state.opponentHand.splice(idx, 1);
        }
        state.opponentLockedCard = chosenCard;
        state.opponentLocked = true;
        state.opponentHandCount = state.opponentHand.length;
        Audio.play('lock');
        renderOpponentPips();
        renderSlotsForPlaying();
        checkSingleBothLocked();
      }
    );
  }

  function lockSinglePlayerCard(index) {
    const [card] = state.myHand.splice(index, 1);
    state.myLockedCard = card;
    state.myLocked = true;
    state.selectedIndex = null;
    Audio.play('lock');
    renderSlotsForPlaying();
    renderPlayerHand();
    checkSingleBothLocked();
  }

  function handleSinglePlayerTimeout() {
    if (state.phase !== 'playing' || state.myLocked) return;
    if (state.myHand.length === 0) return;
    const randIdx = Math.floor(Math.random() * state.myHand.length);
    showToast('時間到！系統已自動隨機蓋牌');
    lockSinglePlayerCard(randIdx);
  }

  function checkSingleBothLocked() {
    if (!state.myLocked || !state.opponentLocked) return;

    stopTurnTimer();
    if (state.aiMoveHandle) {
      state.aiMoveHandle.cancel();
      state.aiMoveHandle = null;
    }

    state.phase = 'revealing';
    const myCard = state.myLockedCard;
    const oppCard = state.opponentLockedCard;

    const emperorCard = state.myRole === 'emperor' ? myCard : oppCard;
    const slaveCard = state.myRole === 'slave' ? myCard : oppCard;
    const clash = resolveClashLocal(emperorCard, slaveCard);

    let winner = 'draw';
    if (clash.winnerRole === 'draw') {
      state.myGraveyard.push('citizen');
      state.opponentGraveyard.push('citizen');
      state.stats.draws += 1;
    } else {
      winner = clash.winnerRole === state.myRole ? 'me' : 'opponent';
      if (winner === 'me') {
        state.myScore += clash.points;
        state.stats.wins += 1;
        if (clash.isSlaveUpset) state.stats.slaveUpsets += 1;
        else state.stats.emperorWins += 1;
      } else {
        state.opponentScore += clash.points;
        state.stats.losses += 1;
      }
    }

    const swapUpcoming = winner !== 'draw' && state.gameNumber < TOTAL_GAMES && state.gameNumber % SWAP_INTERVAL === 0;

    triggerRevealAnimation({
      myCard,
      opponentCard: oppCard,
      winner,
      winnerRole: clash.winnerRole,
      points: clash.points,
      isSlaveUpset: clash.isSlaveUpset,
    });

    scheduleTimeout(() => {
      if (state.mode !== 'single') return;

      if (winner === 'draw') {
        state.turnNumber += 1;
        beginSingleTurn();
        return;
      }

      if (state.gameNumber >= TOTAL_GAMES) {
        const finalWinner = state.myScore > state.opponentScore ? 'me' : state.myScore < state.opponentScore ? 'opponent' : 'draw';
        showResultScreen({
          winner: finalWinner,
          reason: 'completed',
          myScore: state.myScore,
          opponentScore: state.opponentScore,
          stats: state.stats,
        });
        return;
      }

      state.gameNumber += 1;
      if (swapUpcoming) {
        const prevRole = state.myRole;
        state.myRole = state.opponentRole;
        state.opponentRole = prevRole;
        showSwapBanner(state.myRole, () => {
          beginSingleGame();
        });
      } else {
        beginSingleGame();
      }
    }, REVEAL_PAUSE_MS);
  }

  // ==================== Shared Reveal & Swap Animation ====================
  function triggerRevealAnimation({ myCard, opponentCard, winner, winnerRole, points, isSlaveUpset }) {
    dom.btnConfirmPlay.classList.add('is-hidden');
    dom.clashBanner.classList.remove('is-hidden');

    // Mount both cards face-down first, then trigger synchronized rotateY(180deg) flip
    dom.slotOpponent.classList.remove('is-winner');
    dom.slotPlayer.classList.remove('is-winner');
    dom.slotOpponent.innerHTML = Cards.buildFlipCardMarkup(opponentCard, false);
    dom.slotPlayer.innerHTML = Cards.buildFlipCardMarkup(myCard, false);

    dom.oppStatusPill.textContent = '同步翻牌！';
    dom.myStatusPill.textContent = '同步翻牌！';
    dom.clashBanner.className = 'clash-banner';
    dom.clashBanner.textContent = '揭曉手牌...';

    // Force layout flush so CSS transition runs smoothly
    void dom.slotOpponent.offsetWidth;

    scheduleTimeout(() => {
      const oppFlip = dom.slotOpponent.querySelector('.ecard-flip-shell');
      const myFlip = dom.slotPlayer.querySelector('.ecard-flip-shell');
      if (oppFlip) oppFlip.classList.add('is-flipped');
      if (myFlip) myFlip.classList.add('is-flipped');
      Audio.play('flip');

      // Show verdict right as cards finish flipping
      scheduleTimeout(() => {
        renderHud();
        renderGraveyards();

        if (winner === 'draw') {
          dom.clashBanner.className = 'clash-banner verdict-draw';
          dom.clashBanner.textContent = '平手！平民牌消耗，進入下一回合';
          dom.oppStatusPill.textContent = '平民（平手）';
          dom.myStatusPill.textContent = '平民（平手）';
          Audio.play('draw');
        } else if (winner === 'me') {
          dom.slotPlayer.classList.add('is-winner');
          if (isSlaveUpset) {
            dom.clashBanner.className = 'clash-banner verdict-slave';
            dom.clashBanner.textContent = `奴隸下剋上成功！我方奪得 +${points} 分`;
            Audio.play('win_slave');
          } else {
            dom.clashBanner.className = 'clash-banner verdict-emperor';
            dom.clashBanner.textContent = `本局獲勝！我方獲得 +${points} 分`;
            Audio.play('win_normal');
          }
          dom.myStatusPill.textContent = `勝出 (+${points})`;
          dom.oppStatusPill.textContent = '落敗';
        } else {
          dom.slotOpponent.classList.add('is-winner');
          if (isSlaveUpset) {
            dom.clashBanner.className = 'clash-banner verdict-slave';
            dom.clashBanner.textContent = `慘遭奴隸下剋上！對手奪得 +${points} 分`;
          } else {
            dom.clashBanner.className = 'clash-banner verdict-lose';
            dom.clashBanner.textContent = `本局落敗，對手獲得 +${points} 分`;
          }
          dom.oppStatusPill.textContent = `勝出 (+${points})`;
          dom.myStatusPill.textContent = '落敗';
          Audio.play('lose');
        }
      }, 420);
    }, 120);
  }

  function showSwapBanner(nextMyRole, onDone) {
    state.phase = 'swapping';
    const roleName = nextMyRole === 'emperor' ? '皇帝方（勝得 1 分）' : '奴隸方（下剋上得 5 分）';
    dom.swapDetail.textContent = `接下來 3 局，你將執掌${roleName}`;
    dom.swapOverlay.classList.remove('is-hidden');
    Audio.play('swap');

    scheduleTimeout(() => {
      dom.swapOverlay.classList.add('is-hidden');
      if (onDone) onDone();
    }, SWAP_BANNER_MS);
  }

  // ==================== Result Screen ====================
  function showResultScreen({ winner, reason, myScore, opponentScore, stats, rematchVotes }) {
    clearAllTimers();
    state.phase = 'finished';
    Audio.setBgmUrgent(false);
    Audio.playBgm('lobby');

    dom.resultMyScore.textContent = String(myScore);
    dom.resultOppScore.textContent = String(opponentScore);
    dom.statWins.textContent = String(stats.wins || 0);
    dom.statDraws.textContent = String(stats.draws || 0);
    dom.statSlaveUpsets.textContent = String(stats.slaveUpsets || 0);

    dom.resultVerdict.className = 'result-verdict';
    if (winner === 'me') {
      dom.resultBadge.textContent = 'VICTORY';
      dom.resultVerdict.textContent = '最終勝利';
      dom.resultVerdict.classList.add('is-win');
    } else if (winner === 'opponent') {
      dom.resultBadge.textContent = 'DEFEAT';
      dom.resultVerdict.textContent = '對決敗北';
      dom.resultVerdict.classList.add('is-lose');
    } else {
      dom.resultBadge.textContent = 'DRAW';
      dom.resultVerdict.textContent = '勢均力敵・平局';
      dom.resultVerdict.classList.add('is-draw');
    }

    if (reason === 'surrender') {
      dom.resultReason.textContent = winner === 'me' ? '對手已投降認輸' : '你已主動投降結束對戰';
    } else if (reason === 'disconnect') {
      dom.resultReason.textContent = winner === 'me' ? '對手連線中斷，判定你獲勝' : '連線中斷，對戰提前結束';
    } else {
      dom.resultReason.textContent = '已完成全部 12 局心理博弈對決';
    }

    dom.btnRematch.disabled = false;
    dom.btnRematch.textContent = '再戰一局';
    dom.resultRematchNote.classList.add('is-hidden');

    if (state.mode === 'multi' && rematchVotes) {
      if (rematchVotes.my && !rematchVotes.opponent) {
        dom.btnRematch.disabled = true;
        dom.btnRematch.textContent = '等待對手同意...';
        dom.resultRematchNote.textContent = '已送出再戰邀請，等待對手確認';
        dom.resultRematchNote.classList.remove('is-hidden');
      } else if (!rematchVotes.my && rematchVotes.opponent) {
        dom.resultRematchNote.textContent = '對手發起了「再戰一局」邀請！';
        dom.resultRematchNote.classList.remove('is-hidden');
      }
    }

    switchView('result');
  }

  // ==================== Multiplayer Flow (Cloudflare DO) ====================
  function showMpError(msg) {
    if (!msg) {
      dom.mpErrorMsg.classList.add('is-hidden');
      dom.mpErrorMsg.textContent = '';
      return;
    }
    dom.mpErrorMsg.textContent = msg;
    dom.mpErrorMsg.classList.remove('is-hidden');
  }

  function showMpPanel(panel) {
    dom.mpPanelLobby.classList.toggle('is-hidden', panel !== 'lobby');
    dom.mpPanelWaiting.classList.toggle('is-hidden', panel !== 'waiting');
    dom.mpPanelInvite.classList.toggle('is-hidden', panel !== 'invite');
  }

  function openMultiplayerLobby() {
    showMpError('');
    showMpPanel('lobby');
    dom.inputRoomCode.value = '';
    openModal(dom.modalMultiplayer);
  }

  function openInviteConfirmModal(code) {
    state.pendingInviteCode = code;
    dom.inviteRoomCode.textContent = code;
    showMpError('');
    showMpPanel('invite');
    openModal(dom.modalMultiplayer);
  }

  async function handleCreateRoom() {
    Audio.unlock();
    showMpError('');
    dom.btnCreateRoom.disabled = true;
    dom.btnCreateRoom.textContent = '建立中...';

    try {
      const code = await Net.requestNewRoomCode();
      state.mode = 'multi';
      state.roomCode = code;
      dom.displayRoomCode.textContent = code;
      const inviteUrl = `${window.location.origin}${window.location.pathname}?room=${code}`;
      dom.inputInviteLink.value = inviteUrl;
      showMpPanel('waiting');
      Net.connect(code, 'create');
    } finally {
      dom.btnCreateRoom.disabled = false;
      dom.btnCreateRoom.textContent = '產生 4 碼房號並建立房間';
    }
  }

  function handleJoinRoom(code) {
    Audio.unlock();
    const normalized = String(code || '').trim().toUpperCase();
    if (!/^[A-Z0-9]{4}$/.test(normalized)) {
      showMpError('請輸入 4 碼英數字房號（例如 A7K9）。');
      return;
    }
    showMpError('');
    state.mode = 'multi';
    state.roomCode = normalized;
    Net.connect(normalized, 'join');
  }

  function bindNetworkEvents() {
    Net.on('open', () => {
      showMpError('');
    });

    Net.on('error', ({ message }) => {
      showMpError(message || '連線發生錯誤');
      if (state.phase === 'waiting' || !dom.modalMultiplayer.classList.contains('is-hidden')) {
        showMpPanel('lobby');
      } else {
        showToast(message || '連線發生錯誤');
      }
    });

    Net.on('close', () => {
      if (state.mode === 'multi' && state.phase !== 'finished' && state.phase !== 'idle') {
        showToast('與伺服器的連線已中斷');
      }
    });

    Net.on('message', (msg) => {
      if (!msg || !msg.type) return;

      if (msg.type === 'ERROR') {
        showMpError(`伺服器回報錯誤：${msg.code}`);
        return;
      }

      if (msg.type === 'SELF_LOCKED') {
        state.myLocked = true;
        state.selectedIndex = null;
        if (Array.isArray(msg.myHand)) {
          state.myHand = msg.myHand;
        }
        renderSlotsForPlaying();
        renderPlayerHand();
        return;
      }

      if (msg.type === 'OPPONENT_LOCKED') {
        state.opponentLocked = true;
        state.opponentHandCount = Math.max(0, state.opponentHandCount - 1);
        Audio.play('lock');
        renderOpponentPips();
        renderSlotsForPlaying();
        return;
      }

      if (msg.type === 'OPPONENT_DISCONNECTED') {
        showToast('對手暫時斷線，等待重新連線中...');
        return;
      }

      if (msg.type === 'OPPONENT_LEFT') {
        if (state.phase === 'finished') {
          dom.resultRematchNote.textContent = '對手已離開房間';
          dom.resultRematchNote.classList.remove('is-hidden');
          dom.btnRematch.disabled = true;
        }
        return;
      }

      if (msg.type === 'REVEAL') {
        stopTurnTimer();
        state.phase = 'revealing';
        state.myScore = msg.myScore;
        state.opponentScore = msg.opponentScore;
        state.myHand = msg.myHand || state.myHand;
        state.opponentHandCount = typeof msg.opponentHandCount === 'number' ? msg.opponentHandCount : state.opponentHandCount;
        state.myGraveyard = msg.myGraveyard || [];
        state.opponentGraveyard = msg.opponentGraveyard || [];

        if (msg.timedOutMe) {
          showToast('時間到！伺服器已自動為你蓋牌');
        }

        triggerRevealAnimation({
          myCard: msg.myCard,
          opponentCard: msg.opponentCard,
          winner: msg.winner,
          winnerRole: msg.winnerRole,
          points: msg.points,
          isSlaveUpset: msg.isSlaveUpset,
        });

        if (msg.swapUpcoming) {
          const upcomingRole = state.myRole === 'emperor' ? 'slave' : 'emperor';
          scheduleTimeout(() => {
            if (state.mode === 'multi' && state.phase === 'revealing') {
              showSwapBanner(upcomingRole);
            }
          }, REVEAL_PAUSE_MS);
        }
        return;
      }

      if (msg.type === 'STATE_SYNC') {
        if (msg.serverNow) {
          state.serverClockOffset = msg.serverNow - Date.now();
        }
        state.roomCode = msg.roomCode || state.roomCode;
        state.gameNumber = msg.gameNumber || 1;
        state.turnNumber = msg.turnNumber || 1;
        state.myRole = msg.myRole || 'emperor';
        state.opponentRole = msg.opponentRole || 'slave';
        state.myScore = msg.myScore || 0;
        state.opponentScore = msg.opponentScore || 0;
        state.myHand = msg.myHand || [];
        state.opponentHandCount = typeof msg.opponentHandCount === 'number' ? msg.opponentHandCount : 5;
        state.myGraveyard = msg.myGraveyard || [];
        state.opponentGraveyard = msg.opponentGraveyard || [];
        state.myLocked = Boolean(msg.myLocked);
        state.opponentLocked = Boolean(msg.opponentLocked);
        if (msg.stats && msg.stats.my) {
          state.stats = msg.stats.my;
        }

        if (msg.status === 'waiting') {
          state.phase = 'waiting';
          dom.displayRoomCode.textContent = state.roomCode;
          showMpPanel('waiting');
          Audio.setBgmUrgent(false);
          Audio.playBgm('lobby');
          return;
        }

        if (msg.status === 'playing') {
          closeModal(dom.modalMultiplayer);
          dom.swapOverlay.classList.add('is-hidden');
          Audio.playBgm('battle');
          Audio.setBgmUrgent(state.gameNumber >= 10);
          clearAllTimers();
          state.phase = 'playing';
          state.selectedIndex = null;
          switchView('battle');
          renderAllBattleUI();
          if (msg.turnDeadline) {
            startTurnTimer(msg.turnDeadline);
          }
          return;
        }

        if (msg.status === 'finished') {
          closeModal(dom.modalMultiplayer);
          dom.swapOverlay.classList.add('is-hidden');
          showResultScreen({
            winner: msg.winner,
            reason: msg.finishReason || 'completed',
            myScore: state.myScore,
            opponentScore: state.opponentScore,
            stats: state.stats,
            rematchVotes: msg.rematchVotes,
          });
        }
      }
    });
  }

  // ==================== Settings & PWA ====================
  function initSettingsUi() {
    const settings = Audio.getSettings();
    const bgmPct = Math.round(settings.bgmVolume * 100);
    const sfxPct = Math.round(settings.sfxVolume * 100);

    dom.sliderBgm.value = String(bgmPct);
    dom.valBgm.textContent = `${bgmPct}%`;
    dom.sliderSfx.value = String(sfxPct);
    dom.valSfx.textContent = `${sfxPct}%`;

    try {
      const saved = JSON.parse(localStorage.getItem(SETTINGS_KEY) || '{}');
      if (saved.serverUrl) {
        dom.inputServerUrl.value = saved.serverUrl;
      }
    } catch (_) {}

    dom.sliderBgm.addEventListener('input', (e) => {
      Audio.unlock();
      const val = Number(e.target.value);
      dom.valBgm.textContent = `${val}%`;
      Audio.setBgmVolume(val / 100);
    });

    dom.sliderSfx.addEventListener('input', (e) => {
      Audio.unlock();
      const val = Number(e.target.value);
      dom.valSfx.textContent = `${val}%`;
      Audio.setSfxVolume(val / 100);
    });

    dom.sliderSfx.addEventListener('change', () => {
      Audio.play('select');
    });

    dom.inputServerUrl.addEventListener('change', (e) => {
      const clean = e.target.value.trim().replace(/\/+$/, '');
      e.target.value = clean;
      try {
        const existing = JSON.parse(localStorage.getItem(SETTINGS_KEY) || '{}');
        localStorage.setItem(SETTINGS_KEY, JSON.stringify({ ...existing, serverUrl: clean }));
        showToast(clean ? '已儲存連線伺服器位址' : '已重設為同源連線伺服器');
      } catch (_) {}
    });
  }

  function initPwaInstall() {
    const isStandalone =
      (window.matchMedia && window.matchMedia('(display-mode: standalone)').matches) ||
      window.navigator.standalone === true;

    const markInstalled = () => {
      dom.btnInstallPwa.disabled = true;
      if (dom.btnInstallPwaLabel) {
        dom.btnInstallPwaLabel.textContent = '已安裝遊戲 App';
      }
    };

    if (isStandalone) {
      markInstalled();
    }

    window.addEventListener('beforeinstallprompt', (e) => {
      e.preventDefault();
      state.deferredInstallPrompt = e;
      dom.btnInstallPwa.disabled = false;
      if (dom.btnInstallPwaLabel) {
        dom.btnInstallPwaLabel.textContent = '安裝遊戲 App';
      }
    });

    window.addEventListener('appinstalled', () => {
      state.deferredInstallPrompt = null;
      markInstalled();
      showToast('《皇帝牌》已成功安裝至主畫面！');
    });

    dom.btnInstallPwa.addEventListener('click', async () => {
      if (state.deferredInstallPrompt) {
        state.deferredInstallPrompt.prompt();
        try {
          const choice = await state.deferredInstallPrompt.userChoice;
          if (choice && choice.outcome === 'accepted') {
            markInstalled();
          }
        } catch (_) {}
        state.deferredInstallPrompt = null;
        return;
      }
      showToast('請點擊瀏覽器選單的「加入主畫面」或「安裝應用程式」');
    });
  }

  function initFirstInteractionAudio() {
    // iOS Safari：於首次 touchend 同步喚醒硬體音訊管線（此時不啟動任何 BGM，由後續 click 決定大廳或對戰曲）
    const onFirstTouchUnlock = () => {
      window.removeEventListener('touchend', onFirstTouchUnlock, true);
      if (typeof Audio.prepareIosAudio === 'function') {
        Audio.prepareIosAudio();
      }
    };
    window.addEventListener('touchend', onFirstTouchUnlock, { capture: true, passive: true });

    // 若使用者切換 App 或鎖定螢幕導致 iOS AudioContext 被中斷，下次觸碰或切回前景時自動恢復
    const resumeIfInterrupted = () => {
      if (Audio.hasUserInteracted && Audio.ctx && Audio.ctx.state !== 'running') {
        Audio.prepareIosAudio();
      }
    };
    window.addEventListener('touchend', resumeIfInterrupted, { capture: true, passive: true });
    window.addEventListener('click', resumeIfInterrupted, { capture: true, passive: true });
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') {
        resumeIfInterrupted();
      }
    });

    const onFirstButtonClick = (e) => {
      const targetEl = e && e.target
        ? (e.target instanceof Element ? e.target : e.target.parentElement)
        : null;

      // 若點選「單人對決」或已進入對戰／已指定曲目，由該流程直接播對戰曲，不觸發大廳曲
      if (state.phase === 'playing' || Audio.desiredTrack) {
        window.removeEventListener('click', onFirstButtonClick);
        return;
      }

      if (!targetEl) return;
      const btn = targetEl.closest('button');
      if (!btn) return;

      if (btn.id === 'btn-single-play' || btn.id === 'btn-confirm-invite-join') {
        window.removeEventListener('click', onFirstButtonClick);
        return;
      }

      // 首次點擊其他按鈕（雙人連線、規則、系統設定等）：解鎖音訊並播放大廳音樂
      window.removeEventListener('click', onFirstButtonClick);
      Audio.unlock();
      if (state.phase === 'idle' || state.phase === 'waiting') {
        Audio.playBgm('lobby');
      }
    };

    window.addEventListener('click', onFirstButtonClick);
  }

  function returnToHome() {
    clearAllTimers();
    Net.disconnect();
    Audio.setBgmUrgent(false);
    Audio.playBgm('lobby');
    state.mode = null;
    state.phase = 'idle';
    state.roomCode = null;
    dom.swapOverlay.classList.add('is-hidden');
    closeModal(dom.modalLeave);
    closeModal(dom.modalMultiplayer);
    switchView('home');
  }

  function checkInviteUrlParam() {
    const params = new URLSearchParams(window.location.search);
    const room = params.get('room');
    if (room && /^[A-Za-z0-9]{4}$/.test(room.trim())) {
      openInviteConfirmModal(room.trim().toUpperCase());
    }
  }

  // ==================== Event Bindings ====================
  function bindEvents() {
    // Home actions
    dom.btnSinglePlay.addEventListener('click', startSinglePlayerMatch);
    dom.btnMultiplayer.addEventListener('click', openMultiplayerLobby);
    dom.btnRules.addEventListener('click', () => openModal(dom.modalRules));
    dom.btnSettingsHome.addEventListener('click', () => openModal(dom.modalSettings));

    // Battle actions
    dom.btnSettingsBattle.addEventListener('click', () => openModal(dom.modalSettings));
    dom.btnLeaveBattle.addEventListener('click', () => {
      dom.leaveModalDesc.textContent = state.mode === 'multi'
        ? '現在離開將視為投降並結束雙人連線對戰，確定要離開嗎？'
        : '確定要中止目前單人對決並返回首頁嗎？';
      openModal(dom.modalLeave);
    });
    dom.btnConfirmLeave.addEventListener('click', () => {
      if (state.mode === 'multi') {
        Net.surrender();
      }
      returnToHome();
    });
    dom.btnConfirmPlay.addEventListener('click', confirmSelectedCard);

    // Result actions
    dom.btnRematch.addEventListener('click', () => {
      Audio.unlock();
      if (state.mode === 'single') {
        startSinglePlayerMatch();
      } else if (state.mode === 'multi') {
        dom.btnRematch.disabled = true;
        dom.btnRematch.textContent = '等待對手同意...';
        Net.requestRematch();
      }
    });
    dom.btnBackHome.addEventListener('click', returnToHome);

    // Multiplayer modal actions
    dom.btnCreateRoom.addEventListener('click', handleCreateRoom);
    dom.formJoinRoom.addEventListener('submit', (e) => {
      e.preventDefault();
      handleJoinRoom(dom.inputRoomCode.value);
    });
    dom.inputRoomCode.addEventListener('input', (e) => {
      e.target.value = e.target.value.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 4);
    });
    dom.btnCopyInvite.addEventListener('click', async () => {
      const link = dom.inputInviteLink.value;
      try {
        await navigator.clipboard.writeText(link);
        showToast('已複製房間邀請連結！');
      } catch (_) {
        dom.inputInviteLink.select();
        document.execCommand('copy');
        showToast('已複製房間邀請連結！');
      }
    });
    dom.btnCancelRoom.addEventListener('click', () => {
      Net.disconnect();
      state.mode = null;
      state.phase = 'idle';
      state.roomCode = null;
      showMpPanel('lobby');
    });
    dom.btnConfirmInviteJoin.addEventListener('click', () => {
      if (state.pendingInviteCode) {
        // Clear ?room= from address bar cleanly without reload
        try {
          const cleanUrl = `${window.location.origin}${window.location.pathname}`;
          window.history.replaceState({}, '', cleanUrl);
        } catch (_) {}
        handleJoinRoom(state.pendingInviteCode);
      }
    });
    dom.btnDeclineInvite.addEventListener('click', () => {
      state.pendingInviteCode = null;
      closeModal(dom.modalMultiplayer);
    });

    // Modal close buttons & backdrop clicks
    document.querySelectorAll('[data-close-modal]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const targetId = btn.getAttribute('data-close-modal');
        const modal = $(targetId);
        if (modal === dom.modalMultiplayer && state.phase === 'waiting') {
          Net.disconnect();
          state.mode = null;
          state.phase = 'idle';
        }
        if (modal) closeModal(modal);
      });
    });

    [dom.modalMultiplayer, dom.modalRules, dom.modalSettings, dom.modalLeave].forEach((backdrop) => {
      backdrop.addEventListener('click', (e) => {
        if (e.target === backdrop) {
          if (backdrop === dom.modalMultiplayer && state.phase === 'waiting') {
            Net.disconnect();
            state.mode = null;
            state.phase = 'idle';
          }
          closeModal(backdrop);
        }
      });
    });

    // Keyboard shortcuts for desktop play (1~5 select card, Enter/Space confirm, Escape close modal)
    window.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        [dom.modalRules, dom.modalSettings, dom.modalLeave].forEach((m) => closeModal(m));
        if (!dom.modalMultiplayer.classList.contains('is-hidden') && state.phase !== 'waiting') {
          closeModal(dom.modalMultiplayer);
        }
        return;
      }

      if (state.phase === 'playing' && !state.myLocked && dom.viewBattle.classList.contains('is-active')) {
        if (e.key >= '1' && e.key <= '5') {
          const idx = Number(e.key) - 1;
          if (idx < state.myHand.length) {
            handleHandCardTap(idx);
          }
        } else if ((e.key === 'Enter' || e.key === ' ') && state.selectedIndex !== null) {
          e.preventDefault();
          confirmSelectedCard();
        }
      }
    });
  }

  // ==================== Bootstrap ====================
  function init() {
    initSettingsUi();
    initPwaInstall();
    initFirstInteractionAudio();
    bindNetworkEvents();
    bindEvents();
    checkInviteUrlParam();
  }

  init();
})();
