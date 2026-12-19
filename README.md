# CheckerDrop

A Tampermonkey script that watches Stake's public Telegram channel for bonus drop codes, alerts you, and can claim them in a background tab.

## Install

1. Install Tampermonkey in your browser.
2. Open [this link](https://raw.githubusercontent.com/Acund-git/CheckerDrop/main/checkerdrop.user.js) and press **Install**.
3. Reload Stake. A "Drops" button appears at the bottom left.

Tampermonkey picks up new versions automatically.

## Fastest setup

Open `https://web.telegram.org/k/#@StakeCasino`, log in, and keep that window visible. New posts are then caught as they arrive instead of at the next 10-second check.

## Good to know

- Only codes from the Telegram channels you watch are claimed automatically. Codes seen on Kick or X are shown with a warning.
- It does not solve or skip human checks. If Stake asks for one, the tab stays open for you.
- Your Stake login is only used on the Stake page you have open. It is never stored or sent anywhere else.
- Stake may not allow automatic claiming. Use it at your own risk.
- Auto-claim can be switched off in the panel.
