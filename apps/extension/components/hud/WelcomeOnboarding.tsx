import { useEffect, useRef, useState } from 'react';

interface WelcomeOnboardingProps {
  onDismiss: () => void;
}

export function WelcomeOnboarding({ onDismiss }: WelcomeOnboardingProps) {
  const [animating, setAnimating] = useState(false);
  const gotItRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    const raf = requestAnimationFrame(() => setAnimating(true));
    const focusTimer = setTimeout(() => gotItRef.current?.focus(), 60);
    return () => {
      cancelAnimationFrame(raf);
      clearTimeout(focusTimer);
    };
  }, []);

  const handleDismiss = () => {
    chrome.storage.local.set({ tabflow_welcome_seen: true }).catch(() => {});
    onDismiss();
  };

  // Capture-phase listener: Escape dismisses the widget without closing the HUD.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        e.preventDefault();
        handleDismiss();
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const openShortcuts = (e: React.MouseEvent) => {
    e.stopPropagation();
    // chrome:// URLs are blocked from content scripts; route through the
    // background SW which has full extension privileges.
    chrome.runtime.sendMessage({ type: 'open-shortcuts' }).catch(() => {});
  };

  return (
    <div
      className="absolute inset-0 flex items-center justify-center"
      style={{
        zIndex: 2147483646,
        background: animating ? 'rgba(4,4,10,0.62)' : 'rgba(4,4,10,0)',
        backdropFilter: animating ? 'blur(14px) saturate(160%)' : 'blur(0px)',
        transition: 'background 220ms cubic-bezier(.16,1,.3,1), backdrop-filter 220ms ease-out',
      }}
      onClick={(e) => { if (e.target === e.currentTarget) handleDismiss(); }}
    >
      <div
        role="dialog"
        aria-label="Welcome to tab.flow"
        className="relative"
        style={{
          width: 440,
          maxWidth: '92vw',
          padding: '38px 34px 30px',
          borderRadius: 22,
          background: 'linear-gradient(160deg, rgba(20,24,40,0.97), rgba(12,14,26,0.97))',
          border: '1px solid rgba(59,130,246,0.28)',
          boxShadow:
            '0 28px 96px rgba(0,0,0,0.65), 0 0 0 1px rgba(59,130,246,0.08), 0 0 80px -16px rgba(59,130,246,0.4)',
          opacity: animating ? 1 : 0,
          transform: animating ? 'translateY(0) scale(1)' : 'translateY(18px) scale(0.96)',
          transition:
            'opacity 280ms cubic-bezier(.16,1,.3,1), transform 280ms cubic-bezier(.16,1,.3,1)',
          textAlign: 'center',
          fontFamily: 'Inter, system-ui, -apple-system, sans-serif',
        }}
        onClick={(e) => e.stopPropagation()}
      >
        <button
          onClick={handleDismiss}
          aria-label="Dismiss"
          title="Dismiss"
          className="absolute flex items-center justify-center"
          style={{
            top: 14, right: 14, width: 28, height: 28, borderRadius: 8,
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
            width: 86, height: 86, margin: '0 auto 10px',
            display: 'block', objectFit: 'contain',
            animation: 'tabflowWelcomeFloat 5s ease-in-out infinite',
            filter: 'drop-shadow(0 0 26px rgba(59,130,246,0.38))',
          }}
        />

        <h2
          style={{
            fontSize: 23, fontWeight: 700, letterSpacing: '-0.025em',
            color: 'rgba(255,255,255,0.97)', marginBottom: 6, lineHeight: 1.25,
          }}
        >
          Welcome to <span style={{ color: '#3b82f6' }}>tab.flow</span>
        </h2>

        <p
          style={{
            fontSize: 13, color: 'rgba(255,255,255,0.55)',
            marginBottom: 24, lineHeight: 1.5,
          }}
        >
          One keystroke summons your tabs. Here's the one you'll never forget.
        </p>

        <div style={{ display: 'flex', justifyContent: 'center', marginBottom: 18 }}>
          <div
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              gap: 10,
              padding: '14px 24px',
              borderRadius: 14,
              background: 'linear-gradient(180deg, rgba(255,255,255,0.10), rgba(255,255,255,0.04))',
              border: '1px solid rgba(255,255,255,0.18)',
              borderBottom: '3px solid rgba(59,130,246,0.55)',
              boxShadow:
                'inset 0 1px 0 rgba(255,255,255,0.14), 0 10px 28px -8px rgba(59,130,246,0.5)',
              fontFamily: "'SFMono-Regular', Consolas, monospace",
              fontWeight: 700,
              fontSize: 18,
              color: 'rgba(255,255,255,0.96)',
              letterSpacing: '0.06em',
              textTransform: 'uppercase',
            }}
          >
            <span>ALT</span>
            <span style={{ color: 'rgba(255,255,255,0.4)', fontWeight: 400 }}>+</span>
            <span>Q</span>
          </div>
        </div>

        <p
          style={{
            fontSize: 13, color: 'rgba(255,255,255,0.78)',
            marginBottom: 18, fontWeight: 500,
          }}
        >
          Press{' '}
          <span
            style={{
              color: '#60a5fa',
              textTransform: 'uppercase',
              fontWeight: 700,
              letterSpacing: '0.04em',
            }}
          >
            ALT + Q
          </span>{' '}
          anytime to bring this view back.
        </p>

        <p
          style={{
            fontSize: 12, color: 'rgba(255,255,255,0.42)',
            marginBottom: 24, lineHeight: 1.55,
          }}
        >
          Prefer a different shortcut?{' '}
          <button
            onClick={openShortcuts}
            style={{
              color: '#60a5fa', background: 'none', border: 'none', padding: 0,
              cursor: 'pointer', font: 'inherit', fontSize: 12,
              textDecoration: 'underline',
              textDecorationColor: 'rgba(96,165,250,0.3)',
              textUnderlineOffset: 2,
              transition: 'color 120ms ease',
            }}
            onMouseEnter={(e) => { (e.currentTarget as HTMLElement).style.color = '#93c5fd'; }}
            onMouseLeave={(e) => { (e.currentTarget as HTMLElement).style.color = '#60a5fa'; }}
          >
            Change it on chrome://extensions/shortcuts →
          </button>
        </p>

        <button
          ref={gotItRef}
          onClick={handleDismiss}
          style={{
            display: 'inline-flex',
            alignItems: 'center',
            justifyContent: 'center',
            padding: '12px 36px',
            borderRadius: 11,
            background: '#3b82f6',
            color: '#fff',
            border: 'none',
            fontFamily: 'inherit',
            fontSize: 14,
            fontWeight: 600,
            cursor: 'pointer',
            outline: 'none',
            boxShadow: '0 2px 12px rgba(59,130,246,0.3), 0 10px 28px -10px rgba(59,130,246,0.6)',
            transition: 'transform 150ms ease, box-shadow 150ms ease, background 150ms ease',
          }}
          onMouseEnter={(e) => {
            const el = e.currentTarget as HTMLElement;
            el.style.background = '#2563eb';
            el.style.boxShadow =
              '0 4px 16px rgba(59,130,246,0.4), 0 14px 32px -10px rgba(59,130,246,0.75)';
            el.style.transform = 'translateY(-1px)';
          }}
          onMouseLeave={(e) => {
            const el = e.currentTarget as HTMLElement;
            el.style.background = '#3b82f6';
            el.style.boxShadow =
              '0 2px 12px rgba(59,130,246,0.3), 0 10px 28px -10px rgba(59,130,246,0.6)';
            el.style.transform = 'translateY(0)';
          }}
        >
          Got it
        </button>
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
