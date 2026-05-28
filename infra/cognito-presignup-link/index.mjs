// PreSignUp trigger:
//   1. Native sign-up: refuse if a Google identity already exists for this
//      email, so the same person doesn't end up with two split accounts.
//   2. Google federation: if a native account exists for the email, link the
//      Google identity onto it so both sign-in methods resolve to one Cognito sub.
import {
  CognitoIdentityProviderClient,
  ListUsersCommand,
  AdminLinkProviderForUserCommand,
} from "@aws-sdk/client-cognito-identity-provider";

const client = new CognitoIdentityProviderClient({});

// Cognito's ListUsers email filter is case-sensitive, but emails are
// case-insensitive in practice (Google always returns lowercase; users may
// type capitals during native signup). Lowercasing both ends prevents silent
// case-mismatch misses that would otherwise create duplicate accounts.
function emailFilter(email) {
  return `email = "${email.toLowerCase().replace(/"/g, '\\"')}"`;
}

function hasGoogleIdentity(user) {
  return (user.Attributes || []).some(
    (a) =>
      a.Name === "identities" &&
      /"providerName"\s*:\s*"Google"/i.test(a.Value || "")
  );
}

export const handler = async (event) => {
  console.log("PreSignUp trigger fired:", JSON.stringify({
    triggerSource: event.triggerSource,
    userName: event.userName,
    email: event.request?.userAttributes?.email,
  }));

  // Native sign-up: refuse if a Google identity already exists for this email.
  // Otherwise Cognito would create a second user (UUID username + same email)
  // alongside the existing google_<sub> user, splitting their data. The user
  // should sign in with Google, which links into a native account via the
  // PreSignUp_ExternalProvider branch below.
  if (event.triggerSource === "PreSignUp_SignUp") {
    const email = event.request.userAttributes?.email?.toLowerCase();
    if (email) {
      try {
        const { Users = [] } = await client.send(
          new ListUsersCommand({
            UserPoolId: event.userPoolId,
            Filter: emailFilter(email),
          })
        );
        if (Users.some(hasGoogleIdentity)) {
          console.log("Blocking native signup: Google identity already exists for", email);
          throw new Error("This email is registered with Google. Sign in with Google instead.");
        }
      } catch (err) {
        // Re-throw our own block error so Cognito surfaces it to the client.
        // If the AWS call itself failed, log and pass through — a transient
        // ListUsers failure shouldn't permanently block signups for this email.
        if (err.message?.includes("registered with Google")) throw err;
        console.error("Signup lookup failed (passing through):", err);
      }
    }
    console.log("Pass-through: native signup OK.");
    return event;
  }

  if (event.triggerSource !== "PreSignUp_ExternalProvider") {
    console.log("Pass-through: not PreSignUp_ExternalProvider.");
    return event;
  }

  const email = event.request.userAttributes?.email?.toLowerCase();
  if (!email) {
    console.log("Pass-through: no email on event.");
    return event;
  }

  // event.userName for an external provider looks like "Google_<googleSub>"
  const sep = event.userName.indexOf("_");
  if (sep === -1) {
    console.log("Pass-through: userName has no provider separator.");
    return event;
  }
  const providerName = event.userName.slice(0, sep); // e.g. "google" or "Google"
  const providerUserId = event.userName.slice(sep + 1); // "<googleSub>"
  console.log("Parsed provider:", providerName, "providerUserId:", providerUserId);
  // The federated username prefix is lowercase ("google_<sub>"), so compare
  // case-insensitively. The IdP itself is registered as "Google" (that's what
  // identity_provider=Google routes to), which is the name used to link below.
  if (providerName.toLowerCase() !== "google") {
    console.log("Pass-through: provider is not Google.");
    return event;
  }

  // Wrap the whole lookup+link in try/catch: a failure here must NOT block the
  // user's Google sign-in. Worst case is they're left with a standalone
  // google_<sub> user instead of a linked one, which is recoverable later.
  try {
    const { Users = [] } = await client.send(
      new ListUsersCommand({
        UserPoolId: event.userPoolId,
        Filter: emailFilter(email),
      })
    );
    console.log(
      "ListUsers for",
      email,
      "returned",
      Users.length,
      "user(s):",
      JSON.stringify(
        Users.map((u) => ({
          Username: u.Username,
          hasIdentities: (u.Attributes || []).some((a) => a.Name === "identities"),
        }))
      )
    );

    // A federated/linked user carries an "identities" attribute; a native
    // (password) user does not. Never use an underscore heuristic on the
    // username — native usernames can be emails, which can contain "_".
    const native = Users.find(
      (u) => !(u.Attributes || []).some((a) => a.Name === "identities")
    );
    if (!native) {
      console.log("No native user found for", email, "- nothing to link.");
      return event;
    }
    console.log("Native user to link into:", native.Username);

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
    console.log("Linked Google identity", providerUserId, "into native user", native.Username);
  } catch (err) {
    console.error("Linking failed (passing through):", err);
  }

  return event;
};
