import { useEffect } from "react";

export const APP_NAVIGATE_BACK_EVENT = "zoku:navigate-back";

export function useBlockWebNavigation() {
  useEffect(() => {
    const handleMouseNavigation = (e) => {
      // Bloquear botones Atrás (3) y Adelante (4) del ratón nativo
      if (e.button === 3 || e.button === 4) {
        e.preventDefault();
        e.stopPropagation();
        if (e.type === "mouseup" && e.button === 3) {
          window.dispatchEvent(new CustomEvent(APP_NAVIGATE_BACK_EVENT));
        }
      }
    };

    const handleNavigationKeyDown = (e) => {
      // Bloquear Alt + Flechas y teclas de navegación del navegador en capture
      // para evitar que widgets enfocados (ej. valoración) procesen la flecha antes de navegar
      const isAltLeft = e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey && e.key === "ArrowLeft";
      const isAltArrows = e.altKey && (e.key === "ArrowLeft" || e.key === "ArrowRight");
      const isBrowserBack = e.key === "BrowserBack";
      const isBrowserForward = e.key === "BrowserForward";

      if (isAltArrows || isBrowserBack || isBrowserForward) {
        e.preventDefault();
        e.stopPropagation();
        if ((isAltLeft || isBrowserBack) && !e.repeat) {
          window.dispatchEvent(new CustomEvent(APP_NAVIGATE_BACK_EVENT));
        }
      }
    };

    const handleBackspaceKeyDown = (e) => {
      // Bloquear Backspace (Retroceso) para no ir atrás en el historial,
      // EXCEPTO cuando estemos escribiendo en un input o textarea
      if (e.key === "Backspace") {
        const activeElement = document.activeElement;
        
        const isInput = activeElement?.tagName === "INPUT" || activeElement?.tagName === "TEXTAREA";
        const isContentEditable = Boolean(activeElement?.isContentEditable);
        
        if (!isInput && !isContentEditable) {
          e.preventDefault();
          e.stopPropagation();
        }
      }
    };

    window.addEventListener("mousedown", handleMouseNavigation, true);
    window.addEventListener("mouseup", handleMouseNavigation, true);
    window.addEventListener("keydown", handleNavigationKeyDown, true);
    window.addEventListener("keydown", handleBackspaceKeyDown);

    return () => {
      window.removeEventListener("mousedown", handleMouseNavigation, true);
      window.removeEventListener("mouseup", handleMouseNavigation, true);
      window.removeEventListener("keydown", handleNavigationKeyDown, true);
      window.removeEventListener("keydown", handleBackspaceKeyDown);
    };
  }, []);
}
