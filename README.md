<p align="center">
  <img src="images/banner.png" alt="CaelisLux: chat and talk with your friends, on a server of your own" width="100%">
</p>

<p align="center">
  <a href="https://github.com/Federek-Dev/CaelisLux/releases/latest"><img src="https://img.shields.io/badge/download-Windows%20x64-7c3aed" alt="Download for Windows x64"></a>
  <img src="https://img.shields.io/badge/version-1.0.2-8b5cf6" alt="Version 1.0.2">
  <img src="https://img.shields.io/badge/platform-Windows%2010%20%7C%2011-5b21b6" alt="Windows 10 and 11">
  <img src="https://img.shields.io/badge/server-Windows%20%7C%20Linux-6d28d9" alt="Servers run on Windows and Linux">
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-GPL--3.0--or--later-4c1d95" alt="GPL-3.0-or-later"></a>
</p>

**CaelisLux** is a chat app for Windows with servers that people host themselves. Your group gets text and voice channels, screen sharing, roles and profiles, on your own PC or on a small Linux machine at home. Private chats and calls between friends are end-to-end encrypted, so not even the person who runs the server can read or hear them. It's free, and nobody needs an e-mail address or a phone number.

<p align="center">
  <img src="images/chat.png" alt="A server in CaelisLux: channels on the left, a chat with a photo in the middle, and the members with their roles on the right" width="100%">
</p>

<p align="center">
  <a href="https://github.com/Federek-Dev/CaelisLux/releases/latest"><b>⬇ Download CaelisLux for Windows</b></a>
</p>

## Highlights

- **Your own server.** Click *Host a server* and it runs on your PC. Or set one up on Proxmox, Debian or Ubuntu with one file and four questions, so it's always online. Its messages and files are stored there, and not with a company.
- **Channels.** For writing and for talking, sorted into categories. With replies, editing, search, and pictures and files of up to 50 MB.
- **Voice and screen sharing.** Up to 25 people in a channel, noise removal, a volume for each person, and push to talk that also works in games. Screens are shared live, in up to 1080p and 60 FPS.
- **Private chats.** They go from your device to your friend's, through Tor, without any server. If your friend is offline, messages wait on your device or, encrypted, in your friend's mailbox.
- **Private calls.** A server that both of you are on passes the call on, and can't listen to it.
- **Roles and permissions.** Decide what each role can do: on the whole server, in a category, or in a single channel.
- **Profiles and themes.** Pictures and banners, GIFs too. Eight themes or your own colours, and your own fonts.
- **No sign-up.** Your account is a key on your PC, and every server sees a different one. A backup with a password moves it to a new PC.
- **Careful with pictures and files.** Hidden data, such as the place, is removed from photos and videos before they're sent. Files from others never open by themselves, and links ask first.

[The guide](GUIDE.md) shows everything in detail.

## Screenshots

<table>
  <tr>
    <td width="50%"><img src="images/voice.png" alt="Watching a shared screen in a voice channel"><br><sub><b>Screen sharing.</b> Watch a game or a window together while you talk.</sub></td>
    <td width="50%"><img src="images/voice-cards.png" alt="A voice channel with a card for everyone who is in it"><br><sub><b>Voice channels.</b> Everyone has a card in their own design. It lights up when they speak.</sub></td>
  </tr>
  <tr>
    <td><img src="images/private.png" alt="A private chat between two friends"><br><sub><b>Private chats.</b> From your device to your friend's, without a server.</sub></td>
    <td><img src="images/call.png" alt="A private call with the chat beside it"><br><sub><b>Private calls.</b> With the chat right beside them.</sub></td>
  </tr>
  <tr>
    <td><img src="images/profile.png" alt="The profile of a member, with a picture, a banner and a role"><br><sub><b>Profiles.</b> A picture, a banner, a colour, a design and a few words about you.</sub></td>
    <td><img src="images/permissions.png" alt="The permissions of a role in a channel, with a cross, a slash and a tick for each"><br><sub><b>Permissions.</b> For each role and each channel: yes, no, or as on the rest of the server.</sub></td>
  </tr>
  <tr>
    <td><img src="images/look.png" alt="The settings with eight themes to choose from"><br><sub><b>Themes.</b> Choose one of eight, or make your own.</sub></td>
    <td><img src="images/host.png" alt="Making a server on this PC, with channels or only for calls"><br><sub><b>Your own server.</b> With channels for a group, or only for calls with friends.</sub></td>
  </tr>
</table>

## Getting started

CaelisLux runs on **Windows 10 and 11 (64-bit)** and needs no administrator rights.

1. Download **`CaelisLux-1.0.2-Setup-x64.exe`** from the [latest release](https://github.com/Federek-Dev/CaelisLux/releases/latest) and run it.
2. CaelisLux isn't code-signed yet, so Windows may say *"Windows protected your PC"*. Choose **More info › Run anyway**.
3. Pick a name. Then paste an invite link to join a server, host one yourself, or add a friend for a private chat.

That one file is all your friends need, too.

**Updates.** CaelisLux tells you when there's a newer version, and one click installs it. If you'd rather not think about it, switch on **Update automatically** in the settings. Every update is signed, and the app installs [nothing else](SECURITY.md#updates).

**Your data** is in `%APPDATA%\CaelisLux`. Your account and private chats are encrypted there for your Windows user. Files from others are only saved when you choose **Save**, into `Downloads\CaelisLux`. [Make a backup](GUIDE.md#backups): without one, your account is gone if you lose your PC.

**Removing CaelisLux.** Uninstall it in the settings of Windows. Your account stays, in case you come back. To erase it too, delete `%APPDATA%\CaelisLux`.

## Host a server

| | On your Windows PC | On Proxmox, Debian or Ubuntu |
| --- | --- | --- |
| How | Click **Host a server** in the app | Run one setup file, and answer four questions |
| Online | While your PC is on and CaelisLux is running | Always |
| Good for | Trying it out, a few friends, calls | A group that wants to be there at any time |
| Needs | Nothing else | A 64-bit machine (x86_64) with 1 GB of memory |

Friends from outside your home reach it over the Internet, straight and without a detour. CaelisLux asks your router to open the way, and tells you what to enter if the router doesn't do that by itself. [Your own server](SERVER.md) explains both ways, step by step.

## How it works

```mermaid
flowchart LR
  subgraph A["Your PC"]
    UA["CaelisLux"]
  end
  subgraph S["A server that someone hosts"]
    CH["Channels, voice, screens<br>(the host could read and listen)"]
    PC["Private calls<br>(passed on, still encrypted)"]
  end
  subgraph B["Your friend's PC"]
    UB["CaelisLux"]
  end
  UA == "TLS 1.3" === CH
  CH == "TLS 1.3" === UB
  UA -- "end-to-end" --- PC
  PC -- "end-to-end" --- UB
  UA -. "private chats: end-to-end, through Tor" .- UB
```

- **Servers.** An invite link holds the fingerprint of the server's key, so your app notices a fake server before it gives anything away. Channel messages are encrypted on the way and stored on the server.
- **Private chats.** Each device has its own Tor address that only friends can reach. Inside, there's a second encryption with a key that only the two of you have. Read six safety words to each other once, and you know that nobody is in between. A card above the chat reminds you.
- **Mailboxes.** If you like, a server keeps letters for you while you're offline. It gets them encrypted and deletes them once you have them.
- **Private calls.** Tor is too slow for them, so a server both of you are on passes them on. The key for each call comes through your private chat, and the server never gets it.

## Security, honestly

CaelisLux has **not had an independent security audit**, so don't trust it with anything that could endanger someone. It builds on well-known parts: TLS 1.3, Tor, X25519 with ML-KEM-768, AES-256-GCM, the Double Ratchet as published by Signal, and the encryption of Windows for your account file.

What CaelisLux does **not** do:

- **Hide channels from the host.** Whoever runs a server can read its channels, and could listen in its voice channels. Join servers of people you trust, and use private chats for the rest.
- **Hide your IP address from the host.** Your app connects straight to a server. Private chats go through Tor, so your friends don't see it.
- **Protect a PC that is taken over.** Malware that runs as you can read your chats.
- **Make others forget.** Anyone can keep or pass on what you send them.
- **Scan files for viruses.** It warns about risky ones. Open only what you expected.

[SECURITY.md](SECURITY.md) describes all of it, also what is stored where.

Found a security problem? Please report it privately (the repository's **Security** tab › *Report a vulnerability*) and not in a public issue.

## FAQ

**Does it cost anything?**
No. There's no paid version and no advertising. If you host a server, you only pay for your own electricity and Internet line.

**Do I need a server?**
Not for private chats. For calls and channels, yes: someone in your group hosts one, and it can run on their PC.

**My friends can't reach my server. What now?**
Mostly it's the router. The app shows what to enter there, and [Your own server](SERVER.md#if-your-router-doesnt-let-friends-in-by-itself) explains it.

**Is there a version for macOS, Linux or phones?**
Not yet. The app is built and tested for Windows 10 and 11. Servers also run on Linux.

**Can I use my account on two devices?**
Not yet. A backup moves it to another PC.

**Do the app and the server need the same version?**
Only the first two numbers have to match. App 1.0.3 works fine with server 1.0.0, because small updates often change only one of them. When the app moves on to 1.1, the server needs a 1.1 too.

**Why is the download so big?**
It brings everything along: its window (Electron), Node.js and Tor. You don't have to install anything else.

## License and credits

CaelisLux is free software, licensed under the [GNU General Public License v3.0 or later](LICENSE).

- **Tor:** from the [Tor Project](https://www.torproject.org/). Its licence is in [`scripts/tor-LICENSE.txt`](scripts/tor-LICENSE.txt).
- **Noise removal:** [RNNoise](https://github.com/xiph/rnnoise) by Xiph and Mozilla. Its licence is in [`app/licences/rnnoise.txt`](app/licences/rnnoise.txt).
- **Window and program:** [Electron](https://www.electronjs.org) and [Node.js](https://nodejs.org). Their licences come with the installed app.
- **Word lists:** codes and safety words use the [BIP-39](https://github.com/bitcoin/bips/blob/master/bip-0039.mediawiki) English word list (MIT).
