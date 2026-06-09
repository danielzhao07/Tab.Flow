import { useEffect, useState } from 'react';

/**
 * Subtle "leave a review" prompt that pops up once the user has been using
 * tab.flow for a while. Privacy-safe: everything it tracks lives in
 * chrome.storage.local on this device. The only outbound action is the
 * user-initiated click that opens the Chrome Web Store listing.
 */

const REVIEW_URL = 'https://chromewebstore.google.com/detail/tabflow/hhkfojjoebmllkgfkbdhkginkjiaphie/reviews';
const SNOOZE_MS = 7 * 24 * 60 * 60 * 1000;

interface ReviewPromptProps {
  onClose: () => void;
}

export function ReviewPrompt({ onClose }: ReviewPromptProps) {
  const [animatingIn, setAnimatingIn] = useState(false);

  useEffect(() => {
    const raf = requestAnimationFrame(() => setAnimatingIn(true));
    return () => cancelAnimationFrame(raf);
  }, []);

  const dismissPermanently = () => {
    chrome.storage.local.set({ tabflow_review_dismissed: true }).catch(() => {});
    onClose();
  };

  const snooze = () => {
    chrome.storage.local.set({ tabflow_review_snoozed_until: Date.now() + SNOOZE_MS }).catch(() => {});
    onClose();
  };

  const rate = () => {
    chrome.runtime.sendMessage({ type: 'open-url', payload: { url: REVIEW_URL, active: true } }).catch(() => {});
    chrome.storage.local.set({ tabflow_review_dismissed: true }).catch(() => {});
    onClose();
  };

  return (
    <div
      className="absolute"
      onClick={(e) => e.stopPropagation()}
      style={{
        top: 52, right: 16, zIndex: 2147483646, width: 296,
        background: 'rgba(20,28,46,0.97)',
        border: '1px solid rgba(59,130,246,0.4)',
        borderRadius: 12,
        boxShadow: '0 8px 32px rgba(0,0,0,0.45), 0 0 0 1px rgba(59,130,246,0.10)',
        padding: '14px 14px 12px',
        opacity: animatingIn ? 1 : 0,
        transform: animatingIn ? 'translateY(0)' : 'translateY(-6px)',
        transition: 'opacity 220ms cubic-bezier(.16,1,.3,1), transform 220ms cubic-bezier(.16,1,.3,1)',
        fontFamily: 'Inter, system-ui, -apple-system, sans-serif',
      }}
    >
      <button
        onClick={dismissPermanently}
        title="Dismiss"
        aria-label="Dismiss"
        className="absolute flex items-center justify-center"
        style={{
          top: 6, right: 6, width: 20, height: 20, borderRadius: 6,
          color: 'rgba(255,255,255,0.4)', background: 'transparent',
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
          el.style.color = 'rgba(255,255,255,0.4)';
          el.style.background = 'transparent';
        }}
      >
        <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round">
          <path d="M18 6L6 18M6 6l12 12" />
        </svg>
      </button>

      <div style={{ fontSize: 14, marginBottom: 4, paddingRight: 16, letterSpacing: '0.05em' }}>
        {'⭐⭐⭐⭐⭐'}
      </div>
      <div
        style={{
          fontSize: 12, fontWeight: 600,
          color: 'rgba(135,195,255,0.95)',
          marginBottom: 4, paddingRight: 16,
        }}
      >
        Enjoying tab.flow?
      </div>
      <div
        style={{
          fontSize: 11.5, color: 'rgba(255,255,255,0.62)',
          lineHeight: 1.5, marginBottom: 10,
        }}
      >
        If it's keeping you in the flow, a quick review on the Web Store helps a ton. Takes about 30 seconds.
      </div>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
        <button
          onClick={rate}
          style={{
            flex: 1, padding: '7px 12px', borderRadius: 8,
            background: '#3b82f6', color: '#fff', border: 'none',
            fontSize: 11.5, fontWeight: 600, cursor: 'pointer', outline: 'none',
            fontFamily: 'inherit',
            boxShadow: '0 2px 10px rgba(59,130,246,0.3)',
            transition: 'background 150ms ease, box-shadow 150ms ease',
          }}
          onMouseEnter={(e) => {
            const el = e.currentTarget as HTMLElement;
            el.style.background = '#2563eb';
            el.style.boxShadow = '0 4px 14px rgba(59,130,246,0.4)';
          }}
          onMouseLeave={(e) => {
            const el = e.currentTarget as HTMLElement;
            el.style.background = '#3b82f6';
            el.style.boxShadow = '0 2px 10px rgba(59,130,246,0.3)';
          }}
        >
          Rate on Web Store →
        </button>
        <button
          onClick={snooze}
          style={{
            padding: '7px 10px', borderRadius: 8,
            background: 'transparent', border: 'none',
            color: 'rgba(255,255,255,0.5)', fontSize: 11, fontWeight: 500,
            cursor: 'pointer', outline: 'none', fontFamily: 'inherit',
            transition: 'color 150ms ease',
          }}
          onMouseEnter={(e) => { (e.currentTarget as HTMLElement).style.color = 'rgba(255,255,255,0.85)'; }}
          onMouseLeave={(e) => { (e.currentTarget as HTMLElement).style.color = 'rgba(255,255,255,0.5)'; }}
        >
          Maybe later
        </button>
      </div>
    </div>
  );
}
