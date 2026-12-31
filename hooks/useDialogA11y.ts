'use client';

import { useEffect, useRef, type RefObject } from 'react';

const FOCUSABLE_SELECTOR = [
  'a[href]',
  'button:not([disabled])',
  'input:not([disabled]):not([type="hidden"])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  '[tabindex]:not([tabindex="-1"])',
].join(',');

const POINTER_TRIGGER_SELECTOR =
  'button, a[href], [role="button"], input, select, textarea, [tabindex]';

interface TrackedElement {
  ref: WeakRef<HTMLElement>;
  at: number;
}

let trackerInstalled = false;
let lastFocusedElement: TrackedElement | null = null;
let lastPointerTrigger: TrackedElement | null = null;

function ensureFocusTrackerInstalled(): void {
  if (trackerInstalled || typeof document === 'undefined') return;
  trackerInstalled = true;

  document.addEventListener(
    'focusin',
    (e) => {
      const target = e.target;
      if (
        target instanceof HTMLElement &&
        target !== document.body &&
        target !== document.documentElement
      ) {
        lastFocusedElement = { ref: new WeakRef(target), at: Date.now() };
      }
    },
    { capture: true, passive: true }
  );

  document.addEventListener(
    'pointerdown',
    (e) => {
      const target = e.target;
      if (!(target instanceof Element)) return;
      const trigger = target.closest<HTMLElement>(POINTER_TRIGGER_SELECTOR);
      if (
        trigger &&
        trigger !== document.body &&
        trigger !== document.documentElement
      ) {
        lastPointerTrigger = { ref: new WeakRef(trigger), at: Date.now() };
      }
    },
    { capture: true, passive: true }
  );
}

function resolveTrackedTrigger(
  tracked: TrackedElement | null,
  maxAgeMs: number,
  dialog: HTMLElement | null
): HTMLElement | null {
  if (!tracked || Date.now() - tracked.at > maxAgeMs) return null;
  const el = tracked.ref.deref();
  if (!el || !el.isConnected) return null;
  if (dialog && dialog.contains(el)) return null;
  return el;
}

function capturePreviousFocus(dialog: HTMLElement | null): HTMLElement | null {
  const active = document.activeElement;
  if (
    active instanceof HTMLElement &&
    active !== document.body &&
    active !== document.documentElement &&
    (!dialog || !dialog.contains(active))
  ) {
    return active;
  }

  // On WebKit/Safari, mouse clicks on <button> blur activeElement to <body> before
  // React commits the dialog open; fall back to the recent trigger element.
  return (
    resolveTrackedTrigger(lastPointerTrigger, 1500, dialog) ??
    resolveTrackedTrigger(lastFocusedElement, 5000, dialog)
  );
}

function isElementVisibleInContainer(el: HTMLElement, container: HTMLElement): boolean {
  let cur: HTMLElement | null = el;
  while (cur) {
    if (cur.hasAttribute('hidden') || cur.getAttribute('aria-hidden') === 'true') {
      return false;
    }
    const style = window.getComputedStyle(cur);
    if (style.display === 'none' || style.visibility === 'hidden') {
      return false;
    }
    if (cur === container) break;
    cur = cur.parentElement;
  }
  return true;
}

function getFocusableElements(container: HTMLElement): HTMLElement[] {
  const candidates = Array.from(
    container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)
  ).filter((el) => {
    if (el.hasAttribute('disabled')) return false;
    if (el.tabIndex < 0) return false;
    return isElementVisibleInContainer(el, container);
  });

  // Match native Tab radio-group behavior: skip unchecked radios when one in the group is checked.
  const checkedRadioNames = new Set<string>();
  for (const el of candidates) {
    if (el instanceof HTMLInputElement && el.type === 'radio' && el.name && el.checked) {
      checkedRadioNames.add(el.name);
    }
  }

  return candidates.filter((el) => {
    if (
      el instanceof HTMLInputElement &&
      el.type === 'radio' &&
      el.name &&
      checkedRadioNames.has(el.name)
    ) {
      return el.checked || el === document.activeElement;
    }
    return true;
  });
}

function focusFirstAccepting(
  focusable: HTMLElement[],
  startIndex: number,
  step: 1 | -1,
  dialog: HTMLElement
): void {
  const len = focusable.length;
  for (let offset = 0; offset < len; offset += 1) {
    const idx = (((startIndex + offset * step) % len) + len) % len;
    const candidate = focusable[idx];
    candidate.focus({ preventScroll: true });
    if (document.activeElement === candidate) {
      return;
    }
  }

  if (!dialog.hasAttribute('tabindex')) {
    dialog.setAttribute('tabindex', '-1');
  }
  dialog.focus({ preventScroll: true });
}

function isTopmostModalDialog(dialog: HTMLElement): boolean {
  const dialogs = Array.from(
    document.querySelectorAll<HTMLElement>('[role="dialog"][aria-modal="true"]')
  ).filter((el) => {
    const style = window.getComputedStyle(el);
    return style.display !== 'none' && style.visibility !== 'hidden';
  });
  if (dialogs.length === 0) return true;
  const top = dialogs[dialogs.length - 1];
  return top === dialog || (!dialog.contains(top) && top.getAttribute('aria-modal') !== 'true');
}

/**
 * Accessible modal dialog hook:
 * - Captures the previously focused (or recently clicked) trigger element on open
 * - Moves focus inside the dialog on open
 * - Traps Tab / Shift+Tab within `[role="dialog"]` across Chromium, WebKit, and Firefox
 * - Closes on Escape
 * - Restores focus to the triggering element on close/unmount
 */
export function useDialogA11y(
  isOpen: boolean,
  onClose: () => void,
  dialogRef: RefObject<HTMLElement | null>
): void {
  const onCloseRef = useRef(onClose);
  const previousActiveRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    onCloseRef.current = onClose;
  }, [onClose]);

  useEffect(() => {
    ensureFocusTrackerInstalled();
    if (!isOpen) return;

    const initialDialog = dialogRef.current;
    previousActiveRef.current = capturePreviousFocus(initialDialog);

    const focusIntoDialog = () => {
      const dialog = dialogRef.current;
      if (!dialog) return;
      if (dialog.contains(document.activeElement) && document.activeElement !== dialog) return;

      const focusable = getFocusableElements(dialog);
      if (focusable.length > 0) {
        focusFirstAccepting(focusable, 0, 1, dialog);
      } else {
        if (!dialog.hasAttribute('tabindex')) {
          dialog.setAttribute('tabindex', '-1');
        }
        dialog.focus({ preventScroll: true });
      }
    };

    focusIntoDialog();
    const rafId = window.requestAnimationFrame(focusIntoDialog);

    const handleKeyDown = (e: KeyboardEvent) => {
      const dialog = dialogRef.current;
      if (!dialog || !isTopmostModalDialog(dialog)) return;

      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        onCloseRef.current();
        return;
      }

      if (e.key !== 'Tab') return;

      const focusable = getFocusableElements(dialog);
      e.preventDefault();

      if (focusable.length === 0) {
        if (!dialog.hasAttribute('tabindex')) {
          dialog.setAttribute('tabindex', '-1');
        }
        dialog.focus({ preventScroll: true });
        return;
      }

      const active = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      const currentIndex = active ? focusable.indexOf(active) : -1;
      const step: 1 | -1 = e.shiftKey ? -1 : 1;

      if (currentIndex === -1) {
        const startIdx = e.shiftKey ? focusable.length - 1 : 0;
        focusFirstAccepting(focusable, startIdx, step, dialog);
        return;
      }

      focusFirstAccepting(focusable, currentIndex + step, step, dialog);
    };

    document.addEventListener('keydown', handleKeyDown);

    return () => {
      window.cancelAnimationFrame(rafId);
      document.removeEventListener('keydown', handleKeyDown);
      const prev = previousActiveRef.current;
      previousActiveRef.current = null;
      if (prev && prev.isConnected && typeof prev.focus === 'function') {
        prev.focus({ preventScroll: true });
      }
    };
  }, [isOpen, dialogRef]);
}
