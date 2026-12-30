/**
 * What's new in each version of the app, the newest first. People see it once after an update, formatted as in
 * rich-text.mjs. Write for someone who has never read about the code: a few points, short and friendly.
 * tools/signing.mjs doesn't let a version out that is missing here. Remove versions once hardly anyone comes from before them.
 */
export const WHATS_NEW = [
  { version: '1.0.2', lead: 'A small update that makes watching screens nicer. Most of it was your idea again.', text: `
## New
- **One click to the screen.** The green symbol beside someone’s name opens the screen they share. The one beside yours shows your own.
- **Mute a screen.** Right-click a shared screen and choose “Mute”. You still hear the person, and “Unmute” brings back the volume from before.
- **Softer to move.** The small picture of a screen lifts when you take it, follows your mouse softly and glides to its place.

## Changed
- **Admins come from roles.** “Make admin” is gone from the menus. In the server settings, under “Roles”, switch on “Administrator” for a role and give it to someone. Whoever is an admin already stays one.

## Fixed
- **Quiet voices are heard.** With “Automatic sensitivity”, some words went missing when someone had a quiet microphone, sat further away or whispered. Now they get through, and keyboards and fans still stay out.
- With “Do not disturb”, you hear again who joins or leaves your voice channel, and who shares a screen. Messages and calls stay silent.
` },
  { version: '1.0.1', lead: 'Our first update, and most of it comes from what you told us. Thank you!', text: `
## New
- **Move the small screen.** Drag the small picture of a shared screen to where you like it. It’s there again next time.
- **Louder screens.** The sound of a shared screen goes up to 200%, and CaelisLux remembers the volume for each person.
- **Deafened, but still watching.** When you deafen yourself, the sound of a shared screen stays on. You can change that in the settings, under “Voice”.
- **Sound on, sound off.** While you share your screen, a click on the speaker above your profile switches the sound of your PC on or off.
- **Copy pictures.** Right-click one and choose “Copy picture”, or press Ctrl+C while you see it large.
- **News from us.** This window shows you what’s new after each update. If there’s something important, we can also send everyone a short message.

## Fixed
- The sound of a shared screen no longer cuts out for a moment every few seconds.
- A profile always shows the right banner.
- During an update, a small window shows the progress, and CaelisLux no longer closes several times.
` },
];
