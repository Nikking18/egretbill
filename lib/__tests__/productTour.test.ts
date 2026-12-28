import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  buildProductTourSteps,
  computeSafeMobilePopoverTop,
  getProductTourState,
  hasSeenProductTour,
  markProductTourCompleted,
  markProductTourSeen,
  shouldAutoLaunchMandatoryTour,
  shouldAutoLaunchTour,
  snoozeProductTour,
  TOUR_SEEN_KEY,
  TOUR_SNOOZE_MS,
  TOUR_STATE_KEY,
} from '../productTour';
import { formatUnitLabel } from '../utils';
import { APP_TRANSLATIONS } from '../i18n/translations';

const tEn = (key: string) => APP_TRANSLATIONS.en[key] ?? key;

function installMockWindowStorage() {
  const store = new Map<string, string>();
  const dispatched: string[] = [];
  const localStorage = {
    getItem: vi.fn((key: string) => store.get(key) ?? null),
    setItem: vi.fn((key: string, value: string) => {
      store.set(key, String(value));
    }),
    removeItem: vi.fn((key: string) => {
      store.delete(key);
    }),
    clear: vi.fn(() => {
      store.clear();
    }),
  };
  const win = {
    localStorage,
    dispatchEvent: vi.fn((event: Event) => {
      dispatched.push(event.type);
      return true;
    }),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  };
  vi.stubGlobal('window', win);
  return { store, dispatched, localStorage, win };
}

describe('productTour (Driver.js guided tour)', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('builds 7 desktop steps targeting desktop PDF CTA and valid selectors', () => {
    const steps = buildProductTourSteps({
      t: tEn,
      viewportWidth: 1440,
      mode: 'guest',
      isReadOnlyViewer: false,
    });

    expect(steps).toHaveLength(7);
    expect(steps[0].element).toBe('[data-tour="business-profile"]');
    expect(steps[1].element).toBe('[data-tour="client-section"]');
    expect(steps[2].element).toBe('[data-tour="line-items"]');
    expect(steps[3].element).toBe('[data-tour="templates-preview"]');
    expect(steps[4].element).toBe('[data-tour="workspace-tabs"]');
    expect(steps[5].element).toBe('[data-tour="send-invoice"]');
    expect(steps[6].element).toBe('[data-tour="download-pdf-desktop"]');

    for (const step of steps) {
      expect(step.popover?.title).toBeTruthy();
      expect(step.popover?.description).toBeTruthy();
      expect(step.popover?.description).toContain(APP_TRANSLATIONS.en.tourMandatoryNote);
    }
  });

  it('includes the mandatory completion note across mobile and read-only viewer steps', () => {
    const mobileSteps = buildProductTourSteps({
      t: tEn,
      viewportWidth: 390,
      mode: 'guest',
      isReadOnlyViewer: false,
    });
    const viewerSteps = buildProductTourSteps({
      t: tEn,
      viewportWidth: 1280,
      mode: 'cloud',
      isReadOnlyViewer: true,
    });

    expect(mobileSteps).toHaveLength(7);
    expect(viewerSteps).toHaveLength(3);
    for (const step of [...mobileSteps, ...viewerSteps]) {
      expect(step.popover?.description).toContain(APP_TRANSLATIONS.en.tourMandatoryNote);
    }
  });

  it('targets mobile PDF CTA and flips mobileView between edit and preview on mobile viewports', () => {
    const onMobileViewChange = vi.fn();
    const moveNext = vi.fn();
    const movePrevious = vi.fn();

    const steps = buildProductTourSteps({
      t: tEn,
      viewportWidth: 390,
      mode: 'guest',
      isReadOnlyViewer: false,
      onMobileViewChange,
    });

    expect(steps).toHaveLength(7);
    expect(steps[1].element).toBe('[data-tour="client-section"] > :first-child');
    expect(steps[2].element).toBe('[data-tour="line-items"] > :first-child');
    expect(steps[1].scrollIntoView).toEqual({ block: 'start', inline: 'nearest' });
    expect(steps[2].scrollIntoView).toEqual({ block: 'start', inline: 'nearest' });
    expect(steps[6].element).toBe('[data-tour="download-pdf-mobile"]');
    expect(steps[6].popover?.side).toBe('top');

    // Step 3 Next switches mobile to preview before moving to Step 4
    steps[2].popover?.onNextClick?.(undefined, steps[2], {
      driver: { moveNext } as never,
      config: {},
      state: {},
      index: 2,
    });
    expect(onMobileViewChange).toHaveBeenCalledWith('preview');
    expect(moveNext).toHaveBeenCalledTimes(1);

    // Step 4 Previous switches mobile back to edit before moving to Step 3
    steps[3].popover?.onPrevClick?.(undefined, steps[3], {
      driver: { movePrevious } as never,
      config: {},
      state: {},
      index: 3,
    });
    expect(onMobileViewChange).toHaveBeenCalledWith('edit');
    expect(movePrevious).toHaveBeenCalledTimes(1);

    // Keyboard arrow navigation (onHighlightStarted) also syncs mobile pane & refreshes spotlight
    const refresh = vi.fn();
    onMobileViewChange.mockClear();
    steps[3].onHighlightStarted?.(undefined, steps[3], {
      driver: { refresh } as never,
      config: {},
      state: {},
      index: 3,
    });
    expect(onMobileViewChange).toHaveBeenCalledWith('preview');
    expect(refresh).toHaveBeenCalledTimes(1);

    steps[2].onHighlightStarted?.(undefined, steps[2], {
      driver: { refresh } as never,
      config: {},
      state: {},
      index: 2,
    });
    expect(onMobileViewChange).toHaveBeenCalledWith('edit');
    expect(refresh).toHaveBeenCalledTimes(2);
  });

  it('adapts cleanly for read-only Accountant Viewers without targeting hidden edit buttons', () => {
    const steps = buildProductTourSteps({
      t: tEn,
      viewportWidth: 1280,
      mode: 'cloud',
      isReadOnlyViewer: true,
    });

    expect(steps).toHaveLength(3);
    const selectors = steps.map((s) => s.element);
    expect(selectors).toEqual([
      '[data-tour="workspace-tabs"]',
      '[data-tour="templates-preview"]',
      '[data-tour="download-pdf-desktop"]',
    ]);
    expect(selectors).not.toContain('[data-tour="send-invoice"]');
  });

  it('uses distinct guest vs cloud copy on the final PDF export step', () => {
    const guestSteps = buildProductTourSteps({ t: tEn, viewportWidth: 1440, mode: 'guest' });
    const cloudSteps = buildProductTourSteps({ t: tEn, viewportWidth: 1440, mode: 'cloud' });

    expect(guestSteps[6].popover?.description).not.toBe(cloudSteps[6].popover?.description);
  });

  it('includes every tour translation key for English UI (en)', () => {
    const requiredKeys = [
      'btnGuide',
      'btnTakeTour',
      'tourNext',
      'tourPrev',
      'tourDone',
      'tourClose',
      'tourStep1Title',
      'tourStep1Desc',
      'tourStep2Title',
      'tourStep2Desc',
      'tourStep3Title',
      'tourStep3Desc',
      'tourStep4Title',
      'tourStep4Desc',
      'tourStep5Title',
      'tourStep5Desc',
      'tourStepViewerCsvDesc',
      'tourStep6Title',
      'tourStep6Desc',
      'tourStep7Title',
      'tourStep7GuestDesc',
      'tourStep7CloudDesc',
      'tourMandatoryNote',
    ];

    for (const key of requiredKeys) {
      expect(APP_TRANSLATIONS.en[key], `Missing en.${key}`).toBeTruthy();
    }
  });

  it('gracefully handles SSR / missing window in localStorage helpers', () => {
    expect(TOUR_SEEN_KEY).toBe('fig_tour_seen_v1');
    expect(TOUR_STATE_KEY).toBe('eb_tour_state_v2');
    expect(TOUR_SNOOZE_MS).toBe(604_800_000);
    expect(getProductTourState()).toBeNull();
    expect(shouldAutoLaunchMandatoryTour()).toBe(false);
    expect(hasSeenProductTour()).toBe(true);
    expect(() => markProductTourSeen()).not.toThrow();
    expect(() => snoozeProductTour()).not.toThrow();
  });

  it('auto-launches mandatory tour for brand-new users', () => {
    installMockWindowStorage();
    expect(getProductTourState()).toBeNull();
    expect(shouldAutoLaunchMandatoryTour(1_000)).toBe(true);
    expect(hasSeenProductTour()).toBe(false);
  });

  it('treats legacy fig_tour_seen_v1 === "true" as permanently completed', () => {
    const { store } = installMockWindowStorage();
    store.set(TOUR_SEEN_KEY, 'true');
    expect(getProductTourState()).toEqual({ status: 'completed', completedAt: 0 });
    expect(shouldAutoLaunchMandatoryTour(Date.now() + 10 * 365 * 24 * 60 * 60 * 1000)).toBe(false);
    expect(hasSeenProductTour()).toBe(true);
  });

  it('snoozes for exactly 7 days (604_800_000 ms) and re-triggers after expiry', () => {
    const { store, dispatched } = installMockWindowStorage();
    const start = 1_798_440_000_000;
    const sixDays23Hours = 6 * 24 * 60 * 60 * 1000 + 23 * 60 * 60 * 1000;

    snoozeProductTour(start);
    expect(dispatched).toContain('fig-tour-seen-change');
    expect(JSON.parse(store.get(TOUR_STATE_KEY) ?? '{}')).toEqual({
      status: 'snoozed',
      snoozedUntil: start + TOUR_SNOOZE_MS,
    });
    expect(getProductTourState()).toEqual({
      status: 'snoozed',
      snoozedUntil: start + TOUR_SNOOZE_MS,
    });
    expect(shouldAutoLaunchMandatoryTour(start + sixDays23Hours)).toBe(false);
    expect(shouldAutoLaunchMandatoryTour(start + TOUR_SNOOZE_MS - 1)).toBe(false);
    expect(shouldAutoLaunchMandatoryTour(start + TOUR_SNOOZE_MS + 1)).toBe(true);
  });

  it('hides forever once completed on the final step', () => {
    const { store, dispatched } = installMockWindowStorage();
    const completedAt = 1_798_440_000_000;

    markProductTourCompleted(completedAt);
    expect(dispatched).toContain('fig-tour-seen-change');
    expect(JSON.parse(store.get(TOUR_STATE_KEY) ?? '{}')).toEqual({
      status: 'completed',
      completedAt,
    });
    expect(getProductTourState()).toEqual({ status: 'completed', completedAt });
    expect(shouldAutoLaunchMandatoryTour(completedAt)).toBe(false);
    expect(shouldAutoLaunchMandatoryTour(completedAt + 10 * 365 * 24 * 60 * 60 * 1000)).toBe(false);
    expect(hasSeenProductTour()).toBe(true);
  });

  it('clamps mobile popover positions clear of sticky header and fixed bottom bar', () => {
    // Popover overlapping 94px sticky header (e.g. top: 12) gets pushed down to 102px
    expect(
      computeSafeMobilePopoverTop({
        popoverTop: 12,
        popoverHeight: 165,
        headerBottom: 94,
        bottomBarTop: 771,
      })
    ).toBe(102);

    // Popover overlapping 771px bottom bar (top: 653 + 181 = 834) gets pulled up to 582px
    expect(
      computeSafeMobilePopoverTop({
        popoverTop: 653,
        popoverHeight: 181,
        headerBottom: 94,
        bottomBarTop: 771,
      })
    ).toBe(582);

    // Popover already safely between header (94px) and bottom bar (771px) stays unchanged
    expect(
      computeSafeMobilePopoverTop({
        popoverTop: 172,
        popoverHeight: 155,
        headerBottom: 94,
        bottomBarTop: 771,
      })
    ).toBe(172);
  });

  it('auto-launches /?tour=1 only on desktop viewports (>= 1024px)', () => {
    expect(shouldAutoLaunchTour(390)).toBe(false);
    expect(shouldAutoLaunchTour(768)).toBe(false);
    expect(shouldAutoLaunchTour(1023)).toBe(false);
    expect(shouldAutoLaunchTour(1024)).toBe(true);
    expect(shouldAutoLaunchTour(1440)).toBe(true);
  });

  it('pluralizes invoice line item unit labels accurately in preview and PDF', () => {
    expect(formatUnitLabel(1, 'hour')).toBe('hour');
    expect(formatUnitLabel(4, 'hour')).toBe('hours');
    expect(formatUnitLabel(0, 'hour')).toBe('hours');
    expect(formatUnitLabel(1.5, 'hour')).toBe('hours');
    expect(formatUnitLabel(2, 'day')).toBe('days');
    expect(formatUnitLabel(1, 'day')).toBe('day');
    expect(formatUnitLabel(3, 'item')).toBe('items');
    expect(formatUnitLabel(2, 'flat')).toBe('flat');
    expect(formatUnitLabel(2, 'sq ft')).toBe('sq ft');
  });
});
