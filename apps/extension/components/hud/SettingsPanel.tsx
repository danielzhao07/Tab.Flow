import { useEffect, useState } from 'react';
import type { TabFlowSettings } from '@/lib/settings';
import type { TokenSet } from '@/lib/auth';
import { track } from '@/lib/telemetry';

type KeyStatus = 'idle' | 'validating' | 'valid' | 'invalid';

function GroqKeyCard({ value, onSave }: { value: string; onSave: (key: string) => void }) {
  const [input, setInput] = useState(value ?? '');
  const [status, setStatus] = useState<KeyStatus>(value ? 'valid' : 'idle');
  const [error, setError] = useState<string | null>(null);
  const [editing, setEditing] = useState(!value);

  useEffect(() => {
    setInput(value ?? '');
    if (value && status === 'idle') setStatus('valid');
  }, [value]); // eslint-disable-line react-hooks/exhaustive-deps

  const validate = async (key: string) => {
    if (!key) { setStatus('idle'); setError(null); return; }
    setStatus('validating');
    setError(null);
    try {
      const res = await chrome.runtime.sendMessage({
        type: 'validate-groq-key',
        payload: { key },
      });
      if (res?.valid) {
        setStatus('valid');
        setError(null);
        onSave(key);
        setEditing(false);
        track('ai.key_added');
      } else {
        setStatus('invalid');
        setError(res?.error ?? 'Invalid key');
        track('ai.key_validation_failed', { error: String(res?.error ?? '').slice(0, 40) });
      }
    } catch {
      setStatus('invalid');
      setError('Could not reach the AI provider');
    }
  };

  // Valid + collapsed
  if (status === 'valid' && !editing) {
    const masked = input.slice(0, 7) + '••••••' + input.slice(-4);
    return (
      <div data-tabflow-tour-target="api-key-input cerebras-button" className="flex items-center justify-between gap-2 mt-1.5">
        <div className="flex items-center gap-2 min-w-0">
          <span
            className="block shrink-0 rounded-full"
            style={{
              width: 7,
              height: 7,
              background: 'rgba(100,220,160,0.9)',
              boxShadow: '0 0 6px rgba(100,220,160,0.45)',
            }}
          />
          <span className="text-[11px] text-white/55 whitespace-nowrap shrink-0">AI ready</span>
          <span
            className="text-[10px] text-white/30 truncate font-mono min-w-0"
            style={{ maxWidth: 110 }}
            title={masked}
          >
            {masked}
          </span>
        </div>
        <div className="flex items-center gap-1.5 shrink-0">
          <button
            onClick={() => setEditing(true)}
            className="text-[10px] px-2 py-0.5 rounded-md border border-white/10 text-white/35 hover:bg-white/[0.06] hover:text-white/55 transition-colors"
          >
            Change
          </button>
          <button
            onClick={() => {
              // Clear the key entirely - effectively disables AI everywhere
              // (the bottom-bar pills fall back to heuristic, the agent shows
              // "no key", etc.).
              setInput('');
              setStatus('idle');
              setError(null);
              setEditing(true);
              onSave('');
              track('ai.key_removed');
            }}
            className="text-[10px] px-2 py-0.5 rounded-md border transition-colors"
            style={{
              borderColor: 'rgba(255,140,120,0.25)',
              color: 'rgba(255,170,150,0.7)',
            }}
            onMouseEnter={(e) => {
              (e.currentTarget as HTMLElement).style.background = 'rgba(255,140,120,0.10)';
              (e.currentTarget as HTMLElement).style.color = 'rgba(255,190,170,0.95)';
            }}
            onMouseLeave={(e) => {
              (e.currentTarget as HTMLElement).style.background = 'transparent';
              (e.currentTarget as HTMLElement).style.color = 'rgba(255,170,150,0.7)';
            }}
            title="Remove your key and disable AI"
          >
            Remove
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-1.5 mt-1.5">
      <a
        href="https://cloud.cerebras.ai/"
        target="_blank"
        rel="noopener noreferrer"
        onClick={(e) => e.stopPropagation()}
        data-tabflow-tour-target="cerebras-button"
        className="text-[11px] font-medium rounded-lg px-2.5 py-1.5 transition-colors text-center"
        style={{
          background: 'rgba(100,180,255,0.12)',
          border: '1px solid rgba(100,180,255,0.25)',
          color: 'rgba(180,210,255,0.95)',
        }}
      >
        Get a free Cerebras key →
      </a>
      <input
        type="password"
        value={input}
        autoFocus={editing}
        data-tabflow-tour-target="api-key-input"
        onChange={(e) => {
          setInput(e.target.value);
          if (status === 'invalid') { setStatus('idle'); setError(null); }
        }}
        onPaste={(e) => {
          const pasted = e.clipboardData.getData('text').trim();
          setInput(pasted);
          setTimeout(() => validate(pasted), 0);
          e.preventDefault();
        }}
        onBlur={() => {
          if (input && input !== value) validate(input.trim());
        }}
        onKeyDown={(e) => {
          if (e.key === 'Enter') validate(input.trim());
        }}
        placeholder="paste your Cerebras key here"
        className="w-full rounded-lg px-2.5 py-1.5 text-[12px] text-white/65 placeholder-white/22 outline-none font-mono"
        style={{
          background: 'rgba(255,255,255,0.05)',
          border: `1px solid ${
            status === 'invalid' ? 'rgba(255,100,80,0.45)' :
            status === 'valid' ? 'rgba(100,220,160,0.45)' :
            'rgba(255,255,255,0.09)'
          }`,
        }}
      />
      <div className="flex items-center justify-between gap-2 min-h-[14px]">
        {status === 'validating' && (
          <span className="text-[10px] text-white/45 flex items-center gap-1.5">
            <span
              className="w-2.5 h-2.5 rounded-full border border-white/25"
              style={{ borderTopColor: 'rgba(255,255,255,0.65)', animation: 'spin 0.7s linear infinite' }}
            />
            Testing your key…
          </span>
        )}
        {status === 'invalid' && (
          <span className="text-[10px]" style={{ color: 'rgba(255,140,120,0.85)' }}>
            ✗ {error}
          </span>
        )}
        {status === 'idle' && (
          <span className="text-[10px] text-white/30">Used only for the AI agent (@). Type @ in search to chat.</span>
        )}
        {status === 'valid' && editing && (
          <>
            <span className="text-[10px]" style={{ color: 'rgba(100,220,160,0.85)' }}>✓ Key works</span>
            <button onClick={() => setEditing(false)} className="text-[10px] text-white/35 hover:text-white/55">
              Hide
            </button>
          </>
        )}
      </div>
    </div>
  );
}

interface SettingsPanelProps {
  authUser: TokenSet | null;
  authLoading: boolean;
  authError: string | null;
  onSignIn: () => void;
  onSignOut: () => void;
  settings: TabFlowSettings | null;
  onSettingChange: (patch: Partial<TabFlowSettings>) => void;
  onClose: () => void;
  groqUsage?: { prompt: number; completion: number; total: number; date?: string } | null;
}

function Toggle({
  checked,
  onChange,
  label,
  description,
}: {
  checked: boolean;
  onChange: (v: boolean) => void;
  label: string;
  description?: string;
}) {
  return (
    <div className="flex items-center justify-between py-2 gap-3">
      <div className="flex-1 min-w-0">
        <div className="text-[13px] text-white/75">{label}</div>
        {description && <div className="text-[11px] text-white/40 mt-0.5">{description}</div>}
      </div>
      <button
        role="switch"
        aria-checked={checked}
        onClick={() => onChange(!checked)}
        className="shrink-0 transition-colors duration-150 relative rounded-full"
        style={{
          backgroundColor: checked ? 'rgba(99,179,237,0.75)' : 'rgba(255,255,255,0.10)',
          width: 32,
          height: 18,
        }}
      >
        <span
          className="absolute top-0.5 rounded-full bg-white transition-transform duration-150"
          style={{
            width: 14,
            height: 14,
            left: 2,
            transform: checked ? 'translateX(14px)' : 'translateX(0)',
          }}
        />
      </button>
    </div>
  );
}

/**
 * Toggle for the OPTIONAL `notifications` permission (see wxt.config.ts). It is
 * NOT a stored setting — its on/off state IS whether Chrome has granted the
 * permission. The HUD runs as a content script where chrome.permissions is not
 * available, so all calls proxy through the background service worker; the
 * user's click transfers transient activation across sendMessage, satisfying
 * Chrome's user-gesture requirement for permissions.request(). Keeping this
 * permission optional (granted only here) is what prevents the install-time
 * "Display notifications" warning that, when it was a required permission in
 * 1.0.2, auto-disabled the extension for everyone.
 */
function SuspendNotifyToggle() {
  const [granted, setGranted] = useState(false);

  useEffect(() => {
    chrome.runtime.sendMessage({ type: 'notifications-permission', payload: { action: 'check' } })
      .then((res) => setGranted(!!res?.granted))
      .catch(() => {});
  }, []);

  const toggle = async (v: boolean) => {
    try {
      const res = await chrome.runtime.sendMessage({
        type: 'notifications-permission',
        payload: { action: v ? 'request' : 'remove' },
      });
      setGranted(!!res?.granted);
    } catch {
      /* background unavailable — leave state as-is */
    }
  };

  return (
    <Toggle
      label="Notify me when tabs are suspended"
      description="Brief desktop notification — asks for permission the first time"
      checked={granted}
      onChange={toggle}
    />
  );
}

function SectionHeader({ children }: { children: string }) {
  return (
    <div className="text-[10px] text-white/35 uppercase tracking-widest mb-1 mt-1">
      {children}
    </div>
  );
}

/** A single line in the "finish setup" checklist - empty circle, or green check when done. */
function SetupItem({ done, label }: { done: boolean; label: string }) {
  return (
    <div className="flex items-center gap-2">
      <span
        className="flex items-center justify-center shrink-0"
        style={{
          width: 14, height: 14, borderRadius: '50%',
          background: done ? 'rgba(100,220,160,0.95)' : 'transparent',
          border: done ? 'none' : '1.5px solid rgba(255,255,255,0.28)',
        }}
      >
        {done && (
          <svg width="8" height="8" viewBox="0 0 24 24" fill="none" stroke="#0a0a14" strokeWidth="4.5" strokeLinecap="round" strokeLinejoin="round">
            <path d="M5 13l4 4L19 7" />
          </svg>
        )}
      </span>
      <span
        className="text-[11px]"
        style={{
          color: done ? 'rgba(255,255,255,0.40)' : 'rgba(255,255,255,0.75)',
          textDecoration: done ? 'line-through' : 'none',
        }}
      >
        {label}
      </span>
    </div>
  );
}

interface StatsData {
  openTabs: number;
  groups: number;
  windows: number;
  discarded: number;
  duplicates: number;
  totalSuspended: number;
}

/** Rough per-tab memory estimate. Chrome doesn't expose exact per-tab memory to extensions. */
const EST_MB_PER_TAB = 100;

function formatFreedMemory(tabCount: number): string {
  const mb = tabCount * EST_MB_PER_TAB;
  return mb >= 1024 ? `~${(mb / 1024).toFixed(1)} GB` : `~${mb} MB`;
}

/** Animates a number from 0 up to `target` once on mount (smooth ease-in-out). */
function useCountUp(target: number, durationMs = 2800): number {
  const [value, setValue] = useState(0);
  useEffect(() => {
    if (target <= 0) { setValue(0); return; }
    let raf = 0;
    const start = performance.now();
    const tick = (now: number) => {
      const t = Math.min(1, (now - start) / durationMs);
      // ease-in-out cubic: gentle acceleration and deceleration
      const eased = t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;
      setValue(Math.round(target * eased));
      if (t < 1) raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [target, durationMs]);
  return value;
}

function StatsSection() {
  const [stats, setStats] = useState<StatsData | null>(null);

  useEffect(() => {
    chrome.runtime.sendMessage({ type: 'get-stats' })
      .then((res) => { if (res) setStats(res as StatsData); })
      .catch(() => {});
  }, []);

  if (!stats) return null;
  // Rendered as a child so the count-up animation starts when stats arrive
  // (i.e. each time the settings panel is opened).
  return <StatsContent stats={stats} />;
}

function StatsContent({ stats }: { stats: StatsData }) {
  const openTabs = useCountUp(stats.openTabs);
  const groups = useCountUp(stats.groups);
  const windows = useCountUp(stats.windows);
  const discarded = useCountUp(stats.discarded);
  const suspended = useCountUp(stats.totalSuspended);

  // Monochrome counts; green is the single semantic accent, marking memory freed.
  const GREEN = 'rgba(120,200,160,0.95)';
  const num = (v: string | number, color?: string) => (
    <span className="tabular-nums" style={color ? { color } : undefined}>{v}</span>
  );

  return (
    <div className="py-2" style={DIVIDER}>
      <SectionHeader>Stats</SectionHeader>
      <div className="text-[11px] text-white/55 mt-1">
        {num(openTabs)} tabs · {num(groups)} groups · {num(windows)} window{stats.windows === 1 ? '' : 's'}
      </div>
      <div className="text-[11px] text-white/55 mt-0.5">
        {num(discarded)} suspended ·{' '}
        <span title={`Estimate: ~${EST_MB_PER_TAB} MB per suspended tab`}>
          {num(formatFreedMemory(suspended), GREEN)} freed
        </span>
      </div>
    </div>
  );
}

const SUSPEND_MINUTES_OPTIONS = [
  { label: '5m',  value: 5 },
  { label: '15m', value: 15 },
  { label: '30m', value: 30 },
  { label: '1h',  value: 60 },
  { label: '2h',  value: 120 },
  { label: '4h',  value: 240 },
];

const DIVIDER = { borderBottom: '1px solid rgba(255,255,255,0.06)' };

export function SettingsPanel({
  authUser,
  authLoading,
  authError,
  onSignIn,
  onSignOut,
  settings,
  onSettingChange,
  onClose,
  groqUsage,
}: SettingsPanelProps) {
  return (
    <>
      {/* Click-outside backdrop */}
      <div
        className="fixed inset-0"
        style={{ zIndex: 2147483645 }}
        onClick={onClose}
      />

      {/* Panel */}
      <div
        className="fixed top-12 right-4 rounded-2xl flex flex-col"
        style={{
          zIndex: 2147483646,
          width: 284,
          maxHeight: 'calc(100vh - 80px)',
          background: 'rgba(16, 16, 28, 0.94)',
          borderTop: '1px solid rgba(255,255,255,0.08)',
          borderLeft: '1px solid rgba(255,255,255,0.08)',
          borderRight: '1px solid rgba(255,255,255,0.08)',
          boxShadow: '0 20px 60px rgba(0,0,0,0.7)',
          backdropFilter: 'blur(28px)',
        }}
      >
        {/* Header - sticky, never scrolls away */}
        <div
          className="flex items-center justify-between px-4 py-3 shrink-0 rounded-t-2xl"
          style={{ ...DIVIDER, background: 'rgba(16,16,28,0.98)' }}
        >
          <div className="flex items-center gap-2">
            <div style={{ width: 40, height: 40, flexShrink: 0, display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
              <img
                src={chrome.runtime.getURL('TabFlowV4.png')}
                alt=""
                style={{ width: 40, height: 40, objectFit: 'contain' }}
              />
            </div>
            <span className="text-[12px] font-medium text-white/60 tracking-wider uppercase">Settings</span>
          </div>
          <button
            onClick={onClose}
            className="w-5 h-5 rounded flex items-center justify-center text-white/25 hover:text-white/55 transition-colors"
          >
            <svg className="w-3 h-3" fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" />
            </svg>
          </button>
        </div>

        <div data-tabflow-tour-scroll="settings" className="px-4 py-1 overflow-y-auto" style={{ overflowY: 'auto' }}>
          {/* Optional extras. The grid + search work fully without either of
              these, so this is framed as opt-in unlocks, NOT required setup. */}
          {settings !== null && (!authUser || !settings.groqApiKey) && (
            <div
              className="mt-2 mb-1 rounded-lg px-3 py-2.5"
              style={{ background: 'rgba(59,130,246,0.08)', border: '1px solid rgba(59,130,246,0.22)' }}
            >
              <div className="text-[11px] font-semibold text-white/85 mb-0.5">Optional extras</div>
              <div className="text-[10px] text-white/40 mb-2">tab.flow already works — these just add more.</div>
              <div className="flex flex-col gap-1.5">
                <SetupItem done={!!authUser} label="Sign in to sync across devices" />
                <SetupItem done={!!settings.groqApiKey} label="Add a Cerebras key to unlock AI" />
              </div>
            </div>
          )}

          {/* Account section */}
          {authUser ? (
            <div data-tabflow-tour-target="signin-button" className="py-2.5" style={DIVIDER}>
              <SectionHeader>Account</SectionHeader>
              <div className="flex items-center justify-between gap-2 mt-1.5">
                <div className="flex items-center gap-2 min-w-0">
                  <div
                    className="w-6 h-6 rounded-full flex items-center justify-center shrink-0 text-[10px] font-semibold"
                    style={{ background: 'rgba(255,255,255,0.10)', color: 'rgba(255,255,255,0.75)' }}
                  >
                    {authUser.email[0].toUpperCase()}
                  </div>
                  <span className="text-[12px] text-white/50 truncate">{authUser.email}</span>
                </div>
                <button
                  onClick={onSignOut}
                  className="text-[11px] px-2.5 py-1 rounded-lg border border-white/10 text-white/35 hover:bg-white/[0.06] hover:text-white/55 transition-colors shrink-0"
                >
                  Sign out
                </button>
              </div>
            </div>
          ) : (
            /* Sign-in card */
            <div className="signin-glow-wrap my-3">
              <div className="signin-glow-spin" />
            <div
              className="rounded-xl overflow-hidden flex flex-col items-center"
              style={{
                background: 'rgba(16,16,28,0.97)',
                border: '1px solid rgba(255,255,255,0.06)',
                position: 'relative',
              }}
            >
              {/* Logo + name */}
              <div className="flex flex-col items-center pt-6 pb-4 px-5">
                <img
                  src={chrome.runtime.getURL('TabFlowV4.png')}
                  alt="tab.flow"
                  className="w-32 h-32 object-contain mb-3"
                />
                <span className="text-[15px] font-semibold text-white/90 tracking-tight">tab.flow</span>
                <span className="text-[11px] text-white/35 mt-0.5">Browse in flow state</span>
              </div>

              {/* Feature list */}
              <div
                className="w-full px-5 py-3 flex flex-col gap-2"
                style={{ borderTop: '1px solid rgba(255,255,255,0.06)', borderBottom: '1px solid rgba(255,255,255,0.06)' }}
              >
                {[
                  { icon: '⟳', text: 'Sync workspaces across devices' },
                  { icon: '⊟', text: 'Save & restore tab sessions' },
                  { icon: '✦', text: 'AI-powered tab management' },
                ].map(({ icon, text }) => (
                  <div key={text} className="flex items-center gap-2.5">
                    <span className="text-[11px] text-white/30 shrink-0 w-4 text-center">{icon}</span>
                    <span className="text-[11px] text-white/50">{text}</span>
                  </div>
                ))}
              </div>

              {/* CTA */}
              <div className="w-full px-5 py-4 flex flex-col gap-2">
                {authError && (
                  <span className="text-[10px] text-red-400/70 text-center truncate" title={authError}>
                    {authError}
                  </span>
                )}
                <button
                  onClick={onSignIn}
                  disabled={authLoading}
                  data-tabflow-tour-target="signin-button"
                  className="w-full py-2 rounded-lg text-[12px] font-medium transition-all disabled:opacity-40"
                  style={{
                    background: authLoading ? 'rgba(255,255,255,0.06)' : 'rgba(255,255,255,0.10)',
                    border: '1px solid rgba(255,255,255,0.14)',
                    color: 'rgba(255,255,255,0.80)',
                  }}
                  onMouseEnter={(e) => { if (!authLoading) (e.currentTarget as HTMLElement).style.background = 'rgba(255,255,255,0.15)'; }}
                  onMouseLeave={(e) => { (e.currentTarget as HTMLElement).style.background = authLoading ? 'rgba(255,255,255,0.06)' : 'rgba(255,255,255,0.10)'; }}
                >
                  {authLoading ? (
                    <span className="flex items-center justify-center gap-2">
                      <span
                        className="w-3 h-3 rounded-full border border-white/30"
                        style={{ borderTopColor: 'rgba(255,255,255,0.7)', animation: 'spin 0.8s linear infinite' }}
                      />
                      Signing in…
                    </span>
                  ) : 'Sign in / Sign up'}
                </button>
                <p className="text-[10px] text-white/45 text-center">Free · No credit card required</p>
              </div>
            </div>
            </div>
          )}

          {/* Flow - AI assistant section */}
          <div className="py-2.5" style={DIVIDER}>
            <div className="flex items-center gap-2.5 mb-2 mt-0.5">
              <div className="flex flex-col">
                <span
                  className="leading-tight"
                  style={{
                    fontSize: 20,
                    fontWeight: 700,
                    fontStyle: 'italic',
                    letterSpacing: '0.04em',
                    background: 'linear-gradient(90deg, #3b82f6 0%, #38bdf8 50%, #3b82f6 100%)',
                    backgroundSize: '200% 100%',
                    WebkitBackgroundClip: 'text',
                    backgroundClip: 'text',
                    WebkitTextFillColor: 'transparent',
                    animation: 'tabflowFlowShimmer 4s ease-in-out infinite',
                  }}
                >
                  flow
                </span>
                <span className="text-[12px] text-white/40 leading-tight mt-0.5">Your AI assistant</span>
              </div>
            </div>
            <p className="text-[11px] text-white/50 leading-snug mb-2">
              Plug in your Cerebras key to unlock smarter grouping and the <span className="font-mono text-white/65">@</span> assistant.
            </p>
            {settings !== null && (
              <div className="flex flex-col gap-1 mt-1.5">
                <GroqKeyCard
                  value={settings.groqApiKey ?? ''}
                  onSave={(key) => onSettingChange({ groqApiKey: key })}
                />
                {groqUsage && groqUsage.total > 0 && (() => {
                  const DAILY_CAP = 1_000_000;
                  const pct = Math.min(groqUsage.total / DAILY_CAP, 1);
                  const color = pct < 0.5 ? 'rgba(100,220,160,0.8)' : pct < 0.8 ? 'rgba(255,200,80,0.8)' : 'rgba(255,100,80,0.8)';
                  return (
                    <div className="mt-1.5 flex flex-col gap-1">
                      <div className="flex items-center justify-between">
                        <span className="text-[10px]" style={{ color: 'rgba(255,255,255,0.30)' }}>
                          {groqUsage.date ? `Since ${groqUsage.date}` : 'Today'} · resets daily
                        </span>
                        <span className="text-[10px] font-medium" style={{ color: 'rgba(255,255,255,0.45)' }}>
                          {groqUsage.total.toLocaleString()} / 1M tokens
                        </span>
                      </div>
                      <div className="rounded-full overflow-hidden" style={{ height: 3, background: 'rgba(255,255,255,0.07)' }}>
                        <div
                          className="h-full rounded-full transition-all duration-500"
                          style={{ width: `${pct * 100}%`, background: color }}
                        />
                      </div>
                    </div>
                  );
                })()}
              </div>
            )}
          </div>

          {/* Stats section */}
          <StatsSection />

          {/* View section */}
          <div className="py-1" style={DIVIDER}>
            <SectionHeader>View</SectionHeader>
            {settings && (
              <>
                <Toggle
                  label="Hide today's activity"
                  description="Hides the top-visited domains bar"
                  checked={settings.hideTodayTabs}
                  onChange={(v) => onSettingChange({ hideTodayTabs: v })}
                />
                <Toggle
                  label="Show pinned tabs"
                  checked={settings.showPinnedTabs}
                  onChange={(v) => onSettingChange({ showPinnedTabs: v })}
                />
              </>
            )}
          </div>

          {/* Performance section */}
          <div className="py-1 pb-2" style={DIVIDER}>
            <SectionHeader>Performance</SectionHeader>
            {settings && (
              <>
                <Toggle
                  label="Auto-suspend inactive tabs"
                  description="Frees memory for inactive tabs without closing them"
                  checked={settings.autoSuspend}
                  onChange={(v) => onSettingChange({ autoSuspend: v })}
                />
                {settings.autoSuspend && (() => {
                  const idx = SUSPEND_MINUTES_OPTIONS.findIndex((o) => o.value === settings.autoSuspendMinutes);
                  const pct = idx / (SUSPEND_MINUTES_OPTIONS.length - 1);
                  // Single source of truth for thumb center - shared by label, fill, and dot
                  const thumbLeft = `calc(${pct * 100}% + ${(0.5 - pct) * 10}px)`;
                  const timeLabel = settings.autoSuspendMinutes < 60
                    ? `${settings.autoSuspendMinutes}m`
                    : `${settings.autoSuspendMinutes / 60}h`;
                  return (
                    <div className="pb-1">
                      <span className="text-[11px] text-white/65 block mb-3">Suspend after</span>
                      <div className="relative" style={{ paddingTop: 18 }}>
                        {/* Floating time label anchored to thumb center */}
                        <span
                          className="absolute top-0 text-[11px] text-white/90 pointer-events-none leading-none font-medium"
                          style={{ left: thumbLeft, transform: 'translateX(-50%)' }}
                        >
                          {timeLabel}
                        </span>
                        {/* Custom visual slider - all elements share thumbLeft */}
                        <div className="relative" style={{ height: 10 }}>
                          {/* Track background */}
                          <div className="absolute inset-x-0 rounded-full pointer-events-none"
                            style={{ top: '50%', height: 2, marginTop: -1, background: 'rgba(255,255,255,0.14)' }}
                          />
                          {/* Track fill */}
                          <div className="absolute left-0 rounded-full pointer-events-none"
                            style={{ top: '50%', height: 2, marginTop: -1, width: thumbLeft, background: 'rgba(255,255,255,0.50)' }}
                          />
                          {/* Thumb dot */}
                          <div className="absolute rounded-full pointer-events-none"
                            style={{ top: '50%', left: thumbLeft, width: 10, height: 10, marginTop: -5, marginLeft: -5, background: 'rgba(255,255,255,0.88)' }}
                          />
                          {/* Invisible input on top for drag interaction */}
                          <input
                            type="range"
                            min={0}
                            max={SUSPEND_MINUTES_OPTIONS.length - 1}
                            step={1}
                            value={idx}
                            onChange={(e) => {
                              const opt = SUSPEND_MINUTES_OPTIONS[Number(e.target.value)];
                              if (opt) onSettingChange({ autoSuspendMinutes: opt.value });
                            }}
                            className="slider-minimal absolute inset-0 w-full"
                            style={{ height: 10, opacity: 0 }}
                          />
                        </div>
                      </div>
                      <div className="relative mt-1.5" style={{ height: 12 }}>
                        {SUSPEND_MINUTES_OPTIONS.map((o, i) => {
                          const p = i / (SUSPEND_MINUTES_OPTIONS.length - 1);
                          const left = `calc(${p * 100}% + ${(0.5 - p) * 10}px)`;
                          return (
                            <span
                              key={o.value}
                              className="absolute text-[9px]"
                              style={{ left, transform: 'translateX(-50%)', color: 'rgba(255,255,255,0.55)' }}
                            >
                              {o.label}
                            </span>
                          );
                        })}
                      </div>
                      {/* Disclaimer: suspend is not delete */}
                      <div
                        className="mt-3 rounded-md px-2.5 py-1.5 text-[10px] leading-snug"
                        style={{
                          background: 'rgba(255,255,255,0.04)',
                          border: '1px solid rgba(255,255,255,0.07)',
                          color: 'rgba(255,255,255,0.45)',
                        }}
                      >
                        Suspending never closes or deletes a tab. It just frees the tab's memory; the tab stays open and reloads when you click it.
                      </div>
                    </div>
                  );
                })()}
                {settings.autoSuspend && <SuspendNotifyToggle />}
              </>
            )}

            {/* Founder credit + socials. Divider above only (separating
                from Performance section), no divider below. */}
            <div
              className="mt-auto pt-3 flex items-center justify-center gap-2 text-[9px]"
              style={{ borderTop: '1px solid rgba(255,255,255,0.06)' }}
            >
              <span
                style={{ color: 'rgba(255,255,255,0.4)', fontStyle: 'italic' }}
              >
                Made by Daniel Zhao
              </span>
              <span style={{ color: 'rgba(255,255,255,0.18)' }}>·</span>
              <a
                href="https://www.linkedin.com/in/daniel--zhao"
                target="_blank"
                rel="noopener"
                style={{ color: 'rgba(255,255,255,0.45)', textDecoration: 'none' }}
              >
                LinkedIn
              </a>
              <span style={{ color: 'rgba(255,255,255,0.18)' }}>·</span>
              <a
                href="https://x.com/danielzhao2007"
                target="_blank"
                rel="noopener"
                style={{ color: 'rgba(255,255,255,0.45)', textDecoration: 'none' }}
              >
                X
              </a>
            </div>
          </div>

        </div>
      </div>
    </>
  );
}
