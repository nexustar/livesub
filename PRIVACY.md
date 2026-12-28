# LiveSub privacy policy

Last updated: 2026-12-05

LiveSub turns speech into captions and translates them. This policy covers
the LiveSub desktop app and the livesub command-line tool.

## What we collect

Nothing. LiveSub has no account, no analytics, no ads and no crash
reporting. The developer receives no data from the app.

## What stays on your computer

- Audio from the microphone or from the sound your computer plays.
- Captions, translations and the caption history.
- Your settings, API keys and downloaded models.

With local speech-to-text (Qwen3-ASR) and local translation, audio and text
never leave your computer.

## What goes to services you choose

If you pick a cloud backend and enter your own API key for it, LiveSub sends
it what that backend needs, directly from your computer:

- Speech-to-text (Qwen Cloud, OpenAI, Gemini): the captured audio.
- Translation (DeepSeek, Anthropic Claude, Google Gemini, or one you add):
  the caption text, and the scene summary and glossary you enter.
- Research: the topic you type, to the search service you pick.

These services handle the data under their own privacy policies and your
agreement with them. LiveSub sends nothing to them unless you choose them.

## Downloads

Speech models are downloaded from Hugging Face and translation models from
Mozilla's servers. These requests carry no personal data, but like any web
request they reveal your IP address to that server.

## Contact

Questions: open an issue at https://github.com/nexustar/livesub/issues.
