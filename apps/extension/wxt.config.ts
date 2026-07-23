import { defineConfig } from 'wxt';

export default defineConfig({
  modules: ['@wxt-dev/module-react'],
  manifest: {
    name: 'tab.flow - Visual Tab Manager & AI Assistant',
    description: 'Visual tab grid + AI assistant to organize, search, and manage all your tabs instantly. Press Alt+Q to never lose a tab again.',
    version: '1.0.5',
    // Pinned public key from the published Chrome Web Store .crx so the local
    // unpacked build computes the SAME extension ID as production. Without this,
    // chrome.identity.getRedirectURL() differs between dev and prod, and Google
    // sign-in can "work locally but break in the store" (the prod redirect URL
    // wouldn't match what's registered in Cognito). Extracted via
    // scripts/extract-crx-key.mjs and verified to hash to hhkfojjoebmllkgfkbdhkginkjiaphie.
    key: 'MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAqhNMln7ewwYsuV6pgjGIQ74gJZljfs0wE26O2SY7iwr3rd3bfgLMxqZ6HXp7tVpUDJYyz+5cFJt5/8kzrCtsqsfYU13AL4qRjpy+GVIHjgHy5MEQMVTdxiBIVUWKw1aN4NAUURDzFoFA+Cuvv8bnPTxl5IZS2YDA74bbVevTe7yWOhgtGaq9DIWl7O27csX0clRAKWBO3iEAZfYWK9aWhw4vXT4lCUxkeGOp81t+58zn05Dzge3xDs+2lx8IlnQgq+Guwk0AJO0CjywBod4iYGVha1M9lHQmFu942DhlY3V0THEO/EGOkUPXJu2t3uWXFPh8FrGs3FyA3c6L6E1dkQIDAQAB',
    icons: {
      '16': 'icon-16.png',
      '32': 'icon-32.png',
      '48': 'icon-48.png',
      '128': 'icon-128.png',
    },
    action: {
      default_icon: {
        '16': 'icon-16.png',
        '32': 'icon-32.png',
        '48': 'icon-48.png',
        '128': 'icon-128.png',
      },
    },
    permissions: ['tabs', 'storage', 'sessions', 'tabGroups', 'alarms', 'identity', 'bookmarks', 'scripting'],
    // `notifications` is OPTIONAL, not a required permission. Requiring it (as 1.0.2
    // did) adds a "Display notifications" install-time warning, and Chrome DISABLES
    // the extension for every existing user on update until they manually re-enable
    // it — most never do. Optional permissions never trigger that auto-disable; we
    // request it at runtime from a user gesture (the suspend-toast Settings toggle).
    optional_permissions: ['notifications'],
    host_permissions: ['<all_urls>'],
    web_accessible_resources: [
      { resources: ['TabFlowV4.png', 'icon-16.png', 'icon-32.png', 'icon-48.png', 'icon-128.png'], matches: ['<all_urls>'] },
    ],
    commands: {
      'toggle-hud': {
        suggested_key: {
          default: 'Alt+Q',
          windows: 'Alt+Q',
          mac: 'Alt+Q',
        },
        description: 'Toggle tab.flow HUD overlay',
      },
    },
  },
});
