"use client";

import { useEffect } from "react";

export interface StorytelAndroidTvBridge {
  isAndroidTv?: boolean;
  startSsoLogin?: () => void;
  toggleMouseMode?: () => void;
  sendPlayerState?: (isPlaying: boolean, title: string) => void;
  onBackHandled?: (handled: boolean) => void;
}

declare global {
  interface Window {
    storytelAndroidTv?: StorytelAndroidTvBridge;
  }
}

const FOCUSABLE_SELECTOR = [
  "button:not(:disabled)",
  "a[href]",
  'input:not([type="hidden"]):not(:disabled)',
  "select:not(:disabled)",
  "textarea:not(:disabled)",
  '[role="button"]:not([aria-disabled="true"])',
  '[tabindex]:not([tabindex="-1"])',
].join(",");

function isVisible(el: HTMLElement): boolean {
  if (el.offsetParent === null && getComputedStyle(el).position !== "fixed") {
    return false;
  }
  const rect = el.getBoundingClientRect();
  if (rect.width < 2 || rect.height < 2) return false;
  const style = getComputedStyle(el);
  return style.visibility !== "hidden" && style.opacity !== "0";
}

function getFocusableElements(): HTMLElement[] {
  // Prefer elements inside the top-most fixed modal/overlay when one is open
  const overlays = Array.from(
    document.querySelectorAll<HTMLElement>(".fixed.inset-0, [data-tv-scope='modal']"),
  ).filter(isVisible);

  const root: ParentNode =
    overlays.length > 0 ? overlays[overlays.length - 1] : document;

  return Array.from(root.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter(
    (el) => isVisible(el),
  );
}

function findNextSpatialTarget(
  current: HTMLElement | null,
  dir: "up" | "down" | "left" | "right",
): HTMLElement | null {
  const candidates = getFocusableElements();
  if (candidates.length === 0) return null;
  if (!current || !isVisible(current)) {
    return candidates[0];
  }

  const cr = current.getBoundingClientRect();
  const cx = cr.left + cr.width / 2;
  const cy = cr.top + cr.height / 2;

  let best: HTMLElement | null = null;
  let bestScore = Number.POSITIVE_INFINITY;

  for (const el of candidates) {
    if (el === current) continue;
    const r = el.getBoundingClientRect();
    const ex = r.left + r.width / 2;
    const ey = r.top + r.height / 2;

    const dx = ex - cx;
    const dy = ey - cy;

    let primary = 0;
    let secondary = 0;
    if (dir === "right") {
      if (dx <= 4) continue;
      primary = dx;
      secondary = Math.abs(dy);
    } else if (dir === "left") {
      if (dx >= -4) continue;
      primary = -dx;
      secondary = Math.abs(dy);
    } else if (dir === "down") {
      if (dy <= 4) continue;
      primary = dy;
      secondary = Math.abs(dx);
    } else if (dir === "up") {
      if (dy >= -4) continue;
      primary = -dy;
      secondary = Math.abs(dx);
    }

    // Weight perpendicular offset heavier so D-pad stays on the same row/column first
    const score = primary + secondary * 2.4;
    if (score < bestScore) {
      bestScore = score;
      best = el;
    }
  }

  return best;
}

export default function TvNavigationSupport() {
  useEffect(() => {
    const isTv =
      Boolean(window.storytelAndroidTv?.isAndroidTv) ||
      /AndroidTV|StorytelAndroidTV/i.test(navigator.userAgent);

    if (isTv) {
      document.documentElement.classList.add("tv-mode");
      document.body.classList.add("tv-mode");
    }

    const handleKeyDown = (e: KeyboardEvent) => {
      const active = document.activeElement as HTMLElement | null;
      const tag = active?.tagName.toLowerCase();
      const inputType =
        active instanceof HTMLInputElement ? active.type.toLowerCase() : "";

      // Allow typing inside text/search/email/password fields and select dropdowns
      const isTextInput =
        tag === "textarea" ||
        (tag === "input" &&
          inputType !== "range" &&
          inputType !== "checkbox" &&
          inputType !== "radio" &&
          inputType !== "button" &&
          inputType !== "submit");

      if (isTextInput && (e.key === "ArrowLeft" || e.key === "ArrowRight")) {
        return;
      }

      // On Android TV range sliders: Left/Right adjusts value, Up/Down leaves slider
      if (tag === "input" && inputType === "range" && (e.key === "ArrowLeft" || e.key === "ArrowRight")) {
        return;
      }

      // If focused on reader article scroll area, ArrowUp/Down scrolls text smoothly
      if (
        active?.dataset.tvScroll === "reader" &&
        (e.key === "ArrowUp" || e.key === "ArrowDown")
      ) {
        const delta = e.key === "ArrowDown" ? 200 : -200;
        const atTop = active.scrollTop <= 2;
        const atBottom =
          active.scrollTop + active.clientHeight >= active.scrollHeight - 2;
        if ((e.key === "ArrowDown" && !atBottom) || (e.key === "ArrowUp" && !atTop)) {
          e.preventDefault();
          window.dispatchEvent(new CustomEvent("storytel-reader-manual-scroll"));
          active.scrollBy({ top: delta, behavior: "smooth" });
          return;
        }
      }

      const dirMap: Record<string, "up" | "down" | "left" | "right"> = {
        ArrowUp: "up",
        ArrowDown: "down",
        ArrowLeft: "left",
        ArrowRight: "right",
      };
      const dir = dirMap[e.key];
      if (dir && isTv) {
        e.preventDefault();
        const next = findNextSpatialTarget(active, dir);
        if (next) {
          next.focus({ preventScroll: true });
          next.scrollIntoView({
            block: "nearest",
            inline: "nearest",
            behavior: "smooth",
          });
        }
        return;
      }

      if (e.key === "Enter" && active?.getAttribute("role") === "button") {
        e.preventDefault();
        active.click();
      }
    };

    const handleTvBack = () => {
      // 1. Dispatch Escape for popovers/modals listening to Escape
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));

      // 2. Try clicking top-most explicit back/close controls inside modals/reader
      const explicitClose = Array.from(
        document.querySelectorAll<HTMLElement>('[data-tv-close="true"]'),
      )
        .filter(isVisible)
        .pop();
      const closeBtn =
        explicitClose ||
        Array.from(
          document.querySelectorAll<HTMLElement>(
            '[aria-label="Kapat"], [aria-label="Close"]',
          ),
        )
          .filter(isVisible)
          .pop() ||
        null;

      if (closeBtn) {
        closeBtn.click();
        window.storytelAndroidTv?.onBackHandled?.(true);
        return;
      }

      window.storytelAndroidTv?.onBackHandled?.(false);
    };

    window.addEventListener("keydown", handleKeyDown);
    window.addEventListener("storytel-tv-back", handleTvBack);

    // Ensure initial focus exists in TV mode for immediate D-pad control
    let initTimer: ReturnType<typeof setTimeout> | null = null;
    if (isTv) {
      initTimer = setTimeout(() => {
        if (!document.activeElement || document.activeElement === document.body) {
          const first = getFocusableElements()[0];
          first?.focus({ preventScroll: true });
        }
      }, 400);
    }

    return () => {
      if (initTimer) clearTimeout(initTimer);
      window.removeEventListener("keydown", handleKeyDown);
      window.removeEventListener("storytel-tv-back", handleTvBack);
    };
  }, []);

  return null;
}
