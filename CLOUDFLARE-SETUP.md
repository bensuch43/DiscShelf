# Setting up the eBay helper (Cloudflare Worker)

**What it does:** with this set up, scanning a barcode in DiscShelf fills in the title and edition from eBay UK listings, then matches the film on TMDB. Wants also get live eBay prices.

**What it costs:** nothing. Cloudflare's free Workers plan allows 100,000 requests a day with no card needed, and an eBay developer account is free. DiscShelf makes one request per scan or per eBay check, and repeats within 30 minutes are answered from the Worker's cache.

**Time:** about 20 minutes, most of it the eBay sign-up. eBay sometimes takes longer to activate keys (see step 1.4).

You need:
- an eBay account (your normal one is fine);
- an email address for Cloudflare;
- your DiscShelf address, e.g. `https://bensuch43.github.io/DiscShelf/`.

---

## Part 1: eBay keys

1. Go to **developer.ebay.com**, choose **Register**, and sign in with your eBay account. Accept the API License Agreement.
2. Open **Hi [name] → Application Keysets** (`developer.ebay.com/my/keys`). Give the application a name (e.g. `DiscShelf`), then **Create a keyset** under **Production**, not Sandbox.
3. The Production keyset will say it's disabled until you deal with *marketplace account deletion notifications*. Open **Alerts and Notifications** (`developer.ebay.com/my/push`), choose **Production**, and select the **exemption** option. The reason that fits is that you don't persist eBay user data: the Worker passes listing details to your app and stores nothing about eBay users.
4. Back on **Application Keysets**, the Production keyset should now show as active. Note two values:
   - **App ID (Client ID)**
   - **Cert ID (Client Secret)**: treat this like a password.

   eBay's own developer forum has reports of keysets staying "Non Compliant" for days after the exemption. If that happens, there's nothing wrong with DiscShelf; the Worker's `/health` check will say "eBay sign-in failed" until eBay activates the keys.

## Part 2: the Cloudflare Worker

1. Go to **dash.cloudflare.com** and sign up (free; no card).
2. Open **Workers & Pages → Create → Create Worker** (the "Hello World" starter is fine). Name it e.g. `discshelf-ebay`, then **Deploy**.
3. Choose **Edit code**, delete everything in the editor, and paste the whole of `cloudflare-worker.js` from this release. Then **Deploy**.
4. Go to the Worker's **Settings → Variables and Secrets** and add:

   | Name | Type | Value |
   |---|---|---|
   | `EBAY_CLIENT_ID` | Secret | your App ID |
   | `EBAY_CLIENT_SECRET` | Secret | your Cert ID |
   | `ALLOWED_ORIGIN` | Text | `https://bensuch43.github.io` (just the origin: no path, no trailing slash) |
   | `APP_TOKEN` | Secret | optional: any long random string, e.g. from a password generator |

   Save, and deploy again if Cloudflare asks.
5. Copy the Worker's address from its overview page: `https://discshelf-ebay.<your-subdomain>.workers.dev`.

**Check it:** open `https://discshelf-ebay.<your-subdomain>.workers.dev/health` in a browser. If you set an `APP_TOKEN`, it will say "Wrong or missing app token"; that's correct, because the browser isn't sending the token. Without a token it should show `{"ok":true,"ebay":"signed in",...}`.

## Part 3: DiscShelf

1. Open **DiscShelf → Settings → eBay helper**.
2. Paste the Worker address. If you set `APP_TOKEN`, paste the same value into **App token**.
3. Tap **Save eBay helper**, then **Test connections**. You should see **✓ eBay Worker: Signed in to eBay**.
4. Try **Add → Scan barcode** on a disc.

The Worker address and token are stored only on that device and never go into backups, so set them up on each device you use.

---

## Troubleshooting

| What you see | Likely cause |
|---|---|
| "Couldn't reach your eBay Worker" | Wrong address, or `ALLOWED_ORIGIN` doesn't exactly match `https://bensuch43.github.io` |
| "This site is not allowed to use this Worker" | `ALLOWED_ORIGIN` has a path or trailing slash, or the wrong site |
| "Wrong or missing app token" | Token in DiscShelf doesn't match `APP_TOKEN` |
| "eBay sign-in failed (HTTP 401)" | Keyset not active yet (exemption pending), wrong ID/secret, or a Sandbox key used |
| "Missing Worker settings" | One of the three required variables isn't saved |
| "eBay daily call limit reached" | eBay's own daily allowance for your keyset (generous for personal use); try tomorrow |
| Scan says "No eBay UK listings" | Nobody is selling that barcode right now; type the title instead |

## Security notes

- The eBay secret stays in Cloudflare. It is never in the web app, the GitHub repo or your backups.
- The Worker answers only `GET /health` and `GET /search`. It accepts requests only from your site (`ALLOWED_ORIGIN`) and, if set, only with your app token.
- A browser enforces `ALLOWED_ORIGIN`, but a script elsewhere could still call the Worker directly. That's what `APP_TOKEN` is for. The worst anyone could do is use up your eBay search allowance.
- Results contain only listing title, price, postage, condition and link. Seller and buyer details are dropped.
- **Your own Worker on another address:** the app's security policy allows any `*.workers.dev` address. A custom domain would need adding to `connect-src` in `index.html`.

## Not verified yet

- **Searching by EAN:** eBay's documentation contradicts itself on whether its barcode parameter accepts EANs, so the Worker sends the barcode as an ordinary search term. This is how eBay's website search worked for you, but it hasn't been tested against the live API.
- **Postage:** postage figures depend on eBay accepting the UK location header. If a result shows "postage not shown", its total is the item price only.
- **Condition IDs:** eBay's codes are mapped to DiscShelf's scale as follows:
  - 1000 → New
  - 1500, 1750, 2750 → Like new
  - 4000 → Very good
  - 3000 (just "Used") and 5000 → Good
  - 6000 or anything unknown → Acceptable

  The mapping errs on the safe side, so a listing never counts as better than it is.
