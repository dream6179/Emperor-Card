/**
 * 《皇帝牌》單人心理戰 AI 模組 (ai.js)
 *
 * 模擬 0.8s ～ 2.2s 隨機思考延遲：
 * - 第 1 回合降低直接出王牌（皇帝／奴隸）機率，先試探或佈局
 * - 隨著剩餘手牌減少，逐步提高王牌出牌權重，並依據雙方分數差微調大膽度
 */

(function (global) {
  'use strict';

  const MIN_THINK_MS = 800;
  const MAX_THINK_MS = 2200;

  /**
   * 根據當前手牌與回合狀態計算思考延遲 (800ms ~ 2200ms)
   */
  function getThinkingDelayMs(remainingCount) {
    const base = MIN_THINK_MS + Math.random() * (MAX_THINK_MS - MIN_THINK_MS);
    // 剩最後 1 張牌時略快，但仍在規格範圍 0.8s ~ 2.2s 內
    if (remainingCount <= 1) {
      return Math.round(MIN_THINK_MS + Math.random() * 450);
    }
    return Math.round(base);
  }

  /**
   * 決定 AI 本回合要打出的牌
   * @param {Object} params
   * @param {string[]} params.hand - AI 當前手牌，例如 ['emperor', 'citizen', ...]
   * @param {'emperor'|'slave'} params.role - AI 當前陣營
   * @param {number} params.turnNumber - 本局第幾回合 (1~5)
   * @param {number} params.aiScore - AI 目前積分
   * @param {number} params.playerScore - 玩家目前積分
   * @param {number} params.gameNumber - 目前第幾局 (1~12)
   * @returns {string} 決定的牌種 ('emperor' | 'slave' | 'citizen')
   */
  function chooseCard({ hand, role, turnNumber = 1, aiScore = 0, playerScore = 0, gameNumber = 1 }) {
    if (!Array.isArray(hand) || hand.length === 0) {
      return 'citizen';
    }
    if (hand.length === 1) {
      return hand[0];
    }

    const trump = role === 'emperor' ? 'emperor' : 'slave';
    const hasTrump = hand.includes(trump);
    const hasCitizen = hand.includes('citizen');

    if (!hasTrump) return 'citizen';
    if (!hasCitizen) return trump;

    // 依剩餘張數遞增的王牌基礎權重（第 1 回合壓低直接出王牌的機率）
    // 5 張（第 1 回合）: 皇帝方 12% / 奴隸方 10%
    // 4 張（第 2 回合）: 皇帝方 28% / 奴隸方 24%
    // 3 張（第 3 回合）: 皇帝方 46% / 奴隸方 42%
    // 2 張（第 4 回合）: 皇帝方 64% / 奴隸方 58%
    const emperorCurve = { 5: 0.12, 4: 0.28, 3: 0.46, 2: 0.64 };
    const slaveCurve = { 5: 0.10, 4: 0.24, 3: 0.42, 2: 0.58 };

    const curve = role === 'emperor' ? emperorCurve : slaveCurve;
    let trumpProb = curve[hand.length] ?? 0.5;

    // 若處於後期且落後分數，奴隸方稍微提高搶攻意願，皇帝方稍微更謹慎防下剋上
    const scoreDiff = aiScore - playerScore;
    if (turnNumber >= 2) {
      if (role === 'slave' && scoreDiff < 0 && gameNumber >= 7) {
        trumpProb += 0.08;
      } else if (role === 'emperor' && scoreDiff > 0 && hand.length >= 3) {
        trumpProb -= 0.05;
      }
    }

    // 加入微幅心理波動 (±4%)，避免完全可預測
    trumpProb += (Math.random() - 0.5) * 0.08;
    trumpProb = Math.max(0.06, Math.min(0.85, trumpProb));

    return Math.random() < trumpProb ? trump : 'citizen';
  }

  /**
   * 排程 AI 出牌，回傳可取消的句柄
   */
  function scheduleMove(params, onDecide) {
    const delayMs = getThinkingDelayMs(params.hand ? params.hand.length : 5);
    const timerId = setTimeout(() => {
      const card = chooseCard(params);
      onDecide(card);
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
