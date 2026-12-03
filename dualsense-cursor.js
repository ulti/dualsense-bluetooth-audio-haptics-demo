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
   */
  constructor({
    haptics = null,
    stickSpeed = 850,
    scrollSpeed = 1200,
    stickDeadzone = 0.14,
    touchSensitivity = 0.85,
    touchScrollSensitivity = 1.1,
    requireFocus = true,
  } = {}) {
    this.haptics = haptics;
    this.stickSpeed = stickSpeed;
    this.scrollSpeed = scrollSpeed;
    this.stickDeadzone = stickDeadzone;
    this.touchSensitivity = touchSensitivity;
    this.touchScrollSensitivity = touchScrollSensitivity;
    this.requireFocus = requireFocus;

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

    this._prevClick = false;
    this._draggingRange = null;
    this._draggingPointerTarget = null;
    this._lastPointerHit = null;
    this._hoveredEl = null;
    this._lastHoverHapticAt = 0;
    this._prevDpadDir = 0;
    this._prevDpadY = 0;
    this._dpadHoldStartAt = 0;
    this._dpadLastRepeatAt = 0;

    this._ensureStyles();
    this._el = this._createCursorElement();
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
      .ds-cursor--hover .ds-cursor-svg {
        transform: scale(1.14);
        filter: drop-shadow(0 0 6px rgba(56, 189, 248, 0.65));
      }
      .ds-cursor--pressed .ds-cursor-svg {
        transform: scale(0.9);
      }
      .ds-hover {
        outline: 2px solid rgba(56, 189, 248, 0.75);
        outline-offset: 2px;
      }
    `;
    document.head.appendChild(style);
  }

  _createCursorElement() {
    const el = document.createElement('div');
    el.className = 'ds-cursor';
    el.setAttribute('aria-hidden', 'true');
    el.innerHTML = `
      <svg class="ds-cursor-svg" width="22" height="22" viewBox="0 0 24 24" fill="none">
        <path d="M4 2L19.5 11.5L12.5 13.5L9.5 20.5L4 2Z" fill="#f8fafc" stroke="#0f172a" stroke-width="1.8" stroke-linejoin="round"/>
      </svg>
    `;
    document.body.appendChild(el);
    return el;
  }

  _bindEvents() {
    this._onPointerMove = (e) => {
      if (!e.isTrusted || e.pointerType !== 'mouse') return;
      this._setPosition(e.clientX, e.clientY, true, true);
    };
    this._onMouseLeave = () => {
      this._setVisible(false);
    };
    this._onPointerDown = (e) => {
      if (!e.isTrusted || e.pointerType !== 'mouse') return;
      this._el.classList.add('ds-cursor--pressed');
    };
    this._onPointerUp = (e) => {
      if (!e.isTrusted || e.pointerType !== 'mouse') return;
      this._el.classList.remove('ds-cursor--pressed');
    };
    this._onResize = () => {
      this._setPosition(this.x, this.y, this._visible);
    };
    this._onFocusLost = () => {
      if (!this._isTabFocused()) {
        this._resetGamepadState();
      }
    };

    window.addEventListener('pointermove', this._onPointerMove, { passive: true });
    document.addEventListener('mouseleave', this._onMouseLeave);
    window.addEventListener('pointerdown', this._onPointerDown, { passive: true });
    window.addEventListener('pointerup', this._onPointerUp, { passive: true });
    window.addEventListener('pointercancel', this._onPointerUp, { passive: true });
    window.addEventListener('resize', this._onResize, { passive: true });
    window.addEventListener('blur', this._onFocusLost);
    document.addEventListener('visibilitychange', this._onFocusLost);
  }

  _isTabFocused() {
    if (!this.requireFocus) return true;
    if (typeof document === 'undefined') return true;
    return document.visibilityState === 'visible' && document.hasFocus();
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
    this._draggingRange = null;
    if (this._draggingPointerTarget) {
      this._dispatchPointerEvent(this._draggingPointerTarget, 'pointerup');
      this._draggingPointerTarget = null;
    }
    this._el.classList.remove('ds-cursor--pressed');
    this._prevDpadDir = 0;
    this._prevDpadY = 0;
  }

  _setVisible(visible) {
    this._visible = visible;
    this._el.classList.toggle('ds-cursor--visible', visible);
    document.documentElement.classList.toggle('ds-cursor-hidden', visible);
    if (!visible) {
      this._setHoveredElement(null);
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
   * Programmatically move the simulated cursor to viewport coordinates without
   * emitting synthetic pointer events.
   * @param {number} x
   * @param {number} y
   */
  moveTo(x, y) {
    this._setPosition(x, y, this._visible, true);
  }

  _setPosition(x, y, show = true, fromMouse = false) {
    const maxX = Math.max(0, window.innerWidth - 1);
    const maxY = Math.max(0, window.innerHeight - 1);
    this.x = Math.max(0, Math.min(maxX, x));
    this.y = Math.max(0, Math.min(maxY, y));
    this._el.style.transform = `translate3d(${this.x}px, ${this.y}px, 0)`;

    if (show && !this._visible) {
      this._setVisible(true);
    }

    if (this._draggingRange) {
      this._scrubRange(this._draggingRange);
    }

    const hit = document.elementFromPoint(this.x, this.y);
    const interactable = findInteractable(hit);
    this._setHoveredElement(interactable);

    if (!fromMouse) {
      if (this._draggingPointerTarget) {
        this._dispatchPointerEvent(this._draggingPointerTarget, 'pointermove');
      } else {
        const isDirectPointerTarget =
          (interactable && interactable.getAttribute('role') === 'slider') ||
          (hit instanceof Element && hit.hasAttribute('data-pointer-interactive'));
        const pointerHit = isDirectPointerTarget ? hit : null;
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

  _setHoveredElement(nextEl) {
    if (nextEl === this._hoveredEl) return;
    if (this._hoveredEl) {
      this._hoveredEl.classList.remove('ds-hover');
    }
    this._hoveredEl = nextEl;
    if (nextEl) {
      nextEl.classList.add('ds-hover');
      this._el.classList.add('ds-cursor--hover');
      const now = performance.now();
      if (this.haptics && now - this._lastHoverHapticAt >= 40) {
        this._lastHoverHapticAt = now;
        this.haptics.trigger('hover');
      }
    } else {
      this._el.classList.remove('ds-cursor--hover');
    }
  }

  _scrubRange(input) {
    const rect = input.getBoundingClientRect();
    if (rect.width <= 0) return;
    const ratio = Math.max(0, Math.min(1, (this.x - rect.left) / rect.width));
    const min = parseFloat(input.min || '0');
    const max = parseFloat(input.max || '100');
    const step = parseFloat(input.step || '1');
    const raw = min + ratio * (max - min);
    const stepped = step > 0 ? Math.round((raw - min) / step) * step + min : raw;
    const clamped = Math.max(min, Math.min(max, Number(stepped.toFixed(6))));
    if (String(clamped) !== input.value) {
      input.value = String(clamped);
      input.dispatchEvent(new Event('input', { bubbles: true }));
    }
  }

  _nudgeRange(input, dir) {
    const min = parseFloat(input.min || '0');
    const max = parseFloat(input.max || '100');
    const step = parseFloat(input.step || '1') || 1;
    const current = parseFloat(input.value || '0');
    const next = Math.max(min, Math.min(max, Number((current + dir * step).toFixed(6))));
    if (String(next) !== input.value) {
      input.value = String(next);
      input.dispatchEvent(new Event('input', { bubbles: true }));
    }
  }

  _startStickLoop() {
    if (this._rafId !== null) return;
    this._lastFrameTime = performance.now();
    const tick = (now) => {
      if (!this._isTabFocused()) {
        this._resetGamepadState();
        return;
      }
      const dt = Math.min(0.05, Math.max(0, (now - this._lastFrameTime) / 1000));
      this._lastFrameTime = now;
      const hasCursor = this._stickVx !== 0 || this._stickVy !== 0;
      const hasScroll = this._scrollVx !== 0 || this._scrollVy !== 0;
      if (hasCursor) {
        this._setPosition(this.x + this._stickVx * dt, this.y + this._stickVy * dt, true);
      }
      if (hasScroll) {
        window.scrollBy(this._scrollVx * dt, this._scrollVy * dt);
      }
      if (hasCursor || hasScroll) {
        this._rafId = requestAnimationFrame(tick);
      } else {
        this._rafId = null;
      }
    };
    this._rafId = requestAnimationFrame(tick);
  }

  /**
   * Feed DualSense input state (left analog stick, relative touchpad, Cross / touchpad click).
   * @param {import('./dualsense-client.js').DualSenseInputDetail} input
   */
  updateInput({ axes, buttons, touches } = {}) {
    if (!this._isTabFocused()) {
      this._resetGamepadState();
      if (buttons) {
        this._prevClick = Boolean(buttons.buttonCross || buttons.buttonPad);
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

    if (Array.isArray(touches)) {
      const activeTouches = touches.filter((t) => t && t.active);
      if (activeTouches.length >= 2) {
        const t0 = activeTouches[0];
        const t1 = activeTouches[1];
        const cx = 0.5 * (t0.x + t1.x);
        const cy = 0.5 * (t0.y + t1.y);
        const key = `${t0.id}:${t1.id}`;
        if (this._twoFingerKey === key) {
          const dx = cx - this._lastTwoFingerX;
          const dy = cy - this._lastTwoFingerY;
          if (dx !== 0 || dy !== 0) {
            window.scrollBy(-dx * this.touchScrollSensitivity, -dy * this.touchScrollSensitivity);
          }
        }
        this._twoFingerKey = key;
        this._lastTwoFingerX = cx;
        this._lastTwoFingerY = cy;
        this._lastTouchId = null;
      } else if (activeTouches.length === 1) {
        this._twoFingerKey = null;
        const primary = activeTouches[0];
        if (this._lastTouchId === primary.id) {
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
        this._lastTouchId = primary.id;
        this._lastTouchX = primary.x;
        this._lastTouchY = primary.y;
      } else {
        this._twoFingerKey = null;
        this._lastTouchId = null;
      }
    }

    if (buttons) {
      const clickPressed = Boolean(buttons.buttonCross || buttons.buttonPad);
      if (clickPressed && !this._prevClick) {
        this._el.classList.add('ds-cursor--pressed');
        const hit = document.elementFromPoint(this.x, this.y);
        const target = findInteractable(hit);
        if (target instanceof HTMLInputElement && target.type === 'range') {
          this._draggingRange = target;
          this._scrubRange(target);
        } else if (target instanceof HTMLElement && target.getAttribute('role') === 'slider') {
          target.focus({ preventScroll: true });
          this._draggingPointerTarget = hit instanceof Element ? hit : target;
          this._dispatchPointerEvent(this._draggingPointerTarget, 'pointerdown');
        } else if (hit instanceof Element && hit.hasAttribute('data-pointer-interactive')) {
          this._draggingPointerTarget = hit;
          this._dispatchPointerEvent(this._draggingPointerTarget, 'pointerdown');
        } else if (target instanceof HTMLElement) {
          target.focus({ preventScroll: true });
          if (target instanceof HTMLSelectElement && typeof target.showPicker === 'function') {
            try { target.showPicker(); } catch (e) { target.click(); }
          } else {
            target.click();
          }
        }
      } else if (!clickPressed && this._prevClick) {
        this._el.classList.remove('ds-cursor--pressed');
        this._draggingRange = null;
        if (this._draggingPointerTarget) {
          this._dispatchPointerEvent(this._draggingPointerTarget, 'pointerup');
          this._draggingPointerTarget = null;
        }
      }
      this._prevClick = clickPressed;

      const dpadDir = (buttons.dpadRight ? 1 : 0) - (buttons.dpadLeft ? 1 : 0);
      const isRangeHover =
        this._hoveredEl instanceof HTMLInputElement && this._hoveredEl.type === 'range';
      const isSliderRoleHover =
        this._hoveredEl instanceof HTMLElement &&
        this._hoveredEl.getAttribute('role') === 'slider';
      const pointerCandidate =
        this._draggingPointerTarget ||
        this._lastPointerHit ||
        document.elementFromPoint(this.x, this.y);
      const directPointerEl =
        pointerCandidate instanceof Element && pointerCandidate.hasAttribute('data-pointer-interactive')
          ? pointerCandidate
          : null;
      if (dpadDir !== 0 && (isRangeHover || isSliderRoleHover || directPointerEl)) {
        const nudge = () => {
          if (isRangeHover) {
            this._nudgeRange(/** @type {HTMLInputElement} */ (this._hoveredEl), dpadDir);
          } else {
            const keyTarget = isSliderRoleHover ? this._hoveredEl : directPointerEl;
            if (keyTarget) {
              keyTarget.dispatchEvent(
                new KeyboardEvent('keydown', {
                  key: dpadDir > 0 ? 'ArrowRight' : 'ArrowLeft',
                  bubbles: true,
                  cancelable: true,
                })
              );
            }
          }
        };
        const now = performance.now();
        if (dpadDir !== this._prevDpadDir) {
          this._dpadHoldStartAt = now;
          this._dpadLastRepeatAt = now;
          nudge();
        } else if (now - this._dpadHoldStartAt >= 280 && now - this._dpadLastRepeatAt >= 65) {
          this._dpadLastRepeatAt = now;
          nudge();
        }
      }
      this._prevDpadDir = dpadDir;

      const dpadY = (buttons.dpadDown ? 1 : 0) - (buttons.dpadUp ? 1 : 0);
      if (dpadY !== 0 && dpadY !== this._prevDpadY && directPointerEl) {
        directPointerEl.dispatchEvent(
          new KeyboardEvent('keydown', {
            key: dpadY > 0 ? 'ArrowDown' : 'ArrowUp',
            bubbles: true,
            cancelable: true,
          })
        );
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
    window.removeEventListener('pointerup', this._onPointerUp);
    window.removeEventListener('pointercancel', this._onPointerUp);
    window.removeEventListener('resize', this._onResize);
    window.removeEventListener('blur', this._onFocusLost);
    document.removeEventListener('visibilitychange', this._onFocusLost);
    this._setVisible(false);
    this._el.remove();
  }
}
