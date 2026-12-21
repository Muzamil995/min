# Synapse Labs Browser — Setup Guide

This guide is for the managers who install Synapse Labs Browser on the office PCs and run its
network from the CRM. It covers the one-time Tailscale set-up, the CRM page, installing, updates and
day-to-day support.

---

## 1. What the browser does

Synapse Labs Browser is a desktop web browser for Windows, used on the office's own PCs. Google is
its search engine.

It can send **all of its browsing through an American PC** using Tailscale. Provider websites then
see an American internet connection, so agents no longer need a remote desktop session to an
American PC to open them.

- Only the browser's traffic goes through the American PC. Calls, the dialer and every other
  program on the PC keep using the normal internet.
- Tailscale runs **inside the browser**. You do not install Tailscale on the office PCs, and the
  agents do not need administrator rights.
- **Everything is set in the CRM**, on the **Synapse Labs Browser** page (Management menu). Nothing
  is set on the PCs themselves, and there is no password in the browser.

### Signing in to the browser

Nobody can browse until they sign in to the browser with their CRM account.

- When the browser opens and nobody is signed in on that PC, it shows only a **Sign in** window: the person's CRM email, then the 6-digit code from their email or from an office authenticator, the same as on the CRM login page.
- A sign-in lasts **7 days** on that PC. Closing and opening the browser keeps it.
- It is the browser's own sign-in. It does not start or end the person's CRM session, and it does not count as attendance.
- The CRM page shows who is signed in on each PC, with **Sign out** next to the name. Making an account inactive in the CRM also ends its sign-in. The browser then hides its windows within about 30 seconds and asks to sign in again; after signing in, the windows come back as they were.
- The person can sign out by hand: menu > Help > **Sign out of the browser**.
- While the CRM cannot be reached, a sign-in that has not run out keeps working, but nobody new can sign in.

### How the browser and the CRM work together

- Every browser checks in with the CRM every 15 seconds. It reports the PC's name, its version and
  its network state, and is told how its network must be set up.
- A newly installed browser appears on the CRM page as **Waiting for approval**. Until a manager
  approves it, it uses the PC's normal internet and gets no Tailscale key.
- The last settings from the CRM are kept on the PC, so the browser keeps working the same way while
  the CRM cannot be reached.

### The network states (shown in the browser's Network window and on the CRM page)

| State | What it means |
|---|---|
| **Normal internet** | The network is turned off for this PC in the CRM, or the PC is not approved yet. |
| **Through the American PC** | Every website goes through the American PC. |
| **Connecting…** / **Browsing stopped** | The network is turned on but not connected. Websites do not open. The browser **never** falls back to the PC's own internet while it is turned on. |

When browsing is stopped, the Network window opens by itself and explains why. Agents can open it
any time from the menu: **Help → Network…**

---

## 2. Requirements

- Windows 10 or 11, 64-bit (x64), on each office PC.
- A Tailscale account for the company, with access to its admin console at
  <https://login.tailscale.com/admin>.
- At least one American PC (or US server) that stays on during working hours, with Tailscale
  installed. This is the **exit node**: the browsers go out to the internet through it.
- A CRM account with access to the **Synapse Labs Browser** page: Managers, Admins and Super Admins
  have it. Anyone else can be given the permission **synapse_browser.manage** (Manager Portal →
  Edit User), and it can be banned on a single manager.

---

## 3. Tailscale: one-time set-up

### 3.1 Set up the American PC as an exit node

1. On the American PC, install Tailscale from <https://tailscale.com/download> and sign in to the
   company's Tailscale account.
2. Turn it into an exit node:
   - **Windows:** Tailscale icon in the system tray → **Exit node** → **Run exit node**.
   - **Linux:** `sudo tailscale set --advertise-exit-node`
   - **Mac:** Tailscale menu → **Exit Nodes** → **Run as Exit Node**.
3. In the Tailscale admin console, open **Machines**, find the American PC, click **⋯** →
   **Edit route settings…** → tick **Use as exit node** → **Save**.
4. On the same machine's menu choose **Disable key expiry**, so it never drops off the network.
5. Keep this PC on, awake (sleep turned off) and connected during working hours.

Set up a second American PC the same way if you can: when a website blocks one address, you move
every browser to the other one with one click in the CRM (section 6.1).

### 3.2 Access rules

In the admin console go to **Access controls** and add a tag for the browsers that may use the
internet through the exit node:

```json
{
  "tagOwners": {
    "tag:synapse-browser": ["autogroup:admin"]
  },
  "acls": [
    { "action": "accept", "src": ["tag:synapse-browser"], "dst": ["autogroup:internet:*"] }
  ]
}
```

With only this rule, the browsers can reach the internet through the exit node but cannot reach
other machines on your Tailscale network. If your policy is still the default "allow all", the
browsers work without changes, but adding the rule is recommended.

### 3.3 Create the auth key

1. In the admin console: **Settings** → **Keys** → **Generate auth key…**
2. Choose:
   - **Reusable:** on (one key for every office PC).
   - **Expiration:** up to 90 days.
   - **Ephemeral:** off (a PC that is turned off keeps its place and reconnects by itself).
   - **Pre-approved:** on, if device approval is turned on in your Tailscale account.
   - **Tags:** on → `tag:synapse-browser` (tagged devices do not expire).
3. Copy the key (it starts with `tskey-auth-`). Tailscale shows it only once.

> The key is used only when a PC signs in to Tailscale for the first time, or again after it was
> removed. PCs already connected keep working after the key expires. Create a new key when the old
> one expires and save it in the CRM (section 6.3).

---

## 4. The CRM page: first time

Open the CRM → **Management** → **Synapse Labs Browser**.

1. **Office network → Tailscale key:** paste the auth key from section 3.3 → **Save key**. It is
   kept encrypted in the CRM and sent only to approved PCs.
2. **Browser installer → Upload new version:** choose `Synapse-Labs-Browser-<version>-Setup.exe`.
   The CRM reads the version from the file. The **Copy** button gives the link of the download page
   (`<CRM address>/download-browser`) for the office PCs. A manager can also upload from that page.
3. Install the browser on the office PCs (section 5). Each one appears under **Office PCs** as
   **Waiting for approval** within a minute.
4. Click **Approve all waiting** (or **Approve** on each PC). Check the PC names first: only office
   PCs should be on the list.
5. Once at least one approved PC is on Tailscale, the exit nodes it sees are listed under **Office
   network**. Click **Configure All**, tick **Send all browsing through the American PC**, choose the
   exit node, and save.

Within about 15 seconds every approved PC connects. Each PC's **Settings** column shows **Applied**
when it has done it, or **Failed** with the reason.

> Before any PC is on Tailscale, the exit node list is empty: in **Configure All** choose **Other:
> type its Tailscale name** and type the American PC's name as shown in the Tailscale admin console.

---

## 5. Installing the browser on an office PC

1. On the office PC, open `<CRM address>/download-browser` (no CRM sign-in needed), click
   **Download for Windows** and run
   `Synapse-Labs-Browser-<version>-Setup.exe`. No administrator rights are needed: it installs for
   the signed-in Windows user, adds a desktop shortcut and a Start menu shortcut (folder **Synapse
   Labs**), and opens the browser.
2. That is all on the PC. Approve it in the CRM (section 4, step 4).

If several Windows users use the same PC, each user's browser is listed separately (the **Windows
user** is shown under the PC name).

To remove the browser from a PC: Windows Settings → Apps → **Synapse Labs Browser** → Uninstall,
then **Remove** the PC on the CRM page.

---

## 6. Everyday tasks (all on the CRM page)

### 6.1 Move every PC to another American PC (for example, a website blocks the address)

**Configure All** → choose the new exit node → keep **Put every PC back on these settings** ticked
→ **Save**. Every PC moves within about 15 seconds; pages that were open reconnect through the new
exit node. The exit node list shows each one as Online or Offline and how many PCs use it.

### 6.2 One PC differently

**Configure** on that PC's row:

- **Network:** Follow the office, On, or Off (this PC's normal internet).
- **Exit node:** Follow the office, or a different one for this PC.
- **Name on Tailscale:** empty means `synapse-<PC name>`.

Anything left on **Follow the office** changes with Configure All. **Configure All** with **Put
every PC back on these settings** ticked removes each PC's own network and exit node choice (their
names on Tailscale stay).

### 6.3 Replace the auth key (expired or leaked)

1. Create a new key (section 3.3). If the old key leaked, revoke it in the admin console
   (**Settings → Keys**).
2. CRM page → **Tailscale key** → paste the new key → **Save key**. PCs that need to sign in get it
   at their next check-in; PCs already on Tailscale stay as they are.

### 6.4 A PC keeps failing, or was removed in the Tailscale admin console

**Configure** on that PC → **Sign in to Tailscale again** (or select several PCs and use the same
button above the list). The PC signs out of Tailscale and in again with the office key. Browsing
stops for a few seconds.

### 6.5 Remove a PC (stolen, retired)

1. CRM page: select the PC → **Remove**.
2. Tailscale admin console → **Machines** → the PC (its name on Tailscale is shown on the CRM page)
   → **⋯** → **Remove**. That PC's browser stops at once (it does not fall back to the normal
   internet).

If the browser is still installed on a removed PC, it comes back on the CRM page as a new PC waiting
for approval.

### 6.6 Release a new version of the browser

1. Build the installer with a higher version (section 9).
2. CRM page → **Browser installer** → **Upload new version** (or **Upload installer** on the
   download page).
3. Every browser compares its version with the CRM's when it opens (and every 15 seconds while it
   runs). A newer one is downloaded in the background, checked, and the agent is asked: **Restart
   now** or **Later**. With Later, it is installed when the browser is closed (and the question comes
   back every 2 hours). The **Version** column shows which PCs run the newest version; a version in
   amber is older.

---

## 7. Troubleshooting

| Seen where | Message | What to do |
|---|---|---|
| Browser | *Normal internet: this PC is waiting for a manager to approve it in the CRM.* | Approve the PC on the CRM page. |
| Browser | *No American PC is chosen yet…* | Choose the exit node in **Configure All** (or in **Configure** for this PC). |
| Browser | *Waiting for the Tailscale key from the CRM.* | Save the Tailscale key on the CRM page (section 6.3). |
| Browser / CRM | *Could not sign in to Tailscale (…invalid key…)* | The key is wrong, expired or revoked. Save a new key (section 6.3). |
| Browser | *The American PC (…) is offline.* | Turn on the American PC, check its internet and that Tailscale runs there. Or move every PC to another exit node (section 6.1). |
| Browser | *The American PC (…) is not working as an exit node…* | On the American PC turn on **Run exit node**, and approve **Use as exit node** in the admin console (section 3.1). |
| Browser | *The exit node chosen in the CRM is not on Tailscale.* | The exit node was removed or renamed in Tailscale. Choose another one in Configure All. |
| Browser | *Tailscale signed this PC out…* | Press **Sign in to Tailscale again** for this PC (section 6.4). |
| Browser (Network window) | CRM: *Cannot reach the CRM right now* | The PC keeps its last settings. Check the PC's internet and that the CRM is up. |
| CRM | Settings: **Waiting (PC offline)** | The PC is off or the browser is closed. It applies the settings when it is opened. |
| CRM | Version: *update failed* | Shown with the reason; the browser tries again 10 minutes later. Upload the installer again if it keeps failing. |
| Browser | *The network files are missing from this installation.* | Reinstall Synapse Labs Browser. |

A technical log of the browser's Tailscale is kept on each PC at
`%APPDATA%\Synapse Labs Browser\synapse-network\tailscaled.log`.

---

## 8. Security notes

- A new PC gets nothing secret until a manager approves it. Check the list before **Approve all
  waiting**: only office PCs should be on it.
- The Tailscale auth key is kept encrypted in the CRM and, on each PC, encrypted with the Windows
  user's own key. It is never shown again after saving.
- Each browser signs in to the CRM with its own secret, kept the same way. Removing a PC on the CRM
  page ends its access.
- While the network is turned on, the browser cannot reach the internet except through the American
  PC: no fallback to the PC's own connection, and video calls in the browser (WebRTC) cannot reveal
  the PC's own address.
- Updates are checked against the size and SHA-512 the CRM gives before they are run.
- Use standard (non-administrator) Windows accounts for agents.

---

## 9. For developers: building the browser

Requirements: Windows 10/11 x64, Node.js 20 or newer, Git.

```bash
npm install                 # installs dependencies
npm run build               # builds the browser
npm run startElectron       # runs it (development profile: "Synapse Labs Browser-development")
npm run fetchTailscale      # puts Tailscale's programs in tailscale/win32-x64 (checksum-checked)
npm run buildWindows        # builds the installer in dist/app/
node scripts/testExitChoice.js   # checks the exit node choice and version comparison
node scripts/testLogin.js        # runs the real browser against a stand-in CRM: sign-in and network
```

- **Before each release raise `version` in `package.json`.** The CRM accepts only an installer newer
  than the last one, and the browsers update only to a newer version.
- The installer is `dist/app/Synapse-Labs-Browser-<version>-Setup.exe` (upload this one, not the
  program in `dist/app/win-unpacked`). A portable zip is made next to it.
- The CRM addresses are in `package.json` → `synapseCrm.urls`. The browser tries them in order and
  remembers the one that answered, so a move to a new address only needs the new address in the
  list (in a version released before the move). For testing, the environment variable
  `SYNAPSE_CRM_URL` replaces the list.
- Self-update works only in an installed copy (from the Setup.exe), not with `npm run startElectron`.
- The sign-in is in `main/synapseLogin.js` and `pages/login/` (the Sign in window).
- The network code is in `main/synapseTunnel.js` (CRM check-in, Tailscale, proxy, updates) and
  `pages/network/` (the Network window). The CRM side is in the CRM backend under
  `lib/modules/synapseBrowser/` and `app/api/synapse-browser/`, and the page in the CRM frontend
  under `src/modules/synapseBrowser/`.
