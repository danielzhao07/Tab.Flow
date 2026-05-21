// Welcome page interactivity: the "Sign in / Create account" button.
// Extension pages can use chrome.* APIs, so this triggers the same Cognito
// sign-in flow the in-HUD settings panel uses.

const signinNote = document.getElementById('signin-note');
const signinBtn = document.getElementById('signin-btn') as HTMLButtonElement | null;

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
