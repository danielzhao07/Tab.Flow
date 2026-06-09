import { useEffect, useRef, useState, useCallback } from 'react';

interface WelcomeOnboardingProps {
  onDismiss: () => void;
  /** Open/close the settings panel from within the tour (steps 2-3). */
  onSettingsToggle: (show: boolean) => void;
  /** Optional: focus the search bar (step 4). */
  onFocusSearch?: () => void;
}

const TOTAL_STEPS = 5;

export function WelcomeOnboarding({ onDismiss, onSettingsToggle, onFocusSearch }: WelcomeOnboardingProps) {
  const [step, setStep] = useState(1);
  const [animating, setAnimating] = useState(false);
  const nextBtnRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    const raf = requestAnimationFrame(() => setAnimating(true));
    return () => cancelAnimationFrame(raf);
  }, []);

  // Auto-focus the Next button on each step (except step 4 — search bar takes focus there).
  useEffect(() => {
    if (step === 4) return;
    const t = setTimeout(() => nextBtnRef.current?.focus(), 80);
    return () => clearTimeout(t);
  }, [step]);

  // Coordinate the underlying HUD per step:
  // - steps 2 & 3: settings panel open
  // - steps 1, 4, 5: settings panel closed
  // - step 4: also focus the search bar
  useEffect(() => {
    const needsSettings = step === 2 || step === 3;
    onSettingsToggle(needsSettings);
    if (step === 4) {
      const t = setTimeout(() => onFocusSearch?.(), 220);
      return () => clearTimeout(t);
    }
  }, [step, onSettingsToggle, onFocusSearch]);

  const finish = useCallback(() => {
    chrome.storage.local.set({ tabflow_welcome_seen: true }).catch(() => {});
    onSettingsToggle(false);
    onDismiss();
  }, [onDismiss, onSettingsToggle]);

  // Esc skips the tour
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        e.preventDefault();
        finish();
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [finish]);

  const next = () => {
    if (step >= TOTAL_STEPS) finish();
    else setStep((s) => s + 1);
  };
  const back = () => {
    if (step > 1) setStep((s) => s - 1);
  };

  const sendBg = (msg: unknown) => chrome.runtime.sendMessage(msg).catch(() => {});
  const openShortcuts = (e: React.MouseEvent) => { e.stopPropagation(); sendBg({ type: 'open-shortcuts' }); };
  const openCerebras = (e: React.MouseEvent) => { e.stopPropagation(); sendBg({ type: 'open-url', payload: { url: 'https://cloud.cerebras.ai' } }); };

  // Position the tour card per step. Steps 2 & 3 sit on the left so the
  // settings panel (top-right of the HUD) stays visible. Step 4 sits at the
  // top so the search bar at the bottom stays visible.
  const cardPos: React.CSSProperties = (() => {
    if (step === 2 || step === 3) {
      return { position: 'absolute', left: 32, top: 80, width: 380, transform: 'none' };
    }
    if (step === 4) {
      return { position: 'absolute', left: '50%', top: 64, width: 460, transform: 'translateX(-50%)' };
    }
    return { position: 'absolute', left: '50%', top: '50%', width: 440, transform: 'translate(-50%, -50%)' };
  })();

  return (
    <div
      className="absolute inset-0"
      style={{
        zIndex: 2147483647,
        background: animating ? 'rgba(4,4,10,0.66)' : 'rgba(4,4,10,0)',
        backdropFilter: animating ? 'blur(14px) saturate(160%)' : 'blur(0px)',
        transition: 'background 220ms cubic-bezier(.16,1,.3,1), backdrop-filter 220ms ease-out',
        pointerEvents: 'auto',
      }}
      onClick={(e) => { if (e.target === e.currentTarget) e.stopPropagation(); }}
    >
      <div
        role="dialog"
        aria-label="tab.flow tour"
        style={{
          ...cardPos,
          padding: '26px 28px 20px',
          borderRadius: 20,
          background: 'linear-gradient(160deg, rgba(20,24,40,0.97), rgba(12,14,26,0.97))',
          border: '1px solid rgba(59,130,246,0.28)',
          boxShadow:
            '0 28px 96px rgba(0,0,0,0.65), 0 0 0 1px rgba(59,130,246,0.08), 0 0 60px -16px rgba(59,130,246,0.35)',
          opacity: animating ? 1 : 0,
          transition:
            'opacity 220ms cubic-bezier(.16,1,.3,1), left 320ms cubic-bezier(.4,0,.2,1), top 320ms cubic-bezier(.4,0,.2,1), width 320ms cubic-bezier(.4,0,.2,1), transform 320ms cubic-bezier(.4,0,.2,1)',
          textAlign: 'center',
          fontFamily: 'Inter, system-ui, -apple-system, sans-serif',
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

        {step === 1 && <StepWelcome onOpenShortcuts={openShortcuts} />}
        {step === 2 && <StepGetKey onOpenCerebras={openCerebras} />}
        {step === 3 && <StepPasteKey />}
        {step === 4 && <StepTryIt />}
        {step === 5 && <StepStartFlowing />}

        <div style={{ marginTop: 20, display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12 }}>
          <div style={{ width: 72, textAlign: 'left' }}>
            {step > 1 && (
              <button
                onClick={back}
                style={{
                  padding: '8px 12px', borderRadius: 8,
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
            {Array.from({ length: TOTAL_STEPS }).map((_, i) => {
              const active = i + 1 === step;
              const passed = i + 1 < step;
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
              padding: '9px 18px', borderRadius: 9,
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
            {step === TOTAL_STEPS ? 'Start flowing →' : 'Next →'}
          </button>
        </div>
      </div>

      <style>{`
        @keyframes tabflowWelcomeFloat {
          0%, 100% { transform: translateY(0); }
          50% { transform: translateY(-6px); }
        }
      `}</style>
    </div>
  );
}

// ---- Step content components ----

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

function StepGetKey({ onOpenCerebras }: { onOpenCerebras: (e: React.MouseEvent) => void }) {
  return (
    <>
      <StepLabel num={2} total={TOTAL_STEPS} />
      <h2 style={{ fontSize: 19, fontWeight: 700, letterSpacing: '-0.02em', color: 'rgba(255,255,255,0.97)', marginBottom: 8, lineHeight: 1.3 }}>
        Get your free <span style={{ color: '#3b82f6' }}>Cerebras key</span>
      </h2>
      <p style={{ fontSize: 12.5, color: 'rgba(255,255,255,0.62)', marginBottom: 16, lineHeight: 1.55 }}>
        The AI assistant runs on Cerebras. Grab a free key (60 seconds, no card needed) and you'll be able to ask it to organize your tabs.
      </p>
      <button
        onClick={onOpenCerebras}
        style={{
          padding: '9px 18px', borderRadius: 9,
          background: 'transparent', border: '1px solid rgba(59,130,246,0.45)',
          color: '#60a5fa', fontSize: 12.5, fontWeight: 600, cursor: 'pointer', outline: 'none',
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
        Get a Cerebras key →
      </button>
    </>
  );
}

function StepPasteKey() {
  return (
    <>
      <StepLabel num={3} total={TOTAL_STEPS} />
      <h2 style={{ fontSize: 19, fontWeight: 700, letterSpacing: '-0.02em', color: 'rgba(255,255,255,0.97)', marginBottom: 8, lineHeight: 1.3 }}>
        Paste your key
      </h2>
      <p style={{ fontSize: 12.5, color: 'rgba(255,255,255,0.62)', marginBottom: 12, lineHeight: 1.55 }}>
        Got your key? Drop it into the input on the right{' '}
        <span style={{ color: '#60a5fa', fontWeight: 600 }}>→</span>
      </p>
      <p style={{ fontSize: 11.5, color: 'rgba(255,255,255,0.42)', lineHeight: 1.5 }}>
        Skip this if you'll come back to it later. You can paste a key anytime from the gear icon.
      </p>
    </>
  );
}

function StepTryIt() {
  return (
    <>
      <StepLabel num={4} total={TOTAL_STEPS} />
      <h2 style={{ fontSize: 19, fontWeight: 700, letterSpacing: '-0.02em', color: 'rgba(255,255,255,0.97)', marginBottom: 8, lineHeight: 1.3 }}>
        Now try it out
      </h2>
      <p style={{ fontSize: 12.5, color: 'rgba(255,255,255,0.62)', marginBottom: 12, lineHeight: 1.55 }}>
        Start typing in the search bar below to find any tab. Or type{' '}
        <span style={{ color: '#60a5fa', fontWeight: 700 }}>@</span> to ask the AI in plain English:
      </p>
      <div
        style={{
          textAlign: 'left',
          background: 'rgba(255,255,255,0.04)',
          border: '1px solid rgba(255,255,255,0.08)',
          borderRadius: 10,
          padding: '10px 14px',
          fontSize: 12, color: 'rgba(255,255,255,0.72)',
          lineHeight: 1.85,
          fontFamily: "'SFMono-Regular', Consolas, monospace",
        }}
      >
        <div>"organize my research tabs"</div>
        <div>"close everything about flights"</div>
        <div>"find that doc I had open this morning"</div>
      </div>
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
        Hit the shortcut anytime to summon your tabs.
      </p>
      <div style={{ display: 'flex', justifyContent: 'center', marginBottom: 10 }}>
        <Keycap />
      </div>
      <p style={{ fontSize: 13, color: 'rgba(255,255,255,0.78)', fontWeight: 500 }}>
        Press <UppercaseSpan>ALT + Q</UppercaseSpan> to bring this view back.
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
