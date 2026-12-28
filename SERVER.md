# Your own CaelisLux server

**On a Windows PC,** the app does it: see [On Windows](#on-windows).

One file sets up a server on Proxmox, Debian or Ubuntu: `CaelisLux-1.0.0-Server-Setup.sh` from the [release of the server](https://github.com/Federek-Dev/CaelisLux/releases/tag/server-v1.0.0). The server and Node.js are already inside. It needs a normal 64-bit PC or server (x86_64), about 300 MB for the program, and the space you give it for files.

## Set it up

**From Windows:** download `Set up a server.cmd` from there too, put both files into the same folder, and double-click it. It asks for the address of your Proxmox, Debian or Ubuntu machine, copies the setup file there and starts it. You type your password twice.

**From anything else:** copy the setup file to the machine and run it there as root: `bash CaelisLux-1.0.0-Server-Setup.sh`

Then there are four questions:

1. **The name of your server.**
2. **Should friends outside your home be able to join?** Press Enter for yes.
3. **A name for its address.** Open [freemyip.com](https://freemyip.com), type a name you like and claim it. You don't need an account. The page then shows a link with `update?token=` in it: paste all of it into the setup. If your name isn't in the link, the setup asks for it.
4. **Go on?** Enter starts it. With `c`, you can change the space, the port, and on Proxmox also the container and its address.

At the end, it shows the owner link. Copy it into your CaelisLux app. It works once and makes you the owner.

**On Proxmox,** it makes a small Debian container for the server, so nothing is installed on Proxmox itself. **On Debian or Ubuntu,** it installs the server directly.

## If your router doesn't let friends in by itself

The server asks your router to open its port (UPnP), as long as it runs. Some routers have that switched off, or don't answer. Then the setup tells you what to enter in the router under "port forwarding": TCP port 47480, to the server. On Proxmox, that's the container's address, not the one of Proxmox.

To test it, switch off Wi-Fi on your phone and open `https://` with your address and `:47480` at the end. After a warning, it says that this is a CaelisLux server.

If it says that your provider shares one address between several homes, nobody can reach a server at your home. Ask the provider for a public IPv4 address of your own.

## The name of its address

Most homes get a new number from their provider now and then. With a name, friends still find the server. Any of these works, and you can enter it at the third question or later:

- **freemyip.com:** no account. Paste the link from the page.
- **[DuckDNS](https://www.duckdns.org):** needs an account. Enter the name, such as `my-server.duckdns.org`, and then the token from the page.
- **Your router's dynamic DNS, a domain of your own, or a fixed address** from your provider. Just enter it.

For the first two, your server keeps the name up to date by itself, every five minutes. They only tell the apps where your server is. Messages and files never go through them. They do see your home's address, and when apps look the name up.

Invite links hold the name and your present number, so they also work while the name can't be looked up. Members get a new address by themselves the next time they connect.

Don't open the page of Proxmox (port 8006) or SSH (port 22) to the Internet.

## What it makes

On Proxmox, one container. With `c` at the last question, you can change its number, name, address, space and backup:

| What | Usually |
| --- | --- |
| Name and number | `caelislux`, the next free number |
| System | Debian, without extra rights on Proxmox ("unprivileged"), with automatic security updates |
| Resources | 2 CPU cores, 1 GB memory |
| Disk | the space for files plus 12 GB |
| Start | together with Proxmox |
| Backup | every Sunday at 3:00, the last 2 are kept |

In the container, or directly on Debian and Ubuntu:

```
/opt/caelislux/
├── program/
│   ├── 1.0.0/              the server, one folder for each version
│   └── current             points to the version in use
├── runtime/                Node.js, only for this server
├── data/                   the important part, keep copies of it
│   ├── server.db           accounts, channels, messages
│   ├── mailboxes.db        encrypted private messages that wait for someone
│   ├── server-key.json     the server's identity (secret)
│   └── files/              pictures and files
├── server.conf             name, address, port and space
└── freemyip.conf           only with a name from there: the name and its token (secret, only for root)

/etc/systemd/system/
├── caelislux.service       starts the server by itself
└── caelislux-freemyip.*    only with a name from there: reports your address every five minutes
```

With DuckDNS, it says `duckdns` instead of `freemyip`.

SSH is switched off in the container, because Proxmox opens it without. It stays on if you've set a password or a key for root.

The server runs as its own user, `caelislux`, which can't log in and can only write to `data/`. Please don't rename anything in there, or updates won't find it.

## Later

| What | How |
| --- | --- |
| Update | run the newer setup file. The owner's app says when there is one. All data stays. If the new version doesn't start, the old one comes back by itself. Not every update of the app has one for the server: only the first two numbers of their versions have to match |
| See which version the server has | in the app, click the "…" next to the server's name. "Overview" shows it to all members, next to the version of their own app |
| Let friends in, change the address, get a new owner link, or remove the server | run the setup again and choose it |
| Make or restore a backup | see [Backups](#backups) |
| Rename the server, change its picture, see who is banned, and more | in the app, click the "…" next to the server's name |
| Invite people | in the app, below the list of channels, or right-click the server |
| See earlier names of a member and who invited them, kick or ban them | in the app, click the member in the list on the right |
| Decide yourself who comes in, although they have an invite link | in the app, click the "…" next to the server's name, then "New people", and switch on "Let people in one by one" |
| Decide who can see a channel, write there, send files or delete what others wrote | in the app, right-click the channel or its category, then "Permissions". Roles are in the "…" next to the server's name |
| Decide that for all channels at once | in the app, in the "…" next to the server's name, "Roles", then the permissions of a role or of Everyone |
| Make channels and categories. A new server starts with "Text Channels" and "Voice Channels", and one channel in each | in the app, right-click an empty space in the list of channels, or use the "…" next to the server's name |
| Make a voice channel | in the app, create a channel and choose "Voice". It uses the same port, so the router needs nothing new. Everyone who listens needs about 75 kbit/s of your upload for each person who speaks: with ten people in a channel and two talking at once, that's about 1.4 Mbit/s |
| Limit the upload for shared screens | in the app, click the "…" next to the server's name, then "Upload for shared screens". A screen needs up to 5 Mbit/s of your upload for each person who watches it, up to 8 Mbit/s at 60 FPS, and up to 3 at 15 FPS. With less, the pictures get smaller and coarser by themselves. Without a limit, a few screens can fill the whole line of the server, and then voices suffer. A good choice is about two thirds of your upload |
| Switch private calls off, or on again | in the app, click the "…" next to the server's name, then "Private calls". They're on at first. Two friends who are both members can call each other through your server then. That needs about 150 kbit/s of your upload while both of them talk, and as much as in a voice channel when one shows a screen. You can't listen in, but whoever runs the server could find out who is in a call with whom, and for how long |
| Use the server only for calls | in the app, click the "…" next to the server's name, then "Only for calls", as long as nobody else is on it. Then it has no channels and isn't in anyone's list of servers. From then on, you find it in the settings under "Servers", where you can also change it back. [The guide](GUIDE.md#servers-only-for-calls) says more |
| Let someone else look after the channels | in the app, give them a role with "Manage channels" |
| Let someone else invite, kick or ban people, or mute them in voice channels | in the app, give them a role that allows it, below "User moderation" in its permissions |
| Let someone else do everything that admins can | in the app, give them a role with "Administrator", or click them in the list of members, then "Make admin". Only the owner can do that |
| Give the server a picture | in the app, click the "…" next to the server's name, then "Choose picture" |
| Offer mailboxes for private messages | in the app, click the "…" next to the server's name, and switch on "Mailboxes". One needs up to 50 MB, all together 2 GB at most (`mailboxes` in `server.conf`) |
| Change the port or the space, or stop asking the router (`open-port = no`) | edit `server.conf`, then `systemctl restart caelislux` |
| See what the server says | `journalctl -u caelislux` |
| See if the name is kept up to date | `journalctl -u caelislux-freemyip` (or `-duckdns`). It only says something when your address changes or something is wrong |
| Get into the container on Proxmox | `pct enter <number>` |
| Delete everything on Proxmox | delete the container in Proxmox |

Without questions, for scripts: `bash CaelisLux-1.0.0-Server-Setup.sh --yes`. `--help` shows all options.

## Backups

A backup is one encrypted file with everything: channels, messages, pictures, members, settings, the name of the address with its token, and the server's key. Only the mailboxes stay out. Messages in them are also on the senders' devices, and the apps fill them again.

**Make one**

1. Run the setup again and choose **Make a backup**. From Windows, that's `Set up a server.cmd`.
2. Press Enter to take the password it suggests, or type your own. **Write it down:** nobody can reset it.
3. The server is offline for a few seconds. With `Set up a server.cmd`, the file then comes to the downloads folder of your PC. You type the password of the machine once more for this. Otherwise, it lies next to the setup file, so copy it to another machine.

**Restore it**

- **From Windows:** drag the backup onto `Set up a server.cmd`.
- **From anything else:** copy it into the same folder as the setup file and run the setup. Or: `bash CaelisLux-1.0.0-Server-Setup.sh --restore <file>`

If there is no server yet, this sets one up, with the old name, address, port and members. On Proxmox, it makes a new container. Members come back by themselves, as long as the address leads there: if you forward the port in your router, change it to the new machine. **Switch the old server off first.** Two with the same key get in each other's way.

If there is a server already, the backup takes its place. The data from before moves into `data/before-restore-…`, and you can delete that folder later. If the server from the backup doesn't start, everything goes back to how it was.

- **Space:** while a backup is made or restored, everything is there twice. If that doesn't fit, the setup says so and changes nothing.
- **By itself,** for example with cron: `bash CaelisLux-1.0.0-Server-Setup.sh --yes --backup --password-file <file> --to <folder>`. The password is the first line of that file.
- **The weekly backups of Proxmox** contain the whole container. They are good for a quick way back, but they aren't encrypted and lie on the same machine: if its drive fails, they are gone too.

## On Windows

The app runs a server on your PC. It is online while the PC is on and awake, and CaelisLux is running. For a server that is always there, use a machine that is always on.

1. Click **Host a server** where you join one, or in the settings under "Servers". Choose whether it gets channels or is [only for calls](GUIDE.md#servers-only-for-calls), and a name. The server starts, and you are its owner. So far, only you can reach it.
2. Click **Let friends in**. Windows asks for your permission, for "Windows PowerShell": CaelisLux adds a rule to Windows Firewall. Then it asks your router to open the way, and checks through Tor whether your server can be reached from the Internet.
3. The window shows what works. Behind anything that doesn't, it says what to do.
4. Click **Invite friends** and send them the link.

You find this window again behind the "…" next to the server's name, in "Overview", then **Manage** beside "On this PC".

- **Your router doesn't open the way?** Many do it by themselves (UPnP). Otherwise, the window shows the port and the address of this PC. Put them into your router's settings under "Port forwarding", also called NAT or PAT, with TCP. Give the PC a fixed address there too, or the entry may point nowhere some day.
- **Get a name:** your home's address can change, and then friends don't find your server. With a free name from freemyip.com, they do. The window shows the way, and CaelisLux keeps the name up to date. An update link from DuckDNS works too.
- **Another server at home:** a router can pass a port on to only one machine. CaelisLux takes the next free one, from 47480 to 47489.
- **Keep it online:** switch on "Keep running when I close the window" and "Start with Windows" in the same window. In standby, your server is offline.
- **Stop** switches it off, and everything stays. **Delete server** at the bottom of the same window erases it with everything on it. It works for a stopped server too, but then its members aren't told.
- **Back it up** together with your account: Settings → Account → **Make a backup**. [The guide](GUIDE.md#backups) says more.
- **Your data** is in `%APPDATA%\CaelisLux\server`. Without `server-key.json`, nobody's app recognises the server any more. It isn't encrypted: [SECURITY.md](SECURITY.md) says more.
- **Updating** the app updates the server too.

There can be one server per PC.

## By hand

On any other Linux, or on Windows without the app, the server also runs with the files from this repository:

```
node server/main.mjs --name "My server" --address chat.example.org
```

- Needs Node 24 or newer. Nothing else has to be installed.
- Give an `--address` when people should reach it over the Internet. Addresses in your home network are found by themselves.
- It listens on port 47480 (TCP). For the Internet, your router has to forward that port. With `--open-port`, the server asks it to (UPnP).
- `--data <folder>` sets where everything is kept, otherwise it is `server-data`. **Keep a copy of this folder.** Without `server-key.json`, nobody's app recognises the server any more. Stop the server before copying.
- `--name` counts when you start the server with another name than last time. Otherwise, a name chosen in the app stays.
- When the owner deletes the server in the app, the program erases its data and ends without an error. The next start makes a new, empty server with a new owner link. Only a copy of the data folder can bring the old one back.
- `--storage 20` and `--storage-each 2` set how many gigabytes all files together and those of one person may need. These are the usual values. The server also keeps 1 GB of the drive free.
- `--new-owner-link` makes a new owner link if you lose your account.
- `--config <file>` takes these options from a file, one on each line, such as `port = 47480`.
- `--help` shows all options.
