# How to use CaelisLux

Everything that CaelisLux can do, in detail. To install it, see the [front page](README.md). To run a server for others, see [Your own server](SERVER.md).

- [Messages](#messages)
- [Private chats](#private-chats), with [calls](#calls)
- [You: profile, status and name](#you)
- [Servers](#servers) and [channels](#channels)
- [Voice channels](#voice-channels), with [screen sharing](#sharing-your-screen)
- [Roles and permissions](#roles-and-permissions)
- [The app: window, warnings, themes and fonts](#the-app)
- [Backups](#backups)
- [Servers only for calls](#servers-only-for-calls)
- [Good to know](#good-to-know)

## Messages

- **Write:** right-click a message, or use the "…" next to it, to reply, copy, edit or delete it. A double-click replies too.
- **Change a message:** choose **Edit** in its menu, or press the arrow up in the empty message box for your last one. Others see the new text and a small "edited" next to it. Nobody can change what someone else wrote. In a private chat, the change also reaches a friend who is offline: it waits on your device or in their mailbox.
- **Search:** the magnifier above the chat, or Ctrl+F. It looks through one channel or all of them, and through one private chat or all of them, also for the names of files. Capitals and accents don't matter, and if you type several words, a message has to have all of them. A click on a result shows it in its place, however far back it is. For private chats, everything happens on your device.
- **Pictures and files:** use the paper clip, paste them, or drop them on the chat. Up to 10 per message and 50 MB each. "Save" puts a file into `Downloads\CaelisLux`.
- **Looking at a picture:** click it to see it large. Hold Shift and scroll to zoom in where the pointer is, up to 8 times, also with small pictures. Hold the left mouse button for a magnifying glass: scroll down to make the glass larger and up to make it smaller. With Shift, scrolling up makes it stronger. On a touchpad, you can also pinch. The keys +, - and 0 zoom too, and the arrow keys move a zoomed picture or go to the next one.
- **Copying a picture:** right-click it and choose "Copy picture", or press Ctrl+C while you see it large. Then you can paste it into another chat or program. A GIF is copied as a still picture.
- **Links:** a click on a web address in a message doesn't open it at once. CaelisLux first shows where it really leads and asks. Then it opens in your browser.
  - **Trusted websites:** switch on "Trust tiktok.com" in that question, and links to this site open right away from then on. The list is in the settings under "Chat", where you can also add and remove websites.
  - A link that only looks like a trusted one still asks. So do other addresses of the same company: for TikTok, short links from `vm.tiktok.com` count as a site of their own.
- **Invites:** an invite link in a message shows up as a card, with the server's name and a button to join. After the click, CaelisLux still asks first.
  - The card also shows how many people are online there and how many members the server has. On a server you aren't on, CaelisLux asks for that through Tor, so its host doesn't see your IP address. It can take a few seconds. The numbers are missing when the server can't be reached from the Internet, or is only for calls, while you look offline, and when Tor isn't running because you have no friends in CaelisLux yet.
  - To invite a friend, open **Invite people**. Once the link is made, a click on your friend's name sends it to them.

## Private chats

Chat with a friend without any server. What you write goes from your device to theirs and is stored only on these two devices. [SECURITY.md](SECURITY.md) explains how it's protected.

- **The home page** opens with a click on the logo at the top left. It shows your latest chats and all your friends. Choose **Online** to see only those who are there right now.
- **Add a friend:** click **Friends** at the top left, then **Add a friend**. One of you makes a code and sends it over a way you trust, or reads out the twelve words. The other one enters it. The code works once, for an hour, while CaelisLux is open.
- **From a server:** click a member and choose **Add friend**, also when they're offline. Your request then waits in your app, for up to 30 days, and goes out once you're both online. Their answer waits the same way. After a no, you can ask again at any time. Once they accept, both apps find each other, usually within a minute, and you see how far they are. Requests lie behind the button beside **Friends**. If it doesn't work out, both of you are told and can try again there. From then on, the chat works without the server. For the last step, both of you and the server have to be online. Read each other the safety words afterwards: they show that the server's host didn't sit in between. You can switch requests off in the settings under "Private chats".
- **When your friend is offline,** your messages wait on your device. They are sent once both of you have CaelisLux open. If your friend has a mailbox, they go there instead, and you don't have to wait. Under your last message you see where it is, and whether it was delivered.
- **Your own mailbox:** friends can leave messages for you while you're offline, with pictures and files of up to 10 MB each. The home page offers it to you as soon as one of your servers has mailboxes, and you always find it in the settings under "Private chats". You don't have to be a member there, an invite link is enough. The server only gets encrypted messages, and deletes them once you have them, or after 30 days. Your friends' apps learn about your mailbox the next time you're both online.
- **Offering mailboxes on your server:** click the "…" next to its name and switch on "Mailboxes". Friends come through Tor, so your server has to be reachable from the Internet.
- **Finding each other takes a moment.** After the start, CaelisLux connects to Tor and then to your friends, usually within half a minute. Big files take longer than on a server.
- **Safety words:** a card above the chat and in calls shows six words. Read them to each other, in a call or when you meet, but not in a message. If they're the same, click **They match**: only the two of you can read the chat and hear your calls, and the card is gone for good. If they aren't, someone is in between. Then remove your friend and add them again with a code. The shield above the chat always has the words.
- **Deleting:** your own messages are deleted on both devices, your friend's only on yours. "Clear chat", "Remove friend" and "Block" are in the menu that a right click on a friend opens, and in their profile.
- **Removing a friend** ends the friendship, and nothing more. You can't write to each other any more, but both of you keep the chat to read. **Add again** asks them to be friends again, without a new code, and they can accept or decline. They can ask you the same way. Their app says that you're no longer friends, without a sound or a notification. If they're offline, it does so the next time you're both online. Messages that hadn't arrived yet are marked as not sent. If you also delete the chat, it takes a new code to be friends again.
- **Blocking** is for people you don't want to hear from. A friend you block is removed, can't ask again, and can't use a new code of yours. On servers, you can block any member: what they write is folded away, without a sound, until you click **Show**, and their friend requests never reach you. Nobody is told that you've blocked them. They still see what you write on servers. **Unblock** is in their profile, and in the settings under "Private chats" with the list of everyone you've blocked. Afterwards they can ask you again.
- **Space:** pictures and files of private chats may use 2 GB. After that, the oldest ones are deleted first, and messages always stay. You can change this in the settings under "Private chats".
- **Make a backup.** Without one, your friends and private chats are gone if you lose this PC or your Windows user.

### Calls

Click the phone above the chat, or right-click your friend and choose **Call**. It rings for them wherever they are in CaelisLux, and nobody hears anything before they accept.

- **You need a server that both of you are on,** because Tor is too slow for calls. It only passes the call on: nobody but the two of you can listen in, and no other member can see it. CaelisLux picks the fastest one by itself. If there is none, it tells you what helps, such as inviting your friend.
- **No server in common?** One of you can host one [only for calls](#servers-only-for-calls). It stays out of the list of servers, and nobody can write to you there.
- Everything from [voice channels](#voice-channels) works here too: muting, push to talk, shortcuts, noise removal, how loud your friend is, and sharing your screen.
- The chat stays open beside the call, or behind the speech bubble at the top where it's narrow.
- You're only in one place at a time. When you call someone, you leave your voice channel or the call you're in, and a call ends when you go into a voice channel. If the call isn't possible at all, you stay where you are.
- The chat keeps a line about each call: who called, and how long it was. If you missed one, **Call back** stands next to it.
- With "Do not disturb", a call only shows and doesn't ring. While you look offline, nobody can call you.
- The owner and admins can switch calls off for a server, see [Private calls](SERVER.md#later).

## You

- **Your profile:** you are always at the bottom left. Click your name to see your profile, and choose "Edit profile" to change it. It holds your name, a picture, a banner, a colour, a design and a text about you, and every server you join gets it. For the picture and the banner, you choose which part is shown by dragging and zooming. GIFs keep moving. If one needs more than 5 MB (banner: 8 MB), CaelisLux makes it smaller. To go by another name on one server, use the "…" next to the server's name.
- **Your status:** click your name at the bottom left and choose one. It counts for all servers and friends.
  - **Online**, a green dot.
  - **Be right back**, a moon. It ends when you start CaelisLux again.
  - **Do not disturb**, a red dot with a bar. Messages come in quietly: no sound, no blinking in the taskbar, and no notification from Windows. The numbers in the list still count, and warnings in the corner still come. Calls only show and don't ring. In a voice channel or a call, you still hear who comes, goes or shares a screen.
  - **Look offline**. Everyone sees you as offline until you write, see [SECURITY.md](SECURITY.md#looking-offline). Servers go on as usual. With friends, everything goes through your mailboxes, so nobody can tell that you're there: they read "In your mailbox", and "Delivered" only once you write back. In return, you can't see which friends are online, and files over 10 MB wait. Without a mailbox of your own, messages from friends wait on their devices until you stop looking offline, and CaelisLux asks you first.
- **Name and username:** your name is what everyone sees. You can change it at any time, and others may have the same one. Your username, such as `@mira`, belongs to you alone on a server. You choose it once and get it on every server you join. Where someone already has it, you get a number, such as `@mira2`, only on that server. CaelisLux shows it in profiles, and next to a name that several people have. You can change it in your profile for all servers, or with a right click on a server and **Change my name here** only for that one, once a day on each server. Nobody else can take your last five usernames there, so nobody can pose as you, and you can always go back to them.
- **ID:** everyone has a number of six digits on a server, such as `482 917`. It's in the profile, and a click copies it. It never changes, whatever name someone takes, also not when they leave and come back. On another server, the same person has another number.

## Servers

- **Members:** click someone to see their profile or to add them as a friend. As the owner or an admin, you can also kick or ban them there. Whoever is kicked can come back with an invite link, whoever is banned can't. You also see their earlier names, who invited them, and who else came with the same link. Someone who has already left can be banned too: click their name at one of their messages. With a role, others can help with that, see below. Only the owner can make admins, with a role, see [Roles and permissions](#roles-and-permissions). Bans are lifted in the "…" next to the server's name.
- **A right click on a server** shows what you can do there: mark everything as read, mute it, change your name, set your privacy, or leave. The owner and admins can also invite people, make channels and categories, and open the roles from here. Everything else is in the server settings.
- **Server settings:** the "…" next to the server's name opens one window for everything. On the left, you choose what you want to change: the server's name and picture, new people, roles, banned people, and your own settings there. You only see what you can change, so for most members that's just "Overview" and "Your settings". Names count when you save, and everything else works at once.
- **Which version the server has:** "Overview" in the server settings shows it to everyone, next to the version of your own app. If one of them is older, it's marked, and you can read who has to update. If only the last number differs, they fit together and nothing is missing.
- **Mute a server** for an hour, for eight hours, or until you unmute it. New messages there make no sound, and they don't count in the taskbar and in Windows' notifications. A quiet number on the server still shows how many there are. Warnings in the corner still come.
- **Your privacy on a server:** you can choose not to show there that you're typing, and to decline friend requests from that server. Each server has its own choice.
- **Your server:** in its settings, "Overview" is for the owner and admins. They can rename it there and give it a picture, which can be a GIF too. Everyone sees the change at once. The owner can also delete it for everyone, with all channels, messages and files. That can't be undone, so you have to type the server's name first. "Delete" is also in the settings under "Servers". A server on another machine has to be online for it, one on your own PC doesn't. "Remove from my list" only hides it in your own app.
- **Let people in one by one:** normally, whoever has an invite link can join right away. In the server settings, in "New people", the owner and admins can change that. Then everyone who uses a link has to wait until one of you says yes. You get a notification, and a button below the channels leads to those who are waiting. You also see who made their link. Until then, they only see the name of the server and how many people are on it. They can close CaelisLux while they wait, and take their request back.
- **When a server is off:** CaelisLux tries again by itself, every 15 seconds or so, and at once when you come back to its window. "Refresh" tries right away.

## Channels

- **Channels in categories:** a new server starts with two of them, "Text Channels" and "Voice Channels", with one channel each. As the owner or an admin, right-click an empty space in the list of channels and choose "Create category", for example for "Games". "Create channel" is there too, and the plus next to a category makes a channel right in it. The same is in the server settings. A click on a category's name folds it, only for you: then you see just the open channel in it and those with new messages. To change the order, drag channels and categories with the mouse, or use "Move up" and "Move down" in their right-click menu. The "…" next to a category, which you see when the pointer is on it, leads to its options.
- **Private channels and categories:** tick "Private channel" when you make one, and choose the roles that can see it. For everyone else, it isn't there: not in the list, not in the search, and its files can't be loaded either. A lock shows that not everyone can see it.

## Voice channels

When you create a channel, choose "Voice" as its type. A click on it joins, and the people who are inside stand below it in the list. A green ring shows who is speaking.

The page of a voice channel has a card for everyone who is in it, in the colours and the design of their profile. The card of whoever speaks lights up. A click on a card opens the profile, and a right click shows what you can do.

While you're in, there's a bar above your profile. It mutes you, deafens you (you don't hear the others and are muted too, but a screen you watch keeps its sound), shares your screen, and leaves the channel. You can look around in the meantime, also on other servers or at home, and a click on the channel's name in the bar leads back. When you close the window and CaelisLux keeps running, the talk goes on: right-click the icon beside the clock to leave.

- Each voice channel has a chat, too. The speech bubble at the top opens it beside the cards, and a number on it says how many messages are new. To read there without joining, right-click the channel and choose "Open the chat only".
- **Sounds** tell you what happens without looking: someone joins (up), you leave (down), someone else leaves (also down, but higher, softer and further away), you mute or deafen yourself, and someone starts or stops sharing a screen. They come from the speakers that you've chosen under "Voice". You hear them with "Do not disturb" too, which is only for messages and calls. "Play sounds" in the settings under "Chat" switches all of them off.
- **How good the connection is:** click the green text in the bar above your profile. You see your ping (how long the way to the server and back takes) with a graph of the last two minutes, whether there were gaps in what you hear, and how much you send and receive. The small bars beside the text show it too: green is good, with two of them it's slow, and with one very slow. The address of the server isn't shown, so nobody reads it when you share your screen.
- **How loud someone is for you:** right-click them and move the slider, from 0 to 200%. It stays, and nobody else notices. For people with a quiet microphone, you can allow up to 400% in the settings under "Voice", with "Turn people up to 400%". When someone you've turned up gets loud, CaelisLux holds them back for that moment, so it doesn't sound distorted.
- **Your microphone:** in the settings under "Voice", choose it and your speakers, and test how you sound.
  - **Automatic sensitivity** sends only speech, also when you speak quietly or sit further away. The keyboard, the mouse and breathing stay out. Voices in the background, such as a TV, can still get through. If you'd rather decide by yourself, switch it off and move the mark on the bar: only what is louder is sent. The bar shows how loud you are, in a test and while you're in a voice channel. What is green is sent.
  - **Noise removal** takes noise out while you speak as well. "Strong" leaves only voices, and needs a bit of your processor (1 to 2 % on a PC with 12 threads). "Light" takes out even noise, such as a fan. "Off" is for music. It all happens on your PC.
  - **Even out my volume** makes you louder when you speak quietly. "Take out echo" is for those who use speakers instead of headphones.
- **Push to talk:** in the settings under "Shortcuts", choose a key, such as V, Left Shift or a button at the side of your mouse. From then on, the others only hear you while you hold it, also while you're in a game. Your game gets the key as well. A letter doesn't count while you write in CaelisLux. To go back, remove the key with the cross beside it.
  - If a game runs as administrator, Windows doesn't tell other programs about your keys. Then push to talk only works if CaelisLux runs as administrator, too.
- **Shortcuts:** in the same place, choose keys for muting yourself, deafening yourself, sharing your screen, leaving, and opening CaelisLux. Click "Not set" and press them, such as Ctrl + Shift + M, Shift + } or F8.
  - They work in games and other programs too, while you're in a voice channel. A short sound tells you whether you're muted now: it goes down for muted, and up when the others can hear you again. Deafening sounds as if you go under water.
  - Other programs don't get F1 to F24 and keys with Ctrl or Alt during that time, so take some that your game doesn't need.
  - Keys that you also type with, such as Shift + }, M or a digit, are different: other programs still get them. So if you type a } in another program, that mutes or unmutes you too. In CaelisLux, it doesn't while you write. Only "Open CaelisLux" can't have such keys. Buttons of a mouse only work for push to talk, but the program of many gaming mice can press a key for them.
  - In a browser, all of this only works in the tab of CaelisLux.
- **Who can talk:** "Talk" is a permission like the others, for a channel, a category or the whole server. Without it, people can still listen. The owner and admins can mute someone for everyone or disconnect them, and a role can allow that, too: "Mute and disconnect", below "User moderation".
- Up to 25 people fit into one channel.

### Sharing your screen

Click the screen in the bar above your profile, or "Share your screen" on the page of the channel. Choose a window or your whole screen, 720p or 1080p, and 15, 30 or 60 FPS: 60 for games, 30 for most things, and 15 for text, which needs the least of your upload. The others see a card with "Watch", and a green symbol beside your name. A click on that symbol opens your screen from everywhere, and joins the channel first if they aren't in it yet. You see how many are watching, and who: point at the card of your screen. A click on it, or on the green symbol beside your name, shows your own screen large, as you see those of others. Nothing goes over the Internet for that.

- While you watch, the picture has a slider for its volume and a button for full screen (or double-click it). In the middle, at 100%, it's as loud as for the other person, and it goes up to 200%. CaelisLux remembers it for each person, apart from the volume of their voice. To silence it for now, right-click the screen and choose "Mute", or click the speaker beside the slider. You still hear the person, and the volume stays as it was for when you unmute it. If deafening yourself should silence it too, switch on "Deafen shared screens too" in the settings, under "Voice". If you look at another channel, the picture comes along in the corner. Drag it wherever it's not in your way. CaelisLux remembers the place.
- **The sound of your PC** is off at first. With it, the others hear everything that you hear, except for CaelisLux itself. Switch it on or off at any time while you share: click the speaker in the bar above your profile, or on your own large screen. It's green while the others can hear your PC, and CaelisLux remembers your choice for the next time.
- It adapts to your Internet line: the picture gets smaller or coarser before your voice suffers. While nobody watches, nothing is sent.
- Up to 4 people can share at the same time in one channel. "Share their screen" is a permission like the others, and whoever may "Mute and disconnect" can stop a screen, too.
- It's live only, and nobody's app records it.

## Roles and permissions

- **Roles** show who belongs together, such as "Team" or "Pizza friends". The owner and admins make them in the server settings, in "Roles", and give them to people there or in someone's profile. Someone can have several. Each role can be a group of its own in the list of members, and its colour is the colour of the names. For someone with several roles, the upper one counts there.

  All roles are in one window: the list on the left, and the one you choose on the right, with its look, its permissions and its people. The plus makes a new role. To change the order, drag a role, or use the arrows. Changes count when you save, also those to several roles at once, and a dot in the list shows where something isn’t saved yet. Only the ticks for people work at once. In "Permissions", you switch on what it allows on the whole server: seeing channels, writing, sending pictures and files, deleting what others wrote, talking and sharing a screen in voice channels, and managing channels. So "Moderators" can tidy up everywhere, without setting that in each channel. At the bottom of the list, "Everyone" is for what people can do without a role. On a new server, that's seeing channels, writing, sending files, talking and sharing a screen.
- **Permissions:** right-click a channel or a category and choose "Edit channel" or "Permissions". The window has two pages. "Overview" is for the name, the topic and the category. In "Permissions", you decide what everyone can do there, and what each role can do: see the channel, write, send pictures and files, and delete what others wrote. On the left, there is only "Everyone" at first, and the plus adds a role. Choose one of them, and then ✗ for no, ✓ for yes, or /.

  With **/**, nothing is set there, and something else decides: for a role in a channel, first what is set for Everyone in this channel, then the category, and at last what is allowed on the whole server. Under each permission, you can read what comes out of it, such as "Yes, from “Games”". So a new channel has the permissions of its category, and you only set what should be different. "Use only …" takes all of that back. If someone has several roles, one ✓ is enough.

  What is set in the channel comes first. A ✗ for Everyone there also counts for a role that has a ✓ in the category, until the role gets a ✓ in the channel, too. In the same way, a private channel stays closed for a role that can see channels on the whole server. If more people would see a channel after you move it, CaelisLux asks first. Whoever gets into a channel can also read what was written there before.

  The owner and admins can always do everything. If someone else should look after the channels, give them a role with "Manage channels". They see all channels then, and can make, change and delete them.
- **Help with people:** a role can also let its people invite, kick or ban others. That's in "Permissions" in the window for roles, below "User moderation". For everyone, you can only switch on inviting.

  With such a role, nobody can kick, ban or mute the owner, an admin, or someone whose role lets them do the same or manage channels. Someone who may invite people sees only their own links and can have five open at a time. When someone loses that right, leaves, or is kicked, the links they made stop working, also those of an admin. With a ban, they can delete what the person wrote, but only in channels where they can delete messages anyway. Earlier names stay for the owner and admins.
- **Administrators:** to make someone an admin, give them a role for it. The last switch in "Permissions" gives a role all permissions, so CaelisLux warns you and asks first. Everyone with that role is an admin then: they can read every channel, delete messages, kick and ban members, and change the server and its roles. **Give it only to people you trust completely.** Only the owner can switch it on or off, and give someone such a role or take it away.

## The app

- **Closing the window:** the first time, CaelisLux asks whether it should keep running. If so, you still get messages, and your friends can reach you. You find it beside the clock: click the icon to open the window, or right-click it to quit. Windows may hide the icon behind the small arrow there.
- **Starting with Windows:** switch it on in the settings under "Window". CaelisLux then starts beside the clock, without its window.
- **New messages:** the button in the taskbar blinks, and the window's title counts them. While the window is closed, the icon beside the clock gets a dot, and Windows shows how many messages are new. It never shows who wrote, or what.
- **Warnings** appear at the top right when something needs your attention, and say what you can do. They go by themselves once it's solved. The ✕ puts one away, and the bell in the title bar brings it back. You get one when:
  - your mailbox doesn't work, or a server has been away for five minutes. Messages from friends aren't lost, they wait on their devices
  - Tor hasn't connected for three minutes, so private chats have to wait
  - this PC seems to be offline
  - the server on your PC can't start, Windows Firewall no longer lets friends in, or its name doesn't work
  - a server needs a newer CaelisLux, or something else answers at its address
  - your changes can't be saved, or your private chats can't be opened
  - less than 1 GB is free on the drive with your private chats
- **Themes:** in the settings under "Look". Choose one of eight, or click a colour to change it: that makes your own theme, and the ready-made one stays as it was. The other shades follow your colours. If a text would be hard to read, CaelisLux makes it a little lighter or darker and tells you. Only you see your theme. "Save as a file" puts it into `Downloads\CaelisLux`, so that a friend can open it.
- **Fonts:** also under "Look", one for the text and one for headings. You can add your own from a file (TTF, OTF, WOFF or WOFF2). For one from [Google Fonts](https://fonts.google.com), choose "Get font" and "Download all" there, and pick the ZIP as it is. CaelisLux itself never connects to Google.
- **Width of the columns:** drag the edge of the channels or of the member list. A double-click on the edge brings back the usual width. CaelisLux remembers it.
- **Settings:** the button next to your name. Under "Chat" you find sounds, "is typing", and whether hidden data such as the place is removed from photos and videos. "Voice" is for your microphone and speakers.

## Backups

**Settings → Account → Make a backup** puts your account, friends, private chats and themes into one file, and the server on this PC too if you want. It lands in `Downloads\CaelisLux`.

- **The file is locked with a password** that you choose, or take the five words that CaelisLux suggests. Nobody can reset it, so write it down or keep it in a password manager.
- **Copy the file to another place,** such as a USB stick. What you write afterwards isn't in it, so make a new one from time to time. The home page reminds you after 90 days.
- **To restore it,** also on a new PC: click **Restore it** where you join a server, or use the settings under "Account". CaelisLux first shows what is in the backup. What was there before isn't deleted, it's kept in `%APPDATA%\CaelisLux`, in a folder that starts with `before-restore`.
- **Use your account on one PC only.** After moving to a new one, don't open it on the old one again.
- **Mailboxes** work again with each friend once you've both been online at the same time. Until then, messages wait on your devices.
- **A server you host** comes along if you include it, and its members come back by themselves. On a new PC, Windows Firewall has to let them through once more: a warning in the corner leads you there. If you set up port forwarding by hand, let it point to the new PC.

A server on Linux makes its own backups, see [SERVER.md](SERVER.md#backups).

## Servers only for calls

Private calls need a server that both of you are on. If you don't want channels and a community for that, make one that does nothing else: click **Host a server** and choose **Only for calls**.

- **It stays out of the list of servers,** for you and for everyone you invite. You find it in the settings under "Servers". There you can leave it, and as its owner manage it or delete it.
- **Nobody is disturbed there.** It has no channels, no messages and no friend requests, and members don't see each other. Your friend gets nothing but the calls with you and with other friends who are on it too. Their own app takes care of that, whatever the server says later.
- **The invite says so.** The card reads "Invite to a server only for calls", and CaelisLux checks whether that's true before it tells the server who your friend is.
- An existing server can change too, as long as nobody else is on it: in its settings under "Overview", with **Only for calls**.

## Updates

When there's a newer CaelisLux, a card in the top right corner tells you. **Update now** downloads it, and CaelisLux closes and opens again by itself. That takes about a minute, a small window shows the progress, and everything stays as it was. While you're in a call, it waits.

The settings have a page for it, **Updates**:

- **Look now** asks at once whether there's a newer version.
- **What's new** shows what came with your version. You also see it once after each update.
- **Last message from us:** now and then, the people who make CaelisLux may send everyone a message. A card in the top right corner tells you, and an important one opens by itself.
- **Look for updates:** CaelisLux asks GitHub every three hours for new versions and messages. Without it, you only hear of them when you click **Look now**.
- **Update automatically:** new versions download by themselves and are installed when you quit CaelisLux. You see that in the taskbar. If you don't want to wait, click **Restart now** on the card.

If you own a server on Linux, the app also tells you when there's a newer version for it. A server on your own PC comes with the app.

## Good to know

- **The host can read the channels.** Everything on the way is encrypted, but channel messages, pictures and files are stored on the server. What people say and show in voice channels isn't stored, but whoever runs the server could listen and watch. The start page says so too. Private chats never go through a server. [Private calls](#private-chats) do, but the host can't listen to them.
- **Hidden data is removed from JPEG, PNG and GIF pictures and MP4, MOV and WebM videos** before they are sent. Other files are sent as they are.
- **Files from others:** CaelisLux never opens or runs a file, and saves one only when you choose "Save".
  - File names can't hide what a file is, and pictures and videos always end like one.
  - It warns about files that can run code, such as programs, scripts and web pages, and asks before it saves one. Files that can harm a PC as soon as their folder is opened, such as shortcuts, aren't saved at all.
  - Windows is told that a saved file comes from the Internet, so it checks programs and opens Office documents in Protected View.
  - **CaelisLux is not a virus scanner.** Nobody can promise that a file is harmless: a document or an archive (`.zip`) can hold something bad too. Open files only from people you trust, and only if you expected them.
- **App and server have versions of their own.** Only the first two numbers have to match: app 1.0.3 works fine with server 1.0.0. So a small update of the app often comes without one for the server. When the app moves on to 1.1, update the server too. Once a server has run with a new version, it can't go back to an older one with the same data.
- **The invite link proves the server.** It holds the server's key, so an app never gives your account or invite to a wrong server.
- **There is no e-mail address and no password.** Your account is a secret on your PC, and every server sees different keys from you. If `account.vault` is lost and you have no [backup](#backups), so is the account.
- **One account, one device.** Linking a second device comes later. A backup moves the account to another PC.
