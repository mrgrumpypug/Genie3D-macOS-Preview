import React from 'react';
import { createPortal } from 'react-dom';
import { FloatingGuidanceCard } from './FloatingGuidanceCard';
import { FEATURE_TIP_CARDS, QUICK_TIPS, tourCardsFor } from './guidanceCatalog';
import { useGuidanceStore } from './useGuidanceStore';
import type { GuidanceCardSpec, GuidanceSurface, TourSource } from './types';

interface GuidanceHostProps {
  activeSurface: GuidanceSurface;
  isIntro?: boolean;
  sidebarOpen?: boolean;
  hoverPreviewOpen?: boolean;
  onOpenTutorialModel?: (source: TourSource) => void;
  onExitTutorialModel?: () => void;
}

export const GuidanceHost: React.FC<GuidanceHostProps> = ({
  activeSurface,
  isIntro = false,
  sidebarOpen = false,
  hoverPreviewOpen = false,
  onOpenTutorialModel,
  onExitTutorialModel,
}) => {
  const {
    hasCompletedFirstRun,
    guidedUseEnabled,
    motionLoopsEnabled,
    tourSource,
    tourStepIndex,
    tutorialDemoActive,
    dismissedForeverIds,
    sessionHiddenIds,
    quickTipsHiddenAtStartup,
    activeBanner,
    activeSeriousNotice,
    preferencesOpen,
    showcaseOpen,
    setGuidedUseEnabled,
    setMotionLoopsEnabled,
    skipTutorial,
    completeTour,
    advanceTour,
    prevTour,
    dismissCard,
    resetDismissedTips,
    closeBanner,
    confirmSeriousNotice,
    cancelSeriousNotice,
    setPreferencesOpen,
    setShowcaseOpen,
  } = useGuidanceStore();
  const tourCards = React.useMemo(() => tourCardsFor(tourSource), [tourSource]);

  // Keep the opening beat on the host so a Project Hub peek cannot restart it.
  // The prompt settles at 1.30s and the status bar at 1.43s in App's 2.2s intro.
  const [waitingForHome, setWaitingForHome] = React.useState(
    isIntro && activeSurface === 'drop' && guidedUseEnabled && hasCompletedFirstRun && !quickTipsHiddenAtStartup
  );
  React.useEffect(() => {
    if (!waitingForHome) return;
    const timer = window.setTimeout(() => setWaitingForHome(false), 1430);
    return () => window.clearTimeout(timer);
  }, [waitingForHome]);

  const isVisible = (id: string) =>
    !dismissedForeverIds.includes(id) && !sessionHiddenIds.includes(id);

  const tutorialRefPill =
    tutorialDemoActive && activeSurface === 'viewport' && typeof document !== 'undefined'
      ? createPortal(
          <div className="tutorial-reference-pill" data-testid="tutorial-reference-pill">
            <img src="/guidance/robot.webp" alt="" className="tutorial-reference-thumb" />
            <span className="tutorial-reference-label">R-01 Genie</span>
            {onExitTutorialModel && (
              <button
                type="button"
                className="tutorial-reference-exit"
                onClick={onExitTutorialModel}
              >
                Exit demo
              </button>
            )}
          </div>,
          document.body
        )
      : null;

  // 1. Highest priority: serious timed notice (with monochrome circular timer)
  if (activeSeriousNotice) {
    return (
      <>
        {tutorialRefPill}
        <FloatingGuidanceCard
          spec={activeSeriousNotice}
          motionLoopsEnabled={motionLoopsEnabled}
          sidebarOpen={sidebarOpen}
          onPrimary={() => confirmSeriousNotice()}
          onSecondary={() => cancelSeriousNotice()}
        />
      </>
    );
  }

  // 2. Guided Use Preferences card (Inspiration #3 toggle-row layout)
  if (preferencesOpen) {
    const prefsSpec: GuidanceCardSpec = {
      id: 'guided-use-preferences',
      surface: 'global',
      variant: 'graphic',
      size: 'normal',
      ratio: 'compact',
      tone: 'ocean',
      dismissMode: 'skippable',
      placement: { kind: 'banner', position: 'center', backdrop: true },
      graphicId: 'connected_check',
      title: 'Guided Use & Tips',
      body: 'Choose when to see the tour and tips. Reset hidden tips to bring back cards you’ve put away.',
      primaryLabel: 'Done',
      secondaryLabel: 'Reset hidden tips',
      toggles: [
        {
          id: 'guided-use-toggle',
          label: 'Guided Use',
          description: 'Turn on to start the tour, then see tips on Home and beside tools.',
          checked: guidedUseEnabled,
          onChange: (next) => setGuidedUseEnabled(next),
        },
        {
          id: 'motion-loops-toggle',
          label: 'Animated backgrounds and previews',
          description: 'Let the ink flow and play short demonstrations',
          checked: motionLoopsEnabled,
          onChange: (next) => setMotionLoopsEnabled(next),
        },
      ],
    };
    return (
      <>
        {tutorialRefPill}
        <FloatingGuidanceCard
          spec={prefsSpec}
          motionLoopsEnabled={motionLoopsEnabled}
          sidebarOpen={sidebarOpen}
          onPrimary={() => setPreferencesOpen(false)}
          onSecondary={() => resetDismissedTips()}
          onDismiss={() => setPreferencesOpen(false)}
        />
      </>
    );
  }

  // 3. Guidance Card Gallery (Help -> Guidance Card Gallery)
  if (showcaseOpen) {
    const modelingTip = FEATURE_TIP_CARDS.find(card => card.id === 'tip-viewport-rail')!;
    const gallerySpecs: GuidanceCardSpec[] = [
      { ...tourCards[0], id: 'gallery-normal', size: 'normal', ratio: 'standard' },
      { ...modelingTip, id: 'gallery-video', size: 'mini', ratio: 'compact' },
      {
        id: 'gallery-serious',
        surface: 'global',
        variant: 'graphic',
        size: 'large',
        ratio: 'wide',
        tone: 'obsidian',
        dismissMode: 'timed_serious',
        timerSeconds: 3,
        placement: { kind: 'banner', position: 'center' },
        graphicId: 'serious_shield',
        eyebrow: 'Large · Wide · Timed Serious',
        title: 'Critical confirmation timer',
        body: 'Tiny monochrome circular timer ensures important notices are read before confirming.',
        primaryLabel: 'Understood',
      },
    ];
    return (
      <div
        className="guidance-backdrop"
        style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 24, overflowY: 'auto' }}
        onClick={() => setShowcaseOpen(false)}
      >
        <div
          style={{ display: 'flex', flexWrap: 'wrap', gap: 18, justifyContent: 'center', maxWidth: 1120 }}
          onClick={(e) => e.stopPropagation()}
        >
          {gallerySpecs.map((item) => (
            <FloatingGuidanceCard
              key={item.id}
              spec={item}
              inline
              motionLoopsEnabled={motionLoopsEnabled}
              onPrimary={() => setShowcaseOpen(false)}
              onDismiss={() => setShowcaseOpen(false)}
            />
          ))}
        </div>
      </div>
    );
  }

  // Suppress non-modal guidance while the user hovers to peek at the Project Hub sidebar
  if (hoverPreviewOpen) {
    return tutorialRefPill;
  }

  // 4. Explicit centered banner announcement
  if (activeBanner && (activeBanner.surface === 'global' || activeBanner.surface === activeSurface)) {
    return (
      <>
        {tutorialRefPill}
        <FloatingGuidanceCard
          spec={activeBanner}
          motionLoopsEnabled={motionLoopsEnabled}
          sidebarOpen={sidebarOpen}
          onPrimary={(forever) => {
            dismissCard(activeBanner.id, forever);
            closeBanner();
          }}
          onDismiss={(forever) => {
            dismissCard(activeBanner.id, forever);
            closeBanner();
          }}
        />
      </>
    );
  }

  // 5. First-run / Interactive Guided Tour (drop Steps 1-4 -> viewport Steps 5-8)
  if (guidedUseEnabled && !hasCompletedFirstRun) {
    const activeTourCard = tourCards[tourStepIndex];
    if (activeTourCard && activeTourCard.surface === activeSurface) {
      return (
        <>
          {tutorialRefPill}
          <FloatingGuidanceCard
            spec={activeTourCard}
            upcomingSteps={tourCards.slice(tourStepIndex + 1, tourStepIndex + 3)}
            motionLoopsEnabled={motionLoopsEnabled}
            sidebarOpen={sidebarOpen}
            onPrimary={() => {
              const nextCard = tourCards[tourStepIndex + 1];
              if (activeTourCard.surface === 'drop' && nextCard?.surface === 'viewport') {
                // The demo callback starts the viewport part at step five.
                return onOpenTutorialModel?.(tourSource);
              }
              advanceTour(tourCards.length);
            }}
            onPrevious={tourCards[tourStepIndex - 1]?.surface === activeSurface ? prevTour : undefined}
            onSecondary={tutorialDemoActive ? completeTour : skipTutorial}
          />
        </>
      );
    }
  }

  // 6. Home rotates in place. Tool tips stay anchored to their own controls.
  if (guidedUseEnabled && hasCompletedFirstRun && !tutorialDemoActive) {
    if (activeSurface === 'drop' && !sidebarOpen) {
      if (quickTipsHiddenAtStartup) return null;
      const tips = QUICK_TIPS.filter(tip => isVisible(tip.id));
      return tips.length ? <FloatingGuidanceCard spec={tips[0]} tips={tips}
        waitingForHome={isIntro && waitingForHome && motionLoopsEnabled} /> : null;
    }
    const nextTip = FEATURE_TIP_CARDS.find(
      (card) =>
        card.surface === activeSurface &&
        isVisible(card.id) &&
        (card.requiresSidebarOpen ? sidebarOpen : !sidebarOpen || card.surface !== 'drop')
    );
    if (nextTip) {
      return (
        <>
          {tutorialRefPill}
          <FloatingGuidanceCard
            spec={nextTip}
            motionLoopsEnabled={motionLoopsEnabled}
            sidebarOpen={sidebarOpen}
            onPrimary={(forever) => dismissCard(nextTip.id, forever)}
            onDismiss={(forever) => dismissCard(nextTip.id, forever)}
          />
        </>
      );
    }
  }

  return tutorialRefPill;
};
