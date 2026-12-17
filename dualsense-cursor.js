/**
 * @fileoverview Simulated cursor controller driven by mouse, DualSense left stick,
 * and relative DualSense touchpad input, with hover hint haptics and Cross-button interaction.
 */

const INTERACTABLE_SELECTOR = [
  'button:not(:disabled)',
  'select:not(:disabled)',
  'input:not(:disabled)',
  'label',
  'a[href]',
  '[role="button"]',
  '[role="slider"]:not([aria-disabled="true"])',
  '[role="separator"]:not([aria-disabled="true"])',
].join(', ');

function findInteractable(el) {
  if (!el || !(el instanceof Element)) return null;
  const match = el.closest(INTERACTABLE_SELECTOR);
  if (!match) return null;
  if (match instanceof HTMLInputElement && match.disabled) return null;
  if (match instanceof HTMLButtonElement && match.disabled) return null;
  if (match instanceof HTMLSelectElement && match.disabled) return null;
  return match;
}

export class DualSenseCursor {
  /**
   * @param {Object} options
   * @param {import('./dualsense-haptics-polyfill.js').DualSenseHapticsPolyfill} [options.haptics]
   * @param {number} [options.stickSpeed=850] - Max left-stick cursor speed in px/s.
   * @param {number} [options.scrollSpeed=1200] - Max right-stick page scroll speed in px/s.
   * @param {number} [options.stickDeadzone=0.14] - Normalized radial stick deadzone.
   * @param {number} [options.touchSensitivity=0.85] - Relative touchpad movement multiplier.
   * @param {number} [options.touchScrollSensitivity=1.1] - Two-finger touchpad scroll multiplier.
   * @param {boolean} [options.requireFocus=true] - Only process gamepad input when the tab is visible and focused.
   * @param {(() => boolean) | null} [options.isFocusActive=null] - Optional custom focus predicate overriding document.hasFocus().
   * @param {import('./perf-hud.js').PerfHud | null} [options.perfHud=null]
   */
  constructor({
    haptics = null,
    stickSpeed = 850,
    scrollSpeed = 1200,
    stickDeadzone = 0.14,
    touchSensitivity = 0.85,
    touchScrollSensitivity = 1.1,
    requireFocus = true,
    isFocusActive = null,
    perfHud = null,
  } = {}) {
    this.haptics = haptics;
    this.perfHud = perfHud;
    this.stickSpeed = stickSpeed;
    this.scrollSpeed = scrollSpeed;
    this.stickDeadzone = stickDeadzone;
    this.touchSensitivity = touchSensitivity;
    this.touchScrollSensitivity = touchScrollSensitivity;
    this.requireFocus = requireFocus;
    this.isFocusActive = typeof isFocusActive === 'function' ? isFocusActive : null;

    this.x = typeof window !== 'undefined' ? window.innerWidth * 0.5 : 0;
    this.y = typeof window !== 'undefined' ? window.innerHeight * 0.5 : 0;
    this._visible = false;
    this._stickVx = 0;
    this._stickVy = 0;
    this._scrollVx = 0;
    this._scrollVy = 0;
    this._rafId = null;
    this._lastFrameTime = 0;

    this._lastTouchId = null;
    this._lastTouchX = 0;
    this._lastTouchY = 0;
    this._twoFingerKey = null;
    this._lastTwoFingerX = 0;
    this._lastTwoFingerY = 0;
    this._tapTouchId = null;
    this._tapStartX = 0;
    this._tapStartY = 0;
    this._tapStartMs = 0;
    this._tapMaxDist = 0;
    this._tapCancelled = false;
    this._tapFlashTimer = null;

    this._prevClick = false;
    this._prevCircle = false;
    this._cursorFocusedEl = null;
    this._draggingRange = null;
    this._draggingPointerTarget = null;
    this._lastPointerHit = null;
    this._lastClickTarget = null;
    this._lastClickAt = 0;
    this._lastClickX = 0;
    this._lastClickY = 0;
    this._lockEl = null;
    this._axisLock = null; // { axis: 'x' | 'y', fixedX?: number, fixedY?: number, minX?: number, maxX?: number, minY?: number, maxY?: number }
    this._hoveredEl = null;
    this._passiveHoverEl = null;
    this._tooltipEl = null;
    this._tooltipTarget = null;
    this._tooltipTimer = null;
    this._tooltipVisible = false;
    this._lastHoverHapticAt = 0;
    this._prevDpadDir = 0;
    this._prevDpadY = 0;
    this._dpadHoldStartAt = 0;
    this._dpadLastRepeatAt = 0;
    this._dpadYHoldStartAt = 0;
    this._dpadYLastRepeatAt = 0;
    this._selectMenu = null;
    this._gamepadActive = false;
    this._lastMouseX = NaN;
    this._lastMouseY = NaN;
    this._dpadPreferredX = null;
    this._dpadVerticalJump = false;

    this._ensureStyles();
    this._el = this._createCursorElement();
    this._tooltipEl = this._createTooltipElement();
    this._bindEvents();
  }

  _ensureStyles() {
    if (document.getElementById('ds-cursor-styles')) return;
    const style = document.createElement('style');
    style.id = 'ds-cursor-styles';
    style.textContent = `
      html.ds-cursor-hidden,
      html.ds-cursor-hidden * {
        cursor: none !important;
      }
      .ds-cursor {
        position: fixed;
        top: 0;
        left: 0;
        pointer-events: none;
        z-index: 99999;
        opacity: 0;
        transform: translate3d(-100px, -100px, 0);
        transition: opacity 0.12s ease;
        filter: drop-shadow(0 2px 5px rgba(0, 0, 0, 0.55));
      }
      .ds-cursor--visible {
        opacity: 1;
      }
      .ds-cursor-svg {
        display: block;
        transform-origin: 4px 2px;
        transition: transform 0.08s ease;
      }
      .ds-cursor-svg--pointer {
        margin-left: -4px;
        margin-top: -2px;
      }
      .ds-cursor-svg--ns-resize {
        display: none;
        transform-origin: 11px 11px;
        margin-left: -11px;
        margin-top: -11px;
      }
      .ds-cursor--ns-resize .ds-cursor-svg--pointer {
        display: none;
      }
      .ds-cursor--ns-resize .ds-cursor-svg--ns-resize {
        display: block;
      }
      .ds-cursor--hover .ds-cursor-svg {
        transform: scale(1.14);
        filter: drop-shadow(0 0 6px rgba(56, 189, 248, 0.65));
      }
      .ds-cursor--ns-resize.ds-cursor--hover .ds-cursor-svg--ns-resize {
        filter: drop-shadow(0 0 6px rgba(236, 72, 153, 0.75));
      }
      .ds-cursor--pressed .ds-cursor-svg {
        transform: scale(0.9);
      }
      .ds-hover {
        outline: 2px solid rgba(56, 189, 248, 0.75);
        outline-offset: 2px;
      }
      .ds-cursor-tooltip {
        position: fixed;
        top: 0;
        left: 0;
        z-index: 100001;
        pointer-events: none;
        max-width: 280px;
        padding: 7px 10px;
        border-radius: 8px;
        background: rgba(14, 17, 30, 0.94);
        border: 1px solid rgba(129, 150, 255, 0.55);
        box-shadow: 0 8px 24px rgba(0, 0, 0, 0.55);
        backdrop-filter: blur(10px) saturate(135%);
        -webkit-backdrop-filter: blur(10px) saturate(135%);
        color: #f1f5f9;
        font-family: Inter, system-ui, -apple-system, sans-serif;
        font-size: 0.76rem;
        line-height: 1.4;
        white-space: pre-line;
        opacity: 0;
        transition: opacity 0.14s ease;
        will-change: transform, opacity;
      }
      .ds-cursor-tooltip.is-visible {
        opacity: 1;
      }
      .ds-select-menu {
        position: fixed;
        z-index: 10060;
        padding: 0;
        margin: 0;
        display: flex;
        flex-direction: column;
        gap: 3px;
        background: transparent;
        border: none;
        border-radius: 0;
        box-shadow: none;
        filter: drop-shadow(0 6px 16px rgba(0, 0, 0, 0.72));
      }
      .ds-select-menu-item {
        --hex-h: 28px;
        --hex-cap: calc(var(--hex-h) * 0.288675);
        --hex-d: calc(var(--hex-h) * 0.25);
        --hex-bw: 1px;
        --hex-border: rgba(255, 255, 255, 0.18);
        width: 100%;
        height: var(--hex-h);
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 8px;
        padding: 0 13px;
        border: none;
        border-radius: 0;
        background-color: rgba(12, 15, 28, 0.96);
        background-image:
          linear-gradient(180deg, var(--hex-border) 0 var(--hex-bw), transparent calc(var(--hex-bw) + 0.3px)),
          linear-gradient(0deg, var(--hex-border) 0 var(--hex-bw), transparent calc(var(--hex-bw) + 0.3px)),
          linear-gradient(120deg, var(--hex-border) 0 calc(var(--hex-d) + var(--hex-bw)), transparent calc(var(--hex-d) + var(--hex-bw) + 0.3px)),
          linear-gradient(60deg, var(--hex-border) 0 calc(var(--hex-d) + var(--hex-bw)), transparent calc(var(--hex-d) + var(--hex-bw) + 0.3px)),
          linear-gradient(240deg, var(--hex-border) 0 calc(var(--hex-d) + var(--hex-bw)), transparent calc(var(--hex-d) + var(--hex-bw) + 0.3px)),
          linear-gradient(300deg, var(--hex-border) 0 calc(var(--hex-d) + var(--hex-bw)), transparent calc(var(--hex-d) + var(--hex-bw) + 0.3px));
        clip-path: polygon(
          var(--hex-cap) 0,
          calc(100% - var(--hex-cap)) 0,
          100% 50%,
          calc(100% - var(--hex-cap)) 100%,
          var(--hex-cap) 100%,
          0 50%
        );
        color: #e2e8f0;
        font-family: inherit;
        font-size: 0.74rem;
        font-weight: 500;
        text-align: left;
        cursor: pointer;
        transition: background-color 0.12s ease, color 0.12s ease;
      }
      :root:not(.ds-gamepad-active) .ds-select-menu-item:hover,
      .ds-select-menu-item.ds-hover,
      .ds-select-menu-item.is-active {
        outline: none;
        background-color: color-mix(in srgb, var(--ds-menu-accent, #38bdf8) 26%, rgba(16, 20, 36, 0.98));
        --hex-border: rgba(56, 189, 248, 0.92);
        --hex-bw: 2px;
        color: #ffffff;
      }
      .ds-select-menu-item.is-selected::after {
        content: '✓';
        font-size: 0.78rem;
        font-weight: 700;
        color: var(--ds-menu-accent, #38bdf8);
        flex-shrink: 0;
      }
      .ds-select-menu-item:disabled {
        opacity: 0.45;
        cursor: not-allowed;
      }
    `;
    document.head.appendChild(style);
  }

  _createCursorElement() {
    const el = document.createElement('div');
    el.className = 'ds-cursor';
    el.setAttribute('aria-hidden', 'true');
    el.innerHTML = `
      <svg class="ds-cursor-svg ds-cursor-svg--pointer" width="22" height="22" viewBox="0 0 24 24" fill="none">
        <path d="M4 2L19.5 11.5L12.5 13.5L9.5 20.5L4 2Z" fill="#f8fafc" stroke="#0f172a" stroke-width="1.8" stroke-linejoin="round"/>
      </svg>
      <svg class="ds-cursor-svg ds-cursor-svg--ns-resize" width="22" height="22" viewBox="0 0 24 24" fill="none">
        <path d="M12 2L16.5 7.5H13.5V16.5H16.5L12 22L7.5 16.5H10.5V7.5H7.5L12 2Z" fill="#f8fafc" stroke="#0f172a" stroke-width="1.7" stroke-linejoin="round"/>
      </svg>
    `;
    document.body.appendChild(el);
    return el;
  }

  _createTooltipElement() {
    const el = document.createElement('div');
    el.className = 'ds-cursor-tooltip';
    el.setAttribute('role', 'tooltip');
    el.setAttribute('aria-hidden', 'true');
    document.body.appendChild(el);
    return el;
  }

  _hideTooltip() {
    if (this._tooltipTimer !== null) {
      clearTimeout(this._tooltipTimer);
      this._tooltipTimer = null;
    }
    this._tooltipTarget = null;
    if (this._tooltipVisible) {
      this._tooltipVisible = false;
      if (this._tooltipEl) {
        this._tooltipEl.classList.remove('is-visible');
      }
    }
  }

  _positionTooltipForTarget(target) {
    if (!this._tooltipEl || !target) return;
    const rect = target.getBoundingClientRect();
    const tipRect = this._tooltipEl.getBoundingClientRect();
    const margin = 8;
    const gap = 8;
    let tx = rect.left + rect.width * 0.5 - tipRect.width * 0.5;
    tx = Math.max(margin, Math.min(window.innerWidth - tipRect.width - margin, tx));
    let ty = rect.bottom + gap;
    if (ty + tipRect.height > window.innerHeight - margin) {
      ty = Math.max(margin, rect.top - tipRect.height - gap);
    }
    this._tooltipEl.style.transform = `translate3d(${Math.round(tx)}px, ${Math.round(ty)}px, 0)`;
  }

  _updateTooltipTarget(hit, fromMouse) {
    if (fromMouse || !this._gamepadActive || !this._visible || this._draggingRange || this._draggingPointerTarget) {
      this._hideTooltip();
      return;
    }
    const candidate = hit instanceof Element ? hit.closest('[data-tooltip], [title]') : null;
    const text = candidate
      ? (candidate.getAttribute('data-tooltip') || candidate.getAttribute('title') || '').trim()
      : '';
    if (!candidate || !text) {
      this._hideTooltip();
      return;
    }
    if (candidate === this._tooltipTarget) {
      if (this._tooltipVisible && this._tooltipEl && this._tooltipEl.textContent !== text) {
        this._tooltipEl.textContent = text;
        this._positionTooltipForTarget(candidate);
      }
      return;
    }
    this._hideTooltip();
    this._tooltipTarget = candidate;
    this._tooltipTimer = setTimeout(() => {
      this._tooltipTimer = null;
      if (!this._gamepadActive || !this._visible || this._tooltipTarget !== candidate) return;
      const latestText = (candidate.getAttribute('data-tooltip') || candidate.getAttribute('title') || '').trim();
      if (!latestText || !this._tooltipEl) return;
      this._tooltipEl.textContent = latestText;
      this._positionTooltipForTarget(candidate);
      this._tooltipVisible = true;
      this._tooltipEl.classList.add('is-visible');
    }, 240);
  }

  _bindEvents() {
    this._onPointerMove = (e) => {
      if (!e.isTrusted || e.pointerType !== 'mouse') return;
      const moved =
        !Number.isFinite(this._lastMouseX) ||
        Math.abs(e.clientX - this._lastMouseX) >= 1 ||
        Math.abs(e.clientY - this._lastMouseY) >= 1;
      if (!moved && this._gamepadActive) return;
      this._lastMouseX = e.clientX;
      this._lastMouseY = e.clientY;
      this._setGamepadActive(false);
      this._setPosition(e.clientX, e.clientY, true, true);
    };
    this._onMouseLeave = () => {
      if (this._lockEl) return;
      this._setVisible(false);
    };
    this._onPointerDown = (e) => {
      if (!e.isTrusted || e.pointerType !== 'mouse') return;
      this._lastMouseX = e.clientX;
      this._lastMouseY = e.clientY;
      this._setGamepadActive(false);
      if (
        this._selectMenu &&
        !(
          e.target instanceof Node &&
          (this._selectMenu.container.contains(e.target) || e.target === this._selectMenu.selectEl)
        )
      ) {
        this._closeSelectMenu(false);
      }
      this._el.classList.add('ds-cursor--pressed');
      queueMicrotask(() => this._updateCursorShape());
    };
    this._onMouseDown = (e) => {
      if (!e.isTrusted || e.button !== 0) return;
      const target = e.target;
      if (!(target instanceof HTMLSelectElement) || target.disabled) return;
      // Replace the browser's native dropdown with the unified DullShark hex pulldown
      e.preventDefault();
      target.focus({ preventScroll: true });
      if (this._selectMenu && this._selectMenu.selectEl === target) {
        this._closeSelectMenu(false);
      } else {
        this._openSelectMenu(target, { snapCursor: false, initialMode: 'selected' });
      }
    };
    this._onPointerUp = (e) => {
      if (!e.isTrusted || e.pointerType !== 'mouse') return;
      this._el.classList.remove('ds-cursor--pressed');
      queueMicrotask(() => this._updateCursorShape());
    };
    this._onResize = () => {
      if (this._selectMenu) {
        this._positionSelectMenu();
      }
      this._setPosition(this.x, this.y, this._visible, !this._gamepadActive);
    };
    this._onScroll = () => {
      if (this._selectMenu) {
        this._positionSelectMenu();
      }
    };
    this._onKeyDown = (e) => {
      if (this._selectMenu) {
        const selectEl = this._selectMenu.selectEl;
        if (e.key === 'Escape') {
          e.preventDefault();
          this._closeSelectMenu(this._gamepadActive);
          if (selectEl.isConnected) selectEl.focus({ preventScroll: true });
        } else if (e.key === 'ArrowDown') {
          e.preventDefault();
          this._moveSelectMenuHighlight(1, this._gamepadActive, false);
        } else if (e.key === 'ArrowUp') {
          e.preventDefault();
          const closed = this._moveSelectMenuHighlight(-1, this._gamepadActive, !e.repeat);
          if (closed && selectEl.isConnected) selectEl.focus({ preventScroll: true });
        } else if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          this._commitSelectMenuSelection(this._selectMenu.activeIndex, this._gamepadActive);
          if (selectEl.isConnected) selectEl.focus({ preventScroll: true });
        } else if (e.key === 'Tab') {
          this._closeSelectMenu(false);
        }
        return;
      }

      if (e.isTrusted && document.activeElement instanceof HTMLSelectElement && !document.activeElement.disabled) {
        if (e.key === 'ArrowDown' || e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          this._openSelectMenu(document.activeElement, {
            snapCursor: false,
            initialMode: e.key === 'ArrowDown' ? 'first' : 'selected',
          });
        }
      }
    };
    this._onFocusLost = () => {
      if (!this._isTabFocused()) {
        this._resetGamepadState();
      }
    };

    window.addEventListener('pointermove', this._onPointerMove, { passive: true });
    document.addEventListener('mouseleave', this._onMouseLeave);
    window.addEventListener('pointerdown', this._onPointerDown, { passive: true });
    window.addEventListener('mousedown', this._onMouseDown, true);
    window.addEventListener('pointerup', this._onPointerUp, { passive: true });
    window.addEventListener('pointercancel', this._onPointerUp, { passive: true });
    window.addEventListener('resize', this._onResize, { passive: true });
    window.addEventListener('scroll', this._onScroll, { passive: true });
    window.addEventListener('keydown', this._onKeyDown, true);
    window.addEventListener('blur', this._onFocusLost);
    document.addEventListener('visibilitychange', this._onFocusLost);
  }

  _isTabFocused() {
    if (!this.requireFocus) return true;
    if (typeof this.isFocusActive === 'function') {
      return Boolean(this.isFocusActive());
    }
    if (typeof document === 'undefined') return true;
    return document.visibilityState === 'visible' && document.hasFocus();
  }

  /**
   * Release any held virtual-cursor drag, stick velocity, axis lock, hover state, or open menu.
   * Call when the controller disconnects so controls never remain stuck.
   */
  resetGamepadState() {
    this._resetGamepadState();
    this._setHoveredElement(null);
    this._setPassiveHoverElement(null);
  }

  _setGamepadActive(active) {
    const next = Boolean(active);
    if (next === this._gamepadActive) return;
    this._gamepadActive = next;
    document.documentElement.classList.toggle('ds-gamepad-active', next);
  }

  _resetGamepadState() {
    this._stickVx = 0;
    this._stickVy = 0;
    this._scrollVx = 0;
    this._scrollVy = 0;
    if (this._rafId !== null) {
      cancelAnimationFrame(this._rafId);
      this._rafId = null;
    }
    this._lastTouchId = null;
    this._twoFingerKey = null;
    this._tapTouchId = null;
    this._tapCancelled = false;
    if (this._tapFlashTimer !== null) {
      clearTimeout(this._tapFlashTimer);
      this._tapFlashTimer = null;
    }
    if (this._draggingRange && this._draggingRange._triSliderApi) {
      this._draggingRange._triSliderApi.endDrag();
    }
    this._draggingRange = null;
    if (this._draggingPointerTarget) {
      this._dispatchPointerEvent(this._draggingPointerTarget, 'pointerup');
      this._draggingPointerTarget = null;
    }
    if (this._lastPointerHit && this._gamepadActive) {
      this._dispatchPointerEvent(this._lastPointerHit, 'pointerleave');
    }
    this._lastPointerHit = null;
    this._lockEl = null;
    this._axisLock = null;
    this._closeSelectMenu(false);
    this._hideTooltip();
    this._el.classList.remove('ds-cursor--pressed');
    this._updateCursorShape();
    this._prevDpadDir = 0;
    this._prevDpadY = 0;
    this._prevCircle = false;
    this._setGamepadActive(false);
  }

  _setVisible(visible) {
    this._visible = visible;
    this._el.classList.toggle('ds-cursor--visible', visible);
    document.documentElement.classList.toggle('ds-cursor-hidden', visible);
    if (!visible) {
      this._setHoveredElement(null);
      this._setPassiveHoverElement(null);
      this._hideTooltip();
    }
  }

  _dispatchPointerEvent(target, type) {
    if (!target || typeof PointerEvent === 'undefined') return;
    const isPressed = type === 'pointerdown' || (type === 'pointermove' && Boolean(this._draggingPointerTarget));
    target.dispatchEvent(
      new PointerEvent(type, {
        clientX: this.x,
        clientY: this.y,
        bubbles: type !== 'pointerleave',
        cancelable: true,
        pointerId: 1,
        pointerType: 'mouse',
        button: 0,
        buttons: isPressed ? 1 : 0,
      })
    );
  }

  /**
   * Lock cursor movement to the bounding rect of an element (e.g. piano keyboard while dragging),
   * or pass `null` to release the lock.
   * @param {Element | null} el
   */
  setLockElement(el) {
    this._lockEl = el instanceof Element ? el : null;
    if (this._lockEl) {
      this._setPosition(this.x, this.y, this._visible, !this._gamepadActive);
    }
  }

  /**
   * Constrain virtual cursor movement to a single axis (e.g. horizontal slider or vertical resize bar),
   * or pass `null` to clear.
   * @param {{ axis: 'x' | 'y', fixedX?: number, fixedY?: number, minX?: number, maxX?: number, minY?: number, maxY?: number } | null} lock
   */
  setAxisLock(lock) {
    this._axisLock = lock && (lock.axis === 'x' || lock.axis === 'y') ? { ...lock } : null;
    if (this._axisLock) {
      this._setPosition(this.x, this.y, this._visible, !this._gamepadActive);
    }
  }

  /**
   * Programmatically move the simulated cursor to viewport coordinates without
   * emitting synthetic pointer events.
   * @param {number} x
   * @param {number} y
   */
  moveTo(x, y) {
    this._setPosition(x, y, this._visible, true);
  }

  /**
   * Re-evaluate hover state at the current cursor coordinates (e.g. after layout
   * changes such as expanding/shrinking a panel underneath a stationary cursor).
   */
  refreshHover() {
    if (!this._visible) return;
    const hit = document.elementFromPoint(this.x, this.y);
    const activeDragInteractable = this._draggingRange
      || (this._draggingPointerTarget ? findInteractable(this._draggingPointerTarget) : null);
    const interactable = activeDragInteractable || findInteractable(hit);
    this._setHoveredElement(interactable);
    const passiveExpand =
      !activeDragInteractable && hit instanceof Element ? hit.closest('[data-hover-expand]') : null;
    this._setPassiveHoverElement(passiveExpand);
    this._updateCursorShape();
    this._updateTooltipTarget(hit, !this._gamepadActive);
  }

  _setPosition(x, y, show = true, fromMouse = false, suppressDragDispatch = false) {
    let minX = 0;
    let maxX = Math.max(0, window.innerWidth - 1);
    let minY = 0;
    let maxY = Math.max(0, window.innerHeight - 1);
    if (this._lockEl) {
      const rect = this._lockEl.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0) {
        minX = Math.max(minX, rect.left);
        maxX = Math.min(maxX, Math.max(rect.left, rect.right - 0.5));
        minY = Math.max(minY, rect.top);
        maxY = Math.min(maxY, Math.max(rect.top, rect.bottom - 0.5));
      }
    }
    let nextX = Math.max(minX, Math.min(maxX, x));
    let nextY = Math.max(minY, Math.min(maxY, y));
    if (this._axisLock && !fromMouse) {
      if (this._axisLock.axis === 'x') {
        const loX = typeof this._axisLock.minX === 'number' ? Math.max(minX, this._axisLock.minX) : minX;
        const hiX = typeof this._axisLock.maxX === 'number' ? Math.min(maxX, this._axisLock.maxX) : maxX;
        nextX = Math.max(loX, Math.min(hiX, nextX));
        if (typeof this._axisLock.fixedY === 'number') {
          nextY = Math.max(minY, Math.min(maxY, this._axisLock.fixedY));
        }
      } else if (this._axisLock.axis === 'y') {
        const loY = typeof this._axisLock.minY === 'number' ? Math.max(minY, this._axisLock.minY) : minY;
        const hiY = typeof this._axisLock.maxY === 'number' ? Math.min(maxY, this._axisLock.maxY) : maxY;
        nextY = Math.max(loY, Math.min(hiY, nextY));
        if (typeof this._axisLock.fixedX === 'number') {
          nextX = Math.max(minX, Math.min(maxX, this._axisLock.fixedX));
        }
      }
    }
    this.x = nextX;
    this.y = nextY;
    this._el.style.transform = `translate3d(${this.x}px, ${this.y}px, 0)`;

    if (show && !this._visible) {
      this._setVisible(true);
    }

    if (this._draggingRange && !suppressDragDispatch) {
      this._scrubRange(this._draggingRange);
    }

    const hit = document.elementFromPoint(this.x, this.y);
    const activeDragInteractable = this._draggingRange
      || (this._draggingPointerTarget ? findInteractable(this._draggingPointerTarget) : null);
    const interactable = activeDragInteractable || findInteractable(hit);
    this._setHoveredElement(interactable);
    const passiveExpand =
      !activeDragInteractable && hit instanceof Element ? hit.closest('[data-hover-expand]') : null;
    this._setPassiveHoverElement(passiveExpand);
    this._updateCursorShape();

    const directEl = hit instanceof Element ? hit.closest('[data-pointer-interactive]') : null;
    const isSliderRole = Boolean(interactable && interactable.getAttribute('role') === 'slider');
    const pointerHit = directEl || (isSliderRole ? interactable : null);

    if (fromMouse) {
      this._lastPointerHit = pointerHit;
      this._updateTooltipTarget(hit, true);
    } else {
      this._setGamepadActive(true);
      this._updateTooltipTarget(hit, false);
      if (this._draggingPointerTarget) {
        if (!suppressDragDispatch) {
          this._dispatchPointerEvent(this._draggingPointerTarget, 'pointermove');
        }
      } else {
        if (this._lastPointerHit && this._lastPointerHit !== pointerHit) {
          this._dispatchPointerEvent(this._lastPointerHit, 'pointerleave');
        }
        if (pointerHit) {
          this._dispatchPointerEvent(pointerHit, 'pointermove');
        }
        this._lastPointerHit = pointerHit;
      }
    }
  }

  _updateCursorShape() {
    const isNsResize =
      document.body.classList.contains('is-resizing-spectral') ||
      (this._hoveredEl instanceof Element && this._hoveredEl.getAttribute('role') === 'separator') ||
      (this._draggingPointerTarget instanceof Element &&
        this._draggingPointerTarget.getAttribute('role') === 'separator');
    this._el.classList.toggle('ds-cursor--ns-resize', Boolean(isNsResize));
  }

  _setPassiveHoverElement(nextEl) {
    if (nextEl === this._passiveHoverEl) return;
    if (this._passiveHoverEl) {
      this._passiveHoverEl.classList.remove('ds-passive-hover');
    }
    this._passiveHoverEl = nextEl;
    if (nextEl) {
      nextEl.classList.add('ds-passive-hover');
    }
  }

  _setHoveredElement(nextEl) {
    if (nextEl === this._hoveredEl) return;
    const prevEl = this._hoveredEl;
    if (prevEl) {
      prevEl.classList.remove('ds-hover');
      // If a previous virtual-cursor click programmatically focused a non-input control,
      // blur it on hover-leave so :focus-visible overlays never stick after moving away.
      if (
        this._cursorFocusedEl &&
        this._cursorFocusedEl === prevEl &&
        document.activeElement === prevEl &&
        !(prevEl instanceof HTMLInputElement) &&
        !(prevEl instanceof HTMLTextAreaElement) &&
        !(this._selectMenu && this._selectMenu.selectEl === prevEl)
      ) {
        try { prevEl.blur(); } catch {}
        this._cursorFocusedEl = null;
      }
    }
    this._hoveredEl = nextEl;
    if (nextEl) {
      nextEl.classList.add('ds-hover');
      this._el.classList.add('ds-cursor--hover');
      if (!this._dpadVerticalJump && !nextEl.classList.contains('ds-select-menu-item')) {
        const anchorEl = nextEl.closest('.tile-carved, .tile') || nextEl;
        const r = anchorEl.getBoundingClientRect();
        if (r.width > 0 && r.height > 0) {
          this._dpadPreferredX = r.left + r.width * 0.5;
        }
      }
      if (this._selectMenu) {
        const menuIdx = this._selectMenu.items.findIndex((item) => item.btn === nextEl && !item.disabled);
        if (menuIdx >= 0 && menuIdx !== this._selectMenu.activeIndex) {
          this._setSelectMenuActiveIndex(menuIdx, false);
        }
      }
      const now = performance.now();
      if (this.haptics && now - this._lastHoverHapticAt >= 40) {
        this._lastHoverHapticAt = now;
        this.haptics.trigger('hover');
      }
    } else {
      this._el.classList.remove('ds-cursor--hover');
    }
  }

  _getRangeGeometry(input) {
    const rect = input.getBoundingClientRect();
    const min = parseFloat(input.min || '0');
    const max = parseFloat(input.max || '100');
    const attrStep = parseFloat(input.step);
    const step = Number.isFinite(attrStep) && attrStep > 0 ? attrStep : 1;
    const isVertical =
      input.getAttribute('aria-orientation') === 'vertical' || rect.height > rect.width * 1.5;
    const custom = !isVertical && input._triSliderApi ? input._triSliderApi.getTrackGeometry() : null;
    const thumbHalf = Math.min(7, (isVertical ? rect.height : rect.width) * 0.25);
    const trackStart = custom ? custom.trackStart : (isVertical ? rect.top : rect.left) + thumbHalf;
    const trackLength = custom
      ? custom.trackLength
      : Math.max(1, (isVertical ? rect.height : rect.width) - thumbHalf * 2);
    return {
      rect,
      min,
      max,
      step,
      isVertical,
      thumbHalf,
      trackStart,
      trackEnd: custom ? custom.trackEnd : trackStart + trackLength,
      trackLength,
      centerX: rect.left + rect.width * 0.5,
      centerY: custom ? custom.centerY : rect.top + rect.height * 0.5,
      handleClientX: custom ? custom.handleClientX : null,
    };
  }

  _setRangeValue(input, rawValue) {
    const { min, max, step } = this._getRangeGeometry(input);
    const stepped = step > 0 ? Math.round((rawValue - min) / step) * step + min : rawValue;
    const clamped = Math.max(min, Math.min(max, Number(stepped.toFixed(6))));
    if (String(clamped) !== input.value) {
      input.value = String(clamped);
      input.dispatchEvent(new Event('input', { bubbles: true }));
    }
    return clamped;
  }

  _scrubRange(input) {
    if (input._triSliderApi) {
      input._triSliderApi.moveDrag(this.x, this.y);
      return;
    }
    const geom = this._getRangeGeometry(input);
    if (geom.rect.width <= 0 || geom.rect.height <= 0) return;
    const coord = geom.isVertical ? this.y : this.x;
    const rawRatio = (coord - geom.trackStart) / geom.trackLength;
    const ratio = geom.isVertical
      ? 1 - Math.max(0, Math.min(1, rawRatio))
      : Math.max(0, Math.min(1, rawRatio));
    const raw = geom.min + ratio * (geom.max - geom.min);
    this._setRangeValue(input, raw);
  }

  _getTileControls(el) {
    if (!(el instanceof Element)) return [];
    const tile = el.closest('.tile-carved, .tile');
    if (!tile) return [];
    return Array.from(
      tile.querySelectorAll(
        '[data-lr-toggle="true"]:not(:disabled), [role="radiogroup"], [role="slider"]:not([aria-disabled="true"]), input[type="range"]:not(:disabled)'
      )
    );
  }

  _findDirectTileControl(el) {
    if (!(el instanceof Element)) return null;
    if (el instanceof HTMLInputElement && el.type === 'range' && !el.disabled) return el;
    const rangePill = el.closest('.tile-cutout-pill');
    if (rangePill) {
      const range = rangePill.querySelector('input[type="range"]:not(:disabled)');
      if (range instanceof HTMLInputElement) return range;
    }
    const lrToggle = el.closest('[data-lr-toggle="true"]:not(:disabled)');
    if (lrToggle instanceof HTMLElement) return lrToggle;
    const slider = el.closest('[role="slider"]:not([aria-disabled="true"])');
    if (slider instanceof HTMLElement) return slider;
    const radioGroup = el.closest('[role="radiogroup"]');
    if (radioGroup instanceof HTMLElement) return radioGroup;
    return null;
  }

  _snapToTileControl(ctrl) {
    if (ctrl instanceof HTMLInputElement && ctrl.type === 'range') {
      this._snapToRangeThumb(ctrl);
    } else if (ctrl instanceof HTMLElement && ctrl.getAttribute('role') === 'slider') {
      this._snapToSliderHandle(ctrl);
    } else if (ctrl instanceof HTMLElement && ctrl.getAttribute('role') === 'radiogroup') {
      const activeRadio =
        ctrl.querySelector('[role="radio"][aria-checked="true"]:not(:disabled)') ||
        ctrl.querySelector('[role="radio"]:not(:disabled)');
      this._snapToElementCenter(activeRadio || ctrl);
    } else if (ctrl instanceof Element) {
      this._snapToElementCenter(ctrl);
    }
  }

  _nudgeRadioGroup(groupEl, dir) {
    const radios = Array.from(groupEl.querySelectorAll('[role="radio"]:not(:disabled)'));
    if (radios.length === 0) return;
    let targetIdx;
    if (radios.length === 2) {
      targetIdx = dir < 0 ? 0 : 1;
    } else {
      const checkedIdx = radios.findIndex((r) => r.getAttribute('aria-checked') === 'true');
      const baseIdx = checkedIdx >= 0 ? checkedIdx : 0;
      targetIdx = Math.max(0, Math.min(radios.length - 1, baseIdx + dir));
    }
    const targetRadio = radios[targetIdx];
    if (targetRadio instanceof HTMLElement) {
      if (targetRadio.getAttribute('aria-checked') !== 'true') {
        targetRadio.click();
      }
      this._snapToElementCenter(targetRadio);
    }
  }

  _findAssociatedRange(el) {
    if (!(el instanceof Element)) return null;
    if (el instanceof HTMLInputElement && el.type === 'range' && !el.disabled) return el;
    const tile = el.closest('.tile-carved, .tile');
    if (!tile) return null;
    const range = tile.querySelector('input[type="range"]:not(:disabled)');
    return range instanceof HTMLInputElement ? range : null;
  }

  _findAssociatedSliderRole(el) {
    if (!(el instanceof Element)) return null;
    const direct = el.closest('[role="slider"]:not([aria-disabled="true"])');
    if (direct instanceof HTMLElement) return direct;
    const tile = el.closest('.tile-carved, .tile');
    if (!tile) return null;
    const slider = tile.querySelector('[role="slider"]:not([aria-disabled="true"])');
    return slider instanceof HTMLElement ? slider : null;
  }

  _findAssociatedSelect(el) {
    if (!(el instanceof Element)) return null;
    if (el instanceof HTMLSelectElement && !el.disabled) return el;
    const tile = el.closest('.tile-carved, .tile');
    if (!tile) return null;
    const select = tile.querySelector('select:not(:disabled)');
    return select instanceof HTMLSelectElement ? select : null;
  }

  _snapToElementCenter(el) {
    if (!(el instanceof Element)) return;
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;
    this._setPosition(rect.left + rect.width * 0.5, rect.top + rect.height * 0.5, true, false, true);
  }

  _snapToRangeThumb(input) {
    const geom = this._getRangeGeometry(input);
    if (geom.rect.width <= 0 || geom.rect.height <= 0) return;
    const val = parseFloat(input.value || String(geom.min));
    const ratio =
      geom.max > geom.min ? Math.max(0, Math.min(1, (val - geom.min) / (geom.max - geom.min))) : 0;
    const x = geom.isVertical
      ? geom.centerX
      : (typeof geom.handleClientX === 'number' ? geom.handleClientX : geom.trackStart + ratio * geom.trackLength);
    const y = geom.isVertical ? geom.trackStart + (1 - ratio) * geom.trackLength : geom.centerY;
    this._setPosition(x, y, true, false, true);
  }

  _snapToSliderHandle(el) {
    const canvas = el.querySelector('canvas');
    const rect = (canvas || el).getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;
    let localX = parseFloat(el.dataset.handleX || '');
    if (!Number.isFinite(localX)) {
      const min = parseFloat(el.getAttribute('aria-valuemin') || '0');
      const max = parseFloat(el.getAttribute('aria-valuemax') || '100');
      const now = parseFloat(el.getAttribute('aria-valuenow') || String(min));
      const ratio = max > min ? Math.max(0, Math.min(1, (now - min) / (max - min))) : 0.5;
      localX = ratio * rect.width;
    }
    const x = rect.left + Math.max(2, Math.min(rect.width - 2, localX));
    const y = rect.top + rect.height * 0.5;
    this._setPosition(x, y, true, false, true);
  }

  _positionSelectMenu() {
    if (!this._selectMenu) return;
    const { selectEl, container } = this._selectMenu;
    if (!selectEl.isConnected) {
      this._closeSelectMenu(false);
      return;
    }
    const selRect = selectEl.getBoundingClientRect();
    if (selRect.width <= 0 || selRect.height <= 0) {
      this._closeSelectMenu(false);
      return;
    }
    const exactWidth = Math.min(Math.round(selRect.width), Math.max(120, window.innerWidth - 16));
    container.style.width = `${exactWidth}px`;
    const menuRect = container.getBoundingClientRect();
    const left = Math.max(8, Math.min(window.innerWidth - menuRect.width - 8, selRect.left));
    const spaceBelow = window.innerHeight - selRect.bottom - 8;
    const spaceAbove = selRect.top - 8;
    const top =
      spaceBelow >= menuRect.height + 3 || spaceBelow >= spaceAbove
        ? Math.min(window.innerHeight - menuRect.height - 8, selRect.bottom + 3)
        : Math.max(8, selRect.top - menuRect.height - 3);
    container.style.left = `${Math.round(left)}px`;
    container.style.top = `${Math.round(top)}px`;
  }

  _setSelectMenuActiveIndex(index, snapCursor = true) {
    if (!this._selectMenu) return;
    const { items } = this._selectMenu;
    if (index < 0 || index >= items.length || items[index].disabled) return;
    this._selectMenu.activeIndex = index;
    for (let i = 0; i < items.length; i++) {
      items[i].btn.classList.toggle('is-active', i === index);
    }
    if (snapCursor) {
      this._dpadVerticalJump = true;
      this._snapToElementCenter(items[index].btn);
      this._dpadVerticalJump = false;
    }
  }

  _moveSelectMenuHighlight(delta, snapCursor = true, closeAtEdge = true) {
    if (!this._selectMenu || delta === 0) return false;
    const { items, activeIndex, selectEl } = this._selectMenu;
    if (items.length === 0) return false;
    const firstEnabled = items.findIndex((it) => !it.disabled);
    if (delta < 0 && (activeIndex <= firstEnabled || firstEnabled < 0)) {
      if (closeAtEdge) {
        this._closeSelectMenu(snapCursor);
        return true;
      }
      return false;
    }
    let lastEnabled = -1;
    for (let i = items.length - 1; i >= 0; i--) {
      if (!items[i].disabled) {
        lastEnabled = i;
        break;
      }
    }
    if (delta > 0 && (activeIndex >= lastEnabled || lastEnabled < 0)) {
      if (closeAtEdge) {
        const rows = this._getDpadRows();
        const loc = this._locateDpadNode(rows, selectEl);
        if (loc && loc.rowIdx + 1 < rows.length) {
          const selRect = selectEl.getBoundingClientRect();
          const preferredX =
            this._dpadPreferredX !== null
              ? this._dpadPreferredX
              : selRect.left + selRect.width * 0.5;
          const destEntry = this._pickClosestEntryInRow(rows[loc.rowIdx + 1], preferredX);
          this._closeSelectMenu(false);
          if (destEntry) {
            this._snapToDpadNode(destEntry, -1, { updatePreferredX: false });
          }
          return true;
        }
      }
      return false;
    }
    const dir = delta > 0 ? 1 : -1;
    let next = activeIndex + dir;
    while (next >= 0 && next < items.length) {
      if (!items[next].disabled) {
        this._setSelectMenuActiveIndex(next, snapCursor);
        return false;
      }
      next += dir;
    }
    return false;
  }

  _openSelectMenu(selectEl, { snapCursor = true, initialMode = 'selected' } = {}) {
    if (!(selectEl instanceof HTMLSelectElement) || selectEl.disabled) return;
    if (this._selectMenu && this._selectMenu.selectEl === selectEl) {
      const current = this._selectMenu.items[this._selectMenu.activeIndex];
      if (snapCursor && current) {
        this._dpadVerticalJump = true;
        this._snapToElementCenter(current.btn);
        this._dpadVerticalJump = false;
      }
      return;
    }
    this._closeSelectMenu(false);

    const container = document.createElement('div');
    container.className = 'ds-select-menu';
    container.setAttribute('role', 'listbox');
    const accent = getComputedStyle(selectEl).getPropertyValue('--spec-color').trim();
    if (accent) {
      container.style.setProperty('--ds-menu-accent', accent);
    }

    const items = [];
    const options = Array.from(selectEl.options);
    for (let i = 0; i < options.length; i++) {
      const opt = options[i];
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'ds-select-menu-item';
      btn.setAttribute('role', 'option');
      btn.textContent = opt.textContent || opt.label || opt.value;
      if (opt.disabled) {
        btn.disabled = true;
      }
      if (i === selectEl.selectedIndex) {
        btn.classList.add('is-selected');
        btn.setAttribute('aria-selected', 'true');
      } else {
        btn.setAttribute('aria-selected', 'false');
      }
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        this._commitSelectMenuSelection(i, this._gamepadActive);
      });
      btn.addEventListener('pointerenter', (e) => {
        if (e.isTrusted && this._gamepadActive) return;
        if (!opt.disabled) {
          this._setSelectMenuActiveIndex(i, false);
        }
      });
      container.appendChild(btn);
      items.push({ btn, optionIndex: i, value: opt.value, disabled: opt.disabled });
    }

    if (items.length === 0) return;

    document.body.appendChild(container);
    const firstEnabled = items.findIndex((it) => !it.disabled);
    let initialIndex =
      initialMode === 'first'
        ? (firstEnabled >= 0 ? firstEnabled : 0)
        : (selectEl.selectedIndex >= 0 ? selectEl.selectedIndex : (firstEnabled >= 0 ? firstEnabled : 0));
    if (items[initialIndex]?.disabled) {
      initialIndex = firstEnabled >= 0 ? firstEnabled : 0;
    }

    this._selectMenu = {
      selectEl,
      container,
      items,
      activeIndex: initialIndex,
    };

    this._positionSelectMenu();
    this._setSelectMenuActiveIndex(initialIndex, snapCursor);
  }

  _commitSelectMenuSelection(optionIndex, restoreCursor = true) {
    if (!this._selectMenu) return;
    const { selectEl, items } = this._selectMenu;
    const targetItem = items[optionIndex];
    if (!targetItem || targetItem.disabled) {
      this._closeSelectMenu(restoreCursor);
      return;
    }
    this._closeSelectMenu(false);
    if (restoreCursor) {
      this._dpadVerticalJump = true;
      this._snapToElementCenter(selectEl);
      this._dpadVerticalJump = false;
    }
    if (selectEl.selectedIndex !== optionIndex) {
      selectEl.selectedIndex = optionIndex;
      selectEl.dispatchEvent(new Event('change', { bubbles: true }));
    }
  }

  _closeSelectMenu(restoreCursor = false) {
    if (!this._selectMenu) return;
    const { selectEl, container } = this._selectMenu;
    this._selectMenu = null;
    if (this._hoveredEl && container.contains(this._hoveredEl)) {
      this._setHoveredElement(null);
    }
    container.remove();
    if (restoreCursor && selectEl.isConnected) {
      this._dpadVerticalJump = true;
      this._snapToElementCenter(selectEl);
      this._dpadVerticalJump = false;
    }
  }

  _isVisibleEnabled(el) {
    if (!(el instanceof Element)) return false;
    if (el instanceof HTMLButtonElement && el.disabled) return false;
    if (el instanceof HTMLInputElement && el.disabled) return false;
    if (el instanceof HTMLSelectElement && el.disabled) return false;
    if (el.getAttribute('aria-disabled') === 'true') return false;
    const rect = el.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  }

  _getDpadRows() {
    const modal = document.querySelector('.model-backdrop:not([hidden])');
    if (modal) {
      const btns = Array.from(modal.querySelectorAll('button:not(:disabled)'))
        .filter((b) => this._isVisibleEnabled(b))
        .map((b) => ({ tileEl: b, headerEl: b, controls: [] }));
      return btns.length > 0 ? [btns] : [];
    }

    const rows = [];

    const notifBtn = document.getElementById('toggle-notifications-btn');
    if (notifBtn && this._isVisibleEnabled(notifBtn)) {
      rows.push([{ tileEl: notifBtn, headerEl: notifBtn, controls: [] }]);
    }

    const connRow = [];
    const connectBtn = document.getElementById('connect-btn');
    const motionTile = document.getElementById('motion-tile');
    if (connectBtn && this._isVisibleEnabled(connectBtn)) {
      connRow.push({ tileEl: connectBtn, headerEl: connectBtn, controls: [] });
    }
    if (motionTile && this._isVisibleEnabled(motionTile)) {
      connRow.push({ tileEl: motionTile, headerEl: motionTile, controls: [] });
    }
    if (connRow.length > 0) rows.push(connRow);

    const audioCard = document.getElementById('audio-card');
    if (audioCard && !audioCard.hidden) {
      const entries = [];
      for (const child of Array.from(audioCard.children)) {
        if (!(child instanceof HTMLElement)) continue;
        const rect = child.getBoundingClientRect();
        if (rect.width <= 0 || rect.height <= 0) continue;

        if (child.classList.contains('tile-carved')) {
          const headerEl =
            child.querySelector(':scope > .btn, :scope > .spectrum-tile-btn') || child;
          if (!this._isVisibleEnabled(headerEl)) continue;
          const controls = Array.from(
            child.querySelectorAll(
              '[data-lr-toggle="true"]:not(:disabled), [data-dpad-control="true"]:not(:disabled), [role="radiogroup"], [role="slider"]:not([aria-disabled="true"]), input[type="range"]:not(:disabled), select:not(:disabled)'
            )
          ).filter((c) => this._isVisibleEnabled(c));
          entries.push({ tileEl: child, headerEl, controls, top: rect.top, left: rect.left });
        } else if (this._isVisibleEnabled(child)) {
          entries.push({ tileEl: child, headerEl: child, controls: [], top: rect.top, left: rect.left });
        }
      }

      // Group tile entries into visual rows (top-to-bottom), sorted left-to-right within each row
      entries.sort((a, b) => (Math.abs(a.top - b.top) > 20 ? a.top - b.top : a.left - b.left));
      for (const entry of entries) {
        const lastRow = rows[rows.length - 1];
        if (
          lastRow &&
          typeof lastRow[0].top === 'number' &&
          Math.abs(lastRow[0].top - entry.top) <= 20
        ) {
          lastRow.push(entry);
        } else {
          rows.push([entry]);
        }
      }
    }

    return rows;
  }

  _locateDpadNode(rows, el) {
    if (!(el instanceof Element)) return null;
    for (let r = 0; r < rows.length; r++) {
      const row = rows[r];
      for (let c = 0; c < row.length; c++) {
        const entry = row[c];
        for (let k = 0; k < entry.controls.length; k++) {
          const ctrl = entry.controls[k];
          if (el === ctrl || ctrl.contains(el)) {
            return { rowIdx: r, colIdx: c, ctrlIdx: k };
          }
          const rangePill = el.closest('.tile-cutout-pill');
          if (rangePill && rangePill.contains(ctrl)) {
            return { rowIdx: r, colIdx: c, ctrlIdx: k };
          }
        }
        if (el === entry.headerEl || el === entry.tileEl || entry.headerEl.contains(el)) {
          return { rowIdx: r, colIdx: c, ctrlIdx: -1 };
        }
      }
    }
    return null;
  }

  _pickClosestEntryInRow(row, targetX) {
    if (!row || row.length === 0) return null;
    let best = row[0];
    let bestDist = Infinity;
    for (const entry of row) {
      const r = entry.tileEl.getBoundingClientRect();
      const cx = r.left + r.width * 0.5;
      const dist = Math.abs(cx - targetX);
      if (dist < bestDist) {
        bestDist = dist;
        best = entry;
      }
    }
    return best;
  }

  _snapToDpadNode(entry, ctrlIdx, { updatePreferredX = false } = {}) {
    if (!entry) return;
    let tileRect = entry.tileEl.getBoundingClientRect();
    if (tileRect.width <= 0 || tileRect.height <= 0) return;
    if (tileRect.top < 8 || tileRect.bottom > window.innerHeight - 8) {
      entry.tileEl.scrollIntoView({ block: 'nearest', behavior: 'instant' });
      tileRect = entry.tileEl.getBoundingClientRect();
    }

    this._dpadVerticalJump = !updatePreferredX;
    if (ctrlIdx >= 0 && ctrlIdx < entry.controls.length) {
      this._snapToTileControl(entry.controls[ctrlIdx]);
    } else if (entry.controls.length > 0) {
      // Snap cleanly onto the carved tile's upper header strip so we hit the tile toggle button, not an inner cutout
      const x = tileRect.left + tileRect.width * 0.5;
      const y = tileRect.top + Math.min(18, tileRect.height * 0.2);
      this._setPosition(x, y, true, false, true);
    } else {
      this._snapToElementCenter(entry.headerEl);
    }
    this._dpadVerticalJump = false;

    if (updatePreferredX) {
      this._dpadPreferredX = tileRect.left + tileRect.width * 0.5;
    }
  }

  _nudgeRange(input, dir) {
    if (input._triSliderApi) {
      input._triSliderApi.nudge(dir);
      this._snapToRangeThumb(input);
      return;
    }
    const { min, step } = this._getRangeGeometry(input);
    const current = parseFloat(input.value || String(min));
    this._setRangeValue(input, current + dir * step);
    this._snapToRangeThumb(input);
  }

  _startStickLoop() {
    if (this._rafId !== null) return;
    this._lastFrameTime = performance.now();
    const tick = (now) => {
      if (!this._isTabFocused()) {
        this._resetGamepadState();
        return;
      }
      const perfOn = Boolean(this.perfHud && this.perfHud.enabled);
      const t0 = perfOn ? performance.now() : 0;
      const dt = Math.min(0.05, Math.max(0, (now - this._lastFrameTime) / 1000));
      this._lastFrameTime = now;
      const hasCursor = this._stickVx !== 0 || this._stickVy !== 0;
      const hasScroll = this._scrollVx !== 0 || this._scrollVy !== 0;
      if (hasCursor) {
        this._setPosition(this.x + this._stickVx * dt, this.y + this._stickVy * dt, true);
      }
      if (hasScroll) {
        this._setGamepadActive(true);
        window.scrollBy(this._scrollVx * dt, this._scrollVy * dt);
        if (!hasCursor && this._visible) {
          this._setPosition(this.x, this.y, true, false, true);
        }
      }
      if (perfOn) {
        this.perfHud.record('cursor.tick', performance.now() - t0);
      }
      if (hasCursor || hasScroll) {
        this._rafId = requestAnimationFrame(tick);
      } else {
        this._rafId = null;
      }
    };
    this._rafId = requestAnimationFrame(tick);
  }

  _handleClickDown() {
    this._hideTooltip();
    this._el.classList.add('ds-cursor--pressed');
    const hit = document.elementFromPoint(this.x, this.y);
    if (this._selectMenu) {
      const itemBtn = hit instanceof Element ? hit.closest('.ds-select-menu-item') : null;
      if (itemBtn && this._selectMenu.container.contains(itemBtn)) {
        const idx = this._selectMenu.items.findIndex((it) => it.btn === itemBtn);
        if (idx >= 0) {
          this._commitSelectMenuSelection(idx);
        }
      } else {
        this._closeSelectMenu(false);
      }
      return;
    }

    const target = findInteractable(hit);
    const directPointer = hit instanceof Element ? hit.closest('[data-pointer-interactive]') : null;
    if (
      document.activeElement instanceof HTMLElement &&
      document.activeElement !== target &&
      document.activeElement !== directPointer
    ) {
      try { document.activeElement.blur(); } catch {}
      this._cursorFocusedEl = null;
    }

    if (target instanceof HTMLInputElement && target.type === 'range') {
      const geom = this._getRangeGeometry(target);
      this._axisLock = geom.isVertical
        ? { axis: 'y', fixedX: geom.centerX, minY: geom.trackStart, maxY: geom.trackEnd }
        : { axis: 'x', fixedY: geom.centerY, minX: geom.trackStart, maxX: geom.trackEnd };
      this._draggingRange = target;
      if (target._triSliderApi) {
        this._setPosition(this.x, this.y, true, false, true);
        target._triSliderApi.beginDrag(this.x, this.y);
      } else {
        this._setPosition(this.x, this.y, true, false);
      }
    } else if (target instanceof HTMLElement && target.getAttribute('role') === 'slider') {
      const rect = target.getBoundingClientRect();
      const isVertical = target.getAttribute('aria-orientation') === 'vertical';
      this._axisLock = isVertical
        ? { axis: 'y', fixedX: Math.max(rect.left, Math.min(rect.right, this.x)), minY: rect.top, maxY: rect.bottom }
        : { axis: 'x', fixedY: Math.max(rect.top, Math.min(rect.bottom, this.y)), minX: rect.left, maxX: rect.right };
      target.focus({ preventScroll: true });
      this._cursorFocusedEl = target;
      this._draggingPointerTarget = target;
      this._setPosition(this.x, this.y, true, false);
      this._dispatchPointerEvent(this._draggingPointerTarget, 'pointerdown');
    } else if (directPointer) {
      if (directPointer instanceof HTMLElement && directPointer.tabIndex >= 0) {
        directPointer.focus({ preventScroll: true });
        this._cursorFocusedEl = directPointer;
      }
      if (directPointer.getAttribute('role') === 'separator') {
        const isVerticalBar = directPointer.getAttribute('aria-orientation') === 'vertical';
        this._axisLock = isVerticalBar
          ? { axis: 'x', fixedY: this.y }
          : { axis: 'y', fixedX: this.x };
      }
      const nowClick = performance.now();
      const isDblClick =
        this._lastClickTarget === directPointer &&
        nowClick - this._lastClickAt <= 350 &&
        Math.hypot(this.x - this._lastClickX, this.y - this._lastClickY) <= 12;
      this._lastClickTarget = directPointer;
      this._lastClickAt = nowClick;
      this._lastClickX = this.x;
      this._lastClickY = this.y;

      this._draggingPointerTarget = directPointer;
      this._dispatchPointerEvent(this._draggingPointerTarget, 'pointerdown');
      this._updateCursorShape();

      if (isDblClick) {
        this._lastClickAt = 0;
        directPointer.dispatchEvent(
          new MouseEvent('dblclick', {
            bubbles: true,
            cancelable: true,
            clientX: this.x,
            clientY: this.y,
            button: 0,
          })
        );
      }
    } else if (target instanceof HTMLElement) {
      if (target instanceof HTMLSelectElement) {
        target.focus({ preventScroll: true });
        this._cursorFocusedEl = target;
        this._openSelectMenu(target);
      } else {
        // Avoid programmatic focus() on plain buttons so virtual pointer clicks behave like mouse
        // clicks and don't trigger sticky :focus-visible overlays after the cursor moves away.
        if (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement || target.isContentEditable) {
          target.focus({ preventScroll: true });
          this._cursorFocusedEl = target;
        }
        target.click();
      }
    }
  }

  _handleClickUp({ keepPressedVisual = false } = {}) {
    if (!keepPressedVisual) {
      this._el.classList.remove('ds-cursor--pressed');
    }
    if (this._draggingRange && this._draggingRange._triSliderApi) {
      this._draggingRange._triSliderApi.endDrag();
    }
    this._draggingRange = null;
    this._axisLock = null;
    if (this._draggingPointerTarget) {
      this._dispatchPointerEvent(this._draggingPointerTarget, 'pointerup');
      this._draggingPointerTarget = null;
    }
    this._updateCursorShape();
  }

  _triggerTapClick() {
    if (this._tapFlashTimer !== null) {
      clearTimeout(this._tapFlashTimer);
      this._tapFlashTimer = null;
    }
    this._setGamepadActive(true);
    if (!this._visible) {
      this._setVisible(true);
    }
    this._handleClickDown();
    this._handleClickUp({ keepPressedVisual: true });
    this._tapFlashTimer = setTimeout(() => {
      this._tapFlashTimer = null;
      if (!this._prevClick) {
        this._el.classList.remove('ds-cursor--pressed');
      }
    }, 75);
  }

  /**
   * Feed DualSense input state (left analog stick, relative touchpad + tap-to-click, Cross / touchpad / L3 / R3 click).
   * @param {import('./dualsense-client.js').DualSenseInputDetail} input
   */
  updateInput({ axes, buttons, touches } = {}) {
    if (!this._isTabFocused()) {
      this._resetGamepadState();
      if (buttons) {
        this._prevClick = Boolean(buttons.buttonCross || buttons.buttonPad || buttons.buttonL3 || buttons.buttonR3);
        this._prevCircle = Boolean(buttons.buttonCircle);
      }
      return;
    }

    if (axes) {
      const nx = (axes.leftStickX - 128) / 127;
      const ny = (axes.leftStickY - 128) / 127;
      const mag = Math.hypot(nx, ny);
      if (mag > this.stickDeadzone) {
        const normMag = Math.min(1, (mag - this.stickDeadzone) / (1 - this.stickDeadzone));
        const speed = Math.pow(normMag, 1.6) * this.stickSpeed;
        this._stickVx = (nx / mag) * speed;
        this._stickVy = (ny / mag) * speed;
        this._startStickLoop();
      } else {
        this._stickVx = 0;
        this._stickVy = 0;
      }

      const rx = (axes.rightStickX - 128) / 127;
      const ry = (axes.rightStickY - 128) / 127;
      const rMag = Math.hypot(rx, ry);
      if (rMag > this.stickDeadzone) {
        const normMag = Math.min(1, (rMag - this.stickDeadzone) / (1 - this.stickDeadzone));
        const speed = Math.pow(normMag, 1.6) * this.scrollSpeed;
        this._scrollVx = (rx / rMag) * speed;
        this._scrollVy = (ry / rMag) * speed;
        this._startStickLoop();
      } else {
        this._scrollVx = 0;
        this._scrollVy = 0;
      }
    }

    const physicalClickNow = Boolean(
      buttons && (buttons.buttonCross || buttons.buttonPad || buttons.buttonL3 || buttons.buttonR3)
    );
    let tapTriggered = false;

    if (Array.isArray(touches)) {
      const nowTouch = performance.now();
      const activeTouches = touches.filter((t) => t && t.active);
      if (activeTouches.length >= 2) {
        this._tapCancelled = true;
        this._tapTouchId = null;
        const t0 = activeTouches[0];
        const t1 = activeTouches[1];
        const cx = 0.5 * (t0.x + t1.x);
        const cy = 0.5 * (t0.y + t1.y);
        const key = `${t0.id}:${t1.id}`;
        if (this._twoFingerKey === key) {
          const dx = cx - this._lastTwoFingerX;
          const dy = cy - this._lastTwoFingerY;
          if (dx !== 0 || dy !== 0) {
            this._setGamepadActive(true);
            window.scrollBy(-dx * this.touchScrollSensitivity, -dy * this.touchScrollSensitivity);
            if (this._visible) {
              this._setPosition(this.x, this.y, true, false, true);
            }
          }
        }
        this._twoFingerKey = key;
        this._lastTwoFingerX = cx;
        this._lastTwoFingerY = cy;
        this._lastTouchId = null;
      } else if (activeTouches.length === 1) {
        this._twoFingerKey = null;
        const primary = activeTouches[0];
        if (this._lastTouchId !== primary.id) {
          // Fresh single-finger touchdown: start tap candidate
          this._tapTouchId = primary.id;
          this._tapStartX = primary.x;
          this._tapStartY = primary.y;
          this._tapStartMs = nowTouch;
          this._tapMaxDist = 0;
          this._tapCancelled = physicalClickNow;
        } else {
          if (physicalClickNow) {
            this._tapCancelled = true;
          }
          const totalDist = Math.hypot(primary.x - this._tapStartX, primary.y - this._tapStartY);
          if (totalDist > this._tapMaxDist) this._tapMaxDist = totalDist;
          if (totalDist > 45) {
            this._tapCancelled = true;
          }
          // Suppress sub-10-unit touch jitter during the first 55 ms so quick taps stay dead-center on target
          const holdMs = nowTouch - this._tapStartMs;
          if (totalDist > 10 || holdMs > 55) {
            const dx = primary.x - this._lastTouchX;
            const dy = primary.y - this._lastTouchY;
            if (dx !== 0 || dy !== 0) {
              this._setPosition(
                this.x + dx * this.touchSensitivity,
                this.y + dy * this.touchSensitivity,
                true
              );
            }
          }
        }
        this._lastTouchId = primary.id;
        this._lastTouchX = primary.x;
        this._lastTouchY = primary.y;
      } else {
        if (
          this._tapTouchId !== null &&
          !this._tapCancelled &&
          !physicalClickNow &&
          !this._prevClick &&
          nowTouch - this._tapStartMs <= 260 &&
          this._tapMaxDist <= 45
        ) {
          tapTriggered = true;
        }
        this._tapTouchId = null;
        this._tapCancelled = false;
        this._twoFingerKey = null;
        this._lastTouchId = null;
      }
    }

    if (buttons) {
      const circlePressed = Boolean(buttons.buttonCircle);
      if (circlePressed && !this._prevCircle && this._selectMenu) {
        this._closeSelectMenu(true);
      }
      this._prevCircle = circlePressed;

      const clickPressed = physicalClickNow;
      if (clickPressed && !this._prevClick) {
        this._tapCancelled = true;
        this._handleClickDown();
      } else if (!clickPressed && this._prevClick) {
        this._handleClickUp();
      }
      this._prevClick = clickPressed;
    }

    if (tapTriggered && !this._prevClick) {
      this._triggerTapClick();
    }

    if (buttons) {
      const dpadDir = (buttons.dpadRight ? 1 : 0) - (buttons.dpadLeft ? 1 : 0);
      const dpadY = (buttons.dpadDown ? 1 : 0) - (buttons.dpadUp ? 1 : 0);

      if (dpadDir !== 0 && !this._selectMenu) {
        const now = performance.now();
        const rows = this._getDpadRows();
        const loc = this._locateDpadNode(rows, this._hoveredEl || document.elementFromPoint(this.x, this.y));

        if (!loc) {
          if (dpadDir !== this._prevDpadDir && rows.length > 0) {
            const preferredX = this._dpadPreferredX !== null ? this._dpadPreferredX : this.x;
            const targetRow = rows[Math.min(1, rows.length - 1)];
            const entry = this._pickClosestEntryInRow(targetRow, preferredX);
            this._snapToDpadNode(entry, -1, { updatePreferredX: true });
          }
        } else {
          const entry = rows[loc.rowIdx][loc.colIdx];
          const activeCtrl = loc.ctrlIdx >= 0 ? entry.controls[loc.ctrlIdx] : null;
          const isLrToggle =
            activeCtrl instanceof HTMLElement && activeCtrl.getAttribute('data-lr-toggle') === 'true';
          const isRadioGroup =
            activeCtrl instanceof HTMLElement && activeCtrl.getAttribute('role') === 'radiogroup';
          const isRange = activeCtrl instanceof HTMLInputElement && activeCtrl.type === 'range';
          const isSliderRole =
            activeCtrl instanceof HTMLElement && activeCtrl.getAttribute('role') === 'slider';

          if (isLrToggle) {
            if (dpadDir !== this._prevDpadDir) {
              activeCtrl.dispatchEvent(
                new KeyboardEvent('keydown', {
                  key: dpadDir > 0 ? 'ArrowRight' : 'ArrowLeft',
                  bubbles: true,
                  cancelable: true,
                })
              );
            }
          } else if (isRadioGroup) {
            if (dpadDir !== this._prevDpadDir) {
              this._nudgeRadioGroup(activeCtrl, dpadDir);
            }
          } else if (isRange || isSliderRole) {
            const nudge = () => {
              if (isRange) {
                this._nudgeRange(activeCtrl, dpadDir);
              } else if (isSliderRole) {
                activeCtrl.focus({ preventScroll: true });
                activeCtrl.dispatchEvent(
                  new KeyboardEvent('keydown', {
                    key: dpadDir > 0 ? 'ArrowRight' : 'ArrowLeft',
                    bubbles: true,
                    cancelable: true,
                  })
                );
                this._snapToSliderHandle(activeCtrl);
              }
            };
            if (dpadDir !== this._prevDpadDir) {
              this._dpadHoldStartAt = now;
              this._dpadLastRepeatAt = now;
              nudge();
            } else if (now - this._dpadHoldStartAt >= 280 && now - this._dpadLastRepeatAt >= 65) {
              this._dpadLastRepeatAt = now;
              nudge();
            }
          } else {
            // Top-level tile or pulldown button: move horizontally to adjacent tile in the same row
            const moveHoriz = () => {
              const row = rows[loc.rowIdx];
              const nextCol = loc.colIdx + dpadDir;
              if (nextCol < 0 || nextCol >= row.length) return;
              const neighbor = row[nextCol];
              const nextCtrlIdx =
                activeCtrl instanceof HTMLSelectElement
                  ? neighbor.controls.findIndex((c) => c instanceof HTMLSelectElement)
                  : -1;
              this._snapToDpadNode(neighbor, nextCtrlIdx, { updatePreferredX: true });
            };
            if (dpadDir !== this._prevDpadDir) {
              this._dpadHoldStartAt = now;
              this._dpadLastRepeatAt = now;
              moveHoriz();
            } else if (now - this._dpadHoldStartAt >= 320 && now - this._dpadLastRepeatAt >= 120) {
              this._dpadLastRepeatAt = now;
              moveHoriz();
            }
          }
        }
      }
      this._prevDpadDir = dpadDir;

      if (dpadY !== 0) {
        const now = performance.now();
        if (this._selectMenu) {
          if (dpadY !== this._prevDpadY) {
            this._dpadYHoldStartAt = now;
            this._dpadYLastRepeatAt = now;
            this._moveSelectMenuHighlight(dpadY, true, true);
          } else if (now - this._dpadYHoldStartAt >= 280 && now - this._dpadYLastRepeatAt >= 95) {
            this._dpadYLastRepeatAt = now;
            this._moveSelectMenuHighlight(dpadY, true, false);
          }
        } else if (dpadY !== this._prevDpadY) {
          this._dpadYHoldStartAt = now;
          this._dpadYLastRepeatAt = now;
          const rows = this._getDpadRows();
          const loc = this._locateDpadNode(rows, this._hoveredEl || document.elementFromPoint(this.x, this.y));

          if (!loc) {
            if (rows.length > 0) {
              const preferredX = this._dpadPreferredX !== null ? this._dpadPreferredX : this.x;
              const targetRow = dpadY < 0 ? rows[rows.length - 1] : rows[0];
              const entry = this._pickClosestEntryInRow(targetRow, preferredX);
              this._snapToDpadNode(entry, -1, { updatePreferredX: this._dpadPreferredX === null });
            }
          } else {
            const entry = rows[loc.rowIdx][loc.colIdx];
            const activeCtrl = loc.ctrlIdx >= 0 ? entry.controls[loc.ctrlIdx] : null;
            if (this._dpadPreferredX === null) {
              const r = entry.tileEl.getBoundingClientRect();
              this._dpadPreferredX = r.left + r.width * 0.5;
            }

            if (dpadY > 0) {
              // Moving Down
              if (activeCtrl instanceof HTMLSelectElement) {
                this._openSelectMenu(activeCtrl, { snapCursor: true, initialMode: 'first' });
              } else if (loc.ctrlIdx + 1 < entry.controls.length) {
                this._snapToDpadNode(entry, loc.ctrlIdx + 1, { updatePreferredX: false });
              } else if (loc.rowIdx + 1 < rows.length) {
                const destEntry = this._pickClosestEntryInRow(rows[loc.rowIdx + 1], this._dpadPreferredX);
                this._snapToDpadNode(destEntry, -1, { updatePreferredX: false });
              }
            } else {
              // Moving Up
              if (loc.ctrlIdx > 0) {
                this._snapToDpadNode(entry, loc.ctrlIdx - 1, { updatePreferredX: false });
              } else if (loc.ctrlIdx === 0) {
                this._snapToDpadNode(entry, -1, { updatePreferredX: false });
              } else if (loc.rowIdx > 0) {
                const destEntry = this._pickClosestEntryInRow(rows[loc.rowIdx - 1], this._dpadPreferredX);
                const destCtrlIdx =
                  destEntry && destEntry.controls.length > 0 ? destEntry.controls.length - 1 : -1;
                this._snapToDpadNode(destEntry, destCtrlIdx, { updatePreferredX: false });
              }
            }
          }
        }
      }
      this._prevDpadY = dpadY;
    }
  }

  destroy() {
    if (this._rafId !== null) {
      cancelAnimationFrame(this._rafId);
      this._rafId = null;
    }
    window.removeEventListener('pointermove', this._onPointerMove);
    document.removeEventListener('mouseleave', this._onMouseLeave);
    window.removeEventListener('pointerdown', this._onPointerDown);
    window.removeEventListener('mousedown', this._onMouseDown, true);
    window.removeEventListener('pointerup', this._onPointerUp);
    window.removeEventListener('pointercancel', this._onPointerUp);
    window.removeEventListener('resize', this._onResize);
    window.removeEventListener('scroll', this._onScroll);
    window.removeEventListener('keydown', this._onKeyDown, true);
    window.removeEventListener('blur', this._onFocusLost);
    document.removeEventListener('visibilitychange', this._onFocusLost);
    this._closeSelectMenu(false);
    this._setVisible(false);
    this._setGamepadActive(false);
    this._el.remove();
  }
}
