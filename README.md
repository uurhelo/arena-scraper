# arena-scraper

A Node.js script that bulk downloads content from Are.na channels to your computer. Supports single channels, multiple channels, or an entire profile at once. Remembers what it already downloaded so you can resume or re-run it without re-downloading anything.

## Requirements

- [Node.js](https://nodejs.org/) (v18 or newer recommended)
- An Are.na account (you log in through the browser window it opens)

## Setup

1. Clone or download this repo
2. Open a terminal in the folder and install dependencies:

```
(example) cd /d G:\arena-scraper
npm install playwright
npx playwright install chromium
```

## Usage

```
node arena-scraper.js
```

You'll be asked to pick a mode:

Mode 1 — Single channel
Paste one channel URL, e.g. `https://www.are.na/username/channel-slug`

Mode 2 — Multiple channels
Paste several channel URLs separated by commas

Mode 3 — Full profile
Paste a profile URL, e.g. `https://www.are.na/username`
The script will find all your channels automatically and download them all.

After choosing a mode, a browser window will open. Log in to Are.na if needed, then come back to the terminal and press Enter to start. The browser closes immediately after — all downloading happens via the API.

## How files are saved

Content is saved in folders named after the channel slug, nested under the username:

```
username/
  channel-slug/
    block_123.jpg
    block_456.pdf
    block_789.txt
    block_012.url        ← link/embed blocks (double-click to open)
    block_012_thumb.jpg  ← thumbnail saved alongside the link
```

Each channel folder also gets a `state.json` and `metadata.json` file that track what's been downloaded. If you run the script again on the same channel, it will skip already-downloaded blocks.

## Notes

- Images are saved at original resolution
- Attachments (PDFs, zips, etc.) are saved as-is
- Text blocks are saved as `.txt` files
- Link and embed blocks are saved as `.url` shortcut files you can double-click to open
- Public channels work without logging in — private channels require you to log in when the browser opens
- Rate limiting is handled automatically — if the API throttles the script it will wait and retry
- Failed downloads are silently skipped and will be retried on the next run
- The `arena-profile/` folder stores your browser login session so you don't have to log in every time

this project was suffercoded
