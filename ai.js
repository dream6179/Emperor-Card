/**
 * 《皇帝牌》單人心理戰 AI 模組 (ai.js)
 *
 * 升級版心理博弈引擎（對外介面與 app.js 完全相容）：
 * 1. 隱藏性格池（每場 12 局於 gameNumber === 1 && turnNumber === 1 隨機抽選，不對外顯示）：
 *    - cautious（老謀深算型）：前兩回合王牌機率極低（≤ 6%），中後期才加壓；滿手 5 張時偶爾秒出平民詐唬。
 *    - aggressive（瘋狗奇襲型）：執掌奴隸方時第 1～2 回合直出奴隸機率大幅提高（35%～42%），整體節奏偏快。
 *    - adaptive（慣性讀心型）：追蹤本場前幾局結束回合數，針對快攻型玩家提高前期抓人權重，
 *      針對憋牌型玩家則前兩回合純出平民、第 3 回合提早搶攻。
 * 2. 出牌速度與心理意圖連動（800ms ～ 2200ms）：
 *    - scheduleMove 先決定出牌與意圖（probe / trump / bluff），再對應計算出牌延遲，
 *      讓停頓長短成為玩家可推敲的心理線索。
 */

(function (global) {
  'use strict';

  const MIN_THINK_MS = 800;
  const MAX_THINK_MS = 2200;
  const PERSONAS = ['cautious', 'aggressive', 'adaptive'];

  // 單場 12 局內部心理記憶（不對外揭露）
  const matchMemory = {
    persona: PERSONAS[Math.floor(Math.random() * PERSONAS.length)],
    lastGameNumber: 0,
    lastTurnNumber: 0,
    gameEndTurns: [],
  };

  function clamp(value, min, max) {
    return Math.max(min, Math.min(max, value));
  }

  function randBetween(min, max) {
    return Math.round(clamp(min + Math.random() * (max - min), MIN_THINK_MS, MAX_THINK_MS));
  }

  function pickRandomPersona() {
    return PERSONAS[Math.floor(Math.random() * PERSONAS.length)];
  }

  /**
   * 同步本場對戰進度與前局結束回合紀錄
   */
  function syncMatchMemory(gameNumber, turnNumber) {
    const g = Number.isFinite(gameNumber) ? gameNumber : 1;
    const t = Number.isFinite(turnNumber) ? turnNumber : 1;

    // 偵測新對局開始（第 1 局第 1 回合）：重置記憶並隨機抽選本場隱藏性格
    if (g === 1 && t === 1) {
      matchMemory.persona = pickRandomPersona();
      matchMemory.lastGameNumber = 1;
      matchMemory.lastTurnNumber = 1;
      matchMemory.gameEndTurns = [];
      return;
    }

    // 進入下一局：記錄上一局是在第幾回合分出勝負
    if (g > matchMemory.lastGameNumber && matchMemory.lastGameNumber > 0) {
      const endedTurn = clamp(matchMemory.lastTurnNumber || 1, 1, 5);
      matchMemory.gameEndTurns.push(endedTurn);
      matchMemory.lastGameNumber = g;
      matchMemory.lastTurnNumber = t;
      return;
    }

    // 同局推進回合
    if (g === matchMemory.lastGameNumber && t > matchMemory.lastTurnNumber) {
      matchMemory.lastTurnNumber = t;
    } else if (matchMemory.lastGameNumber === 0) {
      matchMemory.lastGameNumber = g;
      matchMemory.lastTurnNumber = t;
    }
  }

  /**
   * 推算玩家本場的出牌慣性：'rush'（快攻型）| 'stall'（憋牌型）| 'neutral'
   */
  function inferPlayerStyle() {
    const history = matchMemory.gameEndTurns;
    if (history.length < 2) {
      return 'neutral';
    }

    let earlyCount = 0;
    let lateCount = 0;
    let sum = 0;
    for (let i = 0; i < history.length; i++) {
      const endTurn = history[i];
      sum += endTurn;
      if (endTurn <= 2) earlyCount++;
      if (endTurn >= 4) lateCount++;
    }

    const avg = sum / history.length;
    if (earlyCount / history.length >= 0.5 || avg <= 2.3) {
      return 'rush';
    }
    if (lateCount / history.length >= 0.5 || avg >= 3.6) {
      return 'stall';
    }
    return 'neutral';
  }

  /**
   * 決定本回合出牌與心理意圖（probe / trump / bluff）
   */
  function decideMove({ hand, role, turnNumber = 1, aiScore = 0, playerScore = 0, gameNumber = 1 } = {}) {
    syncMatchMemory(gameNumber, turnNumber);

    const persona = matchMemory.persona;
    const trump = role === 'emperor' ? 'emperor' : 'slave';

    if (!Array.isArray(hand) || hand.length === 0) {
      return { card: 'citizen', intent: 'probe', persona, playerStyle: 'neutral' };
    }

    if (hand.length === 1) {
      const onlyCard = hand[0];
      return {
        card: onlyCard,
        intent: onlyCard === trump ? 'trump' : 'probe',
        persona,
        playerStyle: inferPlayerStyle(),
      };
    }

    const hasTrump = hand.includes(trump);
    const hasCitizen = hand.includes('citizen');

    if (!hasTrump) {
      return { card: 'citizen', intent: 'probe', persona, playerStyle: inferPlayerStyle() };
    }
    if (!hasCitizen) {
      return { card: trump, intent: 'trump', persona, playerStyle: inferPlayerStyle() };
    }

    const remaining = hand.length;
    const scoreDiff = aiScore - playerScore;
    const playerStyle = inferPlayerStyle();
    let trumpProb = 0.2;

    if (persona === 'cautious') {
      // 老謀深算型：前兩回合王牌權重極低 (≤ 6%)，中後期才逐步加壓
      if (turnNumber <= 2) {
        const baseEarly = turnNumber === 1 ? 0.03 : 0.05;
        trumpProb = clamp(baseEarly + (Math.random() - 0.5) * 0.02, 0.01, 0.06);
      } else {
        const lateCurve = role === 'emperor'
          ? { 3: 0.36, 2: 0.64 }
          : { 3: 0.30, 2: 0.58 };
        trumpProb = lateCurve[remaining] ?? 0.5;
        if (role === 'slave' && scoreDiff < 0 && gameNumber >= 8) {
          trumpProb += 0.08;
        }
        trumpProb = clamp(trumpProb + (Math.random() - 0.5) * 0.06, 0.15, 0.82);
      }
    } else if (persona === 'aggressive') {
      // 瘋狗奇襲型：奴隸方第 1～2 回合直出奴隸機率拉高至 35%～42%
      if (role === 'slave' && turnNumber <= 2) {
        const baseAmbush = turnNumber === 1 ? 0.38 : 0.39;
        trumpProb = clamp(baseAmbush + (Math.random() - 0.5) * 0.06, 0.35, 0.42);
      } else {
        const aggroCurve = role === 'emperor'
          ? { 5: 0.24, 4: 0.38, 3: 0.56, 2: 0.74 }
          : { 5: 0.38, 4: 0.40, 3: 0.54, 2: 0.70 };
        trumpProb = aggroCurve[remaining] ?? 0.55;
        if (scoreDiff < 0 && gameNumber >= 7) {
          trumpProb += 0.06;
        }
        trumpProb = clamp(trumpProb + (Math.random() - 0.5) * 0.08, 0.18, 0.86);
      }
    } else {
      // adaptive（慣性讀心型）：依據前幾局結束回合推算玩家習慣
      if (playerStyle === 'rush') {
        // 玩家偏向快攻（<= 2 回合結束）：前期拉高出王牌抓人權重
        const counterRush = role === 'emperor'
          ? { 5: 0.34, 4: 0.48, 3: 0.56, 2: 0.68 }
          : { 5: 0.32, 4: 0.46, 3: 0.52, 2: 0.64 };
        trumpProb = clamp((counterRush[remaining] ?? 0.5) + (Math.random() - 0.5) * 0.06, 0.22, 0.82);
      } else if (playerStyle === 'stall') {
        // 玩家偏向憋牌（>= 4 回合結束）：前兩回合純出平民，第 3 回合提早搶攻
        if (turnNumber <= 2) {
          trumpProb = 0;
        } else if (turnNumber === 3 || remaining === 3) {
          trumpProb = role === 'emperor' ? 0.74 : 0.70;
        } else {
          trumpProb = role === 'emperor' ? 0.66 : 0.62;
        }
      } else {
        // 觀察期或玩家節奏均衡：標準漸進曲線
        const neutralCurve = role === 'emperor'
          ? { 5: 0.14, 4: 0.28, 3: 0.46, 2: 0.64 }
          : { 5: 0.12, 4: 0.24, 3: 0.42, 2: 0.58 };
        trumpProb = neutralCurve[remaining] ?? 0.5;
        if (turnNumber >= 2) {
          if (role === 'slave' && scoreDiff < 0 && gameNumber >= 7) {
            trumpProb += 0.08;
          } else if (role === 'emperor' && scoreDiff > 0 && remaining >= 3) {
            trumpProb -= 0.05;
          }
        }
        trumpProb = clamp(trumpProb + (Math.random() - 0.5) * 0.08, 0.06, 0.85);
      }
    }

    const playTrump = Math.random() < trumpProb;
    const card = playTrump ? trump : 'citizen';

    // 判定本回合心理意圖，用來驅動出牌思考速度
    let intent = playTrump ? 'trump' : 'probe';

    if (!playTrump) {
      // 老謀深算型在滿手 5 張時，偶爾刻意極快出平民假裝奇襲
      if (persona === 'cautious' && remaining === 5 && Math.random() < 0.30) {
        intent = 'bluff';
      } else if (persona === 'aggressive' && turnNumber <= 2 && Math.random() < 0.45) {
        intent = 'bluff';
      } else if (persona === 'adaptive' && playerStyle === 'stall' && turnNumber <= 2 && Math.random() < 0.25) {
        intent = 'bluff';
      }
    }

    return { card, intent, persona, playerStyle };
  }

  /**
   * 根據剩餘手牌與心理狀態計算出牌延遲 (800ms ~ 2200ms)
   * 同時相容舊版單參數呼叫 getThinkingDelayMs(remainingCount)
   */
  function getThinkingDelayMs(remainingCount, context) {
    if (remainingCount <= 1) {
      return randBetween(800, 1150);
    }

    if (!context || typeof context !== 'object') {
      return randBetween(MIN_THINK_MS, MAX_THINK_MS);
    }

    const { persona, intent, playerStyle } = context;

    // 詐唬秒蓋：800ms ~ 1100ms 製造奇襲壓迫感
    if (intent === 'bluff') {
      return randBetween(800, 1100);
    }

    if (intent === 'trump') {
      if (persona === 'cautious') {
        // 謹慎型亮王牌前明顯停頓審慎思考
        return randBetween(1700, 2200);
      }
      if (persona === 'aggressive') {
        // 瘋狗型直出王牌節奏凌厲
        return randBetween(800, 1100);
      }
      // adaptive：抓快攻時果斷快蓋，搶攻憋牌時沉穩計算
      if (playerStyle === 'rush') {
        return randBetween(900, 1300);
      }
      return randBetween(1400, 1950);
    }

    // intent === 'probe'（一般試探出平民）
    if (persona === 'cautious') {
      return randBetween(1250, 1800);
    }
    if (persona === 'aggressive') {
      return randBetween(850, 1300);
    }
    return randBetween(1050, 1650);
  }

  /**
   * 決定 AI 本回合要打出的牌（對外相容介面）
   */
  function chooseCard(params) {
    return decideMove(params).card;
  }

  /**
   * 排程 AI 出牌（先決定牌種與心理意圖，再依意圖計算延遲），回傳可取消句柄
   */
  function scheduleMove(params, onDecide) {
    const decision = decideMove(params);
    const remainingCount = params && Array.isArray(params.hand) ? params.hand.length : 5;
    const delayMs = getThinkingDelayMs(remainingCount, decision);

    const timerId = setTimeout(() => {
      onDecide(decision.card);
    }, delayMs);

    return {
      delayMs,
      cancel() {
        clearTimeout(timerId);
      },
    };
  }

  global.ECardAI = {
    chooseCard,
    getThinkingDelayMs,
    scheduleMove,
  };
})(typeof window !== 'undefined' ? window : globalThis);
