# Auth Improvements Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Unify Google + password accounts under one email, route unregistered sign-ins into Create Account, and get verification codes into the inbox instead of spam.

**Architecture:** Three workstreams. (A) Extension frontend tweaks in the auth popup. (B) A Cognito PreSignUp Lambda that links a Google identity onto an existing native user. (C) Amazon SES wired into Cognito for deliverable email. A and the UI part of C ship in the extension build (need a republish); B and the rest of C are AWS config (take effect without a republish).

**Tech Stack:** WXT + React 19 (extension), AWS Cognito, AWS Lambda (Node 20, AWS SDK v3), Amazon SES.

> **Repo convention:** the owner commits manually in their IDE (no AI co-author trailer). Treat every "Commit / checkpoint" step as: stage the listed files and hand off — do **not** run `git commit` for them.

> **No test harness:** this repo has no unit-test framework. Verification is manual (load the unpacked extension and exercise the flow) or integration (`curl` against Cognito/SES). Do not scaffold a test runner.

---

## File structure

| File | Responsibility | Workstream |
|---|---|---|
| `apps/extension/entrypoints/auth/App.tsx` | Sign-in→signup redirect, existing-email copy, spam-check hint | A |
| `infra/cognito-presignup-link/index.mjs` (create) | PreSignUp Lambda: link Google identity to native user | B |
| `infra/cognito-presignup-link/iam-policy.json` (create) | Least-privilege IAM for the Lambda | B |
| `infra/cognito-presignup-link/README.md` (create) | Deploy + wiring steps, verification | B |
| `infra/ses/cognito-email-templates.md` (create) | Verification message subject/body + Cognito/SES setup steps | C |

---

## Workstream A — Extension frontend (Features 2 + 3C)

### Task A1: Sign-in with an unregistered email switches to Create Account

**Files:**
- Modify: `apps/extension/entrypoints/auth/App.tsx` (the `handleSignIn` catch block, ~lines 304-313)

- [ ] **Step 1: Update the `handleSignIn` catch block**

Replace the existing `catch (err: any) { ... }` body inside `handleSignIn` with:

```tsx
    } catch (err: any) {
      const msg = err.message ?? '';
      if (msg.includes('User does not exist') || msg.includes('UserNotFoundException')) {
        // No account yet → drop them into Create Account. The email field is shared
        // state across both views, so it stays pre-filled automatically.
        setView('signup');
        setError('No account with that email yet — finish creating one below.');
      } else {
        const fmt = formatError(msg);
        if (fmt === '__NOT_CONFIRMED__') {
          pendingEmail.current = email.trim();
          pendingPassword.current = password;
          setError('Your account isn\'t verified yet. Enter the code sent to your email.');
          setView('confirm');
        } else {
          setError(fmt);
        }
      }
    } finally {
      setLoading(false);
    }
```

- [ ] **Step 2: Build the extension**

Run: `pnpm --filter extension build`
Expected: build succeeds, no TypeScript errors.

- [ ] **Step 3: Manually verify**

Load `apps/extension/.output/chrome-mv3` as an unpacked extension (`chrome://extensions` → Load unpacked). Open the sign-in popup, enter a never-registered email + any password, submit.
Expected: view flips to **Sign up**, the email is still filled in, and the message reads "No account with that email yet — finish creating one below."

- [ ] **Step 4: Checkpoint (stage for owner to commit)**

```bash
git add apps/extension/entrypoints/auth/App.tsx
```

---

### Task A2: Existing-email signup points to Google

**Files:**
- Modify: `apps/extension/entrypoints/auth/App.tsx` (`formatError`, ~lines 18-19)

- [ ] **Step 1: Update the existing-account message**

Replace:

```tsx
  if (msg.includes('User already exists') || msg.includes('UsernameExistsException'))
    return 'An account with this email already exists. Try signing in.';
```

with:

```tsx
  if (msg.includes('User already exists') || msg.includes('UsernameExistsException'))
    return 'An account with this email already exists. Try signing in — or use "Continue with Google" if that\'s how you signed up.';
```

- [ ] **Step 2: Build**

Run: `pnpm --filter extension build`
Expected: build succeeds.

- [ ] **Step 3: Manually verify**

In the unpacked extension, go to Sign up, enter an email you know already exists, submit.
Expected: the error mentions both signing in and "Continue with Google".

- [ ] **Step 4: Checkpoint**

```bash
git add apps/extension/entrypoints/auth/App.tsx
```

---

### Task A3: Spam-check hint in the verification (confirm) view

**Files:**
- Modify: `apps/extension/entrypoints/auth/App.tsx` (confirm view, after the "We sent a code to …" block, ~line 463)

- [ ] **Step 1: Add the hint line**

Immediately after the closing `</div>` of the "We sent a code to {pendingEmail.current}" block (the `<div style={{ textAlign: 'center', marginBottom: 4 }}>` ... `</div>`), insert:

```tsx
                    <div style={{ textAlign: 'center', fontSize: 12, color: 'rgba(255,255,255,0.32)', marginTop: -6 }}>
                      Don't see it? Check your <strong style={{ color: 'rgba(255,255,255,0.5)' }}>spam folder</strong>, then resend below.
                    </div>
```

- [ ] **Step 2: Build**

Run: `pnpm --filter extension build`
Expected: build succeeds.

- [ ] **Step 3: Manually verify**

Trigger the confirm view (sign up a fresh email). 
Expected: the "check your spam folder" hint appears under the "We sent a code to …" line, above the code input.

- [ ] **Step 4: Checkpoint**

```bash
git add apps/extension/entrypoints/auth/App.tsx
```

---

## Workstream B — Account linking (Feature 1)

### Task B1: Write the PreSignUp Lambda

**Files:**
- Create: `infra/cognito-presignup-link/index.mjs`

- [ ] **Step 1: Create the Lambda handler**

```js
// PreSignUp trigger: when a user signs in via Google (external provider) and a
// native (password) account already exists for that email, link the Google
// identity onto the native user so both resolve to one Cognito sub.
import {
  CognitoIdentityProviderClient,
  ListUsersCommand,
  AdminLinkProviderForUserCommand,
} from "@aws-sdk/client-cognito-identity-provider";

const client = new CognitoIdentityProviderClient({});

export const handler = async (event) => {
  if (event.triggerSource !== "PreSignUp_ExternalProvider") {
    return event; // native sign-ups and other sources pass through untouched
  }

  const email = event.request.userAttributes?.email;
  if (!email) return event;

  // event.userName for an external provider looks like "Google_<googleSub>"
  const sep = event.userName.indexOf("_");
  if (sep === -1) return event;
  const providerName = event.userName.slice(0, sep);          // "Google"
  const providerUserId = event.userName.slice(sep + 1);       // "<googleSub>"
  if (providerName !== "Google") return event;

  const { Users = [] } = await client.send(
    new ListUsersCommand({
      UserPoolId: event.userPoolId,
      Filter: `email = "${email.replace(/"/g, '\\"')}"`,
    })
  );

  // A federated/linked user carries an "identities" attribute; a native
  // (password) user does not. Never use an underscore heuristic on the
  // username — native usernames are emails, which can contain "_".
  const native = Users.find(
    (u) => !(u.Attributes || []).some((a) => a.Name === "identities")
  );
  if (!native) return event; // no native account → let Cognito create the federated user normally

  await client.send(
    new AdminLinkProviderForUserCommand({
      UserPoolId: event.userPoolId,
      DestinationUser: {
        ProviderName: "Cognito",
        ProviderAttributeValue: native.Username,
      },
      SourceUser: {
        ProviderName: "Google",
        ProviderAttributeName: "Cognito_Subject",
        ProviderAttributeValue: providerUserId,
      },
    })
  );

  return event;
};
```

- [ ] **Step 2: Sanity-check syntax**

Run: `node --check infra/cognito-presignup-link/index.mjs`
Expected: no output (valid syntax).

- [ ] **Step 3: Checkpoint**

```bash
git add infra/cognito-presignup-link/index.mjs
```

---

### Task B2: Write the IAM policy

**Files:**
- Create: `infra/cognito-presignup-link/iam-policy.json`

- [ ] **Step 1: Create the least-privilege policy** (replace `<REGION>`, `<ACCOUNT_ID>`, `<USER_POOL_ID>`)

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Sid": "LinkProvider",
      "Effect": "Allow",
      "Action": [
        "cognito-idp:ListUsers",
        "cognito-idp:AdminLinkProviderForUser"
      ],
      "Resource": "arn:aws:cognito-idp:<REGION>:<ACCOUNT_ID>:userpool/<USER_POOL_ID>"
    }
  ]
}
```

- [ ] **Step 2: Checkpoint**

```bash
git add infra/cognito-presignup-link/iam-policy.json
```

---

### Task B3: Deploy + wire the Lambda (AWS — user performs)

**Files:**
- Create: `infra/cognito-presignup-link/README.md`

- [ ] **Step 1: Write the deploy/wiring/verification README**

````markdown
# Cognito PreSignUp account-linking Lambda

Links a Google identity onto an existing native (password) Cognito user so the
same email is one account.

## Deploy
1. Create a Lambda: runtime **Node.js 20.x**, name `tabflow-cognito-presignup-link`.
   Paste `index.mjs` as the function code (handler: `index.handler`).
   (Node 20 runtime bundles AWS SDK v3 — no dependency upload needed.)
2. Attach an inline IAM policy to the Lambda's execution role using
   `iam-policy.json` (fill in REGION / ACCOUNT_ID / USER_POOL_ID first).

## Wire the trigger
3. Cognito → User pool → **User pool properties** → **Add Lambda trigger** →
   Trigger type **Sign-up** → **Pre sign-up** → select
   `tabflow-cognito-presignup-link` → Save.
4. Confirm the Google IdP attribute mapping maps Google **email → email**
   (Cognito → User pool → Sign-in experience → Federated IdP → Google → attribute
   mapping). This is the default; verify it.

## Verify
5. Create a password account with email `linktest@<yourdomain>`; confirm it.
6. Sign out, then "Continue with Google" using that same Google email.
7. In AWS CLI, confirm the native user now has a linked Google identity:
   ```
   aws cognito-idp admin-get-user \
     --user-pool-id <USER_POOL_ID> \
     --username linktest@<yourdomain> \
     --query 'UserAttributes[?Name==`identities`].Value' --output text
   ```
   Expected: JSON containing `"providerName":"Google"`.
8. In the extension, decode the id_token from each method (jwt payload) and
   confirm the `sub` is identical, and that workspaces saved before appear after
   the Google login.
````

- [ ] **Step 2: Checkpoint**

```bash
git add infra/cognito-presignup-link/README.md
```

- [ ] **Step 3: User performs the AWS steps above and completes the Verify section.**

---

## Workstream C — Email deliverability (Feature 3 A/B)

### Task C1: SES + Cognito email setup doc and message templates

**Files:**
- Create: `infra/ses/cognito-email-templates.md`

- [ ] **Step 1: Write the setup doc + templates**

````markdown
# SES + Cognito verification email

Assumed sending domain: **tabflow.tech** (change if different).

## SES domain setup (user performs in AWS)
1. SES → **Verified identities** → Create identity → **Domain** → `tabflow.tech`,
   with **Easy DKIM** enabled.
2. Add the DNS records SES generates:
   - **3 DKIM CNAME** records (values shown by SES after creation).
   - **SPF**: ensure a TXT on the sending subdomain includes
     `v=spf1 include:amazonses.com ~all`.
   - **DMARC**: TXT at `_dmarc.tabflow.tech` →
     `v=DMARC1; p=none; rua=mailto:dmarc@tabflow.tech`.
3. Wait for SES to show the domain + DKIM as **Verified**.

## Leave the SES sandbox (user performs)
4. SES → **Account dashboard** → **Request production access** (sandbox can only
   email verified addresses, so real users won't get codes until this is granted).

## Point Cognito at SES (user performs)
5. Cognito → User pool → **Messaging** → **Email** → Edit →
   **Send email with Amazon SES** → FROM `no-reply@tabflow.tech`
   (display: `tab.flow`), choose the verified SES identity, REPLY-TO optional.

## Verification message content (Cognito → Messaging → Message templates → Verification)
6. Set **Verification type** to **Code**. Use:

   **Subject:**
   ```
   Your tab.flow verification code
   ```

   **Message:**
   ```
   Welcome to tab.flow!

   Your verification code is {####}

   Enter it in the extension to finish setting up your account.
   This code expires in 24 hours. If you didn't request it, you can ignore this email.

   — The tab.flow team
   ```

## Verify deliverability
7. After production access is granted, sign up with a real external Gmail/Outlook
   address. Expected: the code lands in the **inbox** (check spam once to confirm
   it's not there), and arrives within a minute.
````

- [ ] **Step 2: Checkpoint**

```bash
git add infra/ses/cognito-email-templates.md
```

- [ ] **Step 3: User performs the SES/Cognito steps above and completes the Verify section.**

---

## Final verification (whole feature)

- [ ] Extension build is clean: `pnpm --filter extension build`.
- [ ] Feature 2: unknown email → Create Account, email pre-filled (Task A1 Step 3).
- [ ] Feature 2 polish: existing email signup mentions Google (Task A2 Step 3).
- [ ] Feature 3C: spam hint shows in confirm view (Task A3 Step 3).
- [ ] Feature 1: same `sub` for Google + password on one email (Task B3 Step 3).
- [ ] Feature 3A/B: real signup code reaches the inbox (Task C1 Step 3).
- [ ] Extension changes (A, C-UI) reach users only via the pending republish on the
      Render build; the dead-Railway live release is unaffected by AWS-side changes.

## Notes on sequencing

- Workstream A is pure code — do it first; it's the only part that's fully agent-executable.
- Workstreams B and C are mostly AWS console/DNS work the owner performs; the agent
  produces the source/policy/docs, the owner deploys and runs the Verify sections.
- This plan is independent of the `X-Amz-Target` backend fix and the republish.
