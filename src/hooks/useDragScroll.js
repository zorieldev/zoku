import { useEffect, useLayoutEffect, useRef } from 'react';
import { useLocation, useNavigationType } from 'react-router-dom';

const LEFT_MOUSE_BUTTON = 0;
const LEFT_MOUSE_BUTTON_MASK = 1;
const DRAG_SCROLL_THRESHOLD = 5;
const MAX_INERTIA_VELOCITY = 2.5;
const INERTIA_FRICTION = 0.92;
const MIN_INERTIA_VELOCITY = 0.04;
const CLICK_SUPPRESSION_TIMEOUT = 150;
const MAX_SCROLL_HISTORY_ENTRIES = 50;

const RUBBER_BAND_RESISTANCE = 0.3;
const MIN_SPRING_VELOCITY = 0.3;

const isEditableTarget = (target) => {
  if (!(target instanceof Element)) return false;
  return Boolean(target.closest("input, textarea, select, [contenteditable='true']"));
};

const rubberBandClamp = (offset, dimension) => {
  return (
    (offset * dimension * RUBBER_BAND_RESISTANCE) /
    (dimension + RUBBER_BAND_RESISTANCE * Math.abs(offset))
  );
};

const getNearestScrollable = (target, rootEl, isHorizontal) => {
  if (!(target instanceof Element) || !rootEl) return rootEl;

  let current = target;
  while (current && current !== rootEl.parentElement) {
    if (current instanceof HTMLElement && current !== rootEl) {
      const scrollSize = isHorizontal ? current.scrollWidth : current.scrollHeight;
      const clientSize = isHorizontal ? current.clientWidth : current.clientHeight;
      if (scrollSize > clientSize) {
        const overflow = window.getComputedStyle(current)[isHorizontal ? 'overflowX' : 'overflowY'];
        if (overflow === 'auto' || overflow === 'scroll') return current;
      }
    }
    if (current === rootEl) break;
    current = current.parentElement;
  }

  return rootEl;
};

// Historial global a nivel de módulo para que persista aunque los componentes (como Carruseles) se desmonten
const globalScrollHistory = new Map();

function normalizeScrollPathname(pathname) {
  if (typeof pathname !== 'string') return '';
  const match = pathname.match(/^\/anime\/([^/]+)/);
  if (match) {
    return `/anime/${match[1]}`;
  }
  return pathname;
}

export function useDragScroll(scrollRef, options = {}) {
  const {
    direction = 'vertical',
    id = null,
    springStiffness = 0.18,
    springDamping = 0.55,
    ignoreSelector = null,
    useNestedScrollTarget = false,
    nestedScrollSelector = null,
    allowEditableDrag = false,
  } = options;

  const isHorizontal = direction === 'horizontal';

  const location = useLocation();
  const navigationType = useNavigationType();
  const isRestoring = useRef(false);
  const prevPathRef = useRef(location.pathname);
  const dragState = useRef(null);
  const inertiaFrame = useRef(null);
  const suppressNextClick = useRef(false);
  const clickSuppressionTimeout = useRef(null);

  const rubberBandState = useRef({ active: false, offset: 0, velocity: 0, animFrame: null });

  useEffect(() => {
    if (!id) return;
    const el = scrollRef.current;
    if (!el) return;

    let cachedMaxScroll = null;
    let lastMetricsAt = 0;

    const refreshMetrics = () => {
      cachedMaxScroll = Math.max(
        0,
        isHorizontal ? el.scrollWidth - el.clientWidth : el.scrollHeight - el.clientHeight,
      );
      lastMetricsAt = performance.now();
    };

    refreshMetrics();

    let resizeObserver = null;
    let observedChild = null;
    if (typeof ResizeObserver !== 'undefined') {
      resizeObserver = new ResizeObserver(refreshMetrics);
      resizeObserver.observe(el);
      if (el.firstElementChild) {
        observedChild = el.firstElementChild;
        resizeObserver.observe(observedChild);
      }
    }

    let mutationObserver = null;
    if (typeof MutationObserver !== 'undefined') {
      mutationObserver = new MutationObserver(() => {
        if (resizeObserver && el.firstElementChild !== observedChild) {
          if (observedChild) {
            resizeObserver.unobserve(observedChild);
          }
          observedChild = el.firstElementChild || null;
          if (observedChild) {
            resizeObserver.observe(observedChild);
          }
        }
        refreshMetrics();
      });
      mutationObserver.observe(el, { childList: true });
    }

    const handleScroll = () => {
      if (isRestoring.current) return;
      const normalizedPath = normalizeScrollPathname(location.pathname);
      const historyKey = `${normalizedPath}-${id}`;
      const currentScroll = isHorizontal ? el.scrollLeft : el.scrollTop;
      const now = performance.now();
      if (
        cachedMaxScroll === null ||
        (!resizeObserver && now - lastMetricsAt > 120) ||
        currentScroll > cachedMaxScroll
      ) {
        refreshMetrics();
      }
      const maxScroll = cachedMaxScroll;
      const safeScroll = Math.max(0, Math.min(currentScroll, maxScroll));
      const isBottom = maxScroll > 0 && safeScroll >= maxScroll - 4;

      globalScrollHistory.set(historyKey, {
        position: safeScroll,
        isBottom,
      });

      if (globalScrollHistory.size > MAX_SCROLL_HISTORY_ENTRIES) {
        globalScrollHistory.delete(globalScrollHistory.keys().next().value);
      }
    };

    el.addEventListener('scroll', handleScroll, { passive: true });
    return () => {
      el.removeEventListener('scroll', handleScroll);
      mutationObserver?.disconnect();
      resizeObserver?.disconnect();
    };
  }, [location.pathname, scrollRef, id, isHorizontal]);

  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!id || !el) return;

    const prevPath = prevPathRef.current;
    prevPathRef.current = location.pathname;

    const prevNorm = normalizeScrollPathname(prevPath);
    const currNorm = normalizeScrollPathname(location.pathname);

    // Si la navegación es dentro del mismo anime (ej. /anime/1 <-> /anime/1/ratings),
    // no se trata de una nueva vista: preservar la posición de scroll sin saltar al TOP
    if (prevNorm && currNorm && prevNorm === currNorm && prevNorm.startsWith('/anime/')) {
      return;
    }

    isRestoring.current = true;
    let timeout = null;
    let cleanupRestore = null;
    const historyKey = `${currNorm}-${id}`;

    if (navigationType === 'POP') {
      const rawEntry = globalScrollHistory.get(historyKey) || 0;
      const savedScroll =
        typeof rawEntry === 'object' && rawEntry !== null ? rawEntry.position : (rawEntry || 0);
      const wasAtBottom =
        typeof rawEntry === 'object' && rawEntry !== null ? Boolean(rawEntry.isBottom) : false;

      const getMaxScroll = () =>
        Math.max(0, isHorizontal ? el.scrollWidth - el.clientWidth : el.scrollHeight - el.clientHeight);

      let resizeObserver = null;
      let rafId = null;
      const startTime = performance.now();
      let lastMax = -1;
      let stableFrames = 0;
      const MAX_RESTORE_DURATION = 600;

      const applyScroll = () => {
        const currentMax = getMaxScroll();
        const target = wasAtBottom ? Math.max(savedScroll, currentMax) : savedScroll;
        const currentScroll = isHorizontal ? el.scrollLeft : el.scrollTop;

        if (Math.abs(currentScroll - target) > 1) {
          el.style.scrollBehavior = 'auto';
          if (isHorizontal) el.scrollLeft = target;
          else el.scrollTop = target;
        }

        const newCurrent = isHorizontal ? el.scrollLeft : el.scrollTop;

        if (currentMax === lastMax) {
          stableFrames++;
        } else {
          stableFrames = 0;
          lastMax = currentMax;
        }

        const reachedTarget = newCurrent >= savedScroll;
        const reachedStableMax = stableFrames >= 8 && newCurrent >= currentMax - 2;

        return reachedTarget || reachedStableMax;
      };

      applyScroll();

      const doCleanup = () => {
        if (resizeObserver) {
          resizeObserver.disconnect();
          resizeObserver = null;
        }
        if (rafId) {
          cancelAnimationFrame(rafId);
          rafId = null;
        }
        el.removeEventListener('pointerdown', cancelByUser, true);
        el.removeEventListener('wheel', cancelByUser, true);
        el.style.scrollBehavior = '';
        isRestoring.current = false;
      };

      const cancelByUser = () => {
        doCleanup();
      };

      const checkLoop = () => {
        const reached = applyScroll();
        const elapsed = performance.now() - startTime;

        if (reached || elapsed >= MAX_RESTORE_DURATION) {
          doCleanup();
          return;
        }
        rafId = requestAnimationFrame(checkLoop);
      };

      el.addEventListener('pointerdown', cancelByUser, { passive: true, capture: true });
      el.addEventListener('wheel', cancelByUser, { passive: true, capture: true });

      if (typeof ResizeObserver !== 'undefined') {
        resizeObserver = new ResizeObserver(() => {
          applyScroll();
        });
        resizeObserver.observe(el);
        if (el.firstElementChild) {
          resizeObserver.observe(el.firstElementChild);
        }
      }

      rafId = requestAnimationFrame(checkLoop);
      cleanupRestore = doCleanup;
    } else {
      const currentPos = isHorizontal ? el.scrollLeft : el.scrollTop;
      if (currentPos !== 0) {
        el.style.scrollBehavior = 'auto';
        if (isHorizontal) el.scrollLeft = 0;
        else el.scrollTop = 0;

        timeout = setTimeout(() => {
          el.style.scrollBehavior = '';
          isRestoring.current = false;
        }, 50);
      } else {
        isRestoring.current = false;
      }
    }

    return () => {
      if (cleanupRestore) cleanupRestore();
      if (timeout) clearTimeout(timeout);
      if (el) el.style.scrollBehavior = '';
    };
  }, [location.pathname, navigationType, scrollRef, id, isHorizontal]);

  useEffect(() => {
    const rootEl = scrollRef.current;
    if (!rootEl) return;
    const rb = rubberBandState.current;
    let activeRubberBandEl = null;
    let activeInertiaEl = null;

    const releasePointerCaptureSafely = (el, pointerId) => {
      if (!el || pointerId == null) return;
      try {
        if (typeof el.hasPointerCapture === 'function' && !el.hasPointerCapture(pointerId)) {
          return;
        }
        el.releasePointerCapture?.(pointerId);
      } catch {
        // La captura ya pudo liberarse o el elemento ya no existe.
      }
    };

    const stopInertia = (targetEl) => {
      const el = targetEl || activeInertiaEl || rootEl;
      if (inertiaFrame.current) {
        cancelAnimationFrame(inertiaFrame.current);
        inertiaFrame.current = null;
      }
      if (el) el.style.scrollBehavior = '';
      activeInertiaEl = null;
    };

    const stopRubberBand = (targetEl) => {
      const el = targetEl || activeRubberBandEl || rootEl;
      if (rb.animFrame) {
        cancelAnimationFrame(rb.animFrame);
        rb.animFrame = null;
      }
      rb.active = false;
      rb.offset = 0;
      rb.velocity = 0;
      if (el) {
        el.style.transform = '';
        el.style.transition = '';
      }
      activeRubberBandEl = null;
    };

    const startRubberBandReturn = (el) => {
      if (rb.animFrame) cancelAnimationFrame(rb.animFrame);
      if (activeRubberBandEl && activeRubberBandEl !== el) {
        activeRubberBandEl.style.transform = '';
        activeRubberBandEl.style.transition = '';
      }
      activeRubberBandEl = el;
      const animate = () => {
        const spring = -springStiffness * rb.offset;
        rb.velocity = (rb.velocity + spring) * springDamping;
        rb.offset += rb.velocity;

        el.style.transform = isHorizontal
          ? `translateX(${rb.offset}px)`
          : `translateY(${rb.offset}px)`;

        if (Math.abs(rb.offset) < 0.5 && Math.abs(rb.velocity) < MIN_SPRING_VELOCITY) {
          stopRubberBand(el);
          return;
        }
        rb.animFrame = requestAnimationFrame(animate);
      };
      rb.animFrame = requestAnimationFrame(animate);
    };

    const startInertia = (velocity, el) => {
      stopInertia(el);
      activeInertiaEl = el;
      let currentVelocity = Math.max(
        -MAX_INERTIA_VELOCITY,
        Math.min(MAX_INERTIA_VELOCITY, velocity),
      );
      el.style.scrollBehavior = 'auto'; // Prevenir conflicto CSS

      let lastTime = performance.now();

      const step = (now) => {
        if (Math.abs(currentVelocity) < MIN_INERTIA_VELOCITY) {
          inertiaFrame.current = null;
          el.style.scrollBehavior = '';
          activeInertiaEl = null;
          return;
        }

        const currentTime = typeof now === 'number' ? now : performance.now();
        const dt = Math.min(32, Math.max(1, currentTime - lastTime));
        lastTime = currentTime;

        const prevScroll = isHorizontal ? el.scrollLeft : el.scrollTop;
        if (isHorizontal) el.scrollLeft += currentVelocity * dt;
        else el.scrollTop += currentVelocity * dt;

        currentVelocity *= Math.pow(INERTIA_FRICTION, dt / 16);

        const newScroll = isHorizontal ? el.scrollLeft : el.scrollTop;
        if (newScroll === prevScroll) {
          inertiaFrame.current = null;
          el.style.scrollBehavior = '';
          activeInertiaEl = null;

          // Si choca contra el límite con suficiente inercia, desencadenar rebote
          if (Math.abs(currentVelocity) > 0.2) {
            rb.active = true;
            // El multiplicador 15 convierte la velocidad restante en el impulso inicial del resorte
            rb.velocity = -currentVelocity * 15;
            startRubberBandReturn(el);
          }
          return;
        }
        inertiaFrame.current = requestAnimationFrame(step);
      };
      inertiaFrame.current = requestAnimationFrame(step);
    };

    const stopDrag = () => {
      if (!dragState.current) return;
      if (dragState.current.rafId) {
        cancelAnimationFrame(dragState.current.rafId);
        dragState.current.rafId = null;
      }
      const el = dragState.current.scrollEl;
      el.style.scrollBehavior = '';
      el.classList.remove('is-drag-scrolling');
      dragState.current = null;
    };

    // Abort idempotente: corta drag, inercia y resorte sin iniciar inercia nueva.
    const abortInteraction = () => {
      const state = dragState.current;
      const dragEl = state?.scrollEl || null;
      const inertiaEl = activeInertiaEl;
      const rubberBandEl = activeRubberBandEl;
      const capturedEl = state?.didDrag ? dragEl : null;
      const capturedPointerId = state?.pointerId;

      if (!state && !inertiaFrame.current && !rb.animFrame && !rb.active) return;

      // Los helpers cancelan frames y limpian scrollBehavior/clase/transform.
      stopDrag();
      if (inertiaEl || inertiaFrame.current) stopInertia(inertiaEl);
      if (rubberBandEl || rb.animFrame || rb.active) stopRubberBand(rubberBandEl);

      const clearStyles = (node) => {
        if (!node) return;
        node.style.transform = '';
        node.style.transition = '';
        node.style.scrollBehavior = '';
        node.classList?.remove('is-drag-scrolling');
      };

      // Cubre el scroller real (anidado u horizontal) y cualquier residuo.
      clearStyles(dragEl);
      clearStyles(inertiaEl);
      clearStyles(rubberBandEl);
      if (!dragEl && !inertiaEl && !rubberBandEl) clearStyles(rootEl);

      // El estado de drag ya está limpio: lostpointercapture síncrono no reentra.
      if (capturedEl) {
        releasePointerCaptureSafely(capturedEl, capturedPointerId);
      }
    };

    const applyDragMove = (state) => {
      const currentX = state.lastX;
      const currentY = state.lastY;
      const deltaX = currentX - state.prevX;
      const deltaY = currentY - state.prevY;
      state.prevX = currentX;
      state.prevY = currentY;

      const deltaMain = isHorizontal ? deltaX : deltaY;
      if (deltaMain === 0 && !rb.active) return;

      const scrollEl = state.scrollEl;
      let maxScroll = Math.max(0, state.maxScroll || 0);

      const now = performance.now();
      const elapsed = Math.max(1, now - state.lastTime);
      let dimension = state.dimension || 1;
      const currentScroll = isHorizontal ? scrollEl.scrollLeft : scrollEl.scrollTop;

      if (state.overscroll > 0) {
        state.overscroll += deltaMain;
        if (state.overscroll <= 0) {
          const target = Math.max(0, Math.min(maxScroll, -state.overscroll));
          state.overscroll = 0;
          if (rb.active) stopRubberBand(activeRubberBandEl);
          if (isHorizontal) scrollEl.scrollLeft = target;
          else scrollEl.scrollTop = target;
        } else {
          const visualOffset = rubberBandClamp(state.overscroll, dimension);
          rb.active = true;
          rb.offset = visualOffset;
          activeRubberBandEl = scrollEl;
          scrollEl.style.transform = isHorizontal
            ? `translateX(${visualOffset}px)`
            : `translateY(${visualOffset}px)`;
          scrollEl.style.transition = 'none';
        }
        state.velocity = 0;
      } else if (state.overscroll < 0) {
        state.overscroll += deltaMain;
        if (state.overscroll >= 0) {
          const target = Math.max(0, Math.min(maxScroll, maxScroll - state.overscroll));
          state.overscroll = 0;
          if (rb.active) stopRubberBand(activeRubberBandEl);
          if (isHorizontal) scrollEl.scrollLeft = target;
          else scrollEl.scrollTop = target;
        } else {
          const visualOffset = -rubberBandClamp(Math.abs(state.overscroll), dimension);
          rb.active = true;
          rb.offset = visualOffset;
          activeRubberBandEl = scrollEl;
          scrollEl.style.transform = isHorizontal
            ? `translateX(${visualOffset}px)`
            : `translateY(${visualOffset}px)`;
          scrollEl.style.transition = 'none';
        }
        state.velocity = 0;
      } else {
        const intendedScroll = currentScroll - deltaMain;
        if (intendedScroll > maxScroll) {
          const freshDimension = isHorizontal ? scrollEl.clientWidth : scrollEl.clientHeight;
          const freshMax = Math.max(
            0,
            (isHorizontal ? scrollEl.scrollWidth : scrollEl.scrollHeight) - freshDimension,
          );
          state.dimension = freshDimension;
          state.maxScroll = freshMax;
          dimension = freshDimension || 1;
          maxScroll = freshMax;
        }
        if (intendedScroll < 0) {
          if (isHorizontal) scrollEl.scrollLeft = 0;
          else scrollEl.scrollTop = 0;

          state.overscroll = -intendedScroll;
          const visualOffset = rubberBandClamp(state.overscroll, dimension);
          rb.active = true;
          rb.offset = visualOffset;
          activeRubberBandEl = scrollEl;
          scrollEl.style.transform = isHorizontal
            ? `translateX(${visualOffset}px)`
            : `translateY(${visualOffset}px)`;
          scrollEl.style.transition = 'none';
          state.velocity = 0;
        } else if (intendedScroll > maxScroll) {
          if (isHorizontal) scrollEl.scrollLeft = maxScroll;
          else scrollEl.scrollTop = maxScroll;

          state.overscroll = -(intendedScroll - maxScroll);
          const visualOffset = -rubberBandClamp(Math.abs(state.overscroll), dimension);
          rb.active = true;
          rb.offset = visualOffset;
          activeRubberBandEl = scrollEl;
          scrollEl.style.transform = isHorizontal
            ? `translateX(${visualOffset}px)`
            : `translateY(${visualOffset}px)`;
          scrollEl.style.transition = 'none';
          state.velocity = 0;
        } else {
          if (rb.active) stopRubberBand(activeRubberBandEl);
          state.overscroll = 0;

          if (isHorizontal) scrollEl.scrollLeft = intendedScroll;
          else scrollEl.scrollTop = intendedScroll;

          const instantVelocity = (-deltaMain) / elapsed;
          state.velocity =
            Number.isFinite(state.velocity) && state.velocity !== 0
              ? state.velocity * 0.4 + instantVelocity * 0.6
              : instantVelocity;
        }
      }

      state.lastTime = now;
    };

    const finishDrag = (event, shouldStartInertia = true) => {
      const state = dragState.current;
      if (!state || state.pointerId !== event.pointerId) return;

      if (state.rafId) {
        cancelAnimationFrame(state.rafId);
        state.rafId = null;
        applyDragMove(state);
      }

      const { didDrag, scrollEl } = state;

      if (didDrag) {
        event.stopPropagation();
      }

      // Limpiar el drag ANTES de soltar la captura: el lostpointercapture
      // síncrono no debe abortar la inercia/resorte normal.
      stopDrag();

      if (didDrag) {
        releasePointerCaptureSafely(scrollEl, event.pointerId);
      }

      if (!didDrag) return;
      if (document.activeElement && document.activeElement !== document.body) {
        document.activeElement.blur();
      }

      suppressNextClick.current = true;
      if (clickSuppressionTimeout.current) {
        window.clearTimeout(clickSuppressionTimeout.current);
      }
      clickSuppressionTimeout.current = window.setTimeout(() => {
        suppressNextClick.current = false;
        clickSuppressionTimeout.current = null;
      }, CLICK_SUPPRESSION_TIMEOUT);

      if (rb.active) {
        rb.velocity = 0;
        startRubberBandReturn(scrollEl);
      } else if (shouldStartInertia) {
        startInertia(state.velocity, scrollEl);
      }

      event.preventDefault();
    };

    const handlePointerDown = (event) => {
      if (event.button !== LEFT_MOUSE_BUTTON || event.pointerType !== 'mouse') return;
      if (!allowEditableDrag && isEditableTarget(event.target)) return;
      if (ignoreSelector && event.target instanceof Element && event.target.closest(ignoreSelector))
        return;
      if (
        event.target instanceof Element &&
        event.target.closest("[role='slider'], [data-drag-scroll-ignore]")
      )
        return;

      stopInertia();
      stopRubberBand(activeRubberBandEl);

      const nestedRegion = nestedScrollSelector && event.target instanceof Element
        ? event.target.closest(nestedScrollSelector) : null;
      const scrollEl = useNestedScrollTarget || nestedRegion && rootEl.contains(nestedRegion)
        ? getNearestScrollable(event.target, rootEl, isHorizontal)
        : rootEl;

      if (isHorizontal && scrollEl.scrollWidth - scrollEl.clientWidth <= 2) {
        return;
      }

      const currentScroll = isHorizontal ? scrollEl.scrollLeft : scrollEl.scrollTop;
      dragState.current = {
        scrollEl,
        pointerId: event.pointerId,
        startX: event.clientX,
        startY: event.clientY,
        lastX: event.clientX,
        lastY: event.clientY,
        prevX: event.clientX,
        prevY: event.clientY,
        lastTime: performance.now(),
        scrollStart: currentScroll,
        dimension: 0,
        maxScroll: 0,
        lastScroll: currentScroll,
        didDrag: false,
        velocity: 0,
        overscroll: 0,
        rafId: null,
      };
    };

    const handlePointerMove = (event) => {
      const state = dragState.current;
      if (!state || state.pointerId !== event.pointerId) return;
      if ((event.buttons & LEFT_MOUSE_BUTTON_MASK) !== LEFT_MOUSE_BUTTON_MASK) {
        abortInteraction();
        return;
      }

      state.lastX = event.clientX;
      state.lastY = event.clientY;

      const deltaX = state.lastX - state.startX;
      const deltaY = state.lastY - state.startY;
      const deltaMain = isHorizontal ? deltaX : deltaY;
      const deltaCross = isHorizontal ? deltaY : deltaX;

      if (!state.didDrag) {
        if (
          isHorizontal &&
          Math.abs(deltaCross) >= DRAG_SCROLL_THRESHOLD &&
          Math.abs(deltaCross) > Math.abs(deltaMain)
        ) {
          stopDrag();
          return;
        }
        if (Math.abs(deltaMain) < DRAG_SCROLL_THRESHOLD) return;

        state.didDrag = true;
        const dimension = isHorizontal ? state.scrollEl.clientWidth : state.scrollEl.clientHeight;
        const maxScroll = Math.max(
          0,
          (isHorizontal ? state.scrollEl.scrollWidth : state.scrollEl.scrollHeight) - dimension,
        );
        state.dimension = dimension;
        state.maxScroll = maxScroll;
        if (document.activeElement && document.activeElement !== document.body) {
          document.activeElement.blur();
        }
        state.scrollEl.style.scrollBehavior = 'auto';
        state.scrollEl.classList.add('is-drag-scrolling');
        state.scrollEl.setPointerCapture?.(event.pointerId);

        state.lastTime = performance.now();
        state.prevX = event.clientX;
        state.prevY = event.clientY;
      }

      event.stopPropagation();
      event.preventDefault();

      if (!state.rafId) {
        state.rafId = requestAnimationFrame(() => {
          if (!dragState.current || dragState.current !== state) return;
          state.rafId = null;
          applyDragMove(state);
        });
      }
    };

    const handlePointerUp = (event) => finishDrag(event);

    const handlePointerCancel = (event) => {
      const state = dragState.current;
      if (!state || state.pointerId !== event.pointerId) return;
      abortInteraction();
    };

    const handleLostPointerCapture = (event) => {
      const state = dragState.current;
      if (!state || state.pointerId !== event.pointerId) return;
      abortInteraction();
    };

    const handleWindowBlur = () => abortInteraction();

    const handleClick = (event) => {
      if (!suppressNextClick.current) return;
      suppressNextClick.current = false;
      event.preventDefault();
      event.stopPropagation();
    };

    rootEl.addEventListener('pointerdown', handlePointerDown);
    rootEl.addEventListener('pointermove', handlePointerMove);
    rootEl.addEventListener('pointerup', handlePointerUp);
    rootEl.addEventListener('pointercancel', handlePointerCancel);
    rootEl.addEventListener('lostpointercapture', handleLostPointerCapture);
    rootEl.addEventListener('click', handleClick, true);
    window.addEventListener('blur', handleWindowBlur);

    return () => {
      rootEl.removeEventListener('pointerdown', handlePointerDown);
      rootEl.removeEventListener('pointermove', handlePointerMove);
      rootEl.removeEventListener('pointerup', handlePointerUp);
      rootEl.removeEventListener('pointercancel', handlePointerCancel);
      rootEl.removeEventListener('lostpointercapture', handleLostPointerCapture);
      rootEl.removeEventListener('click', handleClick, true);
      window.removeEventListener('blur', handleWindowBlur);
      if (clickSuppressionTimeout.current) {
        window.clearTimeout(clickSuppressionTimeout.current);
        clickSuppressionTimeout.current = null;
      }
      suppressNextClick.current = false;
      abortInteraction();
    };
  }, [
    scrollRef,
    isHorizontal,
    springStiffness,
    springDamping,
    ignoreSelector,
    useNestedScrollTarget,
    nestedScrollSelector,
    allowEditableDrag,
  ]);
}
