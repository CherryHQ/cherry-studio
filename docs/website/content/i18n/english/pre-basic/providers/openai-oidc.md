# OpenAI (OIDC)

Use this provider when your organization runs its own OpenAI-compatible gateway, such as LiteLLM, and you sign in to it through an identity provider such as Keycloak. You sign in with your browser, so you do not need an API key.

If your service gave you an API key, use [Custom Provider](zi-ding-yi-fu-wu-shang.md) instead.

## Before You Start

Ask your administrator for:

| Item | Example |
|---|---|
| **API Host** — the address of the gateway | `https://gateway.example.com/v1` |
| **Issuer URL** — the address of the identity provider | `https://auth.example.com/realms/example` |
| **Client ID** — the name Cherry Studio is registered under | `cherry-studio` |
| **Scopes** — only if your gateway needs specific ones | `openid profile email offline_access` |

### For Administrators

Register Cherry Studio with the identity provider as follows:

- **Client type:** public, without a client secret
- **Flow:** authorization code with PKCE (`S256`)
- **Redirect URI:** `http://localhost:29874/oauth/callback`, exactly as written

In Keycloak, turn **Client authentication** off, keep **Standard flow** on, and add the address above to **Valid redirect URIs**.

The gateway must accept access tokens from this identity provider. If it checks the audience or a specific scope, set that up in the identity provider, and tell your users what to enter in **Scopes**.

## Sign In

1. Open `Settings → Model Provider` and select **OpenAI (OIDC)**.
2. Enter the **API Host**, **Issuer URL** and **Client ID**. Leave **Scopes** empty unless your administrator gave you a value.
3. Click **Sign in**. Your browser opens the sign-in page of your identity provider.
4. Sign in there. When the browser shows "Signed in successfully", return to Cherry Studio.

The provider page now shows **Signed in** and your account, and the provider is turned on. To stop a sign-in you have started, click **Cancel**.

## Add Models

Click **Sync models**, then add the models you want to use. The list shows what the gateway offers to your account.

## Change the Connection or Log Out

The connection fields are locked while you are signing in and while you are signed in, so that your sign-in is never sent to a different server. To change them, click **Logout** first.

Logging out removes the sign-in from Cherry Studio and turns the provider off. Your settings are kept. It does not end your session in the browser or at the identity provider.

{% hint style="warning" %}
Use an `https://` address for the API Host. With `http://`, your sign-in crosses the network unprotected.
{% endhint %}

## Troubleshooting

| Message | What to do |
|---|---|
| **The issuer URL must start with https://** | Use the `https://` address. `http://` works only for `localhost`. |
| **Couldn't load the OpenID configuration from the issuer URL** | Check the Issuer URL and your network or VPN. Opening `<Issuer URL>/.well-known/openid-configuration` in a browser should show a page of settings. The address must match the issuer named there. |
| **Another program is using port 29874** | Close the program that uses the port, then try again. |
| **Sign-in was declined in the browser** | Try again, or ask your administrator whether your account has access. |
| **Sign-in failed. Check the issuer URL, client ID and redirect URI** | Compare all three with the values your administrator gave you. |
| **The provider rejected your sign-in** | You are signed in, but the gateway did not accept it. Ask your administrator whether your account has access to the gateway. |
| **Sign in to OpenAI (OIDC) again** | Your sign-in has expired or was revoked. Open the provider page and sign in again. |

If the identity provider shows an error page about the redirect URI, ask your administrator to check that it is registered exactly as above. Then click **Cancel** in Cherry Studio and try again.

***

### Get Help and Submit Feedback

If you have any questions, bugs, or feature suggestions during configuration or use, please use the official channels listed in [Feedback and Suggestions](../../question-contact/suggestions.md).
