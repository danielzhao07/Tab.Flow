# SES + Cognito verification email

Sending domain: **tabflow.tech**. Goal: verification/2FA codes land in the inbox, not spam.

## 1. Verify the domain in SES
- SES (region **us-east-2**, same as the user pool) → **Identities** → **Create identity**.
- Type: **Domain** → `tabflow.tech`.
- Keep **Easy DKIM** enabled (RSA 2048). Create.
- SES shows DNS records to publish. Add them at your DNS host (see step 2).

## 2. DNS records (at the tabflow.tech registrar/DNS)
- **DKIM:** the **3 CNAME** records SES generates (names look like
  `<token>._domainkey.tabflow.tech` → `<token>.dkim.amazonses.com`). Add all three exactly.
- **SPF** (optional but recommended): a TXT on the domain that includes amazonses —
  if you have no SPF record yet, add TXT `@` → `v=spf1 include:amazonses.com ~all`.
  (If one already exists, add `include:amazonses.com` to it rather than making a 2nd.)
- **DMARC:** TXT at `_dmarc.tabflow.tech` →
  `v=DMARC1; p=none; rua=mailto:dmarc@tabflow.tech`.
- Wait until SES shows the identity **Verified** and DKIM **Successful** (minutes to a few hours).

## 3. Leave the SES sandbox
- SES → **Account dashboard** → **Request production access**.
- Without this, SES only emails *verified* addresses — real users won't get codes.
- Approval is usually quick; describe the use as "transactional account verification emails."

## 4. Point Cognito at SES
- Cognito → user pool `us-east-2_SqRUeMFbz` → **Messaging** (or Branding → Message templates
  depending on console) → **Email** → Edit.
- Email provider: **Send email with Amazon SES**.
- SES Region: **us-east-2**; FROM address: `no-reply@tabflow.tech`; FROM sender name: `tab.flow`.
- Save.

## 5. Verification message content
Cognito → **Message templates** → **Verification message** → type **Code**:

**Subject:**
```
Your tab.flow verification code
```

**Message (HTML — Cognito renders the email as HTML, so plain-text newlines
collapse; use this so it formats correctly and shows the logo). Keep `{####}`.**
Image must be a direct-200 HTTPS URL — use `www.tabflow.tech` (the apex 307-redirects
to www, and email image proxies don't always follow redirects):
```html
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:0;padding:0;background:#07070f;font-family:'Inter',-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;">
  <tr><td align="center" style="padding:40px 16px;">
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:480px;background:#0a0a14;border:1px solid #1a2236;border-radius:18px;">
      <tr><td align="center" style="padding:40px 40px 0;">
        <a href="https://tabflow.tech" target="_blank" style="text-decoration:none;display:inline-block;">
          <img src="https://www.tabflow.tech/TabFlowV4.png" alt="tab.flow" width="80" style="display:block;border:0;width:80px;height:auto;">
        </a>
      </td></tr>
      <tr><td align="center" style="padding:6px 40px 0;font-family:'Inter',-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;font-size:26px;font-weight:800;color:#ffffff;letter-spacing:-0.5px;">tab.flow</td></tr>
      <tr><td align="center" style="padding:6px 40px 0;font-family:'Inter',-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;font-size:13px;color:rgba(255,255,255,0.32);letter-spacing:0.01em;">Browse in flow state</td></tr>
      <tr><td align="center" style="padding:30px 40px 0;font-family:'Inter',-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;font-size:15px;line-height:1.65;color:rgba(255,255,255,0.62);">
        Welcome! Enter the code below in the<br>extension to finish setting up your account.
      </td></tr>
      <tr><td align="center" style="padding:28px 40px 22px;">
        <div style="display:inline-block;padding:22px 28px;background:#10142a;border:1px solid rgba(99,179,237,0.30);border-radius:14px;font-family:'SFMono-Regular','Courier New',monospace;font-size:38px;font-weight:700;letter-spacing:0.45em;color:#93d2ff;line-height:1;">{####}</div>
      </td></tr>
      <tr><td align="center" style="padding:0 40px 28px;font-family:'Inter',-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;font-size:12.5px;line-height:1.7;color:rgba(255,255,255,0.32);">
        This code expires in 24 hours.<br>If you didn't request it, you can safely ignore this email.
      </td></tr>
      <tr><td align="center" style="padding:0 40px 40px;">
        <a href="https://tabflow.tech" target="_blank" style="display:inline-block;padding:13px 32px;background:#2b7de9;color:#ffffff;text-decoration:none;font-family:'Inter',-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;font-weight:600;font-size:14px;border-radius:8px;letter-spacing:0.02em;">Visit tab.flow</a>
      </td></tr>
    </table>
    <div style="max-width:480px;margin:18px auto 0;font-family:'Inter',-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;font-size:12px;text-align:center;">
      <a href="https://www.linkedin.com/in/daniel--zhao" target="_blank" style="color:rgba(255,255,255,0.5);text-decoration:none;margin:0 10px;">LinkedIn</a>
      <span style="color:rgba(255,255,255,0.18);">·</span>
      <a href="https://x.com/danielzhao2007" target="_blank" style="color:rgba(255,255,255,0.5);text-decoration:none;margin:0 10px;">X</a>
    </div>
    <div style="max-width:480px;margin:8px auto 0;font-family:'Inter',-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;font-size:11px;color:rgba(255,255,255,0.22);letter-spacing:0.04em;text-align:center;">© tab.flow · <a href="https://tabflow.tech" target="_blank" style="color:rgba(255,255,255,0.4);text-decoration:underline;">tabflow.tech</a></div>
  </td></tr>
</table>
```
Note: `TabFlowV4.png` is ~1.37 MB (heavy for email). Ideally host a small optimized
logo (~20–40 KB) in `docs/` and point `src` at it.

## 6. Verify deliverability
- After production access is granted, sign up in the extension with a real Gmail/Outlook
  address. Expected: code arrives in the **inbox** within ~a minute.
- Check spam once to confirm it's not landing there.
