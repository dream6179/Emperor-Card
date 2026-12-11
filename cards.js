/**
 * 《皇帝牌》卡牌雙重辨識 SVG 圖騰與卡面建構模組 (cards.js)
 *
 * 雙重辨識規格：
 * - 每張卡牌於中央與左上角皆顯示幾何 SVG 圖騰與繁體中文名稱（皇帝／平民／奴隸）
 * - 皇帝：琥珀金 (#FBBF24) 幾何王冠徽章
 * - 平民：冰河銀灰 (#94A3B8 / #CBD5E1) 幾何天秤／盾牌徽章
 * - 奴隸：霓虹洋紅 (#F43F5E) 幾何鎖鏈／匕首徽章
 * - 蓋牌背面：深藍灰幾何網格 + 1px solid rgba(255,255,255,0.2) 內發光邊框與厚度投影
 */

(function (global) {
  'use strict';

  const CARD_META = {
    emperor: {
      type: 'emperor',
      name: '皇帝',
      en: 'EMPEROR',
      short: '皇',
      accent: '#FBBF24',
      ink: '#B45309',
    },
    citizen: {
      type: 'citizen',
      name: '平民',
      en: 'CITIZEN',
      short: '民',
      accent: '#94A3B8',
      ink: '#475569',
    },
    slave: {
      type: 'slave',
      name: '奴隸',
      en: 'SLAVE',
      short: '奴',
      accent: '#F43F5E',
      ink: '#BE123C',
    },
  };

  function getEmblemSvg(type, size = 64) {
    if (type === 'emperor') {
      // 幾何王冠徽章
      return `
        <svg class="card-svg" width="${size}" height="${size}" viewBox="0 0 64 64" fill="none" aria-hidden="true">
          <path d="M10 44L14 20L24 31L32 14L40 31L50 20L54 44H10Z" fill="#FBBF24" stroke="#92400E" stroke-width="2.2" stroke-linejoin="round"/>
          <rect x="12" y="47" width="40" height="5.5" rx="2" fill="#D97706" stroke="#92400E" stroke-width="1.8"/>
          <polygon points="32,26 36,33 32,40 28,33" fill="#FFFBEB" stroke="#92400E" stroke-width="1.6"/>
          <circle cx="14" cy="17" r="2.6" fill="#FBBF24" stroke="#92400E" stroke-width="1.5"/>
          <circle cx="32" cy="10.5" r="3" fill="#FBBF24" stroke="#92400E" stroke-width="1.5"/>
          <circle cx="50" cy="17" r="2.6" fill="#FBBF24" stroke="#92400E" stroke-width="1.5"/>
        </svg>
      `;
    }

    if (type === 'slave') {
      // 幾何鎖鏈／匕首徽章
      return `
        <svg class="card-svg" width="${size}" height="${size}" viewBox="0 0 64 64" fill="none" aria-hidden="true">
          <!-- Interlocking broken chains -->
          <rect x="10" y="25" width="16" height="9" rx="4.5" transform="rotate(-35 18 29.5)" stroke="#9F1239" stroke-width="3" fill="none"/>
          <rect x="38" y="30" width="16" height="9" rx="4.5" transform="rotate(-35 46 34.5)" stroke="#9F1239" stroke-width="3" fill="none"/>
          <!-- Central geometric dagger -->
          <polygon points="32,8 38.5,24 35,41 29,41 25.5,24" fill="#F43F5E" stroke="#881337" stroke-width="2.1" stroke-linejoin="round"/>
          <line x1="32" y1="13" x2="32" y2="38" stroke="#FFE4E6" stroke-width="1.8" stroke-linecap="round"/>
          <rect x="21" y="41" width="22" height="4.5" rx="1.5" fill="#BE123C" stroke="#881337" stroke-width="1.6"/>
          <rect x="29.2" y="45.5" width="5.6" height="9" rx="1.4" fill="#9F1239"/>
          <circle cx="32" cy="55.5" r="2.6" fill="#F43F5E" stroke="#881337" stroke-width="1.5"/>
        </svg>
      `;
    }

    // 平民：幾何盾牌＋天秤徽章
    return `
      <svg class="card-svg" width="${size}" height="${size}" viewBox="0 0 64 64" fill="none" aria-hidden="true">
        <path d="M32 9L51 16V31.5C51 43.2 42.6 51.6 32 55.5C21.4 51.6 13 43.2 13 31.5V16L32 9Z" fill="#CBD5E1" stroke="#475569" stroke-width="2.2" stroke-linejoin="round"/>
        <path d="M32 14.5L46 19.8V31.2C46 39.8 39.8 46.2 32 49.4C24.2 46.2 18 39.8 18 31.2V19.8L32 14.5Z" fill="#E2E8F0" stroke="#64748B" stroke-width="1.4"/>
        <!-- Geometric scales inside shield -->
        <line x1="32" y1="20" x2="32" y2="41" stroke="#334155" stroke-width="2.2" stroke-linecap="round"/>
        <line x1="22" y1="25" x2="42" y2="25" stroke="#334155" stroke-width="2.2" stroke-linecap="round"/>
        <path d="M22 25L18.5 33H25.5L22 25Z" fill="#94A3B8" stroke="#334155" stroke-width="1.4" stroke-linejoin="round"/>
        <path d="M42 25L38.5 33H45.5L42 25Z" fill="#94A3B8" stroke="#334155" stroke-width="1.4" stroke-linejoin="round"/>
        <line x1="27" y1="41" x2="37" y2="41" stroke="#334155" stroke-width="2.4" stroke-linecap="round"/>
      </svg>
    `;
  }

  function getMiniIconSvg(type) {
    return getEmblemSvg(type, 18);
  }

  function buildCardFaceMarkup(type) {
    const meta = CARD_META[type] || CARD_META.citizen;
    return `
      <div class="ecard-face ecard-type-${meta.type}" data-card-type="${meta.type}">
        <div class="ecard-corner ecard-corner-tl">
          <span class="ecard-corner-icon">${getMiniIconSvg(meta.type)}</span>
          <span class="ecard-corner-name">${meta.name}</span>
        </div>
        <div class="ecard-center">
          <div class="ecard-emblem-ring">
            ${getEmblemSvg(meta.type, 56)}
          </div>
          <div class="ecard-title">${meta.name}</div>
          <div class="ecard-en">${meta.en}</div>
        </div>
        <div class="ecard-corner ecard-corner-br" aria-hidden="true">
          <span class="ecard-corner-name">${meta.short}</span>
        </div>
      </div>
    `;
  }

  function buildCardBackMarkup() {
    return `
      <div class="ecard-back">
        <div class="ecard-back-frame">
          <div class="ecard-back-lattice"></div>
          <div class="ecard-back-seal" aria-hidden="true">
            <svg width="34" height="34" viewBox="0 0 40 40" fill="none">
              <polygon points="20,4 36,20 20,36 4,20" stroke="rgba(251,191,36,0.55)" stroke-width="1.5" fill="rgba(19,24,34,0.65)"/>
              <path d="M12 24L14.5 14.5L18.5 19L20 12.5L21.5 19L25.5 14.5L28 24H12Z" fill="rgba(251,191,36,0.75)"/>
              <line x1="13" y1="27" x2="27" y2="27" stroke="rgba(244,63,94,0.75)" stroke-width="2" stroke-linecap="round"/>
            </svg>
          </div>
        </div>
      </div>
    `;
  }

  /**
   * 建立 3D 翻牌容器（背面朝上，加上 .is-flipped 後觸發 rotateY(180deg) 翻開正面）
   */
  function buildFlipCardMarkup(type = 'citizen', flipped = false) {
    return `
      <div class="ecard-flip-shell ${flipped ? 'is-flipped' : ''}">
        <div class="ecard-flip-inner">
          <div class="ecard-flip-side ecard-flip-back">
            ${buildCardBackMarkup()}
          </div>
          <div class="ecard-flip-side ecard-flip-front">
            ${buildCardFaceMarkup(type)}
          </div>
        </div>
      </div>
    `;
  }

  /**
   * 建立底部手牌按鈕元素
   */
  function createHandCardElement(type, index, total) {
    const meta = CARD_META[type] || CARD_META.citizen;
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `hand-card hand-card-${meta.type}`;
    btn.dataset.index = String(index);
    btn.dataset.cardType = meta.type;
    btn.setAttribute('aria-label', `${meta.name}牌`);

    // 計算微扇形角度與弧度（保持對稱）
    const mid = (total - 1) / 2;
    const offset = index - mid;
    const angle = offset * 3.2;
    const arcY = Math.abs(offset) * Math.abs(offset) * 2.2;
    btn.style.setProperty('--fan-angle', `${angle.toFixed(2)}deg`);
    btn.style.setProperty('--fan-y', `${arcY.toFixed(1)}px`);
    btn.style.zIndex = String(10 + index);

    btn.innerHTML = buildCardFaceMarkup(meta.type);
    return btn;
  }

  global.ECardCards = {
    CARD_META,
    getEmblemSvg,
    getMiniIconSvg,
    buildCardFaceMarkup,
    buildCardBackMarkup,
    buildFlipCardMarkup,
    createHandCardElement,
  };
})(typeof window !== 'undefined' ? window : globalThis);
