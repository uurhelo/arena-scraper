const { chromium } = require("playwright");
const fs = require("fs");
const https = require("https");
const http = require("http");
const readline = require("readline");
const path = require("path");

const USER_DATA_DIR = "./arena-profile";
const CONCURRENCY = 5;
const API_BASE = "https://api.are.na/v3";
const DELAY_MS = 400; // between API pages — stay well under rate limit

const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
const ask = (q) => new Promise(r => rl.question(q, r));

// ---------------- SAFE JSON ----------------
function loadJSON(file, fallback) {
  try { return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file)) : fallback; }
  catch { return fallback; }
}
function saveJSON(file, data) {
  fs.writeFileSync(file, JSON.stringify(data, null, 2));
}

// ---------------- SLEEP ----------------
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

// ---------------- DOWNLOAD (timeout + redirect) ----------------
function download(url, filePath, timeout = 20000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("Download timeout")), timeout);
    const lib = url.startsWith("https") ? https : http;

    const req = lib.get(url, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        clearTimeout(timer);
        return resolve(download(res.headers.location, filePath, timeout));
      }
      if (res.statusCode !== 200) {
        clearTimeout(timer);
        return reject(new Error(`HTTP ${res.statusCode}`));
      }
      const file = fs.createWriteStream(filePath);
      res.pipe(file);
      file.on("finish", () => { clearTimeout(timer); file.close(resolve); });
      file.on("error", (e) => { clearTimeout(timer); reject(e); });
    });
    req.on("error", (e) => { clearTimeout(timer); reject(e); });
  });
}

// ---------------- PROGRESS ----------------
function progressBar(done, total) {
  const width = 32;
  const percent = Math.min(100, Math.floor((done / Math.max(total, 1)) * 100));
  const filled = Math.floor((percent / 100) * width);
  process.stdout.write(
    `\r[${"█".repeat(filled)}${"░".repeat(width - filled)}] ${percent}% (${done}/${total})`
  );
}

// ---------------- ARE.NA API FETCH ----------------
// Uses the cookie jar from the Playwright persistent context
// by extracting the auth token from localStorage via a browser page
let arenaToken = null;

async function getToken(browser) {
  if (arenaToken) return arenaToken;

  const page = await browser.newPage();
  await page.goto("https://www.are.na", { waitUntil: "domcontentloaded" });

  // Are.na stores auth token in localStorage under "access_token" or similar
  const token = await page.evaluate(() => {
    // try multiple possible keys
    for (const key of ["access_token", "token", "auth_token", "arena_token"]) {
      const val = localStorage.getItem(key);
      if (val) return val;
    }
    // also try sessionStorage
    for (const key of ["access_token", "token", "auth_token", "arena_token"]) {
      const val = sessionStorage.getItem(key);
      if (val) return val;
    }
    return null;
  });

  await page.close();

  if (token) {
    console.log("  Auth token found — private channels accessible");
    arenaToken = token;
  } else {
    console.log("  No auth token found — public channels only");
  }

  return token;
}

function apiFetch(endpoint, token) {
  return new Promise((resolve, reject) => {
    const url = `${API_BASE}${endpoint}`;
    const options = {
      headers: {
        "User-Agent": "arena-scraper/1.0",
        ...(token ? { "Authorization": `Bearer ${token}` } : {})
      }
    };

    https.get(url, options, (res) => {
      let body = "";
      res.on("data", chunk => body += chunk);
      res.on("end", () => {
        try {
          const json = JSON.parse(body);
          if (res.statusCode === 429) {
            // rate limited — extract reset time and reject with info
            const reset = res.headers["x-ratelimit-reset"];
            return reject(new Error(`RATE_LIMITED:${reset}`));
          }
          if (res.statusCode >= 400) {
            return reject(new Error(`API error ${res.statusCode}: ${json.error || body}`));
          }
          resolve(json);
        } catch (e) {
          reject(new Error(`JSON parse error: ${e.message}`));
        }
      });
    }).on("error", reject);
  });
}

// ---------------- EXTRACT DOWNLOADABLE CONTENT FROM BLOCK ----------------
// Returns { url, ext, saveAs } or null if nothing to download
// NOTE: Are.na API uses block.type (not block.class), and image URL is block.image.src
function getBlockContent(block) {
  const t = block.type || block.class; // handle both just in case

  switch (t) {

    case "Image": {
      const img = block.image;
      if (!img) return null;
      // v3 API: image.src is the direct URL, with size variants via image.thumb/square/display
      const url = img.src || img.original?.url || img.display?.url || img.large?.url || img.square?.url || img.thumb?.url;
      if (!url) return null;
      const clean = url.split("?")[0];
      const ext = path.extname(clean) || ".jpg";
      return { url, ext, saveAs: "image" };
    }

    case "Attachment": {
      const url = block.attachment?.url;
      if (!url) return null;
      const clean = url.split("?")[0];
      const ext = path.extname(clean) || ".bin";
      return { url, ext, saveAs: "attachment" };
    }

    case "Link":
    case "Embed": {
      const img = block.image;
      const imgUrl = img?.src || img?.original?.url || img?.display?.url || null;
      return {
        url: imgUrl,
        ext: ".jpg",
        saveAs: "link",
        linkUrl: block.source?.url || null,
        title: block.title || "untitled"
      };
    }

    case "Text": {
      const text = block.content || block.content_html || "";
      if (!text) return null;
      return { url: null, ext: ".txt", saveAs: "text", content: text };
    }

    case "Media": {
      const img = block.image;
      const imgUrl = img?.src || img?.original?.url || img?.display?.url || null;
      return {
        url: imgUrl,
        ext: ".jpg",
        saveAs: "media",
        linkUrl: block.source?.url || null,
        title: block.title || "embed"
      };
    }

    case "Channel":
      // nested channel blocks — skip
      return null;

    default:
      return null;
  }
}

// ---------------- FETCH ALL BLOCKS FROM CHANNEL VIA API ----------------
async function fetchAllBlocks(slug, token) {
  const blocks = [];
  let page = 1;
  let totalPages = null;

  console.log(`  Fetching blocks via API...`);

  while (true) {
    let data;
    try {
      data = await apiFetch(`/channels/${slug}/contents?per=100&page=${page}`, token);
    } catch (e) {
      if (e.message.startsWith("RATE_LIMITED")) {
        const resetTs = parseInt(e.message.split(":")[1]) * 1000;
        const waitMs = Math.max(0, resetTs - Date.now()) + 1000;
        console.log(`\n  Rate limited — waiting ${Math.ceil(waitMs / 1000)}s...`);
        await sleep(waitMs);
        continue; // retry same page
      }
      throw e;
    }

    const items = data.contents || data.data || [];
    if (totalPages === null) {
      totalPages = data.meta?.total_pages || 1;
      const total = data.meta?.total_count || "?";
      console.log(`  Total blocks: ${total} across ${totalPages} page(s)`);
    }

    for (const block of items) {
      const content = getBlockContent(block);
      if (content) blocks.push({ id: block.id, type: block.type || block.class, ...content });
    }

    if (!data.meta?.has_more_pages || page >= totalPages) break;
    page++;
    await sleep(DELAY_MS);
  }

  return blocks;
}

// ---------------- SCRAPE ONE CHANNEL ----------------
async function scrapeChannel(slug, index, total, rootDir, token) {
  const dir = path.join(rootDir, slug);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });

  const STATE_FILE = path.join(dir, "state.json");
  const META_FILE  = path.join(dir, "metadata.json");

  let state = loadJSON(STATE_FILE, { done: [] });
  let meta  = loadJSON(META_FILE, []);

  console.log(`\n[${index}/${total}] CHANNEL: ${slug}`);

  let blocks;
  try {
    blocks = await fetchAllBlocks(slug, token);
  } catch (e) {
    console.log(`  API error: ${e.message} — skipping`);
    return;
  }

  if (blocks.length === 0) {
    console.log("  No downloadable blocks found (channel may be empty or all blocks are unsupported types)");
    return;
  }

  const queue = blocks.filter(b => !state.done.includes(b.id));
  console.log(`  ${blocks.length} image blocks found, ${queue.length} to download`);

  if (queue.length === 0) {
    console.log("  Already up to date.");
    return;
  }

  let saved = 0;
  let cursor = 0;
  progressBar(0, queue.length);

  async function worker() {
    while (cursor < queue.length) {
      const block = queue[cursor++];
      try {
        const base = `block_${block.id}`;

        if (block.saveAs === "text") {
          // write text content directly to .txt
          const filename = `${base}.txt`;
          const filePath = path.join(dir, filename);
          fs.writeFileSync(filePath, block.content || "");
          state.done.push(block.id);
          meta.push({ blockId: block.id, type: block.type, filename });

        } else if (block.saveAs === "link" || block.saveAs === "media") {
          // write a .url shortcut file (works on Windows + Linux)
          const urlFilename = `${base}.url`;
          const urlPath = path.join(dir, urlFilename);
          const target = block.linkUrl || "";
          fs.writeFileSync(urlPath, `[InternetShortcut]
URL=${target}
`);
          state.done.push(block.id);
          meta.push({ blockId: block.id, type: block.type, filename: urlFilename, linkUrl: target });

          // also download thumbnail image if one exists
          if (block.url) {
            try {
              const imgFilename = `${base}_thumb.jpg`;
              await download(block.url, path.join(dir, imgFilename));
              meta[meta.length - 1].thumb = imgFilename;
            } catch {}
          }

        } else {
          // Image or Attachment — download the file
          const clean = block.url.split("?")[0];
          let ext = path.extname(clean);
          if (!ext || ext.length > 6) {
            ext = clean.includes(".gif") ? ".gif"
                : clean.includes(".png") ? ".png"
                : clean.includes(".webp") ? ".webp"
                : block.saveAs === "attachment" ? ".bin"
                : ".jpg";
          }

          const filename = `${base}${ext}`;
          const filePath = path.join(dir, filename);
          await download(block.url, filePath);
          state.done.push(block.id);
          meta.push({ blockId: block.id, type: block.type, url: block.url, filename });
        }

        saveJSON(STATE_FILE, state);
        saveJSON(META_FILE, meta);
        saved++;
        progressBar(saved, queue.length);

      } catch {
        // silently skip — will retry next run
      }
    }
  }

  await Promise.all(Array.from({ length: CONCURRENCY }, worker));
  console.log(`\n  Done: ${slug} (${saved} saved)`);
}

// ---------------- GET ALL CHANNELS FOR A USER VIA API ----------------
async function getUserChannels(username, token) {
  const channels = [];
  let page = 1;

  console.log(`\nFetching channels for ${username}...`);

  while (true) {
    let data;
    try {
      data = await apiFetch(`/users/${username}/channels?per=100&page=${page}`, token);
    } catch (e) {
      if (e.message.startsWith("RATE_LIMITED")) {
        const resetTs = parseInt(e.message.split(":")[1]) * 1000;
        const waitMs = Math.max(0, resetTs - Date.now()) + 1000;
        console.log(`  Rate limited — waiting ${Math.ceil(waitMs / 1000)}s...`);
        await sleep(waitMs);
        continue;
      }
      throw e;
    }

    const items = data.channels || data.data || [];
    for (const ch of items) {
      if (ch.slug) channels.push(ch.slug);
    }

    if (!data.meta?.has_more_pages) break;
    page++;
    await sleep(DELAY_MS);
  }

  return channels;
}

// ---------------- EXTRACT SLUG FROM URL OR USE AS-IS ----------------
function parseInput(input) {
  input = input.trim();
  try {
    const url = new URL(input.startsWith("http") ? input : "https://" + input);
    // are.na/username/channel-slug or are.na/username
    const segs = url.pathname.split("/").filter(Boolean);
    if (segs.length === 2) return { type: "channel", value: segs[1], username: segs[0] };
    if (segs.length === 1) return { type: "user", value: segs[0] };
  } catch {}
  // bare slug or username
  return { type: "unknown", value: input };
}

// ---------------- MAIN ----------------
(async () => {
  console.log("\nSelect mode:");
  console.log("1 = One channel");
  console.log("2 = Multiple channels (comma separated)");
  console.log("3 = Full profile (all your channels)");

  const mode = (await ask("\nChoice: ")).trim();

  let slugs = [];
  let username = null;

  if (mode === "1") {
    const input = await ask("Channel URL or slug: ");
    const parsed = parseInput(input);
    slugs = [parsed.value];
  } else if (mode === "2") {
    const inputs = (await ask("Channel URLs or slugs (comma separated): ")).split(",");
    slugs = inputs.map(i => parseInput(i).value);
  } else if (mode === "3") {
    const input = await ask("Profile URL or username: ");
    username = parseInput(input).value;
  } else {
    console.log("Invalid choice."); process.exit(1);
  }

  // launch browser just to handle auth cookie/token extraction
  const browser = await chromium.launchPersistentContext(USER_DATA_DIR, {
    headless: false,
    viewport: { width: 1280, height: 900 }
  });

  console.log("\nLog in to Are.na if needed, then press ENTER...");
  await ask("Press ENTER when ready...");

  const token = await getToken(browser);
  await browser.close(); // browser no longer needed — all fetching is via API

  let rootDir = ".";

  if (mode === "3") {
    rootDir = `./${username}`;
    slugs = await getUserChannels(username, token);
    console.log(`\nFound ${slugs.length} channels (saving to ./${username}/<channel-slug>/):`);
    slugs.forEach((s, i) => console.log(`  ${i + 1}. ${s}`));
    await ask("\nPress ENTER to start or Ctrl+C to abort...");
  } else {
    // for single/multi, rootDir is just current dir
    rootDir = ".";
  }

  for (let i = 0; i < slugs.length; i++) {
    try {
      await scrapeChannel(slugs[i], i + 1, slugs.length, rootDir, token);
    } catch (e) {
      console.log(`\n  Error on ${slugs[i]}: ${e.message}`);
    }
  }

  console.log("\nALL DONE");
  rl.close();
})();
