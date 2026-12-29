# How CaelisLux protects your chats

Nobody outside this project has checked it yet, so don't trust it with anything that could endanger someone.

**Found a security problem?** Please report it privately: open the **Security** tab of this repository and choose **Report a vulnerability**. Please don't open a public issue for it.

## Channels and private chats

| | Channels on a server | Private chats |
| --- | --- | --- |
| Way | Encrypted from your app to the server | Encrypted from your device to your friend's device, through Tor |
| Who can read it | Everyone on the server who can see the channel, **and its host** | Only you and your friend |
| Where it's stored | On the server | On your device and your friend's device, encrypted. If your friend has a mailbox, also there until they pick it up |
| Who sees your IP address | The host | Nobody but Tor's first relay. Your friend doesn't |

## Private chats

### Adding a friend

1. One of you makes a **one-time code**: 128 random bits, written as 28 letters and numbers or as 12 words. It is the key for this one meeting, so send it over a way you trust. It works once, for up to an hour, while CaelisLux is open.
2. Both apps make the same temporary Tor address and the same key from the code, and meet there. Whoever doesn't know the code can neither find the address nor read anything.
3. Each app first sends a fingerprint of its card and shows the card only after it has received the other fingerprint. The card holds the app's own Tor address, the key it will knock with, and 32 random bytes. It is signed with the key of that Tor address, for this one connection only, so nobody can present someone else's address as their own.
4. From the random bytes of both sides, both apps compute the **friendship key**. It never leaves the two devices, and the code is worthless from now on.

**From a server:** members of a server can add each other without sending a code themselves.

1. Your app makes a temporary key pair (X25519) and asks the server to pass the public half on, together with your request.
2. If the other person accepts, their app makes a one-time code as above, for five minutes. It locks the code with a key made from both halves (X25519, HKDF-SHA-256, AES-256-GCM) and sends it back through the server.
3. Both apps meet through Tor with this code, exactly as above. From then on, the server has nothing to do with it.

If your apps don't find each other, the one that gives up says so through the server, so the other one doesn't wait in vain. Asking again needs no second yes as long as the failed attempt is still shown, but it always gets new keys and a new code.

**When one of you is offline**, the request waits in your app, not on the server, for up to 30 days. Your app sends it when both of you are online. The other app keeps it, so it can be answered later, and the answer waits in the same way. Only who it's about and when is kept, in the encrypted account file. The temporary keys are always made anew.

The host sees that you asked, and what the answer was, but can't read the code. A dishonest host could invent a request in someone's name, or exchange the keys on the way and sit in between. **The safety words show that,** so compare them once, above all when you don't know the host. You can switch requests off in the settings.

**Safety words:** both of you see the same six words, made from both addresses and the friendship key. If someone got hold of the code and sat in between, the words would differ. The fingerprints in step 3 keep that person from trying until they match. Until you have, a card above your chat and your calls shows them. Read them to each other in a call or when you meet, but don't send them as a message: whoever sits in between could change it on the way, while a voice is hard to imitate. The call itself is fine for that. If someone listened in, each of you would read out different words.

### The connection

- Every device has one permanent Tor address (an onion service). It lets in only the devices of friends: each friend has their own key for it, and Tor checks this key before anything reaches CaelisLux.
- Inside, there is a second encryption that doesn't rely on Tor: TLS 1.3 with a key made from the friendship key, and a new key exchange (X25519 together with ML-KEM-768) for every connection. Someone who records everything today and steals a device later can't decrypt the recording. ML-KEM is there for the day when quantum computers can break X25519.
- **CaelisLux never connects to a friend without Tor.** If Tor doesn't work, private chats wait.
- The Tor that comes with CaelisLux is the one from the Tor Project, with its signature checked. It starts only when you have a friend or add one, and for someone you were friends with, as long as one of you can ask again.

### Messages

- A message is saved on your device first. It counts as delivered only when your friend's device says that it has saved it. Until then it waits on your device and is sent when both of you are online.
- Every message has a random number, so one that is sent twice appears once.
- Everything a friend's app sends is checked like something from a stranger: lengths, names, numbers, sizes, and pictures by their contents. Text is only ever shown as text. Files follow the same rules as on servers: nothing opens by itself, programs need a second yes, and harmful file types aren't saved.
- Your friend's app only gets files that you have sent in the chat with this friend.
- Deleting a message for both asks your friend's app to delete it too. A changed app could keep it.
- **Changing a message** works like deleting one: only your own, and your app tells your friend's app until it has confirmed the new text. Your friend sees that you've changed it and when. The earlier text is gone on both devices, unless their app is a changed one.
- **Searching** happens on your device only. Your chats are decrypted for it in memory, and nothing about it is stored.

### The mailbox: messages for a friend who is offline

You can have a mailbox on a server that offers it (a "holding server"). When you're offline, your friends' apps leave their messages there, and your app picks them up. It's off until you choose it, and nobody needs one.

**Getting it:**

1. A member's app gets a ticket from the server. It works once, for ten minutes. Without being a member, an invite link does the same.
2. Your app connects to the server through Tor, checks the server's key as always, and opens the mailbox with 32 random bytes that only your app has. The server stores only their hash.
3. Every friend gets an access key of their own. Your app tells it to them over the connection above, never through the server. When you remove a friend, their access ends, and what they left there is deleted.

**The encryption** is the **Double Ratchet**, as published by Signal, because the connection above has keys only while both of you are online:

- While you're both online, your devices agree on a fresh start: 32 random bytes from each side and an X25519 key, sent over the connection above and mixed with the friendship key (HKDF-SHA-256). So this start is protected against quantum computers as well. They do this again once it's more than a day old.
- From there, every letter has its own key (HMAC-SHA-256, then HKDF-SHA-256 and AES-256-GCM), which both devices delete after use. Every answer brings a new X25519 exchange in. So someone who steals the keys of today can't open the letters of yesterday, and is locked out again after the next answers.
- The numbers that the Double Ratchet needs, such as how many letters came before, are encrypted too.
- A file has a random-looking key of its own, which is inside the letter. Its pieces of 64 KB are encrypted with AES-256-GCM. Files of more than 10 MB aren't left there. They wait until you're both online.
- Letters and the last piece of a file are filled up to 1, 2, 4, 8, 16, 32 or 64 KB, so their size doesn't tell how much you've written.

**Nothing gets lost there:** the mailbox is only a second way. Your message stays on your device as "not delivered" until your friend's device confirms that it's saved, directly or with a letter back. If the server loses it, or it isn't picked up within 30 days, your app sends it again.

**What the host can see:** that a mailbox exists, how many friends have access to it (as random numbers), when letters come and are picked up, whether something is a letter or a piece of a file, and the rounded size. The host can't read anything and doesn't see your IP address there, because all of this goes through Tor. The server doesn't note whose mailbox it is. But a host who watches closely could guess it from the times: when a member asks for a ticket, a mailbox appears a moment later, and both come online at the same times. If you don't want that, choose a server where you aren't a member. A dishonest host can delete letters, or keep them, but not change them or write some of their own.

**Limits:** 50 MB for each mailbox, of which one friend can use half. The server deletes letters after 30 days, and a mailbox after 90 days without a visit.

### Removing a friend

Removing someone ends the friendship, and nothing else. Both of you can ask to be friends again.

- You leave each other's lists and can't write to each other. The chat stays on both devices, to read, until each of you deletes it. Messages that hadn't arrived yet are marked as not sent. Access to each other's mailboxes ends.
- **Their app is told**, so they don't wait in vain. If you're both online, that takes a moment. Otherwise your app tells it the next time you're both online, for up to 90 days.
- **Asking again:** both devices keep the keys for each other as long as the chat is there. So "Add again" works without a new code: your app asks theirs directly through Tor, and they can accept or decline. After a no, you can ask again at any time. Whoever doesn't want that can block you.
- After it has started, your app looks once whether there is news from someone you were friends with. On such a connection, the apps say only that the friendship has ended, that someone asks, and what the answer is. Your app shows you as offline and gives nothing else out: no profile, no status, no messages, no files.
- **The price:** as long as the keys are there, someone you removed could find out with a changed app when your device is online. Delete the chat or block them, and your app tells theirs that the keys no longer count, and then forgets them. After that, only a new code or a request over a server helps.

### Blocking someone

Blocking is for people you don't want to hear from.

- **A friend you block** is removed as above, but your app deletes the keys for them. They can't reach your device or ask you again, also not with a new code that they got from somewhere: your app recognises their Tor address and refuses.
- **On a server,** your app hides their messages from you, makes no sound for them, doesn't show that they type, and ignores their friend requests. They get no answer, just as if you hadn't looked yet.
- **They aren't told.** Their app says at most that you're no longer friends, as after any removal. They could guess it.
- **What it doesn't do:** on a server, they still see you, your profile and what you write. The server isn't told about your block, so it can't change that. Only the host, admins and people with a role for it can keep someone out.
- **It counts for the account.** Every server gets different keys from people, so your app knows a friend on a server only if you became friends there. Otherwise, block them there too. A new account isn't blocked.
- The list of people you've blocked is only in your encrypted account file, with their names, Tor addresses, and numbers on servers. You find it in the settings under "Private chats".

### Calls with a friend

You can call a friend from your private chat and show each other your screens. Tor is too slow for that, so a call goes another way than your messages: **through a server that both of you are on. It passes everything on, but only your two devices can decrypt it.** That's more than a voice channel offers, where the host could listen.

| | Who knows it |
| --- | --- |
| What you say, show or play | Only the two of you |
| That the two of you are in a call, since when, and through which IP addresses | The host of the server |
| When one of you speaks or shows a screen, and how much moves on it | The host, by the amount of data |
| Anything at all about your call | No other member, admins included. CaelisLux shows it to nobody and doesn't write it down on the server |

**Ringing** goes through your private chat, over Tor. Your app makes 32 random bytes for every call, the key of this one call, and sends them along. So a call is as safe as the chat it comes from, and the [safety words](#adding-a-friend) count for it, too. The server never gets this key.

- Only friends can call you, and only when both of you are online. Whoever looks offline can't be called.
- With "Do not disturb", you see a call, but nothing rings. A friend who calls again and again doesn't ring any more after a few times. Block someone to hear nothing from them at all.
- When CaelisLux's window is closed, a Windows notification says that a friend is calling, but not who.

**Your microphone** stays off until the call is accepted, also if it was you who called. Accepting always takes a click. If both of you call each other at the same moment, both have clicked, so the call begins. For everything else, the same rules count as [in voice channels](#voice-channels).

**Finding the server.** The apps have to find out which servers you have in common, but not which other ones each of you is on. So the one who calls doesn't send a list of names: it sends a mark for each server, made from the server's fingerprint and the key of the call (HMAC-SHA-256). The other app makes the same marks for its own servers and answers with one that fits. Only someone who already knows a server, from an invite link for example, could recognise its mark. How many servers the caller is on stays visible.

**The encryption.** From the key of the call, both devices compute a key for each direction, one for sound and one for screens, and the name of the room on the server (HKDF-SHA-256). Every piece is encrypted with AES-256-GCM and has a number that is never used twice.

- A piece that was changed, repeated or comes from another call is thrown away.
- The keys are only in the memory of the two apps and are gone after the call. Someone who records everything on the way and steals a device later can't decrypt it, because the private chat already has this property.
- **The size of the pieces says nothing about what you say.** Otherwise, one could guess some words from it. So your voice is sent at an even rate, and every piece is filled up to the same size. When you're silent or muted, nothing is sent, as in voice channels.
- Pictures of a screen aren't filled up. From their sizes, the host could tell a film from a text, but not what is in it. The server also sees the time of each picture and which ones can be left out, because it has to do that for a slow line.

**What the server checks:** that both of you are members, that its host allows calls, that there are never more than two people in one call, and the same limits for sizes and amounts as in voice channels. The room has a name that nobody can guess (128 random bits). The host can switch calls off for the whole server, and then those that are going on end.

**What stays:** each of your devices notes in the chat that there was a call, who called, and how long it was. That stays on your device like a message, and nobody else gets it. Nothing in CaelisLux records what was said or shown.

**When it ends:** when one of you hangs up, closes CaelisLux, or removes the other one. If the connection is lost, the apps try to come back into the call for up to a minute. Your friend doesn't learn your IP address: the apps never connect to each other.

### Servers that are only for calls

Calls need a server that both of you are on, but not everyone wants another server in their list for that, with channels and strangers. So a server can be **only for calls**. The owner decides that when they make it, and later only while nobody else is on it.

**What you can rely on, whatever the host's program does,** because your own app takes care of it:

- **It stays out of your list of servers.** Your app remembers what the server was when you joined. If it says something else later, that changes nothing for you: your app shows no channels, no messages, no pictures and no requests from it, and makes no sound for it. You find it in the settings, under "Servers", and can leave it there.
- **The invite has to be true.** The link says that a server is only for calls, and so does the server in its first answer, before your app has said who you are. If only the link says so, your app stops there. The host then knows your IP address, but neither your name nor your account.
- **Your profile stays with you.** Such a server gets your name and your username, and no pictures and no text about you.

**What the server's own program does,** if the host hasn't changed it:

- It has no channels, takes no messages and no files, and passes on no friend requests.
- Members don't learn who else is there. You see yourself and whoever runs the server, but not when they are online. The owner sees everyone with name, username and ID, and who is online, and can kick or ban people and let them in one by one.
- For calls, everything above counts: nobody there can listen in. The host sees who is in a call with whom, when, and your IP addresses.

Such a server can offer mailboxes, too. One without the promise above can't become a server only for calls while others are on it, and the other way round.

### What is stored on your device

Everything is in `%APPDATA%\CaelisLux`:

| File | Contents |
| --- | --- |
| `account.vault` | Your keys, profile, servers and friends. AES-256-GCM, with a key that Windows locks for your Windows user |
| `private\…\chats.db` | Messages, and the present keys for letters. Each one is encrypted on its own with AES-256-GCM, with a key from `account.vault` |
| `private\…\files\` | Pictures and files, each with its own key, under random names |
| `tor\` | What Tor needs to connect. No keys of yours |
| `before-restore-…\` | What was there before you restored a backup, stored the same way. CaelisLux doesn't use it any more, and you can delete it |
| `look\` | Your themes and fonts. Not encrypted, because the window needs the colours before your account is open |

Notifications: Windows keeps them for a while in a file that isn't encrypted. So they only say how many messages are new, that someone wants to be your friend, or that a friend is calling, never who or what.

**Themes and fonts:** they stay on your PC, and no server or friend learns about them. CaelisLux doesn't connect to Google Fonts or any other website for them.

- A theme file holds a name and colours. Anything else in it is ignored, and texts stay readable whatever the colours are.
- A font file is more complicated, and a harmful one could try to use a mistake in the program that draws it. CaelisLux takes only complete font files. Then the browser inside checks every part again before it draws a letter, in a process that can't reach your files. Still, only add fonts from places you trust. Friends and servers can't send you one that gets used by itself.
- Some fonts make different letters look alike. Codes and invite links always keep the usual font.

Someone who copies these files can see how many messages and files there are, their sizes and roughly when they came. They can't read them or see who your friends are. Someone who uses your PC as you, or a harmful program running as you, can read everything that you can read.

## Voice channels

A server can have voice channels. They follow the same rule as its other channels: **the way to the server is encrypted, and its host could listen.** For something that nobody else should hear, a voice channel isn't the right place, also not one with a password or a private channel. [Call your friend](#calls-with-a-friend) instead: the host can't listen to that.

**The way.** Your voice goes to the server over a connection of its own, next to the one for messages. It uses the same port, TLS 1.3, and the same check of the server's key before anything is sent. The app opens it with a ticket that it got over the first connection: 16 random bytes that work once, for 20 seconds, for you and this one channel. The server passes every piece of sound on to the others in the channel. It doesn't store any of it, and nothing in CaelisLux records.

**Who hears you:** everyone in the channel, and only those who can see it can come in. You always see who is there. When someone can't see the channel any more, is kicked or banned, or their connection for messages ends, they are out at once. The others in the channel don't learn your IP address, because no app ever connects to another one.

**Your microphone** is off until you join a voice channel or test it in the settings, and goes off when you leave. Joining always takes a click: opening a server, a start or a message never does it. If the connection is lost, the app comes back into the channel by itself for up to a minute. After that, it takes a click again. If CaelisLux keeps running without its window, a talk goes on as well. The icon beside the clock says so and can end it, and Windows shows that the microphone is in use.

- When you're muted, the app sends nothing at all. The same goes for pauses while you aren't speaking. The server and the others can see from that when someone speaks.
- The window of the app may only use the microphone, never a camera, and only its own page may. Your screen has rules of its own, see below.
- If you look offline, the others still see you in a voice channel. The app says so and asks first.
- The microphone and speakers you chose are kept in the encrypted account file, by their names. So is how loud you made someone.

**Taking out noise and finding speech** happens on your PC, and nothing you say goes anywhere for it. RNNoise does this, a small open-source program by Xiph and Mozilla that is a part of the app.

- It's a WebAssembly module: it can only compute, and gets no way to files, the network or the rest of the app. It runs in a thread of its own inside the sandbox of the browser engine. Only that thread may run such a module, the page itself may not.
- It isn't downloaded while the app runs. Where it comes from is in `app/licences/rnnoise.txt`, and a test checks that it's still the same file.
- What counts as speech is a good guess, not a promise. Voices in the background, a TV for example, are speech too. Mute yourself if something must not be heard.

**What the server checks:** that you can see the channel and may talk there, at every piece of sound; that you weren't muted for everyone; how big the pieces are, how many come per second (a bit more than speech needs), and how many people are in the channel (up to 25). Whoever can't receive fast enough misses some pieces, and nobody else waits for them.

**What your app checks:** sound comes from other people, so the browser engine (Chromium), which runs in its sandbox, turns it into sound, and nothing else in CaelisLux reads it. Pieces of the wrong size are thrown away, and there is a limit to how loud all voices together can get.

### Sharing your screen

Someone in a voice channel can show the others a window or a whole screen. The same rule counts here: **the way to the server is encrypted, and its host could watch.**

**It never starts by itself.** You choose a window or a screen, and that takes a click every time. The app then shows that you're sharing, wherever you are in it, and so does the icon beside the clock. It ends when you stop it, leave the channel, close that window, or quit. After a lost connection, it goes on only as long as the talk does.

- A whole screen shows everything on it, also messages that pop up. With a window, the others see only that window.
- The sound of your PC is only sent if you switch that on. Then it's everything you hear, of all programs, except for CaelisLux itself. You can switch it off and on while you share. While it's off, silence takes its place on your PC, before anything is packed or sent, much like a muted microphone.
- The list of windows with their small pictures is made when you open it, and is gone when you close it. It never leaves your PC.
- The part of the app that can capture a screen isn't the page. The page gets only what you've just chosen from this list, only while you're in a voice channel, and only after a click.

**Who can watch:** everyone who is in the voice channel. The picture is only sent to those who open it, and you see who that is. While nobody watches, your PC sends nothing. People who weren't in the channel can't see anything later, because nothing is stored: neither the server nor the app records. A person who watches could still record their own screen, as with everything else you show.

**The way.** Whoever shares and everyone who watches has one more connection to the server, next to those for messages and for sound. So a large picture can't hold up the voices. It needs a ticket too, which the server gives only to someone who is in the channel. If you leave it, are kicked, or lose the right to share, the connection ends at once.

**What the server checks:** that you may share there (a permission like the one for talking, and nobody can share where they can't talk); that you weren't muted for everyone; how big the pictures are, how many come, and how many bytes per second; and how many people share at the same time. People with "Mute and disconnect" can stop someone's screen. The host can set how much of the server's upload all shared screens may use together. The server doesn't look into the pictures.

**What your app checks:** pictures come from other people. The browser engine decodes them inside its sandbox, as with a video on a website, partly with the graphics card. The app names the format itself and takes it from a short list, not from what the other person sends. Pieces that are too big or make no sense are thrown away. You can't open the screen of someone you've blocked.

### Shortcuts

You can choose keys that mute you, for example, also while another program is in front. None are set at first.

- **CaelisLux never reads what you type.** It only learns when exactly the keys that you chose are pressed. For most of them, it tells Windows which ones count, and Windows tells it when they're pressed. This is the usual way in Windows. CaelisLux doesn't reach into other programs or games.
- They only count while you're in a voice channel, except for the one that opens CaelisLux. While they count, other programs don't get these keys. That's why keys for copying or closing windows can't be chosen.
- **Keys that you also type with**, such as Shift + }, go another way, because you still have to be able to type them. The small program below asks about them, and takes nothing away from other programs. So typing them somewhere else counts as the shortcut too. In CaelisLux itself, they don't count while you write. The shortcut that opens CaelisLux can't have such keys, because it works all the time, and the small program doesn't run all the time.
- No shortcut can start sharing your screen or join a channel. The one for your screen only opens the window where you choose, or ends sharing.
- They are kept in the encrypted account file.

**Push to talk** needs a bit more, because Windows doesn't tell when a shortcut is let go. So a small program of CaelisLux (`push-to-talk.exe`) asks Windows about a hundred times a second whether your key is down.

- It asks only about this key and those of your shortcuts that you also type with. For these it also has to know whether Ctrl, Alt, Shift or the Windows key is down at the same time. It never learns about another key. It passes on "down" and "up", nothing else.
- It runs only while you're in a voice channel and have chosen such keys. It ends when you leave, and together with CaelisLux.
- Its source is a single page in `tools/push-to-talk`. The setup is built with it, using the compiler that is a part of Windows.
- While you don't hold the key, the app sends nothing at all, as if you were muted, and nothing from the moment before you press it either. After you let go, it goes on for a fifth of a second, so the end of a word isn't cut off. If the small program stops, the key counts as let go.
- If you've chosen a letter, it doesn't count while you write in CaelisLux.

## Backups

"Make a backup" in the settings puts everything that makes up your CaelisLux into one file:

- your account: its keys, your profile, your servers and your friends
- your private chats with their pictures and files
- your themes and fonts
- if you want, the server that you host on this PC

**Whoever has this file and its password is you.** They can read all of it and write as you, and nobody can lock them out again. So the password matters, and it's good to keep both apart.

**The encryption:** the password becomes a key with scrypt (N = 131072, r = 8, p = 1, 16 random bytes as salt). That takes about 128 MB of memory and a moment for every guess, so trying many passwords is slow. Everything is encrypted with AES-256-GCM in pieces of 1 MB. Each piece has its number, the last one is marked as the last, and all are tied to the start of the file. So a file that was changed, shortened or put together from others is refused. Without the password, people only see that it's a CaelisLux backup, how big it is and when it was made.

- A password needs at least 10 characters. "Suggest one" picks five random words out of 2048. Nobody can reset it.
- The file is written to `Downloads\CaelisLux` and isn't sent anywhere. When it's finished, CaelisLux reads it once from start to end, to be sure that it can be opened.

**What isn't in it:** the present keys for letters in mailboxes. Each of them may be used only once, and then it's deleted. An older state from a backup would use some of them again, which would weaken the encryption, and a stolen backup could open letters that are still waiting. So after a restore, you and each friend agree on new keys as soon as you're both online. Letters that wait in your mailbox at that time can't be opened any more. Your friend's app still has those messages and sends them again.

**Restoring one:**

- Nothing is replaced before the whole file has been read and checked. Only files with names from a fixed list are taken, so a prepared file can't write to other places on your PC. The databases inside are checked too, and may not contain commands of their own.
- What was there before isn't deleted. It moves into a folder of its own, `before-restore-…`, in `%APPDATA%\CaelisLux`.
- The account is encrypted for your Windows user before it's stored.
- **Only restore backups that you've made yourself.** Whoever made one knows the keys inside and can read along.
- **Use your account on one PC only.** Two with the same keys would get in each other's way: friends would reach sometimes one and sometimes the other.

**Servers on Linux:** their setup makes the same kind of file, only for the server: its key, accounts, channels, messages, pictures and files, and its settings with the token of its name. The mailboxes stay out. Whoever has it and its password can pretend to be the server and read everything on it. The setup suggests a password of 16 random letters and digits. While it works, only the server's own user and root can read the copies, and they are gone afterwards. Restoring checks everything first, like the app does, and keeps what was there before in `data/before-restore-…`, until the host deletes it.

## Links in messages

- **Nothing opens by itself.** A click shows the whole address first, with the name of the site in bold, and asks. Only then does it open in your browser, never inside CaelisLux.
- **Trusted websites** (since 1.0.0-pre.2) are the exception that you make yourself: links to them open with one click. You choose them in that question or in the settings, nobody else can, and the list stays on your PC.
  - **Only the exact name counts,** with or without "www.". If you trust `tiktok.com`, a link to `tiktok.com.example.org` or `tikt0k.com` still asks, and so does `vm.tiktok.com` until you trust that one, too. On many sites, everyone can have a name of their own in front of the usual one, so CaelisLux never trusts all of them at once.
  - **Some links always ask,** and you can't trust them: names with letters from other alphabets, addresses in your own network, addresses that are only numbers or have a port, and `http` without the s, because someone on the way could change such a page.
  - **A trusted site can send you on to another one,** and it shows what other people put there. So trust the ones you know, and not those where anybody can make a link that leads elsewhere.
- **You see where it really leads,** as a browser reads it. If the name of a site has letters from other alphabets that could make a fake one look real, CaelisLux warns you and shows the real name. An address with something in front of an @, such as `https://bank.example@other.example`, leads to another site than it seems, so it isn't a link at all.
- **Only websites:** `http` and `https`. No link starts another program or opens a file.
- **A link to your own network,** such as your router, gets a different question, because opening such an address can change a device's settings.
- **There are no previews.** CaelisLux never contacts a site by itself, so nobody learns your IP address by sending you a link.
- **Invite links** become a card. Your app draws it from the link alone. The name on it, the date and "only for calls" stand in the link itself, so they are what the one who made the link says. They can be wrong, like any message. Only if you're on that server already, the card shows what your app knows about it. "Join" first asks, with the address it leads to and what the host learns about you, and only then does your app connect.
- **How many members a server has and how many are online** stands on that card too. For this, your app asks the server through Tor, without saying who you are. So the host doesn't see your IP address. They do see that someone looks at this invite and when, because your app shows its code. If they made the link only for you, they know that it's you. Your app asks only for an invite that is on your screen, at most every five minutes, and only when Tor is running for your private chats anyway. It doesn't ask while you look offline, when the server can only be reached from inside a home network, or when the server is only for calls. The numbers are what the server says, and whoever looks offline doesn't count as online.
- **The site you open sees your IP address,** also when the link comes from a private chat: your browser doesn't go through Tor. A friend, or someone in a channel, could send you a link to their own site to find it out. In private chats, the question says so. For a site you trust, there is no question, but such a site doesn't belong to the friend who sent you the link.
- CaelisLux doesn't check whether a website is harmless.

## Looking offline

On servers, "Look offline" is a courtesy between people. For your friends, your app really is offline.

- **On servers,** you are shown as offline to all members, admins included. The server passes on neither your coming and going nor your typing, and answers friend requests to you as if you weren't there. Your app says it while it signs in, so you don't appear for a moment either.
- **For your friends,** your app closes its connections, takes its Tor address down and connects to nobody. So there are no calls either. One that is already going on isn't cut off, and that friend knows that you're there. To their apps, that is the same as if you had closed CaelisLux, whatever version they have, and also if someone has changed theirs. In return, you can't see which of your friends are online.
- **Private messages** go through the mailboxes, both ways. Your app keeps emptying yours. What it can't leave in a mailbox waits on your device until you stop looking offline: messages for friends without one, files over 10 MB, and everything that needs both apps, such as ending a friendship or asking to be friends again. Without a mailbox of your own, messages from friends wait on their devices.
- **That a message has arrived** stays on your device until you write to that friend or stop looking offline. Until then, they read "In your mailbox", as if you hadn't been there. The confirmation then goes along with your message. Until then, it's in the account file.
- **Adding a friend** needs both apps. If you do it while you look offline, that one connection stays for half a minute, so that both can agree on keys for letters and tell each other about their mailboxes. If Tor is slow and that takes longer, it stays for up to three minutes. Then your app goes offline for them too.
- **What others still notice:** that you write, change or delete one of your messages, or react to a request. On servers also that you change your profile. Friends get the new one later.
- **Who could find out:** the host of a server, because your app is connected to it. The host of your mailbox sees when something is picked up, but not whose mailbox it is, see [the mailbox](#the-mailbox-messages-for-a-friend-who-is-offline). A friend with a changed app who fills up their share of your mailbox on purpose would notice that there is room again.

## Updates

The desktop app can update itself. Everything about it is on GitHub, in the releases of CaelisLux.

- **What GitHub learns:** the app asks for the list of versions shortly after its start, and then every three hours. As with every website, GitHub sees your IP address. The question is the same for everyone and doesn't say who you are or which version you have. "Look for updates" in the settings switches it off.
- **Every update is signed.** The list names the newest version, with the size and the SHA-256 of its setup file, and carries a signature (Ed25519). The app has the public key and ignores any list without the right signature. The private key isn't on GitHub, and it's encrypted with a password. So someone who takes over the GitHub account, or sits between you and GitHub, still can't give you a program of their own. All they could do is hide that there is an update.
- **The setup file is checked twice:** after the download, and once more right before it starts. If a single byte is different, it's deleted.
- **Only forward:** a list with an older version changes nothing, even if its signature is right. So nobody can bring you back to a version with a known mistake.
- **Only from GitHub:** the app follows the way to the file only over HTTPS, and only to github.com and githubusercontent.com. It never takes in more bytes than the list says.
- **You decide.** At first, nothing is downloaded before you click "Update now". With "Update automatically", CaelisLux downloads new versions by itself and installs them when you quit, or when you click "Restart now". Neither begins while you're in a call or a voice channel.
- The page can only say "install the update". It can't choose a file or an address.
- The browser version and trials with another account file never look for updates.

### Messages from us

The people who make CaelisLux can send a message to everyone, for example to warn about something. The messages stand in the signed list of versions.

- **Only with the key:** the signature covers them too. Without the private key, nobody can write one, not even someone who takes over the GitHub account. No server and no friend can make a message look like one of ours.
- **The same for everyone:** the app only reads the list, as it does anyway. We can't write to single people, and we don't learn who has read a message. What you've read is kept in your account file.
- **Only text:** a message can have headings, lists and links, but no pictures and no code. Nothing in it is loaded, and links ask you first, as in chats.
- We never ask for your keys, a backup or a password in a message.
- With "Look for updates" switched off, no messages come either.

If you own a server on Linux, the same list tells your app when there is a newer version for it. The app only shows that. It never changes the server.

**What this doesn't cover:** the first setup file, which you download yourself, and someone who has both the private key and its password.

## What this doesn't protect

- **Your friend can keep and pass on** what you send. Your friend also sees your profile, your status, and when you are online, unless you look offline.
- **A removed friend** learns that you removed them, and can ask you again, see above. Someone you blocked can't. They still know your Tor address, though, and with special tools could find out whether you are online. A changed app could also refuse to confirm that it's over. Then it can still see for up to 90 days when your device is there, and nothing else.
- **If your friend's PC is taken over**, your chat with them can be read there.
- **Tor hides who you talk to**, not that you use Tor. Your Internet provider can see that. There are no bridges for networks that block Tor yet.
- **If you lose your device or your Windows user** and have no backup, your account and your private chats are gone.
- **Whoever gets a backup and its password** can read everything in it and act as you, see above.
- **The setup file isn't signed for Windows** yet, so Windows can't tell who made the one that you download first. Updates have a signature of their own, see [Updates](#updates).

## Servers

- The invite link contains the fingerprint of the server's key. The app checks it before it sends anything, so a fake server gets neither your account nor the invite code.
- The link also has the server's name, until when it works, and whether the server is only for calls. Whoever gets the link can read that, like the addresses in it. The server decides what really counts.
- Invite links for the Internet contain the address of the host's home network, as a name and as a number. Members' apps connect straight to it, so give links only to people you trust.
- **Versions:** app and server tell each other which version they are, for example so that you can see in the settings of a server which of the two is older. A server says it to every app that connects, also before someone signs in. It's only what the other side says of itself: the app shows it if it's three plain numbers, and nothing that protects you depends on it.
- The server knows the status you've chosen, such as "Do not disturb", while you're connected. It keeps it only in its memory and tells it to the members.
- **Your ID on a server** is a random number that the server picks. It isn't made from your keys, and every server picks its own, so nobody can tell by it that you are the same person on two servers.
- **Usernames** can change, but not to pose as someone else: a server keeps the last five of everyone reserved, also after they leave, and lets each person change theirs once a day. Bans, messages and rights never depend on a username. They hold on the account key.
- **What admins learn about you**: your last 20 earlier names and your last five usernames on this server, who invited you, and who else came with the same link. The server keeps this after you leave, like your name and your old messages. Other members don't see it.
- **A ban** counts for the account, not for the name. It holds when someone takes another name, leaves first, or gets another invite link. Nobody can stop a person from making a new account, though. Such an account gets a new ID and needs an invite link that works, so removing the open links, which the window for a ban offers, is the best protection.
- Muting a server, not showing that you type, and declining friend requests are only stored on your device. The server isn't told about the choice itself.
- Members' apps also get the server's present addresses at every sign-in, so they find it after a move. A host could name any address there, just as in an invite link. The app gives nothing away to a wrong server, and keeps trying the one that worked first.
- With a name from freemyip.com or DuckDNS, the server tells that service its address every five minutes, over HTTPS. The token for that lies in a file that only root can read. The service, or someone who has the token, could lead the name elsewhere. The apps would notice that it isn't your server and give it neither an account nor an invite code, but they couldn't reach yours by that name.
- With `open-port`, the server asks the router to open its one port (UPnP), and nothing else. It never touches rules that others have made. The port closes when the server stops, or within the hour if it can't say goodbye. Only answers from the home network count, and only ones that lead back to the device that sent them.
- Every server gets different keys from you, so hosts can't tell from the keys that you are the same person.
- Hosts can read everything in their channels. Choose hosts you trust.
- **Changing a message**: only the one who wrote it can, not even the owner. The server replaces the text and doesn't keep the old one, and everyone sees that it was changed. Backups from before still have it.
- **Searching a server** happens there, so the host's program learns what you look for. It doesn't write it down.
- **Letting people in one by one**: if the owner or an admin switches this on, an invite link is only a request. Until someone says yes, the person sees nothing but the server's name and how many members it has and are online: no channels, no members, no messages, and no files. The server keeps their account's public key, name and username, when they asked and with whose link, and shows the owner and admins all but the key. Whoever takes the request back is forgotten at once, and so is a no after 30 days. The host's own link, which makes someone the owner, needs no yes. A mailbox doesn't either, because nobody becomes a member with it.
- **Everything a server sends is checked,** like something from a stranger. If it can't be right, the app ends the connection and tries again later, and everything else goes on.
- **Roles** decide who can see a channel and what they can do there. The server checks this for every message, file, search and piece of news. An app never gets anything from a channel that its owner can't see, not even that it exists.
  - **What can be decided**: seeing a channel, writing there, sending pictures and files, and deleting what others wrote. Each can be a yes or a no, for everyone and for every role, in a category and in each of its channels. It can also stay open there ("/" in the app). For the whole server, everyone and every role have a list of what they allow.
  - **How it's decided:** the channel counts first. There, one yes from someone's roles is enough, then a no from one of them counts, and then what is set for everyone. Only if the channel says nothing about it, the category is asked in the same way. If that says nothing either, it counts what is allowed on the whole server, for everyone or for one of someone's roles. On a new server, everyone can see, write and send files, but not delete what others wrote. A role can only add something there, not forbid it. So a no for everyone in a channel also counts for a role with a yes in the category. Whoever can't see a channel can't do anything there, and whoever can't write can't send files either.
  - **The owner and admins see all channels and can do everything there,** and the host's program holds everything anyway. Roles don't hide anything from them.
  - **Only the owner and admins decide what counts on the whole server.** A private channel or category stays closed for a role that can see channels in general, until it gets a yes there.
  - **A role can let its people manage channels**. They see all channels, too, and can create, change and delete channels and categories, and decide what each role can do there. They can't make roles, give them to anyone, or change the server. Only the owner and admins give roles, so nobody gets this right without them.
  - Everyone on a server sees which roles there are, who has them, and which ones are for managing channels or for inviting, removing or banning people. A channel for few people has a lock, so those in it know that not everyone can read along.
  - Whoever gets into a channel later also sees what was written there before. If a change lets more people into a channel because it moves to another category, the app asks first.
  - Whoever loses access gets nothing more from the channel. What their device has already shown or saved stays with them.
  - When a role is deleted, what only that role opened stays closed for everyone except those who see everything. Deleting a category doesn't open its channels either: they get its settings where they have none. In rare cases, that closes something, when a no in the channel and a yes in the category were meant for different roles.
  - A no ends with its role. When the role is deleted or taken away, its people can do again what everyone can. Whoever leaves the server loses all roles, and comes back without them. To keep someone out, ban them.
  - The messages of a server share one row of numbers. From the gaps, a curious member could tell that something was written elsewhere, but not where, by whom or what.
  - **A role can let its people invite, kick or ban others**. These are three separate rights, for the whole server, and only the owner and admins decide them. In the app, they are called "Invite people", "Kick members" and "Ban members". For everyone, only inviting can be switched on.
    - **Who is safe from them:** the owner, admins, and everyone with a role for kicking or banning people, for managing channels, or for everything. Only the owner and admins can kick or ban those, and only the owner admins. With a role, someone can kick or ban ten people in a row, and then one a minute. The host's program writes down who kicked whom.
    - **Muting in voice channels** is one more of these rights, called "Mute and disconnect". The same people are safe from it, and whoever has it is safe from the others, too. Someone who was muted for everyone stays muted in all voice channels of the server, also after leaving and coming back, until someone lets them talk again.
    - **Invite links:** with a role, someone sees and removes only the links they made, and can have five open at a time. The last ten places for links are kept for the owner and admins. If new people have to be let in, that's still up to the owner and admins.
    - **A link ends with the right to make it.** When someone leaves, is removed or banned, or may not invite people any more, their open links are deleted. That also counts for admins. So nobody comes back with a link they made before.
    - **Banning** includes the list of banned people and lifting a ban. It can end the link that the person came with. It deletes their messages only in channels where whoever bans them can delete what others wrote. Earlier names and who invited someone stay for the owner and admins only.
  - **A role can make its people administrators**. They can do everything that admins can, also with an older app: see every channel, delete messages, kick and ban members, make and give other roles, and change the server's name and picture. The app warns before that is switched on.
    - **Only the owner decides that.** Nobody else can switch it on or off for a role, delete such a role, or give it to someone or take it away. So admins can't make more admins, and can't remove each other, with a role either. For everyone, it can't be switched on.
    - Like other admins, they can't touch the owner or another admin, delete the server, or decide about mailboxes.
    - It ends with the role. Then the invite links they made stop working too, unless they may still invite people.
  - Roles give no other rights.
  - Only those who can manage channels learn the settings of a channel, and what everyone and each role can do on the whole server. The others learn what they can do there themselves, and whether everyone can see it.
- **The server's picture** is stored on the server like any other file, so the host and all members see it. Only the owner and admins can change it. Hidden data, such as the place, is removed before it's sent. Your app checks that it really is a picture, and keeps a small one in your encrypted account file, so that the server has its picture without a connection too.

### A server on your own Windows PC

"Host a server" in the app starts the same server program as on Linux. What is special about it:

- **It's a separate program with few rights.** People from the Internet talk to it, so it doesn't run inside the part of CaelisLux that holds your keys. It gets no keys, no passwords and no list of your friends. Node's permission system lets it read only its own program files and its own folder, write only into that folder, and start no other programs. If someone found a mistake in the server, they still couldn't simply read your documents or your account. This is a second wall, not a perfect one: the database inside the server can open files past it, and the network isn't limited.
- **Nobody gets in before you say so.** After you've made a server, it listens only on your own PC (127.0.0.1). "Let friends in" changes that.
- **Windows Firewall:** CaelisLux adds one rule: incoming connections over TCP, ports 47480 to 47489, only for the Node.js that belongs to CaelisLux. Windows asks for your permission first. CaelisLux itself never runs as administrator, only that one short command does. The rule comes before the server listens to the network. Without it, the server stays on your own PC. CaelisLux leaves other rules alone. If one of them blocks its server, it asks before it switches that one off. The rule stays when you delete the server or CaelisLux. Without a program behind it, it opens nothing. You can delete it in Windows' firewall settings, where it's called "CaelisLux server".
- **The router** is asked to open one port, as described above, and only while the server runs.
- **The check whether friends can get in** goes out through Tor and comes back in from the Internet. So no website learns that you run a server. It only looks whether the server at your address shows the right certificate.
- **The token** for a name from freemyip.com or DuckDNS is in your encrypted account file. The server program never gets it.
- **What the server stores isn't encrypted on your PC.** Channels, pictures and files are in `%APPDATA%\CaelisLux\server`. They're as safe there as your other files. As the host, you could read them anyway.
- **People who join can find out your home's IP address,** and so can everyone who gets an invite link. It tells roughly where you live, and someone could flood your connection. Give links only to people you trust.
