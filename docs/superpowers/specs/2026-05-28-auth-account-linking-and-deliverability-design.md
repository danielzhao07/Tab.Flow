# Auth improvements: account linking, signup fallback, email deliverability

- **Date:** 2026-05-28
- **Status:** Approved (design)
- **Scope:** Sign-in / create-account flow for the tab.flow Chrome extension + its Cognito/SES backend config

## Context

Auth uses AWS Cognito. The extension supports two sign-in paths:

- **Email/password** — extension → backend (`/api/auth/login`) → Cognito `InitiateAuth` (native user).
- **Google** — Cognito Hosted UI OAuth (federated IdP) → backend token exchange (`/api/auth/token`).

All user data (workspaces, settings, bookmarks, notes) is keyed by the Cognito `sub`
(`apps/api/src/middleware/auth.ts` → `auth.sub` → `x-user-id`).

User base is fresh: no existing duplicate accounts with data, so **no data migration is required**.

This spec is independent of the already-applied backend `X-Amz-Target` fix and the
"republish to escape the dead Railway backend" issue.

## Goals

1. Google sign-in and email/password sign-in **for the same email resolve to one account** (one `sub`, shared data).
2. Signing in with an **unregistered email** moves the user into Create Account (email pre-filled), instead of a dead-end error.
3. Verification/2FA codes **reach the inbox** (not spam), with UI guidance to check spam as a fallback.

## Non-goals

- Migrating/merging data from pre-existing duplicate accounts (none exist).
- Changing the password-auth or OAuth mechanisms themselves.
- SMS/authenticator-app MFA (email code only).

---

## Feature 1 — Unified account (Google + password = one account)

### Mechanism: Cognito PreSignUp Lambda trigger

When a user signs in with Google, Cognito invokes the Pre sign-up trigger with
`triggerSource = "PreSignUp_ExternalProvider"`. The Lambda:

1. Reads the incoming email from `event.request.userAttributes.email`.
2. `ListUsers` on the pool filtered by that email to find an existing **native** user.
3. If a native user exists → `AdminLinkProviderForUser` to link the Google identity
   (`ProviderName: "Google"`, `ProviderAttributeName: "Cognito_Subject"`,
   `ProviderAttributeValue: <google sub>`) into the native user.
4. Result: subsequent Google sign-ins return the **native user's `sub`** → data is unified.

### Lambda logic (reference)

```js
exports.handler = async (event) => {
  if (event.triggerSource === "PreSignUp_ExternalProvider") {
    const email = event.request.userAttributes.email;
    const cognito = new CognitoIdentityProviderClient({});
    const { Users } = await cognito.send(new ListUsersCommand({
      UserPoolId: event.userPoolId,
      Filter: `email = "${email}"`,
    }));
    // Pick the native user: a federated/linked user carries an "identities"
    // attribute; a native (password) user does not. (Do NOT use an underscore
    // heuristic on the username — native usernames are emails, which can contain "_".)
    const native = (Users || []).find(
      u => !(u.Attributes || []).some(a => a.Name === "identities")
    );
    if (native) {
      const [providerName, providerUserId] = event.userName.split("_"); // "Google", "<sub>"
      await cognito.send(new AdminLinkProviderForUserCommand({
        UserPoolId: event.userPoolId,
        DestinationUser: { ProviderName: "Cognito", ProviderAttributeValue: native.Username },
        SourceUser: {
          ProviderName: "Google",
          ProviderAttributeName: "Cognito_Subject",
          ProviderAttributeValue: providerUserId,
        },
      }));
    }
  }
  return event;
};
```

### Prerequisites & wiring (AWS)

- Google IdP attribute mapping: Google `email` → Cognito `email` (Cognito default).
- Lambda execution role IAM: `cognito-idp:ListUsers`, `cognito-idp:AdminLinkProviderForUser`
  on the user pool ARN.
- Attach Lambda as the pool's **Pre sign-up** trigger.

### Edge case (explicit decision)

If a user signs in with **Google first**, then later tries to **create a password account**
with the same email, Cognito rejects it (`UsernameExistsException`). We do **not** attempt to
graft a password onto a federated-only user. Instead the UI shows:
"You already use Google for this email — sign in with Google instead." (See Feature 2.)

### Rejected alternative

App-level linking in the Express backend: cannot change Cognito's `sub`, race-prone, fragile.

### Split of work

- **Claude writes:** Lambda source, IAM policy JSON, step-by-step wiring instructions.
- **User applies in AWS:** create/deploy Lambda, attach role, set Pre sign-up trigger.

### Verification

- Create a password account (email A) → sign out → "Continue with Google" with email A →
  confirm tokens carry the **same `sub`**, and previously-saved workspaces appear.

---

## Feature 2 — Unregistered email → switch to Create Account

Frontend only, in `apps/extension/entrypoints/auth/App.tsx`.

- `loginWithPassword` already throws `UserNotFoundException`; `formatError` already detects it.
- In `handleSignIn`, on user-not-found: switch to the `signup` view, **pre-fill the email**
  (carry `email` state across), and show "No account with that email yet — let's create one."
- Polish (inverse): in `handleSignUp`, on `UsernameExistsException`, detect/assume Google-linked
  and show "You already use Google for this email — sign in with Google instead," offering the
  Google button. (Pairs with Feature 1's edge case.)
- No backend change.

### Verification

- Sign in with a never-registered email → lands on Create Account, email pre-filled, friendly copy.
- Sign up with an email that already exists via Google → see the "use Google" guidance.

---

## Feature 3 — Verification email deliverability (SES + copy)

### Part A — SES (deliverability)  [User applies in AWS]

- Verify sending domain **`tabflow.tech`** in Amazon SES (assumption — confirm domain).
- Add DKIM (3 CNAMEs), SPF (TXT), and a DMARC TXT record to DNS.
- Request SES **production access** (exit sandbox) so it can email arbitrary recipients.
- Point the Cognito pool's email configuration at SES with a real from-address,
  e.g. `tab.flow <no-reply@tabflow.tech>`.

### Part B — Message content  [Claude writes, user applies]

- Cleaner verification subject/body templates (Cognito message customization) that read as a
  legitimate product email (clear sender, purpose, the code, minimal "spammy" phrasing).

### Part C — UI copy  [Claude writes in code]

- In the `confirm` view of `App.tsx`, add persistent text near the resend button:
  "Didn't get it? **Check your spam folder**, then resend."

### Split of work

- **Claude writes:** DNS record value guidance, Cognito message templates, UI copy.
- **User applies in AWS/DNS:** SES domain verification, DNS records, production-access request,
  pool email config.

### Verification

- After SES is live, sign up with a real external address (e.g. a Gmail) → code arrives in
  **inbox**. Confirm UI shows the spam-check hint.

---

## Dependencies / sequencing

- Features are largely independent and can land in any order.
- Feature 2 + Feature 3 Part C ship in the extension build (require a republish to reach users).
- Feature 1 + Feature 3 Parts A/B are backend/AWS config (take effect without a republish).
- Reminder: the live store release is bricked (dead Railway backend); these extension-side
  changes only reach users via the pending republish on the Render-based build.

## Open assumptions

- Sending domain is `tabflow.tech`.
- Google is the only federated IdP to link (no Apple/Facebook today).
