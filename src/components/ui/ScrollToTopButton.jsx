import { memo, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { ArrowUpIcon } from "../icons";
import Tooltip from "./Tooltip";
import styles from "./ScrollToTopButton.module.css";

const VISIBILITY_THRESHOLD = 400;

const ScrollToTopButton = ({ scrollRef }) => {
  const { t } = useTranslation();
  const [isVisible, setIsVisible] = useState(false);
  const buttonRef = useRef(null);

  useEffect(() => {
    const element = scrollRef?.current;
    if (!element) return undefined;

    let rafId = null;

    const updateScrollState = () => {
      const scrollTop = element.scrollTop || 0;
      const nextIsVisible = scrollTop > VISIBILITY_THRESHOLD;
      setIsVisible((current) => (current === nextIsVisible ? current : nextIsVisible));
    };

    const scheduleUpdate = () => {
      if (typeof requestAnimationFrame !== "function") {
        updateScrollState();
        return;
      }
      if (rafId !== null) return;
      rafId = requestAnimationFrame(() => {
        rafId = null;
        updateScrollState();
      });
    };

    element.addEventListener("scroll", scheduleUpdate, { passive: true });
    const observer =
      typeof ResizeObserver === "undefined" ? null : new ResizeObserver(scheduleUpdate);
    observer?.observe(element);
    updateScrollState();

    return () => {
      element.removeEventListener("scroll", scheduleUpdate);
      observer?.disconnect();
      if (rafId !== null && typeof cancelAnimationFrame === "function") {
        cancelAnimationFrame(rafId);
        rafId = null;
      }
    };
  }, [scrollRef]);

  useEffect(() => {
    if (!isVisible && buttonRef.current && document.activeElement === buttonRef.current) {
      if (typeof scrollRef?.current?.focus === "function") {
        scrollRef.current.focus({ preventScroll: true });
      }
      if (document.activeElement === buttonRef.current) {
        buttonRef.current.blur();
      }
    }
  }, [isVisible, scrollRef]);

  const scrollToTop = () => {
    const prefersReducedMotion =
      typeof window !== "undefined" &&
      window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches;

    if (buttonRef.current && document.activeElement === buttonRef.current) {
      if (typeof scrollRef?.current?.focus === "function") {
        scrollRef.current.focus({ preventScroll: true });
      }
      if (document.activeElement === buttonRef.current) {
        buttonRef.current.blur();
      }
    }

    scrollRef?.current?.scrollTo({
      top: 0,
      behavior: prefersReducedMotion ? "auto" : "smooth",
    });
  };

  return (
    <div className={styles.edgeAnchor}>
      <Tooltip
        content={t("common.scrollToTop")}
        position="left"
        className={!isVisible ? styles.hiddenTooltipWrapper : undefined}
      >
        <button
          ref={buttonRef}
          className={`${styles.scrollToTopBtn} ${isVisible ? styles.visible : ""}`.trim()}
          onClick={scrollToTop}
          aria-label={t("common.scrollToTop")}
          type="button"
          tabIndex={isVisible ? 0 : -1}
          aria-hidden={!isVisible || undefined}
        >
          <ArrowUpIcon size={16} strokeWidth={2.25} className={styles.icon} />
        </button>
      </Tooltip>
    </div>
  );
};

export default memo(ScrollToTopButton);
