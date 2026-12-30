/**
 * What's new in each version of the app, the newest first. People see it once after an update, formatted as in
 * rich-text.mjs. Write for someone who has never read about the code: a few points, short and friendly.
 * tools/signing.mjs doesn't let a version out that is missing here. Remove versions once hardly anyone comes from before them.
 */
export const WHATS_NEW = [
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
