---
icon: monitor-smartphone
---

# Phone Remote

**Phone Remote** pairs Cherry Studio on your phone with this computer. Once paired, the phone can [use the agents on your computer](../../mobile/remote-chat.md) (view sessions, send tasks, handle approvals) and [import your model configuration](../../mobile/desktop-sync.md). Tasks always run on the computer; the phone is just where you control them.

Open **Phone Remote** from the Launchpad (right-click its tile to pin it to the sidebar if you use it often). The page has two parts: **Connection setup** at the top decides how your phone reaches the computer, and **Paired devices** below manages the phones already connected.

{% hint style="info" %}
The **Connection method** option is available from **v2.2.7**. Earlier versions only connect directly over a LAN or VPN. Connecting across networks needs desktop v2.2.7 or later and mobile v0.7.0 or later.
{% endhint %}

## Which connection method to choose

| Method | Works across networks? | What you need |
| --- | --- | --- |
| **Cherry Relay** (official) | Yes. Mobile data, office or café Wi-Fi all work, and the computer needs no public port | Sign in with a Cherry account that has a [Cherry Flash](https://cherryai.com/subscription) subscription |
| **LAN / VPN connection** | Same Wi-Fi by default; across networks once you set up a VPN such as Tailscale or ZeroTier yourself | Free. The VPN is configured outside Cherry Studio |
| **Self-hosted Relay** | Yes | Free. You need your own HTTPS relay (Cloudflare Workers or Docker) |

Not sure? If you only use it at home or in one office network, choose **LAN / VPN connection**. If you want it to work anywhere without running a server, choose **Cherry Relay**. If you have your own server or a Cloudflare account, **Self-hosted Relay** is an option.

All three are end-to-end encrypted and bound to each paired device. A relay only forwards encrypted traffic. **Reaching the relay does not grant access**: every phone still has to be approved on the computer.

## Use Cherry Relay (official)

1. Under **Connection method**, choose **Cherry Relay**.
2. Click **Sign in to Cherry** and finish signing in in your browser, then return to Cherry Studio.
3. With a Cherry Flash subscription, click **Connect**. When the status turns green and says **Connected via Relay**, you can pair a phone.
4. On the phone, sign in to a Cherry account in the **same region** (China accounts and international accounts are separate) to connect through the official Relay.

If you see **Your plan does not include the official Relay**, click **View plans** to subscribe to Cherry Flash, or switch to the free LAN / VPN connection or a self-hosted Relay. Click **Disconnect** to pause cross-network access.

## Use a LAN / VPN connection

1. Under **Connection method**, choose **Custom**, then select **LAN / VPN connection** as the connection path.
2. Turn on **Allow network access**. Cherry Studio starts the gateway if needed; phones still have to pair and be approved before they can reach this computer.
3. Usually you can leave the address blank to pick one automatically. If the phone reaches the computer through a VPN, port forwarding or a domain, enter that address and port under **Custom connection address**, for example `https://desktop.example.com:443`.

Custom addresses accept `http://`, `ws://`, `https://` and `wss://` with ports 1–65535. Loopback addresses such as `localhost`, addresses with credentials, and extra paths are not allowed.

{% hint style="warning" %}
Being on the same Wi-Fi does not guarantee a connection. Guest-network isolation, firewalls and proxies can all block it, so check those first if the phone cannot connect.
{% endhint %}

## Use a self-hosted Relay

1. Deploy your own Relay first. Click **Setup guide** on the page to deploy to Cloudflare Workers in one click, or with Docker (behind Caddy or Cloudflare Tunnel). You end up with an HTTPS address.
2. Under **Connection method**, choose **Custom**, then select **Self-hosted Relay** as the connection path.
3. Enter the address under **Relay server address**, for example `https://relay.example.com`. Click **Save**, then **Connect**.

The address must be an HTTPS origin without a path, query or credentials. A self-hosted Relay needs no Cherry account and no subscription.

## Pair a phone

Once the connection is ready:

1. Click **Pair a phone** next to **Paired devices**. A pairing QR code appears.
2. On the phone, open **Settings → Device Connections → Scan QR code** and scan it.
3. Check that the **verification code** matches on both devices. Only then click **Approve** on the computer.
4. Choose what this phone can do:
   * **Control agent sessions**: view, start and continue the computer's agent tasks from the phone.
   * **Import providers and models**: lets this phone import your provider API keys. Leave it off if you only want to use desktop agents.

QR codes expire. Click **Refresh QR code** to make a new one. After pairing through a Relay, supported mobile clients switch to a direct connection whenever one is available, which is faster.

<figure><img src="../../../../assets/6cbc50ca609629f46d5fba6f.webp" alt="Phone Remote: connection method set to Cherry Relay, status Connected via Relay, and one paired iPhone"><figcaption><p>With Cherry Relay selected, the status reads "Connected via Relay"; paired devices are listed below</p></figcaption></figure>

## Manage paired devices

**Paired devices** lists every phone that has paired with this computer and when. Expand a device and click **Revoke access** to stop that phone from reaching the computer.

**Remove device** on the phone only deletes the connection details saved on the phone. To fully revoke access, also revoke it on the computer.

## FAQ

**Does it work while the computer is asleep?** No. Tasks run on the computer, so it has to stay awake with Cherry Studio running.

**Do I need to pair again after switching methods?** If the phone cannot connect after switching between Relay and LAN, generate a new QR code on the computer and scan it again.

**The phone asks me to sign in to an account in the same region?** The official Relay is served per account region (China accounts and international accounts are separate). Sign in on the phone to a Cherry account in the same region as the computer and try again.

***

### Get help and send feedback

If you have questions, find a bug or want to suggest an improvement, use the official channels listed in [Feedback & Suggestions](../../question-contact/suggestions.md).
