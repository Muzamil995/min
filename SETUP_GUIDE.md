# Synapse Labs Browser — Setup Guide

This guide is for the administrators who install Synapse Labs Browser on the agents' PCs and set up
its network. It covers installation, the admin password, Tailscale, and day-to-day support.

---

## 1. What the browser does

Synapse Labs Browser is a desktop web browser for Windows. Google is its search engine.

It can send **all of its browsing through an American PC** using Tailscale. Provider websites then
see an American internet connection. Agents no longer need a remote desktop session to an American
PC to open them.

- Only the browser's traffic goes through the American PC. Calls, the dialer and every other
  program on the agent's PC keep using the normal internet.
- Tailscale runs **inside the browser**. You do not install Tailscale on the agents' PCs, and the
  agents do not need administrator rights.

### The three network states

| State shown in the Network window | What it means |
|---|---|
| **Normal internet** (grey) | The network is not set up on this PC, or the admin turned it off. The browser uses the PC's own internet. |
| **Through the American PC** (green) | Every website goes through the American PC. |
| **Connecting…** (amber) / **Browsing is stopped** (red) | The network is turned on but not connected yet. Websites do not open. The browser **never** falls back to the PC's own internet while it is turned on. |

When browsing is stopped, the Network window opens by itself and explains why.

---

## 2. Requirements

- Windows 10 or 11, 64-bit (x64).
- A Tailscale account (free or paid) for the company, with access to its admin console at
  <https://login.tailscale.com/admin>.
- One American PC (or US server) that stays on during working hours, with Tailscale installed. This
  is the **exit node**: every agent's browser goes out to the internet through it.

---

## 3. Installing the browser

1. Run `Synapse-Labs-Browser-<version>-Setup.exe` on the agent's PC. No administrator rights are
   needed. It installs for the signed-in Windows user (into `%LOCALAPPDATA%\synapse_labs_browser`),
   adds a desktop shortcut and a Start menu shortcut (in the **Synapse Labs** folder), and opens the
   browser. To remove it: Windows Settings → Apps → **Synapse Labs Browser** → Uninstall.
2. Open **Synapse Labs Browser**.

After the install the browser uses the normal internet until an admin sets up the network
(section 5).

---

## 4. Tailscale: one-time setup (admin)

Do this once for the whole company.

### 4.1 Set up the American PC as the exit node

1. On the American PC, install Tailscale from <https://tailscale.com/download> and sign in to the
   company's Tailscale account.
2. Turn it into an exit node:
   - **Windows:** click the Tailscale icon in the system tray → **Exit node** → **Run exit node**.
   - **Linux:** `sudo tailscale set --advertise-exit-node`
   - **Mac:** Tailscale menu → **Exit Nodes** → **Run as Exit Node**.
3. In the Tailscale admin console, open **Machines**, find the American PC, and click **⋯** →
   **Edit route settings…** → tick **Use as exit node** → **Save**.
4. On the same machine's menu choose **Disable key expiry**, so it never drops off the network.
5. Note its **Tailscale name** (for example `us-office-pc`) or its **100.x.x.x address**. With
   Office control (section 4.4) you choose it once for every browser; without it, each agent PC
   needs this value.
6. Keep this PC on, awake (turn off sleep) and connected during working hours. If it goes offline,
   the agents' browsers stop until it is back.

### 4.2 Allow the browsers to use the exit node (access rules)

In the admin console go to **Access controls** and make sure the policy:

- defines a tag for the browsers, and
- lets that tag use the internet through the exit node.

Example (add these parts to your existing policy). The two `synapse-exit` tags are used by Office
control (section 4.4); `autogroup:admin` means every admin of your Tailscale account may set them.

```json
{
  "tagOwners": {
    "tag:synapse-browser": ["autogroup:admin"],
    "tag:synapse-exit": ["autogroup:admin"],
    "tag:synapse-exit-active": ["autogroup:admin"]
  },
  "acls": [
    { "action": "accept", "src": ["tag:synapse-browser"], "dst": ["autogroup:internet:*"] }
  ]
}
```

With only this rule, the browsers can reach the internet through the exit node but cannot reach
other machines on your Tailscale network. That is the safest set-up. If your policy is still the
default "allow all", the browsers will work without changes, but adding the rule above is
recommended.

### 4.3 Create the auth key the browsers sign in with

1. In the admin console go to **Settings** → **Keys** → **Generate auth key…**
2. Choose:
   - **Reusable:** on, so one key works on every agent PC.
   - **Expiration:** up to 90 days (Tailscale's limit).
   - **Ephemeral:** off. A PC that is turned off then keeps its place and reconnects by itself.
   - **Pre-approved:** on, if device approval is turned on in your Tailscale account.
   - **Tags:** on → `tag:synapse-browser`. Tagged devices do not expire, so the browsers stay
     signed in.
3. Copy the key (it starts with `tskey-auth-`). Tailscale shows it only once. Keep it in your
   password manager.

> **About key expiry.** The key is only used when a PC signs in to Tailscale for the first time, or
> again after it was removed. PCs that are already connected keep working after the key expires.
> Create a new key when the old one expires, and update it on PCs that need to sign in again
> (section 7.3).

### 4.4 Office control: choose the American PC for every browser at once

Websites sometimes block the American PC's internet address. Office control lets the admin move
**every browser** to another American PC from one place, without visiting each agent PC.

How it works: the admin marks one American PC with the tag `tag:synapse-exit-active`. Every
browser that has **Follow the admin's choice** ticked (the default) checks Tailscale every few
seconds and moves to the marked PC by itself, usually within 10 seconds. No extra server is needed.

**One-time set-up on the admin's PC**

1. Add the three tags to the access rules (section 4.2).
2. In the admin console go to **Settings** → **Keys** → **Generate access token…** Pick an expiry
   (1 to 90 days) and copy the token (it starts with `tskey-api-`).
3. In the browser on **the admin's PC only**: **Help → Network…** → unlock → **Office control** →
   paste the token → **Save token**. It is kept encrypted on that PC. Agent PCs do not need it.

**Every time an address is blocked**

1. Have another American PC ready: Tailscale installed, **Run exit node** on, and **Use as exit
   node** approved (section 4.1). A new PC waiting for approval is listed under Office control.
2. **Help → Network…** → unlock → **Office control** → **Refresh list**. Each American PC shows
   whether it is online and the public internet address websites see.
3. Click **Use for all browsers** next to the new one. It now shows **Used by all browsers**, and
   every following browser moves to it. Pages that were open reconnect through the new PC.

Without the browser, the same can be done in the Tailscale admin console: **Machines** → the new
American PC → **⋯** → **Edit ACL tags…** → add `tag:synapse-exit-active`, then remove it from the
old one.

> **Note.** Marking a PC with a tag makes the tag its owner in Tailscale (its key expiry is turned
> off). That is expected for American PCs. The access token expires after the days you chose:
> create a new one and save it again when Office control says the token was not accepted.

---

## 5. Setting up each agent PC (admin)

1. Open Synapse Labs Browser.
2. Open the menu (the **⋮** button at the top left, just right of the red/yellow/green window buttons, or press **Alt** on the keyboard) → **Help** → **Network…**
3. **First time on this PC: create the admin password.**
   - At least 8 characters. Type it twice and click **Create password**.
   - Only someone who knows this password can change the network settings on this PC. Agents can
     see the status, but cannot turn the network off or change it.
   - Use the same admin password on every PC, so your team needs to remember only one. Keep it in
     your password manager. It cannot be shown again.
4. Fill in the settings:

   | Field | What to put |
   |---|---|
   | **Send all browsing through the American PC** | Tick to turn it on. |
   | **Follow the admin's choice of American PC** | Leave ticked so the PC follows Office control (section 4.4). Untick only to pin this PC to the American PC typed below. |
   | **American PC (exit node)** | The Tailscale name or 100.x.x.x address from step 4.1.5. Used when the admin has not chosen one in Office control. Can be left empty when Office control is in use. |
   | **This PC's name on Tailscale** | Filled in from the PC's own name. Change it if you want a clearer name, for example `synapse-floor2-pc14` (only a–z, 0–9 and -). |
   | **Tailscale auth key** | The `tskey-auth-…` key from step 4.3. |

5. Click **Save**. Within about a minute the status turns green: **Through the American PC**.
6. Check it: in the browser, search Google for `what is my ip`. The location shown should be the
   American PC's.

The PC now appears under **Machines** in the Tailscale admin console with the name you gave it.

### Later visits

Next time you open **Help → Network…** the settings are locked. Type the admin password and click
**Unlock**. The unlock lasts 10 minutes. After 5 wrong passwords in a row, the window waits one
minute before accepting another try.

---

## 6. Admin access: summary

| What | Where the login is |
|---|---|
| **Browser network settings** (per PC) | The **admin password** created the first time the Network window is opened on that PC (section 5). There is no default password and no user account in the browser. |
| **Tailscale** (exit node, keys, machines, access rules) | The company's Tailscale admin console account at <https://login.tailscale.com/admin>. |
| **Agents** | Agents use the browser normally. They do not need any password for it and cannot change the network. |

To change the admin password on a PC: **Help → Network…** → unlock → **Change admin password**.

---

## 7. Everyday tasks

### 7.1 Turn the American PC routing off on one PC

Network window → unlock → untick **Send all browsing through the American PC** → **Save**. The PC
goes back to the normal internet and the browser's Tailscale stops.

### 7.2 Move all PCs to a different American PC (for example, the address is blocked)

1. Set up the new exit node (section 4.1).
2. On the admin's PC: Network window → unlock → **Office control** → **Use for all browsers** next
   to the new PC (section 4.4). All PCs that follow the admin move by themselves.
3. Only PCs where **Follow the admin's choice** is unticked need to be changed by hand: Network
   window → unlock → change **American PC (exit node)** → **Save**.

### 7.3 Replace the auth key (expired or leaked)

1. Create a new key (section 4.3). If the old key leaked, revoke it in the admin console
   (**Settings → Keys**).
2. On each PC that needs it: Network window → unlock → paste the new key in **Tailscale auth key**
   → **Save**. The PC signs in again with the new key. Leaving the field empty keeps the saved key.

### 7.4 Remove a PC (stolen, retired)

In the Tailscale admin console → **Machines** → the PC (named as in section 5) → **⋯** →
**Remove**. That PC's browser stops at once. Because the network was turned on there, it does
**not** fall back to the normal internet.

### 7.5 Forgot the admin password on a PC

There is no reset from inside the browser (otherwise an agent could use it to turn the network
off). On that PC:

1. Close Synapse Labs Browser.
2. Delete this folder: `%APPDATA%\Synapse Labs Browser\synapse-network`
   (paste the path in the File Explorer address bar).
3. Open the browser and set the PC up again (section 5). In the Tailscale admin console, remove
   the PC's old entry under **Machines** if it is still there.

---

## 8. Troubleshooting

| Message in the Network window | What to do |
|---|---|
| *No American PC is chosen yet…* | Choose one in Office control (section 4.4), or type one in **American PC (exit node)** on this PC. |
| *Moving to the American PC …* | The admin chose another American PC; the browser switches within a few seconds. |
| Office control: *Tailscale did not accept the API access token* | The token is wrong or expired. Create a new one (section 4.4) and save it. |
| Office control: *Tailscale refused the tags* | The tags are missing from the access rules. Add them (section 4.2). |
| *The American PC (…) is offline.* | Turn on the American PC, check it has internet and that Tailscale is running and signed in there. Then press **Try again**. |
| *The American PC (…) is not working as an exit node…* | On the American PC turn on **Run exit node**, and approve **Use as exit node** in the admin console (section 4.1). Check that the name or address in the Network window is exactly right. |
| *Tailscale signed this PC out. The admin has to add a new auth key.* | The PC was removed from Tailscale, or its sign-in expired. Add a valid key (section 7.3). |
| *The admin has to add a Tailscale auth key.* | No key is saved on this PC. Add one (section 5). |
| *Could not sign in to Tailscale* / an error mentioning the key | The key is wrong, expired or revoked. Create a new key (section 4.3) and save it. |
| *The network files are missing from this installation.* | Reinstall Synapse Labs Browser. |
| Status is green but a website still says you are outside the US | Check the American PC's own internet location (open `what is my ip` on that PC). Clear the website's cookies and try again. |
| Websites open slowly | Everything goes through the American PC's internet connection. Give that PC a fast, stable connection and keep it close to your router (wired is best). |

A technical log of the browser's Tailscale is kept at
`%APPDATA%\Synapse Labs Browser\synapse-network\tailscaled.log`. It is useful when asking for
help.

---

## 9. Security notes

- The Tailscale auth key is stored encrypted with the Windows user's own encryption key. It is
  never shown again after saving.
- The admin password is stored only as a secure hash.
- While the network is turned on, the browser cannot reach the internet except through the American
  PC: no fallback to the PC's own connection, and video calls in the browser (WebRTC) cannot reveal
  the PC's own address.
- The browser does not send usage statistics anywhere.
- Anyone with full access to a Windows account can uninstall programs or delete files. The admin
  password protects the browser's settings, not the whole PC. Use standard (non-administrator)
  Windows accounts for agents.

---

## 10. For developers: building the browser

Requirements: Windows 10/11 x64, Node.js 20 or newer, Git.

```bash
npm install                 # installs dependencies
npm run build               # builds the browser
npm run startElectron       # runs it (development profile: "Synapse Labs Browser-development")
npm run fetchTailscale      # puts Tailscale's programs in tailscale/win32-x64 (checksum-checked)
npm run buildWindows        # builds the installer in dist/app/
```

- `npm run buildWindows` also runs the Tailscale step, so a fresh checkout can build the installer
  in one command. The Tailscale programs are downloaded from <https://pkgs.tailscale.com> (official
  and signed) and are not kept in Git. To use another Tailscale version:
  `node scripts/fetchTailscale.js <version>`.
- The installer is `dist/app/Synapse-Labs-Browser-<version>-Setup.exe`. A portable zip is made next
  to it.
- The network code is in `main/synapseTunnel.js` (Tailscale and proxy) and `pages/network/`
  (the Network window).
