// Welcome page interactivity: the "Sign in / Create account" button + the
// "Change shortcut" link.
// Extension pages can use chrome.* APIs, so this triggers the same Cognito
// sign-in flow the in-HUD settings panel uses.

const signinNote = document.getElementById('signin-note');
const signinBtn = document.getElementById('signin-btn') as HTMLButtonElement | null;
const openShortcutsBtn = document.getElementById('open-shortcuts') as HTMLButtonElement | null;
const startFlowingBtn = document.getElementById('start-flowing-btn') as HTMLAnchorElement | null;

openShortcutsBtn?.addEventListener('click', () => {
  chrome.tabs.create({ url: 'chrome://extensions/shortcuts' });
});

// "Start flowing": open google.com in a fresh foreground tab and close
// welcome.html. The background's onCreated listener picks up the new tab and
// auto-opens the HUD on it (gated by tabflow_welcome_seen, so it only fires
// during first-install onboarding).
startFlowingBtn?.addEventListener('click', async (e) => {
  e.preventDefault();
  try {
    await chrome.tabs.create({ url: 'https://www.google.com', active: true });
    const current = await chrome.tabs.getCurrent();
    if (current?.id) chrome.tabs.remove(current.id);
  } catch {
    // Fall back to direct navigation if the chrome API fails for any reason.
    window.location.href = 'https://www.google.com';
  }
});

/** Replace the sign-in panel with a confirmation once the user is signed in. */
function showSignedIn(email?: string): void {
  if (!signinNote) return;
  signinNote.textContent = '';
  const strong = document.createElement('strong');
  strong.style.color = '#4ade80';
  strong.textContent = email ? `Signed in as ${email}` : 'Signed in';
  const p = document.createElement('p');
  p.style.cssText = 'font-size: 13px; color: var(--text-secondary); margin-top: 5px;';
  p.textContent = 'Your workspaces, groups, and settings will sync across your devices.';
  signinNote.append(strong, p);
}

// Reflect existing auth state on load.
chrome.storage.local.get('tabflow_tokens').then((r) => {
  const tokens = r.tabflow_tokens as { email?: string; expiresAt?: number } | undefined;
  if (tokens && (typeof tokens.expiresAt !== 'number' || tokens.expiresAt > Date.now())) {
    showSignedIn(tokens.email);
  }
}).catch(() => { /* not signed in */ });

// Update the moment the token is written, no matter how sign-in completed. This
// is what makes the button flip after the Google OAuth popup, not just after the
// email/password button (whose result flowed back through the sign-in response).
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local' || !('tabflow_tokens' in changes)) return;
  const tokens = changes.tabflow_tokens.newValue as { email?: string } | undefined;
  if (tokens) showSignedIn(tokens.email);
});

signinBtn?.addEventListener('click', async () => {
  const original = signinBtn.textContent;
  signinBtn.textContent = 'Opening sign-in…';
  signinBtn.disabled = true;
  try {
    const res = await chrome.runtime.sendMessage({ type: 'sign-in' });
    if (res?.success) {
      showSignedIn(res.tokenSet?.email);
    } else {
      signinBtn.textContent = original;
      signinBtn.disabled = false;
    }
  } catch {
    signinBtn.textContent = original;
    signinBtn.disabled = false;
  }
});
