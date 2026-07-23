import { useCallback, useEffect, useState } from 'react';

interface WelcomeOnboardingProps {
  /** Hide the welcome card. Called after the seen-flag is persisted. */
  onDismiss: () => void;
}

/**
 * First-run welcome. Deliberately a SINGLE, instantly-dismissible card.
 *
 * The previous version was a 6-step tour that pushed account sign-in AND an
 * external Cerebras API key before the tab grid was usable — high friction that
 * hurt new-user retention. The core product (visual tab grid + search) needs
 * zero setup, so onboarding is now just a one-screen hello. AI sign-in / key
 * setup lives in Settings and is fully optional.
 */
export function WelcomeOnboarding({ onDismiss }: WelcomeOnboardingProps) {
  const [animating, setAnimating] = useState(false);

  useEffect(() => {
    const raf = requestAnimationFrame(() => setAnimating(true));
    return () => cancelAnimationFrame(raf);
  }, []);

  const finish = useCallback(() => {
    chrome.storage.local.set({ tabflow_welcome_seen: true }).catch(() => {});
    // Clean up any half-finished tour step left over from the old multi-step flow.
    chrome.storage.local.remove('tabflow_welcome_step_id').catch(() => {});
    onDismiss();
  }, [onDismiss]);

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

  const openShortcuts = (e: React.MouseEvent) => {
    e.stopPropagation();
    chrome.runtime.sendMessage({ type: 'open-shortcuts' }).catch(() => {});
  };

  return (
    <div
      className="absolute inset-0"
      style={{ zIndex: 2147483647, pointerEvents: 'none' }}
    >
      {/* Dim backdrop. Clicking anywhere outside the card dismisses. */}
      <div
        className="absolute inset-0"
        onClick={finish}
        style={{
          background: animating ? 'rgba(4,4,10,0.6)' : 'rgba(4,4,10,0)',
          backdropFilter: animating ? 'blur(12px) saturate(160%)' : 'blur(0px)',
          transition: 'background 220ms cubic-bezier(.16,1,.3,1), backdrop-filter 220ms ease-out',
          pointerEvents: 'auto',
        }}
      />

      <div
        role="dialog"
        aria-label="Welcome to tab.flow"
        onClick={(e) => e.stopPropagation()}
        style={{
          position: 'absolute',
          left: '50%',
          top: '50%',
          width: 'min(440px, 92vw)',
          transform: animating ? 'translate(-50%, -50%)' : 'translate(-50%, -46%)',
          padding: '26px 26px 18px',
          borderRadius: 18,
          background: 'linear-gradient(160deg, rgba(20,24,40,0.97), rgba(12,14,26,0.97))',
          border: '1px solid rgba(59,130,246,0.28)',
          boxShadow:
            '0 28px 96px rgba(0,0,0,0.65), 0 0 0 1px rgba(59,130,246,0.08), 0 0 60px -16px rgba(59,130,246,0.35)',
          opacity: animating ? 1 : 0,
          transition: 'opacity 220ms cubic-bezier(.16,1,.3,1), transform 220ms cubic-bezier(.16,1,.3,1)',
          textAlign: 'center',
          fontFamily: 'Inter, system-ui, -apple-system, sans-serif',
          pointerEvents: 'auto',
        }}
      >
        <button
          onClick={finish}
          aria-label="Dismiss"
          title="Dismiss"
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
          A visual grid of all your tabs — search, switch, and organize in one place. No setup needed.
        </p>

        <div style={{ display: 'flex', justifyContent: 'center', marginBottom: 12 }}>
          <Keycap />
        </div>
        <p style={{ fontSize: 13, color: 'rgba(255,255,255,0.78)', marginBottom: 10, fontWeight: 500 }}>
          Press <UppercaseSpan>ALT + Q</UppercaseSpan> anytime to open this view.
        </p>
        <p style={{ fontSize: 11.5, color: 'rgba(255,255,255,0.42)', lineHeight: 1.5, marginBottom: 18 }}>
          Prefer a different shortcut?{' '}
          <button
            onClick={openShortcuts}
            style={{
              color: '#60a5fa', background: 'none', border: 'none', padding: 0,
              cursor: 'pointer', font: 'inherit', fontSize: 11.5,
              textDecoration: 'underline', textDecorationColor: 'rgba(96,165,250,0.3)',
              textUnderlineOffset: 2,
            }}
            onMouseEnter={(e) => { (e.currentTarget as HTMLElement).style.color = '#93c5fd'; }}
            onMouseLeave={(e) => { (e.currentTarget as HTMLElement).style.color = '#60a5fa'; }}
          >
            Change it →
          </button>
        </p>

        <button
          onClick={finish}
          autoFocus
          style={{
            width: '100%',
            padding: '10px 18px', borderRadius: 10,
            background: '#3b82f6', color: '#fff', border: 'none',
            fontSize: 13, fontWeight: 600, cursor: 'pointer', outline: 'none',
            fontFamily: 'inherit',
            boxShadow: '0 2px 12px rgba(59,130,246,0.3)',
            transition: 'background 150ms ease, box-shadow 150ms ease',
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
          Got it
        </button>
        <p style={{ fontSize: 10.5, color: 'rgba(255,255,255,0.3)', marginTop: 10 }}>
          Want AI grouping? Add a free key later from the gear icon.
        </p>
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
