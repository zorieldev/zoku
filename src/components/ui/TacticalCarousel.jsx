import { useRef, useCallback, useEffect, useState, memo } from "react";
import { useTranslation } from "react-i18next";
import PropTypes from "prop-types";
import { useHorizontalDrag } from "../../hooks/useHorizontalDrag";
import styles from "./TacticalCarousel.module.css";

export function TacticalCarousel({
  id,
  children,
  scrollAmount = 560,
  ariaLabel,
  className = "",
}) {
  const { t } = useTranslation();
  const scrollRef = useRef(null);
  const leftBtnRef = useRef(null);
  const rightBtnRef = useRef(null);
  const rafIdRef = useRef(null);
  const hasMountedRef = useRef(false);
  useHorizontalDrag(scrollRef, id);
  const [navState, setNavState] = useState({ measured: false, canLeft: true, canRight: true });

  const updateScrollState = useCallback(() => {
    const el = scrollRef.current;
    if (!el || el.clientWidth <= 0) return;
    const hasOverflow = el.scrollWidth > el.clientWidth + 2;
    const canLeft = hasOverflow && el.scrollLeft > 2;
    const canRight = hasOverflow && el.scrollWidth - el.clientWidth - el.scrollLeft > 2;
    setNavState((prev) =>
      prev.measured && prev.canLeft === canLeft && prev.canRight === canRight
        ? prev
        : { measured: true, canLeft, canRight }
    );
  }, []);

  const scheduleScrollStateUpdate = useCallback(() => {
    if (typeof requestAnimationFrame !== "function") {
      updateScrollState();
      return;
    }
    if (rafIdRef.current !== null) return;
    rafIdRef.current = requestAnimationFrame(() => {
      rafIdRef.current = null;
      updateScrollState();
    });
  }, [updateScrollState]);

  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return undefined;
    scheduleScrollStateUpdate();
    el.addEventListener("scroll", scheduleScrollStateUpdate, { passive: true });
    let ro = null;
    if (typeof ResizeObserver === "function") {
      ro = new ResizeObserver(scheduleScrollStateUpdate);
      ro.observe(el);
    }
    window.addEventListener("resize", scheduleScrollStateUpdate);
    return () => {
      el.removeEventListener("scroll", scheduleScrollStateUpdate);
      ro?.disconnect();
      window.removeEventListener("resize", scheduleScrollStateUpdate);
      if (rafIdRef.current !== null && typeof cancelAnimationFrame === "function") {
        cancelAnimationFrame(rafIdRef.current);
        rafIdRef.current = null;
      }
    };
  }, [scheduleScrollStateUpdate]);

  useEffect(() => {
    if (!hasMountedRef.current) {
      hasMountedRef.current = true;
      return;
    }
    scheduleScrollStateUpdate();
  }, [children, scheduleScrollStateUpdate]);

  useEffect(() => {
    if (!navState.measured || typeof document === "undefined") return;
    if (!navState.canLeft && leftBtnRef.current && document.activeElement === leftBtnRef.current) {
      const nextFocusTarget =
        navState.canRight && rightBtnRef.current ? rightBtnRef.current : scrollRef.current;
      nextFocusTarget?.focus({ preventScroll: true });
    } else if (
      !navState.canRight &&
      rightBtnRef.current &&
      document.activeElement === rightBtnRef.current
    ) {
      const nextFocusTarget =
        navState.canLeft && leftBtnRef.current ? leftBtnRef.current : scrollRef.current;
      nextFocusTarget?.focus({ preventScroll: true });
    }
  }, [navState.measured, navState.canLeft, navState.canRight]);

  const handleScroll = useCallback(
    (direction) => {
      if (!scrollRef.current) return;
      const targetDelta = direction === "left" ? -scrollAmount : scrollAmount;
      const prefersReducedMotion =
        typeof window !== "undefined" &&
        window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches;
      scrollRef.current.scrollBy({
        left: targetDelta,
        behavior: prefersReducedMotion ? "auto" : "smooth",
      });
    },
    [scrollAmount]
  );

  return (
    <div
      className={`${styles.carouselWrap} ${className}`.trim()}
      role="region"
      aria-label={ariaLabel || t("common.carouselLabel")}
    >
      <button
        ref={leftBtnRef}
        type="button"
        className={`${styles.navBtn} ${styles.navBtnLeft}`}
        data-hidden={navState.measured && !navState.canLeft ? "true" : undefined}
        onClick={() => handleScroll("left")}
        aria-label={t("common.scrollLeft")}
      >
        ‹
      </button>

      <div className={styles.scrollTrack} ref={scrollRef} tabIndex={-1}>
        {children}
      </div>

      <button
        ref={rightBtnRef}
        type="button"
        className={`${styles.navBtn} ${styles.navBtnRight}`}
        data-hidden={navState.measured && !navState.canRight ? "true" : undefined}
        onClick={() => handleScroll("right")}
        aria-label={t("common.scrollRight")}
      >
        ›
      </button>
    </div>
  );
}

TacticalCarousel.propTypes = {
  id: PropTypes.string,
  children: PropTypes.node.isRequired,
  scrollAmount: PropTypes.number,
  ariaLabel: PropTypes.string,
  className: PropTypes.string,
};

export default memo(TacticalCarousel);
