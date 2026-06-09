import { useEffect, useRef, useState, useCallback, useLayoutEffect, useMemo } from 'react';

interface WelcomeOnboardingProps {
  onDismiss: () => void;
  /** Open/close the settings panel from within the tour. */
  onSettingsToggle: (show: boolean) => void;
  /** Focus the search bar (used on the try-it step). */
  onFocusSearch?: () => void;
  /** Whether the user already has an account. Drives whether the sign-in step is added. */
  signedIn: boolean;
  /** Live search-bar text. We drop the dim on the try-it step the moment the user starts typing. */
  searchQuery?: string;
  /** Hide the HUD without dismissing the tour - used when sending the user to cloud.cerebras.ai. */
  onCloseHud?: () => void;
  /** Whether the user has saved a Cerebras API key. Used to auto-advance the paste-key step. */
  hasKey?: boolean;
  /** Whether the user has activated AI mode (@ pressed). Used to reveal the top AI warning bar. */
  aiMode?: boolean;
}

interface SpotlightRect { top: number; left: number; width: number; height: number; }

type StepId = 'welcome' | 'signin' | 'get-key' | 'paste-key' | 'try-it' | 'start-flowing';
type Side = 'center' | 'left-of-target' | 'above-target';

interface StepDef {
  id: StepId;
  target: string | null;
  side: Side;
  pad: number;
  needsSettings: boolean;
  cardWidth: number;
}

function buildSteps(signedIn: boolean): StepDef[] {
  const steps: StepDef[] = [
    { id: 'welcome', target: null, side: 'center', pad: 0, needsSettings: false, cardWidth: 440 },
  ];
  if (!signedIn) {
    steps.push({ id: 'signin', target: 'signin-button', side: 'left-of-target', pad: 10, needsSettings: true, cardWidth: 360 });
  }
  steps.push({ id: 'get-key', target: 'cerebras-button', side: 'left-of-target', pad: 10, needsSettings: true, cardWidth: 360 });
  steps.push({ id: 'paste-key', target: 'api-key-input', side: 'left-of-target', pad: 10, needsSettings: true, cardWidth: 360 });
  steps.push({ id: 'try-it', target: 'searchbar', side: 'above-target', pad: 14, needsSettings: false, cardWidth: 460 });
  steps.push({ id: 'start-flowing', target: null, side: 'center', pad: 0, needsSettings: false, cardWidth: 440 });
  return steps;
}

function getShadowRootOrDoc(el: Element | null): ShadowRoot | Document {
  if (!el) return document;
  const root = el.getRootNode();
  return 'host' in root ? (root as ShadowRoot) : document;
}

/** Scroll the settings panel's scroll container so the target sits ~24px from its top. */
function scrollTargetIntoView(targetEl: HTMLElement) {
  const scrollContainer = targetEl.closest('[data-tabflow-tour-scroll="settings"]') as HTMLElement | null;
  if (!scrollContainer) return;
  const targetRect = targetEl.getBoundingClientRect();
  const containerRect = scrollContainer.getBoundingClientRect();
  const desiredOffset = 24; // px from top of scroll container
  const currentOffset = targetRect.top - containerRect.top;
  const delta = currentOffset - desiredOffset;
  if (Math.abs(delta) > 4) scrollContainer.scrollTop += delta;
}

export function WelcomeOnboarding({ onDismiss, onSettingsToggle, onFocusSearch, signedIn, searchQuery, onCloseHud, hasKey, aiMode }: WelcomeOnboardingProps) {
  const steps = useMemo(() => buildSteps(signedIn), [signedIn]);
  const totalSteps = steps.length;

  // Track the active step by ID, not index. This keeps Back/Forward and resume
  // robust against the steps array changing (e.g., sign-in completes mid-tour
  // and the signin step drops out).
  const [activeStepId, setActiveStepId] = useState<StepId>(steps[0].id);
  const stepIndex = useMemo(() => {
    const idx = steps.findIndex((s) => s.id === activeStepId);
    return idx >= 0 ? idx : 0;
  }, [steps, activeStepId]);
  const stepDef = steps[stepIndex];
  const stepNum = stepIndex + 1;

  // If steps shrinks beneath us (e.g., user signs in mid-tour and signin step is removed),
  // snap the active ID to a valid one.
  useEffect(() => {
    if (!steps.find((s) => s.id === activeStepId)) {
      setActiveStepId(steps[Math.min(stepIndex, steps.length - 1)].id);
    }
  }, [steps, activeStepId, stepIndex]);

  const [animating, setAnimating] = useState(false);
  const [spotlight, setSpotlight] = useState<SpotlightRect | null>(null);
  const nextBtnRef = useRef<HTMLButtonElement | null>(null);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const skipFirstSaveRef = useRef(true);
  const lastHasKeyRef = useRef(!!hasKey);

  useEffect(() => {
    const raf = requestAnimationFrame(() => setAnimating(true));
    return () => cancelAnimationFrame(raf);
  }, []);

  // Restore the previously-saved step on mount (e.g., after the user clicked the
  // Cerebras link, picked up their key, and came back to the original tab).
  useEffect(() => {
    chrome.storage.local.get('tabflow_welcome_step_id').then((r) => {
      const savedId = r.tabflow_welcome_step_id as StepId | undefined;
      if (savedId && steps.find((s) => s.id === savedId)) {
        setActiveStepId(savedId);
      }
    }).catch(() => {});
  }, [steps]);

  // Persist the active step ID so we can resume after the HUD closes for any reason.
  useEffect(() => {
    if (skipFirstSaveRef.current) { skipFirstSaveRef.current = false; return; }
    chrome.storage.local.set({ tabflow_welcome_step_id: activeStepId }).catch(() => {});
  }, [activeStepId]);

  // Auto-advance the moment the key transitions from missing to present while the
  // user is on the paste-key step. (We only fire on the transition, so manual
  // Back navigation into paste-key with a pre-existing key doesn't bounce out.)
  useEffect(() => {
    const prev = lastHasKeyRef.current;
    lastHasKeyRef.current = !!hasKey;
    if (stepDef.id !== 'paste-key') return;
    if (prev || !hasKey) return;
    const nextIdx = stepIndex + 1;
    if (nextIdx >= steps.length) return;
    // Brief delay so the user sees the valid-key feedback in settings.
    const t = setTimeout(() => setActiveStepId(steps[nextIdx].id), 700);
    return () => clearTimeout(t);
  }, [hasKey, stepDef.id, stepIndex, steps]);

  useEffect(() => {
    if (stepDef.id === 'try-it') return;
    const t = setTimeout(() => nextBtnRef.current?.focus(), 80);
    return () => clearTimeout(t);
  }, [stepIndex, stepDef.id]);

  // Coordinate underlying HUD per step.
  useEffect(() => {
    onSettingsToggle(stepDef.needsSettings);
    if (stepDef.id === 'try-it') {
      const t = setTimeout(() => onFocusSearch?.(), 220);
      return () => clearTimeout(t);
    }
  }, [stepIndex, stepDef.needsSettings, stepDef.id, onSettingsToggle, onFocusSearch]);

  // Measure spotlight target, scrolling it into view inside the settings panel first if needed.
  useLayoutEffect(() => {
    const target = stepDef.target;
    // CRITICAL: clear any stale spotlight from the previous step before we
    // measure the new one. Without this, dim panels + card position briefly
    // (or permanently, if the new target can't be measured) reflect the OLD
    // target's rectangle, which is the "back gets messed up" bug.
    setSpotlight(null);
    if (!target) return;

    const root = getShadowRootOrDoc(containerRef.current);
    let cancelled = false;
    let tries = 0;

    const attempt = () => {
      // Token-matching selector: lets a single DOM element advertise multiple
      // tour-target names via a space-separated value. E.g. the valid+collapsed
      // Groq key card carries `data-tabflow-tour-target="api-key-input cerebras-button"`
      // so that going Back to either step after pasting still has a visible target.
      const el = root.querySelector(`[data-tabflow-tour-target~="${target}"]`) as HTMLElement | null;
      if (!el) return false;
      const r0 = el.getBoundingClientRect();
      if (r0.width === 0 || r0.height === 0) return false;
      // Bring it into view inside the settings scroll container, then re-measure on next frame.
      scrollTargetIntoView(el);
      requestAnimationFrame(() => {
        if (cancelled) return;
        const r = el.getBoundingClientRect();
        setSpotlight({ top: r.top, left: r.left, width: r.width, height: r.height });
      });
      return true;
    };

    if (attempt()) return;
    const id = setInterval(() => {
      tries++;
      if (attempt() || tries > 30) clearInterval(id);
    }, 60);
    return () => { cancelled = true; clearInterval(id); };
  }, [activeStepId, stepDef.target]);

  // Re-measure on resize.
  useEffect(() => {
    const onResize = () => {
      const target = stepDef.target;
      if (!target) return;
      const root = getShadowRootOrDoc(containerRef.current);
      const el = root.querySelector(`[data-tabflow-tour-target~="${target}"]`) as HTMLElement | null;
      if (!el) return;
      const r = el.getBoundingClientRect();
      setSpotlight({ top: r.top, left: r.left, width: r.width, height: r.height });
    };
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, [stepDef.target]);

  const finish = useCallback(() => {
    chrome.storage.local.set({ tabflow_welcome_seen: true }).catch(() => {});
    chrome.storage.local.remove('tabflow_welcome_step_id').catch(() => {});
    onSettingsToggle(false);
    onDismiss();
  }, [onDismiss, onSettingsToggle]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation(); e.preventDefault(); finish();
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [finish]);

  const next = () => {
    if (stepIndex >= totalSteps - 1) { finish(); return; }
    setActiveStepId(steps[stepIndex + 1].id);
  };
  const back = () => {
    if (stepIndex <= 0) return;
    setActiveStepId(steps[stepIndex - 1].id);
  };

  const sendBg = (msg: unknown) => chrome.runtime.sendMessage(msg).catch(() => {});
  const openShortcuts = (e: React.MouseEvent) => { e.stopPropagation(); sendBg({ type: 'open-shortcuts' }); };
  const openCerebras = async (e: React.MouseEvent) => {
    e.stopPropagation();
    // Save current step explicitly (in case the effect hasn't fired yet) so the
    // tour resumes here when the user returns to this tab.
    await chrome.storage.local.set({ tabflow_welcome_step_id: stepDef.id }).catch(() => {});
    sendBg({ type: 'open-url', payload: { url: 'https://cloud.cerebras.ai', active: true } });
    // Close the HUD on this tab. We keep showWelcome state in HudOverlay so the
    // tour reopens at the saved step the next time the HUD opens here.
    onCloseHud?.();
  };

  // Position the tour card. Guarantees Next button is on screen.
  const cardPos: React.CSSProperties = (() => {
    const winH = typeof window !== 'undefined' ? window.innerHeight : 800;
    const winW = typeof window !== 'undefined' ? window.innerWidth : 1200;
    const cardW = stepDef.cardWidth;
    const estimatedCardH = stepDef.id === 'try-it' ? 340 : stepDef.id === 'welcome' || stepDef.id === 'start-flowing' ? 380 : 260;
    const safeBottom = 24;
    const safeTop = 48;

    if (!spotlight || stepDef.side === 'center') {
      return { left: '50%', top: '50%', transform: 'translate(-50%, -50%)', width: cardW };
    }
    if (stepDef.side === 'above-target') {
      const cx = spotlight.left + spotlight.width / 2;
      const desiredBottom = spotlight.top - stepDef.pad - 14;
      const desiredTop = desiredBottom - estimatedCardH;
      const top = Math.max(safeTop, Math.min(desiredTop, winH - estimatedCardH - safeBottom));
      const left = Math.max(24, Math.min(cx - cardW / 2, winW - cardW - 24));
      return { left, top, width: cardW };
    }
    // left-of-target
    const desiredLeft = spotlight.left - stepDef.pad - cardW - 14;
    const left = Math.max(24, desiredLeft);
    // Anchor card vertically near the target but never let it run off the bottom.
    const desiredTop = Math.max(safeTop, spotlight.top - 32);
    const top = Math.min(desiredTop, winH - estimatedCardH - safeBottom);
    return { left, top: Math.max(safeTop, top), width: cardW };
  })();

  // On the try-it step, the moment the user starts typing OR enters AI mode (@)
  // we drop the dim entirely so they can see filtered tabs and any in-HUD warnings
  // (e.g. "AI needs a free Cerebras key" that appears at the top of the HUD when
  // they try AI without a saved key) that would otherwise be hidden by the dim.
  const tryItActive = stepDef.id === 'try-it' && ((searchQuery?.length ?? 0) > 0 || !!aiMode);

  const dimBg = animating && !tryItActive ? 'rgba(4,4,10,0.66)' : 'rgba(4,4,10,0)';
  const dimBlur = animating && !tryItActive ? 'blur(14px) saturate(160%)' : 'blur(0px)';
  const dimTrans = 'background 220ms cubic-bezier(.16,1,.3,1), backdrop-filter 220ms ease-out';
  const ringOpacity = tryItActive ? 0 : 1;

  return (
    <div
      ref={containerRef}
      className="absolute inset-0"
      style={{ zIndex: 2147483647, pointerEvents: 'none' }}
    >
      {!spotlight ? (
        <div
          className="absolute inset-0"
          style={{ background: dimBg, backdropFilter: dimBlur, transition: dimTrans, pointerEvents: 'auto' }}
        />
      ) : (
        <>
          {/* Top */}
          <div className="absolute" style={{
            top: 0, left: 0, right: 0, height: Math.max(0, spotlight.top - stepDef.pad),
            background: dimBg, backdropFilter: dimBlur, transition: dimTrans, pointerEvents: 'auto',
          }} />
          {/* Bottom */}
          <div className="absolute" style={{
            top: spotlight.top + spotlight.height + stepDef.pad, left: 0, right: 0, bottom: 0,
            background: dimBg, backdropFilter: dimBlur, transition: dimTrans, pointerEvents: 'auto',
          }} />
          {/* Left */}
          <div className="absolute" style={{
            top: spotlight.top - stepDef.pad, height: spotlight.height + stepDef.pad * 2,
            left: 0, width: Math.max(0, spotlight.left - stepDef.pad),
            background: dimBg, backdropFilter: dimBlur, transition: dimTrans, pointerEvents: 'auto',
          }} />
          {/* Right */}
          <div className="absolute" style={{
            top: spotlight.top - stepDef.pad, height: spotlight.height + stepDef.pad * 2,
            left: spotlight.left + spotlight.width + stepDef.pad, right: 0,
            background: dimBg, backdropFilter: dimBlur, transition: dimTrans, pointerEvents: 'auto',
          }} />
          {/* Glowing pulse ring */}
          <div
            className="absolute"
            style={{
              top: spotlight.top - stepDef.pad, left: spotlight.left - stepDef.pad,
              width: spotlight.width + stepDef.pad * 2, height: spotlight.height + stepDef.pad * 2,
              borderRadius: 12,
              boxShadow: '0 0 0 2px rgba(59,130,246,0.55), 0 0 32px 4px rgba(59,130,246,0.35)',
              pointerEvents: 'none',
              animation: 'tabflowTourPulse 2.2s ease-in-out infinite',
              opacity: ringOpacity,
              transition: 'opacity 200ms ease-out',
            }}
          />
        </>
      )}

      <div
        role="dialog"
        aria-label="tab.flow tour"
        style={{
          position: 'absolute',
          ...cardPos,
          padding: '24px 26px 18px',
          borderRadius: 18,
          background: 'linear-gradient(160deg, rgba(20,24,40,0.97), rgba(12,14,26,0.97))',
          border: '1px solid rgba(59,130,246,0.28)',
          boxShadow:
            '0 28px 96px rgba(0,0,0,0.65), 0 0 0 1px rgba(59,130,246,0.08), 0 0 60px -16px rgba(59,130,246,0.35)',
          opacity: animating ? 1 : 0,
          transition:
            'opacity 220ms cubic-bezier(.16,1,.3,1), left 320ms cubic-bezier(.4,0,.2,1), top 320ms cubic-bezier(.4,0,.2,1), width 320ms cubic-bezier(.4,0,.2,1), transform 320ms cubic-bezier(.4,0,.2,1)',
          textAlign: 'center',
          fontFamily: 'Inter, system-ui, -apple-system, sans-serif',
          pointerEvents: 'auto',
        }}
        onClick={(e) => e.stopPropagation()}
      >
        <button
          onClick={finish}
          aria-label="Skip tour"
          title="Skip tour"
          className="absolute flex items-center justify-center"
          style={{
            top: 12, right: 12, width: 26, height: 26, borderRadius: 7,
            color: 'rgba(255,255,255,0.42)', background: 'transparent',
            cursor: 'pointer', outline: 'none', border: 'none',
            transition: 'color 150ms ease, background 150ms ease',
          }}
          onMouseEnter={(e) => {
            const el = e.currentTarget as HTMLElement;
            el.style.color = 'rgba(255,255,255,0.9)';
            el.style.background = 'rgba(255,255,255,0.08)';
          }}
          onMouseLeave={(e) => {
            const el = e.currentTarget as HTMLElement;
            el.style.color = 'rgba(255,255,255,0.42)';
            el.style.background = 'transparent';
          }}
        >
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round">
            <path d="M18 6L6 18M6 6l12 12" />
          </svg>
        </button>

        {stepDef.id === 'welcome' && <StepWelcome onOpenShortcuts={openShortcuts} />}
        {stepDef.id === 'signin' && <StepSignIn stepNum={stepNum} totalSteps={totalSteps} />}
        {stepDef.id === 'get-key' && <StepGetKey stepNum={stepNum} totalSteps={totalSteps} onOpenCerebras={openCerebras} />}
        {stepDef.id === 'paste-key' && <StepPasteKey stepNum={stepNum} totalSteps={totalSteps} />}
        {stepDef.id === 'try-it' && <StepTryIt stepNum={stepNum} totalSteps={totalSteps} />}
        {stepDef.id === 'start-flowing' && <StepStartFlowing />}

        <div style={{ marginTop: 18, display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12 }}>
          <div style={{ width: 72, textAlign: 'left' }}>
            {stepIndex > 0 && (
              <button
                onClick={back}
                style={{
                  padding: '7px 12px', borderRadius: 8,
                  background: 'transparent', border: '1px solid rgba(255,255,255,0.12)',
                  color: 'rgba(255,255,255,0.6)', fontSize: 12, fontWeight: 500, cursor: 'pointer',
                  fontFamily: 'inherit', outline: 'none',
                  transition: 'background 150ms ease, color 150ms ease',
                }}
                onMouseEnter={(e) => {
                  const el = e.currentTarget as HTMLElement;
                  el.style.background = 'rgba(255,255,255,0.06)';
                  el.style.color = 'rgba(255,255,255,0.85)';
                }}
                onMouseLeave={(e) => {
                  const el = e.currentTarget as HTMLElement;
                  el.style.background = 'transparent';
                  el.style.color = 'rgba(255,255,255,0.6)';
                }}
              >
                ← Back
              </button>
            )}
          </div>

          <div style={{ display: 'flex', gap: 6 }}>
            {steps.map((_, i) => {
              const active = i === stepIndex;
              const passed = i < stepIndex;
              return (
                <div
                  key={i}
                  style={{
                    width: active ? 18 : 6, height: 6, borderRadius: 999,
                    background: active ? '#3b82f6' : passed ? 'rgba(59,130,246,0.4)' : 'rgba(255,255,255,0.18)',
                    transition: 'width 200ms ease, background 200ms ease',
                  }}
                />
              );
            })}
          </div>

          <button
            ref={nextBtnRef}
            onClick={next}
            style={{
              padding: '8px 18px', borderRadius: 9,
              background: '#3b82f6', color: '#fff', border: 'none',
              fontSize: 13, fontWeight: 600, cursor: 'pointer', outline: 'none',
              fontFamily: 'inherit', minWidth: 72,
              boxShadow: '0 2px 12px rgba(59,130,246,0.3)',
              transition: 'background 150ms ease, transform 150ms ease, box-shadow 150ms ease',
            }}
            onMouseEnter={(e) => {
              const el = e.currentTarget as HTMLElement;
              el.style.background = '#2563eb';
              el.style.boxShadow = '0 4px 16px rgba(59,130,246,0.4)';
            }}
            onMouseLeave={(e) => {
              const el = e.currentTarget as HTMLElement;
              el.style.background = '#3b82f6';
              el.style.boxShadow = '0 2px 12px rgba(59,130,246,0.3)';
            }}
          >
            {stepIndex === totalSteps - 1 ? 'Start flowing →' : 'Next →'}
          </button>
        </div>
      </div>

      <style>{`
        @keyframes tabflowWelcomeFloat {
          0%, 100% { transform: translateY(0); }
          50% { transform: translateY(-6px); }
        }
        @keyframes tabflowTourPulse {
          0%, 100% { box-shadow: 0 0 0 2px rgba(59,130,246,0.55), 0 0 28px 2px rgba(59,130,246,0.3); }
          50% { box-shadow: 0 0 0 2px rgba(59,130,246,0.75), 0 0 44px 8px rgba(59,130,246,0.5); }
        }
      `}</style>
    </div>
  );
}

// ---- Step content ----

function StepWelcome({ onOpenShortcuts }: { onOpenShortcuts: (e: React.MouseEvent) => void }) {
  return (
    <>
      <img
        src={chrome.runtime.getURL('TabFlowV4.png')}
        alt=""
        style={{
          width: 78, height: 78, margin: '0 auto 10px',
          display: 'block', objectFit: 'contain',
          animation: 'tabflowWelcomeFloat 5s ease-in-out infinite',
          filter: 'drop-shadow(0 0 26px rgba(59,130,246,0.38))',
        }}
      />
      <h2 style={{ fontSize: 22, fontWeight: 700, letterSpacing: '-0.025em', color: 'rgba(255,255,255,0.97)', marginBottom: 6, lineHeight: 1.25 }}>
        Welcome to <span style={{ color: '#3b82f6' }}>tab.flow</span>
      </h2>
      <p style={{ fontSize: 12.5, color: 'rgba(255,255,255,0.55)', marginBottom: 16, lineHeight: 1.5 }}>
        Let's get you set up in 30 seconds.
      </p>
      <div style={{ display: 'flex', justifyContent: 'center', marginBottom: 14 }}>
        <Keycap />
      </div>
      <p style={{ fontSize: 13, color: 'rgba(255,255,255,0.78)', marginBottom: 10, fontWeight: 500 }}>
        Press <UppercaseSpan>ALT + Q</UppercaseSpan> anytime to bring this view back.
      </p>
      <p style={{ fontSize: 11.5, color: 'rgba(255,255,255,0.42)', lineHeight: 1.5 }}>
        Prefer a different shortcut?{' '}
        <button
          onClick={onOpenShortcuts}
          style={{
            color: '#60a5fa', background: 'none', border: 'none', padding: 0,
            cursor: 'pointer', font: 'inherit', fontSize: 11.5,
            textDecoration: 'underline', textDecorationColor: 'rgba(96,165,250,0.3)',
            textUnderlineOffset: 2,
          }}
          onMouseEnter={(e) => { (e.currentTarget as HTMLElement).style.color = '#93c5fd'; }}
          onMouseLeave={(e) => { (e.currentTarget as HTMLElement).style.color = '#60a5fa'; }}
        >
          Change it on chrome://extensions/shortcuts →
        </button>
      </p>
    </>
  );
}

function StepSignIn({ stepNum, totalSteps }: { stepNum: number; totalSteps: number }) {
  return (
    <>
      <StepLabel num={stepNum} total={totalSteps} />
      <h2 style={{ fontSize: 18, fontWeight: 700, letterSpacing: '-0.02em', color: 'rgba(255,255,255,0.97)', marginBottom: 8, lineHeight: 1.3 }}>
        Sign in to <span style={{ color: '#3b82f6' }}>sync your setup</span>
      </h2>
      <p style={{ fontSize: 12.5, color: 'rgba(255,255,255,0.62)', marginBottom: 12, lineHeight: 1.55 }}>
        Create a free account so your workspaces, groups, and Cerebras key follow you across devices.
      </p>
      <p style={{ fontSize: 11.5, color: 'rgba(255,255,255,0.42)', lineHeight: 1.5 }}>
        Tap the highlighted button on the right{' '}
        <span style={{ color: '#60a5fa', fontWeight: 600 }}>→</span>{' '}
        or skip this and come back later.
      </p>
    </>
  );
}

function StepGetKey({ stepNum, totalSteps, onOpenCerebras }: { stepNum: number; totalSteps: number; onOpenCerebras: (e: React.MouseEvent) => void }) {
  return (
    <>
      <StepLabel num={stepNum} total={totalSteps} />
      <h2 style={{ fontSize: 18, fontWeight: 700, letterSpacing: '-0.02em', color: 'rgba(255,255,255,0.97)', marginBottom: 8, lineHeight: 1.3 }}>
        Get your free <span style={{ color: '#3b82f6' }}>Cerebras key</span>
      </h2>
      <p style={{ fontSize: 12.5, color: 'rgba(255,255,255,0.62)', marginBottom: 14, lineHeight: 1.55 }}>
        The AI runs on Cerebras. Click the highlighted button on the right to grab a free key (60 seconds, no card).
      </p>
      <button
        onClick={onOpenCerebras}
        style={{
          padding: '8px 16px', borderRadius: 9,
          background: 'transparent', border: '1px solid rgba(59,130,246,0.45)',
          color: '#60a5fa', fontSize: 12, fontWeight: 600, cursor: 'pointer', outline: 'none',
          fontFamily: 'inherit',
          transition: 'background 150ms ease, color 150ms ease',
        }}
        onMouseEnter={(e) => {
          const el = e.currentTarget as HTMLElement;
          el.style.background = 'rgba(59,130,246,0.1)';
          el.style.color = '#93c5fd';
        }}
        onMouseLeave={(e) => {
          const el = e.currentTarget as HTMLElement;
          el.style.background = 'transparent';
          el.style.color = '#60a5fa';
        }}
      >
        Open cloud.cerebras.ai →
      </button>
    </>
  );
}

function StepPasteKey({ stepNum, totalSteps }: { stepNum: number; totalSteps: number }) {
  return (
    <>
      <StepLabel num={stepNum} total={totalSteps} />
      <h2 style={{ fontSize: 18, fontWeight: 700, letterSpacing: '-0.02em', color: 'rgba(255,255,255,0.97)', marginBottom: 8, lineHeight: 1.3 }}>
        Paste your key
      </h2>
      <p style={{ fontSize: 12.5, color: 'rgba(255,255,255,0.62)', marginBottom: 10, lineHeight: 1.55 }}>
        Got your key? Drop it into the highlighted box on the right{' '}
        <span style={{ color: '#60a5fa', fontWeight: 600 }}>→</span>
      </p>
      <p style={{ fontSize: 11.5, color: 'rgba(255,255,255,0.42)', lineHeight: 1.5 }}>
        You can always come back to this from the gear icon later.
      </p>
    </>
  );
}

function StepTryIt({ stepNum, totalSteps }: { stepNum: number; totalSteps: number }) {
  return (
    <>
      <StepLabel num={stepNum} total={totalSteps} />
      <h2 style={{ fontSize: 18, fontWeight: 700, letterSpacing: '-0.02em', color: 'rgba(255,255,255,0.97)', marginBottom: 8, lineHeight: 1.3 }}>
        Now try it out
      </h2>
      <p style={{ fontSize: 12.5, color: 'rgba(255,255,255,0.62)', marginBottom: 14, lineHeight: 1.55 }}>
        Start typing in the highlighted bar below to find any tab. Or type{' '}
        <span style={{ color: '#60a5fa', fontWeight: 700 }}>@</span> to ask the AI in plain English:
      </p>
      <PromptList
        prompts={[
          'group all my research tabs',
          'close everything about flights',
          'find sushi near me',
        ]}
      />
    </>
  );
}

function StepStartFlowing() {
  return (
    <>
      <img
        src={chrome.runtime.getURL('TabFlowV4.png')}
        alt=""
        style={{
          width: 78, height: 78, margin: '0 auto 10px',
          display: 'block', objectFit: 'contain',
          animation: 'tabflowWelcomeFloat 5s ease-in-out infinite',
          filter: 'drop-shadow(0 0 28px rgba(59,130,246,0.42))',
        }}
      />
      <h2 style={{ fontSize: 22, fontWeight: 700, letterSpacing: '-0.025em', color: 'rgba(255,255,255,0.97)', marginBottom: 6, lineHeight: 1.25 }}>
        You're all set
      </h2>
      <p style={{ fontSize: 13, color: 'rgba(255,255,255,0.55)', marginBottom: 16 }}>
        Hit the shortcut anytime to open this view.
      </p>
      <div style={{ display: 'flex', justifyContent: 'center', marginBottom: 10 }}>
        <Keycap />
      </div>
      <p style={{ fontSize: 13, color: 'rgba(255,255,255,0.78)', fontWeight: 500 }}>
        Press <UppercaseSpan>ALT + Q</UppercaseSpan> to flip to your tabs.
      </p>
    </>
  );
}

// ---- Shared subcomponents ----

function Keycap() {
  return (
    <div
      style={{
        display: 'inline-flex', alignItems: 'center', gap: 10,
        padding: '12px 22px', borderRadius: 14,
        background: 'linear-gradient(180deg, rgba(255,255,255,0.10), rgba(255,255,255,0.04))',
        border: '1px solid rgba(255,255,255,0.18)',
        borderBottom: '3px solid rgba(59,130,246,0.55)',
        boxShadow: 'inset 0 1px 0 rgba(255,255,255,0.14), 0 10px 28px -8px rgba(59,130,246,0.5)',
        fontFamily: "'SFMono-Regular', Consolas, monospace",
        fontWeight: 700, fontSize: 17, color: 'rgba(255,255,255,0.96)',
        letterSpacing: '0.06em', textTransform: 'uppercase',
      }}
    >
      <span>ALT</span>
      <span style={{ color: 'rgba(255,255,255,0.4)', fontWeight: 400 }}>+</span>
      <span>Q</span>
    </div>
  );
}

function UppercaseSpan({ children }: { children: React.ReactNode }) {
  return (
    <span style={{ color: '#60a5fa', textTransform: 'uppercase', fontWeight: 700, letterSpacing: '0.04em' }}>
      {children}
    </span>
  );
}

function StepLabel({ num, total }: { num: number; total: number }) {
  return (
    <div
      style={{
        fontSize: 10, textTransform: 'uppercase', letterSpacing: '0.14em',
        color: '#60a5fa', marginBottom: 8, fontWeight: 600,
      }}
    >
      Step {num} of {total}
    </div>
  );
}

function PromptList({ prompts }: { prompts: string[] }) {
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
      {prompts.map((p, i) => (
        <div
          key={i}
          style={{
            position: 'relative',
            padding: '7px 12px 7px 18px',
            borderRadius: 8,
            background: 'rgba(59,130,246,0.06)',
            textAlign: 'left',
            fontSize: 12.5,
            color: 'rgba(255,255,255,0.82)',
            fontStyle: 'italic',
            lineHeight: 1.45,
          }}
        >
          <span
            aria-hidden
            style={{
              position: 'absolute', left: 6, top: 0, bottom: 0,
              width: 2, borderRadius: 2,
              background: 'rgba(59,130,246,0.7)',
            }}
          />
          {p}
        </div>
      ))}
    </div>
  );
}
