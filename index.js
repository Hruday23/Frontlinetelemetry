import 'dotenv/config';
import fs from 'fs';
import path from 'path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import Parser from 'rss-parser';
import { GoogleGenAI, Type } from '@google/genai';
import { chromium } from 'playwright';
import { v2 as cloudinary } from 'cloudinary';
import { buildReelWithTemplate } from './reel_builder.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const parser = new Parser({
  headers: {
    'User-Agent':
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
    Accept: 'application/rss+xml, application/xml, text/xml;q=0.9, */*;q=0.8',
  },
  timeout: 15000,
});

const defaultKey = (process.env.GEMINI_API_KEY || '').trim();
const reelsKey = (process.env.GEMINI_REELS_API_KEY || '').trim();
const isReelRun = process.argv.some((a) => a.toLowerCase() === '--mode=reel');

const primaryApiKey = isReelRun && reelsKey ? reelsKey : defaultKey;
const backupApiKey = isReelRun && reelsKey && defaultKey && reelsKey !== defaultKey ? defaultKey : '';
let activeApiKey = primaryApiKey;
let ai = new GoogleGenAI({ apiKey: activeApiKey });

const GEMINI_MODELS = ['gemini-3.5-flash-lite', 'gemini-4-hydrogen', 'gemini-3.8-flash', 'gemini-3.6-flash'];
const exhaustedDailyModels = new Set();

cloudinary.config({
  cloud_name: (process.env.CLOUDINARY_CLOUD_NAME || '').trim(),
  api_key: (process.env.CLOUDINARY_API_KEY || '').trim(),
  api_secret: (process.env.CLOUDINARY_API_SECRET || '').trim(),
});

const GRAPH_VERSION = 'v22.0';

const args = process.argv.slice(2);
const rawNicheArg = (args.find((a) => a.startsWith('--niche=')) || '').split('=')[1]?.toLowerCase();
const activeNiche = rawNicheArg || 'world';

const modeArg = (args.find((a) => a.startsWith('--mode=')) || '').split('=')[1]?.toLowerCase();
const postMode = modeArg === 'reel' ? 'reel' : 'post';

const DB_FILE = `./posted-${activeNiche}.json`;
const LOCAL_JPG = `./latest_news-${activeNiche}.jpg`;
const LOCAL_MP4 = `./latest_reel-${activeNiche}.mp4`;

const VALID_MOODS = [
  'tragic_somber',
  'serious_investigative',
  'dramatic_tense',
  'tech_futuristic',
  'hype_celebratory',
];

const ENTITY_TO_VERIFIED_HANDLE = {
  un: 'unitednations',
  'united nations': 'unitednations',
  nato: 'nato',
  who: 'who',
  'world health organization': 'who',
  unicef: 'unicef',
  unhcr: 'refugees',
  icrc: 'icrc',
  'red cross': 'icrc',
  iaea: 'iaeaorg',
  pentagon: 'deptofdefense',
  'us department of defense': 'deptofdefense',
  'white house': 'whitehouse',
  potus: 'potus',
  'european union': 'europeancommission',
  eu: 'europeancommission',
  isro: 'isro',
  nasa: 'nasa',
  'narendra modi': 'narendramodi',
  'pm modi': 'narendramodi',
  'volodymyr zelenskyy': 'zelenskyy_official',
  zelenskyy: 'zelenskyy_official',
  'emmanuel macron': 'emmanuelmacron',
  'keir starmer': 'keirstarmer',
  'benjamin netanyahu': 'b.netanyahu',
  'antonio guterres': 'antonioguterres',
};

const NICHE_FEEDS = [
  {
    key: 'world',
    niche: 'World News & Geopolitics',
    url: 'https://news.google.com/rss/headlines/section/topic/WORLD?hl=en-IN&gl=IN&ceid=IN:en',
  },
  {
    key: 'world',
    niche: 'Global Diplomacy & Summits',
    url: 'https://news.google.com/rss/search?q=geopolitics+OR+%22United+Nations%22+OR+summit+OR+sanctions+OR+diplomacy+when:1d&hl=en-IN&gl=IN&ceid=IN:en',
  },
  {
    key: 'war',
    niche: 'War & Active Conflicts',
    url: 'https://news.google.com/rss/search?q=war+OR+airstrike+OR+missile+OR+military+OR+ceasefire+OR+frontline+when:1d&hl=en-IN&gl=IN&ceid=IN:en',
  },
  {
    key: 'war',
    niche: 'Defense & Global Security',
    url: 'https://news.google.com/rss/search?q=defense+OR+NATO+OR+naval+OR+%22drone+strike%22+OR+troops+when:1d&hl=en-IN&gl=IN&ceid=IN:en',
  },
];

const FEEDS_BY_NICHE = {
  world: NICHE_FEEDS.filter((f) => f.key === 'world'),
  war: NICHE_FEEDS.filter((f) => f.key === 'war'),
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

class DailyQuotaExhaustedError extends Error {
  constructor(message) {
    super(message);
    this.name = 'DailyQuotaExhaustedError';
  }
}

class InstagramAudioApiFatalError extends Error {
  constructor(message) {
    super(message);
    this.name = 'InstagramAudioApiFatalError';
  }
}

async function generateGeminiContentWithFallback(params) {
  let lastErr;
  const availableModels = GEMINI_MODELS.filter((m) => !exhaustedDailyModels.has(m));
  if (availableModels.length === 0) {
    if (backupApiKey && activeApiKey !== backupApiKey) {
      console.warn('Primary Gemini key daily quota exhausted Ã¢â‚¬â€ switching to backup API key.');
      activeApiKey = backupApiKey;
      ai = new GoogleGenAI({ apiKey: activeApiKey });
      exhaustedDailyModels.clear();
      return await generateGeminiContentWithFallback(params);
    }
    throw new DailyQuotaExhaustedError('All Gemini models have exhausted their daily free-tier quota.');
  }

  for (let i = 0; i < availableModels.length; i++) {
    const model = availableModels[i];
    try {
      return await ai.models.generateContent({ ...params, model });
    } catch (err) {
      lastErr = err;
      const msg = String(err.message || '');

      if (msg.includes('GenerateRequestsPerDay') || msg.includes('free_tier_requests')) {
        exhaustedDailyModels.add(model);
        console.warn(`Gemini (${model}) daily free-tier quota reached; switching model immediately.`);
        continue;
      }

      if (msg.includes('503') || msg.includes('429') || msg.includes('UNAVAILABLE')) {
        console.warn(`Gemini (${model}) rate-limited (503/429); trying next model in 2s...`);
        await sleep(2000);
        continue;
      }

      if (msg.includes('404') || msg.includes('NOT_FOUND')) {
        exhaustedDailyModels.add(model);
        console.warn(`Model ${model} unavailable (404); skipping.`);
        continue;
      }

      throw err;
    }
  }

  if (exhaustedDailyModels.size >= GEMINI_MODELS.length) {
    if (backupApiKey && activeApiKey !== backupApiKey) {
      console.warn('Primary Gemini key daily quota exhausted Ã¢â‚¬â€ switching to backup API key.');
      activeApiKey = backupApiKey;
      ai = new GoogleGenAI({ apiKey: activeApiKey });
      exhaustedDailyModels.clear();
      return await generateGeminiContentWithFallback(params);
    }
    throw new DailyQuotaExhaustedError('All Gemini models have exhausted their daily free-tier quota.');
  }
  throw lastErr;
}

async function fetchFeedWithRetry(url, maxRetries = 2) {
  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    try {
      return await parser.parseURL(url);
    } catch (err) {
      const isRateLimit = String(err.message || '').includes('429');
      if (attempt < maxRetries && isRateLimit) {
        const waitMs = 4000 + Math.floor(Math.random() * 1500);
        console.warn(`RSS 429 rate-limited; waiting ${Math.round(waitMs / 1000)}s...`);
        await sleep(waitMs);
        continue;
      }
      throw err;
    }
  }
  return null;
}

function getPythonCommand() {
  for (const cmd of ['python3', 'python']) {
    try {
      execFileSync(cmd, ['--version'], { stdio: 'ignore' });
      return cmd;
    } catch {}
  }
  return 'python';
}

const PYTHON_CMD = getPythonCommand();

function isDuplicateStory({ title, url = '', summary = '', niche = 'world' }) {
  const historyPath = path.join(__dirname, `dedup-${niche}.json`);
  const pyCode = [
    'import json, sys',
    'from pathlib import Path',
    'from dedup_news import is_duplicate_news',
    'd = json.loads(sys.stdin.read())',
    'dup, reason = is_duplicate_news(',
    "  title=d.get('title', ''),",
    "  url=d.get('url') or None,",
    "  summary=d.get('summary', ''),",
    "  history_file=Path(d['historyPath']),",
    '  retention_days=21,',
    '  jaccard_threshold=0.62,',
    '  seq_threshold=0.78,',
    '  same_topic_cooldown_hours=72,',
    ')',
    "print(json.dumps({'dup': dup, 'reason': reason}))",
  ].join('\n');

  const out = execFileSync(PYTHON_CMD, ['-c', pyCode], {
    cwd: __dirname,
    input: JSON.stringify({ title, url, summary, historyPath }),
    encoding: 'utf-8',
  });
  return JSON.parse(out.trim());
}

function recordPublishedStory({ title, url = '', summary = '', niche = 'world' }) {
  const historyPath = path.join(__dirname, `dedup-${niche}.json`);
  const pyCode = [
    'import json, sys',
    'from pathlib import Path',
    'from dedup_news import record_posted_news',
    'd = json.loads(sys.stdin.read())',
    'record_posted_news(',
    "  title=d.get('title', ''),",
    "  url=d.get('url') or None,",
    "  summary=d.get('summary', ''),",
    "  history_file=Path(d['historyPath']),",
    '  retention_days=21,',
    ')',
  ].join('\n');

  execFileSync(PYTHON_CMD, ['-c', pyCode], {
    cwd: __dirname,
    input: JSON.stringify({ title, url, summary, historyPath }),
    encoding: 'utf-8',
  });
}

function isFreshRelevantArticle(item) {
  if (!item.pubDate) return false;
  const publishedMs = new Date(item.pubDate).getTime();
  if (Number.isNaN(publishedMs)) return false;

  const ageHours = (Date.now() - publishedMs) / (1000 * 60 * 60);
  return ageHours >= -1 && ageHours <= 36;
}

function getState() {
  if (!fs.existsSync(DB_FILE)) return { links: [], turn: 0 };
  const raw = JSON.parse(fs.readFileSync(DB_FILE, 'utf-8'));
  if (Array.isArray(raw)) return { links: raw, turn: 0 };
  return { links: raw.links || [], turn: raw.turn || 0 };
}

function saveState(state) {
  fs.writeFileSync(
    DB_FILE,
    JSON.stringify({ links: state.links.slice(-500), turn: state.turn }, null, 2)
  );
}

function findTemplateFile() {
  for (const name of ['Template.png', 'template.png', 'Template.jpg', 'template.jpg']) {
    if (fs.existsSync(`./${name}`)) return `./${name}`;
  }
  throw new Error('Missing Template.png or Template.jpg in project root');
}

function findReelTemplateFile() {
  for (const name of ['ReelTemplate.mp4', 'reel_template.mp4', 'ReelTemplate.png', 'reel_template.png', 'reel-template.png', 'Template.png']) {
    if (fs.existsSync(`./${name}`)) return `./${name}`;
  }
  throw new Error('Missing ReelTemplate.png in project root');
}

function videoHasAudioStream(videoPath) {
  try {
    const out = execFileSync(
      'ffprobe',
      [
        '-v', 'error',
        '-select_streams', 'a',
        '-show_entries', 'stream=codec_type',
        '-of', 'default=noprint_wrappers=1:nokey=1',
        videoPath,
      ],
      { encoding: 'utf-8', timeout: 10000 }
    );
    return out.trim().includes('audio');
  } catch {
    return false;
  }
}

function getImageDimensions(filePath) {
  try {
    const out = execFileSync(
      'ffprobe',
      [
        '-v', 'error',
        '-select_streams', 'v:0',
        '-show_entries', 'stream=width,height',
        '-of', 'csv=s=x:p=0',
        filePath,
      ],
      { encoding: 'utf-8', timeout: 8000 }
    ).trim();
    const [w, h] = out.split('x').map(Number);
    return w && h ? { width: w, height: h } : { width: 1280, height: 720 };
  } catch {
    return { width: 1280, height: 720 };
  }
}

async function isValidDecodedImage(page, dataUri) {
  if (!dataUri || !dataUri.startsWith('data:image/')) return false;
  return await page.evaluate(async (src) => {
    return new Promise((resolve) => {
      const img = new Image();
      img.onload = () => resolve(img.naturalWidth >= 600 && img.naturalHeight >= 400);
      img.onerror = () => resolve(false);
      img.src = src;
    });
  }, dataUri);
}

async function verifyImageMatchesHeadline(dataUri, headline, expectedSubject) {
  try {
    const match = dataUri.match(/^data:(image\/[a-zA-Z0-9+.-]+);base64,(.+)$/);
    if (!match) return false;
    const [, mimeType, base64Data] = match;

    const response = await generateGeminiContentWithFallback({
      contents: [
        {
          inlineData: {
            mimeType,
            data: base64Data,
          },
        },
        `Headline: "${headline}"
Expected main subject: "${expectedSubject}"

Does this image accurately match the world/conflict news headline and show the expected leader, military equipment, location, or organization (not unrelated diagrams, anime, maps, or a split-screen collage)?`,
      ],
      config: {
        systemInstruction:
          'You are a strict photo editor for a world news & conflict intelligence page. Return match=false if the visual is unrelated to the news subject, blurry, pixelated, low-resolution, a YouTube thumbnail with large text banners, a split-screen collage, has heavy watermarks, or shows the wrong person/country/military unit.',
        responseMimeType: 'application/json',
        responseSchema: {
          type: Type.OBJECT,
          properties: {
            match: { type: Type.BOOLEAN },
            reason: { type: Type.STRING },
          },
          required: ['match', 'reason'],
        },
      },
    });

    const verdict = JSON.parse(response.text);
    if (!verdict.match) {
      console.log(`Rejected candidate visual (${verdict.reason})`);
    }
    return Boolean(verdict.match);
  } catch (err) {
    console.warn('Vision check skipped due to API quota; accepting candidate:', err.message);
    return true;
  }
}

function verifyVideoTitleMatchesSubject(videoTitle = '', headline = '', expectedSubject = '') {
  const titleLower = videoTitle.toLowerCase();
  if (!titleLower) return false;

  const junkTerms = ['arma 3', 'dcs world', 'call of duty', 'battlefield', 'gta', 'minecraft', 'gameplay', 'simulation', 'template', 'green screen'];
  if (junkTerms.some((bad) => titleLower.includes(bad))) {
    console.log(`Rejected video by title/simulation filter ("${videoTitle}")`);
    return false;
  }

  const subjectTokens = `${expectedSubject} ${headline}`
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter((w) => w.length >= 3 && !['the', 'and', 'for', 'with', 'from', 'news', 'video', 'clip', 'official', '2026', '2027'].includes(w));

  const uniqueTokens = [...new Set(subjectTokens)];
  const matchCount = uniqueTokens.filter((tok) => titleLower.includes(tok)).length;
  return matchCount >= Math.min(2, uniqueTokens.length);
}

async function fetchEditorialImageFromArticle(browser, articleUrl, headline, expectedSubject) {
  if (!articleUrl) return '';
  const page = await browser.newPage({
    viewport: { width: 1280, height: 800 },
    userAgent:
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
  });

  try {
    await page.goto(articleUrl, { waitUntil: 'domcontentloaded', timeout: 14000 });
    await page.waitForTimeout(1800);

    const ogImageUrl = await page.evaluate(() => {
      const selectors = [
        'meta[property="og:image"]',
        'meta[name="twitter:image"]',
        'meta[property="og:image:secure_url"]',
        'article img',
      ];
      for (const sel of selectors) {
        const el = document.querySelector(sel);
        if (!el) continue;
        const src = el.tagName === 'META' ? el.getAttribute('content') : el.getAttribute('src');
        if (src && src.startsWith('http') && !/google|gstatic|logo|favicon|avatar|icon|placeholder/i.test(src)) {
          return src;
        }
      }
      return '';
    });

    if (!ogImageUrl) return '';

    const response = await page.request.get(ogImageUrl, { timeout: 8000 });
    if (!response.ok()) return '';
    const contentType = response.headers()['content-type'] || '';
    if (!contentType.startsWith('image/')) return '';

    const buffer = await response.body();
    if (buffer.length < 35000) return '';

    const dataUri = `data:${contentType.split(';')[0]};base64,${buffer.toString('base64')}`;
    if (!(await isValidDecodedImage(page, dataUri))) return '';

    if (await verifyImageMatchesHeadline(dataUri, headline, expectedSubject)) {
      console.log('Extracted verified editorial article image directly from publisher!');
      return dataUri;
    }
  } catch {
  } finally {
    await page.close();
  }

  return '';
}

async function searchImageViaPlaywright(browser, query, headline) {
  const page = await browser.newPage({
    viewport: { width: 1280, height: 900 },
    userAgent:
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
  });

  try {
    const searchUrl = `https://www.bing.com/images/search?q=${encodeURIComponent(
      `${query} photo`
    )}&qft=+filterui:imagesize-large&form=IRFLTR`;
    await page.goto(searchUrl, { waitUntil: 'domcontentloaded', timeout: 15000 });
    await page.waitForTimeout(2000);

    const queryTokens = query
      .toLowerCase()
      .split(/\s+/)
      .filter((w) => w.length >= 3 && !['photo', 'news', 'image'].includes(w));

    const candidates = await page.evaluate(() => {
      const results = [];
      const anchors = document.querySelectorAll('a.iusc');
      for (const a of anchors) {
        try {
          const meta = JSON.parse(a.getAttribute('m') || '{}');
          const title = a.getAttribute('aria-label') || meta.t || '';
          if (meta.murl && meta.murl.startsWith('http')) {
            results.push({ url: meta.murl, title });
          }
        } catch {}
        if (results.length >= 10) break;
      }
      return results;
    });

    const rankedCandidates = candidates
      .filter((c) => !/naruto|anime|wallpaper|map of|infographic|arma 3|gameplay/i.test(c.title))
      .sort((a, b) => {
        const aHits = queryTokens.filter((t) => a.title.toLowerCase().includes(t)).length;
        const bHits = queryTokens.filter((t) => b.title.toLowerCase().includes(t)).length;
        return bHits - aHits;
      });

    let visionChecks = 0;
    for (const item of rankedCandidates) {
      if (visionChecks >= 2) break;
      try {
        const response = await page.request.get(item.url, { timeout: 6000 });
        if (!response.ok()) continue;
        const contentType = response.headers()['content-type'] || '';
        if (!contentType.startsWith('image/')) continue;

        const buffer = await response.body();
        if (buffer.length < 40000) continue;

        const dataUri = `data:${contentType.split(';')[0]};base64,${buffer.toString('base64')}`;
        if (!(await isValidDecodedImage(page, dataUri))) continue;

        visionChecks++;
        if (await verifyImageMatchesHeadline(dataUri, headline, query)) {
          return dataUri;
        }
      } catch {}
    }
  } catch (err) {
    console.error('Image search error:', err.message);
  } finally {
    await page.close();
  }

  return '';
}

async function searchAndDownloadVideo(browser, query, headline, tempRawPath = './raw_clip.mp4') {
  const page = await browser.newPage({
    viewport: { width: 1280, height: 900 },
    userAgent:
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
  });

  let videoCandidates = [];
  try {
    const searchUrl = `https://www.bing.com/videos/search?q=${encodeURIComponent(
      query
    )}&qft=+filterui:duration-short&form=VRFLTR`;
    await page.goto(searchUrl, { waitUntil: 'domcontentloaded', timeout: 15000 });
    await page.waitForTimeout(2000);

    videoCandidates = await page.evaluate(() => {
      const items = [];
      const cards = document.querySelectorAll('a.mc_vtvc_link, div.dg_u a');
      for (const a of cards) {
        const title = a.getAttribute('aria-label') || a.innerText || '';
        const href = a.getAttribute('href') || '';
        if (href.startsWith('http')) {
          items.push({ url: href, title });
        }
        const vrhm = a.closest('[vrhm]')?.getAttribute('vrhm');
        if (vrhm) {
          try {
            const meta = JSON.parse(vrhm);
            if (meta.murl && meta.murl.startsWith('http')) {
              items.push({ url: meta.murl, title: meta.vt || title });
            }
          } catch {}
        }
        if (items.length >= 5) break;
      }
      return items;
    });
  } catch (err) {
    console.error('Video search error:', err.message);
  } finally {
    await page.close();
  }

  for (const candidate of videoCandidates) {
    if (!verifyVideoTitleMatchesSubject(candidate.title, headline, query)) {
      continue;
    }

    try {
      if (fs.existsSync(tempRawPath)) fs.unlinkSync(tempRawPath);

      execFileSync(
        'yt-dlp',
        [
          '--no-playlist',
          '--max-filesize', '35M',
          '-f', 'bestvideo[height<=1080][ext=mp4]+bestaudio[ext=m4a]/best[height<=1080][ext=mp4]/best',
          '--merge-output-format', 'mp4',
          '--download-sections', '*00:00:02-00:00:16',
          '-o', tempRawPath,
          candidate.url,
        ],
        { stdio: 'ignore', timeout: 35000 }
      );

      if (fs.existsSync(tempRawPath) && fs.statSync(tempRawPath).size > 150_000) {
        console.log(`Title-verified video clip attached: "${candidate.title}"`);
        return tempRawPath;
      }
    } catch {}
  }

  return '';
}

function buildMotionClipFromImage(dataUri, tempRawPath = './raw_clip.mp4') {
  const match = dataUri.match(/^data:image\/([a-zA-Z0-9+.-]+);base64,(.+)$/);
  if (!match) return '';
  const ext = match[1].includes('png') ? 'png' : 'jpg';
  const tempImg = `./tmp_reel_src.${ext}`;
  fs.writeFileSync(tempImg, Buffer.from(match[2], 'base64'));

  try {
    if (fs.existsSync(tempRawPath)) fs.unlinkSync(tempRawPath);
    const { width, height } = getImageDimensions(tempImg);
    const isWideLandscape = width > height * 1.15;

    if (isWideLandscape) {
      const filterComplex = [
        '[0:v]scale=1080:1920:force_original_aspect_ratio=increase,crop=1080:1920,boxblur=28:12,eq=brightness=-0.22[bg]',
        '[0:v]scale=1040:980:force_original_aspect_ratio=decrease[fg]',
        '[bg][fg]overlay=(W-w)/2:210,setsar=1[outv]',
      ].join(';');

      execFileSync(
        'ffmpeg',
        [
          '-y',
          '-loop', '1',
          '-i', tempImg,
          '-filter_complex', filterComplex,
          '-map', '[outv]',
          '-t', '14',
          '-r', '30',
          '-c:v', 'libx264',
          '-pix_fmt', 'yuv420p',
          tempRawPath,
        ],
        { stdio: 'ignore', timeout: 45000 }
      );
    } else {
      execFileSync(
        'ffmpeg',
        [
          '-y',
          '-loop', '1',
          '-i', tempImg,
          '-vf',
          "scale=1140:2026:force_original_aspect_ratio=increase,crop=1140:2026:x=(iw-1140)/2:y=(ih-2026)*0.22,zoompan=z='min(zoom+0.00035,1.05)':x='iw/2-(iw/zoom/2)':y='(ih-ih/zoom)*0.22':d=420:s=1080x1920:fps=30",
          '-t', '14',
          '-c:v', 'libx264',
          '-pix_fmt', 'yuv420p',
          tempRawPath,
        ],
        { stdio: 'ignore', timeout: 45000 }
      );
    }
    return fs.existsSync(tempRawPath) ? tempRawPath : '';
  } finally {
    if (fs.existsSync(tempImg)) fs.unlinkSync(tempImg);
  }
}

async function verifyFinalRenderedAssetBeforeUpload(mediaPath, { isReel = false, headline = '', expectedSubject = '' } = {}) {
  const qaImagePath = isReel ? './tmp_reel_qa.jpg' : mediaPath;

  try {
    if (isReel) {
      if (fs.existsSync(qaImagePath)) fs.unlinkSync(qaImagePath);
      execFileSync(
        'ffmpeg',
        ['-y', '-ss', '00:00:05', '-i', mediaPath, '-vframes', '1', '-q:v', '2', qaImagePath],
        { stdio: 'ignore', timeout: 15000 }
      );
      if (!fs.existsSync(qaImagePath)) return true;
    }

    const base64Data = fs.readFileSync(qaImagePath).toString('base64');
    const response = await generateGeminiContentWithFallback({
      contents: [
        {
          inlineData: {
            mimeType: 'image/jpeg',
            data: base64Data,
          },
        },
        `Inspect this final rendered Instagram ${isReel ? 'Reel frame' : 'Post card'} before publishing.
Headline: "${headline}"
Expected Subject: "${expectedSubject}"

Check strictly:
1) Are the main leaders, soldiers, military assets, or locations clearly visible inside the frame (NOT sliced in half at the left/right/top edges and NOT covered by the bottom black text overlay)?
2) Is the background clean and natural (NOT zoomed-in giant cut-off letters/banners filling the screen)?
3) Are the red headline and white summary text cleanly readable without overlapping?`,
      ],
      config: {
        systemInstruction:
          'You are the final quality-control editor for an Instagram world news & conflict brand. Return approved=false if any face/subject is cut off awkwardly at the frame borders, obscured by text, overly zoomed into giant background letters/graphics, blurry, or visually broken. Return approved=true if the layout looks clean and publication-ready.',
        responseMimeType: 'application/json',
        responseSchema: {
          type: Type.OBJECT,
          properties: {
            approved: { type: Type.BOOLEAN },
            reason: { type: Type.STRING },
          },
          required: ['approved', 'reason'],
        },
      },
    });

    const verdict = JSON.parse(response.text);
    if (!verdict.approved) {
      console.warn(`Gemini Post-Render Layout Check REJECTED ${isReel ? 'Reel' : 'Post'}: ${verdict.reason}`);
      return false;
    }

    console.log(`Gemini Post-Render Layout Check APPROVED ${isReel ? 'Reel' : 'Post'} (${verdict.reason})`);
    return true;
  } catch (err) {
    console.warn(`Post-render Gemini QA check skipped due to API limit (${err.message}); allowing upload.`);
    return true;
  } finally {
    if (isReel && fs.existsSync(qaImagePath)) {
      fs.unlinkSync(qaImagePath);
    }
  }
}

function isSadOrTragicNews({ title = '', summary = '', isSensitiveOrTragic = false, storyMood = '' }) {
  if (isSensitiveOrTragic || storyMood === 'tragic_somber') return true;
  const text = `${title} ${summary}`;
  return /\b(death|deaths|dead|died|dies|kill|killed|killing|war|warfare|airstrike|airstrikes|missile|missiles|bomb|bombing|blast|attack|terror|martyr|martyred|mourning|mourn|funeral|tragedy|tragic|fatal|fatality|casualties|crash|disaster|earthquake|floods|frontline|invasion|shelling|artillery|rip)\b/i.test(
    text
  );
}

function buildFallbackNewsCopy(title, snippet, niche) {
  const cleanTitle = (title || 'Global Breaking News').replace(/\s+-\s+[^-]+$/, '').trim();
  const words = cleanTitle.split(/\s+/);
  const cardHeadline = words.slice(0, 9).join(' ');

  const cleanSnippet = (snippet || cleanTitle).replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim();
  const summaryWords = cleanSnippet.split(/\s+/).slice(0, 28).join(' ');
  const cardSummary = summaryWords.endsWith('.') ? summaryWords : `${summaryWords}.`;

  const imageKeyword = words
    .filter((w) => w.length >= 3 && !['the', 'and', 'for', 'with', 'from', 'after', 'over', 'into'].includes(w.toLowerCase()))
    .slice(0, 3)
    .join(' ') || cleanTitle;

  const isTragic = isSadOrTragicNews({ title: cleanTitle, summary: cleanSnippet });

  const nicheTags = niche.toLowerCase().includes('war')
    ? '#worldnews #conflictupdate #geopolitics #defense'
    : '#worldnews #geopolitics #globalnews #breakingnews';

  return {
    cardHeadline,
    cardSummary,
    imageKeyword,
    caption: `${cleanTitle}. How do you see this situation developing? ${nicheTags} #frontlinetelemetry`,
    storyMood: isTragic ? 'tragic_somber' : 'serious_investigative',
    isSensitiveOrTragic: isTragic,
    audioSearchQueries: isTragic
      ? ['Sad Emotional Piano', 'Interstellar Hans Zimmer', 'Sad Violin Instrumental', 'Time Hans Zimmer']
      : ['Interstellar Hans Zimmer', 'Experience Ludovico Einaudi', 'Time Hans Zimmer', 'Dramatic News Instrumental'],
    tagEntities: [],
    locationQuery: '',
  };
}

async function generateNewsCopy(title, snippet, niche) {
  try {
    const response = await generateGeminiContentWithFallback({
      contents: `Turn this ${niche} news into an authoritative, objective Instagram news post.
Article Title: ${title}
Details: ${snippet}`,
      config: {
        systemInstruction:
          'You run an authoritative World News, Geopolitics & War/Conflict intelligence Instagram page (@frontlinetelemetry). Maintain an objective, serious journalistic toneÃ¢â‚¬â€never sensationalize casualties or celebrations of war. Return strict JSON with: ' +
          '1) cardHeadline: bold punchy factual headline (max 9 words, no emojis), ' +
          '2) cardSummary: clear 2-3 sentence factual summary (24 to 30 words) for the graphic card, ' +
          '3) imageKeyword: exact primary world leader, military asset, organization, or city/country + 1 concrete context word, ' +
          '4) caption: objective 2-sentence Instagram caption ending with a thoughtful, respectful comment question, followed by 4 relevant hashtags: 15 to 25 high-reach, trending hashtags directly tied to this exact news story (countries, leaders, agencies, conflict/topic, breaking news terms, plus #frontlinetelemetry #worldnews #geopolitics #breakingnews)) plus #frontlinetelemetry, ' +
          '5) storyMood: one of ["tragic_somber", "serious_investigative", "dramatic_tense", "tech_futuristic", "hype_celebratory"], ' +
          '6) isSensitiveOrTragic: true if the story involves war, airstrikes, casualties, deaths, mourning, terror attacks, or disasters; otherwise false, ' +
          '7) audioSearchQueries: an ordered list of 4 specific real-world instrumental or soundtrack titles tailored to the exact tone of the storyÃ¢â‚¬â€if isSensitiveOrTragic is true, ONLY somber/emotional instrumentals (e.g. "Sad Emotional Piano", "Interstellar Hans Zimmer", "Sad Violin Instrumental", "Time Hans Zimmer"), never upbeat/party music, ' +
          '8) tagEntities: up to 4 exact real-world names of international bodies, defense ministries, or world leaders directly featured in the story (e.g. "United Nations", "NATO", "IAEA"), or [] if none apply, and ' +
          '9) locationQuery: primary country, capital, or conflict region name for Instagram location tagging (e.g. "Kyiv", "Brussels", "New Delhi", "Geneva"), or "" if none applies.',
        responseMimeType: 'application/json',
        responseSchema: {
          type: Type.OBJECT,
          properties: {
            cardHeadline: { type: Type.STRING },
            cardSummary: { type: Type.STRING },
            imageKeyword: { type: Type.STRING },
            caption: { type: Type.STRING },
            storyMood: {
              type: Type.STRING,
              enum: VALID_MOODS,
            },
            isSensitiveOrTragic: { type: Type.BOOLEAN },
            audioSearchQueries: {
              type: Type.ARRAY,
              items: { type: Type.STRING },
            },
            tagEntities: {
              type: Type.ARRAY,
              items: { type: Type.STRING },
            },
            locationQuery: { type: Type.STRING },
          },
          required: [
            'cardHeadline',
            'cardSummary',
            'imageKeyword',
            'caption',
            'storyMood',
            'isSensitiveOrTragic',
            'audioSearchQueries',
            'tagEntities',
            'locationQuery',
          ],
        },
      },
    });

    const data = JSON.parse(response.text);
    const cleanedCaption = data.caption.replace(/#frontlinetelemetry/gi, '').trim();
    data.caption = `${cleanedCaption} #frontlinetelemetry`;
    if (!VALID_MOODS.includes(data.storyMood)) {
      data.storyMood = data.isSensitiveOrTragic ? 'tragic_somber' : 'serious_investigative';
    }
    return data;
  } catch (err) {
    if (err instanceof DailyQuotaExhaustedError) {
      console.warn('Gemini daily quota exhausted Ã¢â‚¬â€ using fallback copy generator so Reel/Post still publishes.');
      return buildFallbackNewsCopy(title, snippet, niche);
    }
    throw err;
  }
}

async function searchInstagramHandleViaWeb(browser, entityName, contextHint = '') {
  if (!browser || !entityName) return '';
  const page = await browser.newPage({
    viewport: { width: 1280, height: 800 },
    userAgent:
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
  });
  try {
    const cleanHint = contextHint.replace(/[^\w\s]/g, ' ').split(/\s+/).slice(0, 4).join(' ');
    const q = `site:instagram.com "${entityName}" ${cleanHint}`.trim();
    await page.goto(`https://www.bing.com/search?q=${encodeURIComponent(q)}`, {
      waitUntil: 'domcontentloaded',
      timeout: 12000,
    });
    await page.waitForTimeout(1200);

    const results = await page.evaluate(() => {
      return Array.from(document.querySelectorAll('li.b_algo'))
        .slice(0, 5)
        .map((li) => ({
          url: li.querySelector('a')?.href || '',
          title: li.querySelector('h2')?.innerText || '',
          snippet: li.querySelector('.b_caption p, p')?.innerText || '',
        }));
    });

    const entityTokens = entityName
      .toLowerCase()
      .split(/\s+/)
      .filter((t) => t.length >= 3);

    for (const r of results) {
      const m = r.url.match(/instagram\.com\/([a-zA-Z0-9._]{1,30})\/?(?:$|\?)/i);
      if (!m) continue;
      const slug = m[1].toLowerCase();
      if (['p', 'reel', 'reels', 'explore', 'stories', 'tv', 'accounts'].includes(slug)) continue;

      const combinedMeta = `${r.title} ${r.snippet}`.toLowerCase();
      if (entityTokens.length > 0 && !entityTokens.some((tok) => combinedMeta.includes(tok))) {
        continue;
      }
      return slug;
    }
    return '';
  } catch {
    return '';
  } finally {
    await page.close();
  }
}

async function resolveVerifiedHandlesViaGoogleSearch(
  tagEntities = [],
  { headline = '', browser = null } = {}
) {
  const entities = (tagEntities || [])
    .map((e) => String(e || '').trim())
    .filter(Boolean)
    .slice(0, 4);

  console.log(`Resolving official IG handles for: ${JSON.stringify(entities)}`);

  const verifiedHandles = [];
  const unresolvedEntities = [];

  for (const entity of entities) {
    const key = entity.toLowerCase();
    if (ENTITY_TO_VERIFIED_HANDLE[key]) {
      const handle = ENTITY_TO_VERIFIED_HANDLE[key];
      if (!verifiedHandles.includes(handle)) {
        console.log(`Directory-verified IG handle: @${handle} (${entity})`);
        verifiedHandles.push(handle);
      }
    } else {
      unresolvedEntities.push(entity);
    }
  }

  if (unresolvedEntities.length > 0 && browser) {
    for (const entity of unresolvedEntities) {
      const slug = await searchInstagramHandleViaWeb(browser, entity, headline);
      if (slug && !verifiedHandles.includes(slug)) {
        console.log(`Web-search verified IG handle: @${slug} (${entity})`);
        verifiedHandles.push(slug);
      }
    }
  }

  return verifiedHandles.slice(0, 6);
}

async function resolveInstagramLocationId(locationQuery) {
  const query = (locationQuery || '').trim();
  if (!query) return null;

  const token = (process.env.IG_ACCESS_TOKEN || '').trim();
  try {
    const url = new URL(`https://graph.facebook.com/${GRAPH_VERSION}/pages/search`);
    url.searchParams.set('type', 'place');
    url.searchParams.set('q', query);
    url.searchParams.set('fields', 'id,name');
    url.searchParams.set('limit', '3');
    url.searchParams.set('access_token', token);

    const res = await fetch(url.toString());
    const json = await res.json();
    if (Array.isArray(json.data) && json.data.length > 0 && json.data[0].id) {
      console.log(`Resolved IG location tag: "${json.data[0].name}" (${json.data[0].id})`);
      return String(json.data[0].id);
    }
  } catch {}
  return null;
}

function appendMentionsToCaption(caption, handles = []) {
  if (!handles.length) return caption;
  const missingMentions = handles
    .filter((h) => !new RegExp(`@${h.replace(/\./g, '\\.')}\\b`, 'i').test(caption))
    .map((h) => `@${h}`);
  if (!missingMentions.length) return caption;

  const withoutBrandTag = caption.replace(/#frontlinetelemetry\s*$/i, '').trim();
  return `${withoutBrandTag}\n${missingMentions.join(' ')} #frontlinetelemetry`;
}

async function fetchInstagramAudioForStory({ isSadNews = false, audioSearchQueries = [] } = {}) {
  const igUserId = (process.env.IG_USER_ID || '').trim();
  const token = (process.env.IG_ACCESS_TOKEN || '').trim();
  let lastApiError = '';

  const fallbackSadTracks = [
    'Sad Emotional Piano',
    'Interstellar Hans Zimmer',
    'Sad Violin Instrumental',
    'Time Hans Zimmer',
  ];
  const fallbackStandardTracks = [
    'Interstellar Hans Zimmer',
    'Experience Ludovico Einaudi',
    'Time Hans Zimmer',
    'Dramatic News Instrumental',
  ];

  const candidateTracks = (
    Array.isArray(audioSearchQueries) && audioSearchQueries.length > 0
      ? audioSearchQueries
      : isSadNews
      ? fallbackSadTracks
      : fallbackStandardTracks
  )
    .map((q) => String(q || '').trim())
    .filter(Boolean)
    .slice(0, 4);

  const blockedUpbeatPattern = /\b(party|dance|happy|celebrat|funk|upbeat|club|dj|remix|hype|bhangra|meme|funny)\b/i;

  console.log(`Checking Gemini's ${candidateTracks.length} selected audio tracks one-by-one on Instagram: ${JSON.stringify(candidateTracks)}`);

  for (let i = 0; i < candidateTracks.length; i++) {
    const trackQuery = candidateTracks[i];
    for (const audioType of ['music', 'original_sound']) {
      try {
        const url = new URL(`https://graph.facebook.com/${GRAPH_VERSION}/ig_audio`);
        url.searchParams.set('audio_type', audioType);
        url.searchParams.set('user_id', igUserId);
        url.searchParams.set('search_query', trackQuery);
        url.searchParams.set('access_token', token);

        const res = await fetch(url.toString());
        const json = await res.json();

        if (json.error) {
          lastApiError = json.error.message;
          console.warn(`ig_audio lookup (${audioType}, "${trackQuery}") notice: ${json.error.message}`);
          if (/permission|not supported|Invalid OAuth|Unknown path/i.test(lastApiError)) {
            throw new InstagramAudioApiFatalError(lastApiError);
          }
          continue;
        }

        const tracks = Array.isArray(json.audio) ? json.audio : Array.isArray(json.data) ? json.data : [];
        if (tracks.length > 0) {
          const matchedTrack = isSadNews
            ? tracks.find((t) => t.audio_id && !blockedUpbeatPattern.test(String(t.title || '')))
            : tracks.find((t) => t.audio_id);

          if (matchedTrack) {
            console.log(
              `Found Gemini pick #${i + 1} ("${trackQuery}") on Instagram (${audioType}): "${matchedTrack.title || trackQuery}" by ${matchedTrack.display_artist || matchedTrack.ig_username || 'Instagram'} (audio_id=${matchedTrack.audio_id})`
            );
            return {
              audio_id: matchedTrack.audio_id,
              title: matchedTrack.title || trackQuery,
              artist: matchedTrack.display_artist || matchedTrack.ig_username || '',
              audio_type: audioType,
            };
          }
        }
      } catch (err) {
        if (err instanceof InstagramAudioApiFatalError) throw err;
        console.warn(`ig_audio search error for "${trackQuery}": ${err.message}`);
      }
    }
    console.log(`Track #${i + 1} ("${trackQuery}") not available in IG Audio API Ã¢â‚¬â€ checking next...`);
  }

  if (lastApiError && /permission|not supported|Invalid OAuth|Unknown path/i.test(lastApiError)) {
    throw new InstagramAudioApiFatalError(`Instagram Audio API unavailable for this token (${lastApiError})`);
  }
  return null;
}

async function renderTransparentReelGraphicsPng(
  browser,
  { cardHeadline, cardSummary },
  outPngPath = './tmp_reel_overlay.png'
) {
  const templatePath = findReelTemplateFile();
  const mime = templatePath.toLowerCase().endsWith('.png') ? 'image/png' : 'image/jpeg';
  const rawTemplateBase64 = `data:${mime};base64,${fs.readFileSync(templatePath).toString('base64')}`;

  const page = await browser.newPage({ viewport: { width: 1080, height: 1920 } });
  try {
    const logoOnlyDataUrl = await page.evaluate(async (src) => {
      return new Promise((resolve) => {
        const img = new Image();
        img.onload = () => {
          const canvas = document.createElement('canvas');
          canvas.width = 1080;
          canvas.height = 1920;
          const ctx = canvas.getContext('2d');
          ctx.drawImage(img, 0, 0, 1080, 1920);
          const frame = ctx.getImageData(0, 0, 1080, 1920);
          const d = frame.data;

          for (let y = 0; y < 1920; y++) {
            for (let x = 0; x < 1080; x++) {
              const i = (y * 1080 + x) * 4;
              const r = d[i], g = d[i + 1], b = d[i + 2];
              const isRedLogo = y < 340 && x < 340 && r > 130 && g < 100 && b < 100;

              if (!isRedLogo) {
                d[i + 3] = 0;
              }
            }
          }
          ctx.putImageData(frame, 0, 0);
          resolve(canvas.toDataURL('image/png'));
        };
        img.src = src;
      });
    }, rawTemplateBase64);

    const html = `
    <!DOCTYPE html>
    <html>
    <head>
      <style>
        * { box-sizing: border-box; margin: 0; padding: 0; font-family: 'Segoe UI', Arial, sans-serif; }
        html, body {
          width: 1080px;
          height: 1920px;
          position: relative;
          background: transparent;
          color: #ffffff;
          overflow: hidden;
        }
        .dynamic-gradient {
          position: absolute;
          inset: 0;
          z-index: 1;
        }
        .template-elements {
          position: absolute;
          inset: 0;
          width: 1080px;
          height: 1920px;
          z-index: 2;
          pointer-events: none;
        }
        .content-box {
          position: absolute;
          bottom: 335px;
          left: 48px;
          right: 128px;
          text-align: center;
          z-index: 3;
          display: flex;
          flex-direction: column;
          align-items: center;
        }
        .headline {
          font-size: 46px;
          font-weight: 900;
          line-height: 1.13;
          color: #f59e0b;
          text-transform: uppercase;
          margin-bottom: 12px;
          text-shadow: 0 3px 16px rgba(0, 0, 0, 0.98);
        }
        .summary {
          font-size: 26px;
          font-weight: 600;
          line-height: 1.35;
          color: #ffffff;
          max-width: 890px;
          text-shadow: 0 2px 10px rgba(0, 0, 0, 0.95);
        }
        .corner-logo {
          position: absolute;
          top: 38px;
          left: 44px;
          width: 120px;
          height: 120px;
          object-fit: contain;
          z-index: 6;
          filter: drop-shadow(0 2px 10px rgba(0, 0, 0, 0.75));
        }
      </style>
    </head>
    <body>
      <div class="dynamic-gradient" id="grad"></div>
      <img class="template-elements" src="${logoOnlyDataUrl}" />
            <img class="corner-logo" src="${logoBase64}" style="display:${logoBase64 ? 'block' : 'none'}" />
      <div class="content-box" id="contentBox">
        <div class="headline" id="headlineText"></div>
        <div class="summary" id="summaryText"></div>
      </div>
    </body>
    </html>`;

    await page.setContent(html, { waitUntil: 'domcontentloaded', timeout: 15000 });

    await page.evaluate(
      ({ headline, summary }) => {
        document.getElementById('headlineText').textContent = headline;
        document.getElementById('summaryText').textContent = summary;

        const box = document.getElementById('contentBox');
        const grad = document.getElementById('grad');
        const rect = box.getBoundingClientRect();
        const textTopPercent = (rect.top / 1920) * 100;

        const fadeStart = Math.max(60, textTopPercent - 6).toFixed(1);
        const fadeMid = Math.max(64, textTopPercent - 2).toFixed(1);
        const solidBlack = Math.max(68, textTopPercent + 3).toFixed(1);

        grad.style.background = `linear-gradient(
          180deg,
          rgba(0, 0, 0, 0) 0%,
          rgba(0, 0, 0, 0) ${fadeStart}%,
          rgba(0, 0, 0, 0.72) ${fadeMid}%,
          rgba(0, 0, 0, 0.95) ${solidBlack}%,
          rgba(0, 0, 0, 1) 100%
        )`;
      },
      { headline: cardHeadline, summary: cardSummary }
    );

    await page.waitForTimeout(300);
    await page.screenshot({ path: outPngPath, type: 'png', omitBackground: true });
    return outPngPath;
  } finally {
    await page.close();
  }
}

function buildTrendingHashtags(rawTags, niche = 'world') {
  const defaults = niche === 'war'
    ? ['#warnews', '#breakingnews', '#worldnews', '#geopolitics', '#defense', '#militarynews', '#globalconflict', '#internationalsecurity', '#liveupdates']
    : ['#worldnews', '#breakingnews', '#geopolitics', '#globalnews', '#internationalnews', '#latestnews', '#currentaffairs', '#newsupdate', '#trendingnews'];
  const parsed = Array.isArray(rawTags)
    ? rawTags
    : String(rawTags || '').split(/[\s,]+/).filter(Boolean);
  const cleaned = [...parsed, ...defaults]
    .map((t) => '#' + t.replace(/^#+/, '').replace(/[^a-zA-Z0-9_]/g, '').toLowerCase())
    .filter((t) => t.length > 2 && t !== '#frontlinetelemetry');
  return ['#frontlinetelemetry', ...new Set(cleaned)].slice(0, 28).join(' ');
}

const TOPIC_HISTORY_FILE = path.join(__dirname, 'posted_topics.json');
const TOPIC_TTL_MS = 14 * 24 * 60 * 60 * 1000; // 14 days (2 weeks)
const STOP_WORDS = new Set(['the','a','an','in','on','at','to','for','of','and','or','by','with','from','as','is','are','was','were','after','before','over','into','amid','near','off','says','say','new','news','report','reports','update','updates','breaking','live','latest','war','world']);

function normalizeHeadlineWords(text) {
  return String(text || '')
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter((w) => w.length > 2 && !STOP_WORDS.has(w));
}

function loadPostedTopics() {
  try {
    if (fs.existsSync(TOPIC_HISTORY_FILE)) {
      const raw = JSON.parse(fs.readFileSync(TOPIC_HISTORY_FILE, 'utf8'));
      const cutoff = Date.now() - TOPIC_TTL_MS;
      return Array.isArray(raw) ? raw.filter((item) => !item.ts || item.ts >= cutoff) : [];
    }
  } catch {}
  return [];
}

function savePostedTopic(headline) {
  const list = loadPostedTopics();
  list.unshift({ headline: String(headline || ''), words: normalizeHeadlineWords(headline), ts: Date.now() });
  // Prune anything older than 14 days (keep up to 1,000 entries as a safety cap)
  fs.writeFileSync(TOPIC_HISTORY_FILE, JSON.stringify(list.slice(0, 1000), null, 2), 'utf8');
}

function isDuplicateHeadline(candidateHeadline) {
  const candWords = normalizeHeadlineWords(candidateHeadline);
  if (candWords.length < 2) return false;
  const candSet = new Set(candWords);
  const history = loadPostedTopics();
  for (const item of history) {
    const prevWords = Array.isArray(item.words) ? item.words : normalizeHeadlineWords(item.headline);
    if (prevWords.length < 2) continue;
    let overlap = 0;
    for (const w of prevWords) {
      if (candSet.has(w)) overlap++;
    }
    const minLen = Math.min(candSet.size, prevWords.length);
    // Block if 55%+ of meaningful keywords match OR 3+ core words match (e.g. "us warship cuba")
    if (overlap >= 3 || (minLen > 0 && overlap / minLen >= 0.55)) {
      console.log(`Skipping duplicate story ("${candidateHeadline}" matches recent "${item.headline}", overlap=${overlap})`);
      return true;
    }
  }
  return false;
}

async function renderNewsCard(browser, { cardHeadline, cardSummary, articleImageBase64 }, outputPath) {
  const templatePath = findTemplateFile();
  const tplMime = templatePath.toLowerCase().endsWith('.png') ? 'image/png' : 'image/jpeg';
  const rawTemplateBase64 = `data:${tplMime};base64,${fs.readFileSync(templatePath).toString('base64')}`;

  // Load standalone logo.png directly from project root
  const logoPath = path.join(__dirname, 'logo.png');
  const rawLogoBase64 = fs.existsSync(logoPath)
    ? `data:image/png;base64,${fs.readFileSync(logoPath).toString('base64')}`
    : '';

  const page = await browser.newPage({ viewport: { width: 1080, height: 1350 }, deviceScaleFactor: 2 });
  try {
    // 1) Extract ONLY the white footer text (y > 1190) from Template.png with a transparent background
    //    so it blends seamlessly into the pure black gradient (no dark-gray horizontal bar seam).
    const templateFooterTextOnly = await page.evaluate(async (src) => {
      return new Promise((resolve) => {
        const img = new Image();
        img.onload = () => {
          const canvas = document.createElement('canvas');
          canvas.width = 1080;
          canvas.height = 1350;
          const ctx = canvas.getContext('2d');
          ctx.drawImage(img, 0, 0, 1080, 1350);
          const frame = ctx.getImageData(0, 0, 1080, 1350);
          const d = frame.data;

          for (let y = 0; y < 1350; y++) {
            for (let x = 0; x < 1080; x++) {
              const i = (y * 1080 + x) * 4;
              if (y <= 1190) {
                d[i + 3] = 0;
                continue;
              }
              const r = d[i], g = d[i + 1], b = d[i + 2];
              const lum = 0.299 * r + 0.587 * g + 0.114 * b;
              // Fade out the dark-gray background completely while preserving anti-aliased white text
              if (lum < 90) {
                d[i + 3] = 0;
              } else if (lum < 210) {
                d[i + 3] = Math.round(((lum - 90) / 120) * 255);
              }
            }
          }
          ctx.putImageData(frame, 0, 0);
          resolve(canvas.toDataURL('image/png'));
        };
        img.src = src;
      });
    }, rawTemplateBase64);

    // 2) Strip any white background box from logo.png automatically
    const cleanLogoBase64 = rawLogoBase64
      ? await page.evaluate(async (src) => {
          return new Promise((resolve) => {
            const img = new Image();
            img.onload = () => {
              const canvas = document.createElement('canvas');
              canvas.width = img.naturalWidth;
              canvas.height = img.naturalHeight;
              const ctx = canvas.getContext('2d');
              ctx.drawImage(img, 0, 0);
              const frame = ctx.getImageData(0, 0, canvas.width, canvas.height);
              const d = frame.data;
              for (let i = 0; i < d.length; i += 4) {
                const r = d[i], g = d[i + 1], b = d[i + 2];
                // Remove near-white background pixels while keeping dark/colored logo ink smooth
                if (r > 235 && g > 235 && b > 235) {
                  d[i + 3] = 0;
                } else if (r > 200 && g > 200 && b > 200) {
                  d[i + 3] = Math.round(((235 - Math.min(r, g, b)) / 35) * 255);
                }
              }
              ctx.putImageData(frame, 0, 0);
              resolve(canvas.toDataURL('image/png'));
            };
            img.src = src;
          });
        }, rawLogoBase64)
      : '';

    const html = `
    <!DOCTYPE html>
    <html>
    <head>
      <style>
        * { box-sizing: border-box; margin: 0; padding: 0; font-family: 'Segoe UI', Arial, sans-serif; }
        body {
          width: 1080px;
          height: 1350px;
          position: relative;
          background: #000000;
          color: #ffffff;
          overflow: hidden;
        }
        /* Layer 1: News photo */
        .news-photo {
          position: absolute;
          inset: 0;
          width: 1080px;
          height: 1350px;
          object-fit: cover;
          object-position: center 20%;
          z-index: 1;
        }
        /* Layer 2: Smooth gradient fading into pure black all the way to the bottom */
        .dynamic-gradient {
          position: absolute;
          inset: 0;
          z-index: 2;
        }
        /* Layer 3: Untouched Template.png footer text ONLY (background stripped for seamless blend) */
        .template-footer {
          position: absolute;
          inset: 0;
          width: 1080px;
          height: 1350px;
          z-index: 4;
          pointer-events: none;
        }
        /* Layer 4: Headline & summary placed cleanly above the footer */
        .content-box {
          position: absolute;
          bottom: 165px;
          left: 56px;
          right: 56px;
          text-align: center;
          z-index: 5;
          display: flex;
          flex-direction: column;
          align-items: center;
        }
        .headline {
          font-size: 50px;
          font-weight: 900;
          line-height: 1.14;
          color: #f59e0b;
          text-transform: uppercase;
          margin-bottom: 14px;
          text-shadow: 0 3px 18px rgba(0, 0, 0, 0.95);
        }
        .summary {
          font-size: 27px;
          font-weight: 600;
          line-height: 1.36;
          color: #f3f4f6;
          max-width: 960px;
          text-shadow: 0 2px 10px rgba(0, 0, 0, 0.9);
        }
        /* Layer 5: Standalone logo.png pinned top-left AFTER all other layers (white bg removed) */
        .corner-logo {
          position: absolute;
          top: 36px;
          left: 42px;
          width: 130px;
          height: 130px;
          object-fit: contain;
          z-index: 6;
          pointer-events: none;
          filter: drop-shadow(0 2px 10px rgba(0, 0, 0, 0.75));
        }
      </style>
    </head>
    <body>
      <img class="news-photo" src="${articleImageBase64}" />
      <div class="dynamic-gradient" id="grad"></div>
      <img class="template-footer" src="${templateFooterTextOnly}" />
      <div class="content-box" id="contentBox">
        <div class="headline" id="headlineText"></div>
        <div class="summary" id="summaryText"></div>
      </div>
      ${cleanLogoBase64 ? `<img class="corner-logo" src="${cleanLogoBase64}" />` : ''}
    </body>
    </html>`;

    await page.setContent(html, { waitUntil: 'domcontentloaded', timeout: 15000 });

    await page.evaluate(
      ({ headline, summary }) => {
        document.getElementById('headlineText').textContent = headline;
        document.getElementById('summaryText').textContent = summary;

        const box = document.getElementById('contentBox');
        const grad = document.getElementById('grad');
        const rect = box.getBoundingClientRect();
        const textTopPercent = (rect.top / 1350) * 100;

        const fadeStart = Math.max(38, textTopPercent - 16).toFixed(1);
        const fadeMid = Math.max(46, textTopPercent - 6).toFixed(1);
        const solidBlack = Math.max(52, textTopPercent + 1).toFixed(1);

        grad.style.background = `linear-gradient(
          180deg,
          rgba(0, 0, 0, 0.12) 0%,
          rgba(0, 0, 0, 0) 25%,
          rgba(0, 0, 0, 0) ${fadeStart}%,
          rgba(0, 0, 0, 0.72) ${fadeMid}%,
          rgba(0, 0, 0, 1) ${solidBlack}%,
          rgba(0, 0, 0, 1) 100%
        )`;
      },
      { headline: cardHeadline, summary: cardSummary }
    );

    await page.waitForTimeout(400);
    await page.screenshot({ path: outputPath, type: 'jpeg', quality: 98 });
  } finally {
    await page.close();
  }
}

async function renderNewsReel(
  browser,
  {
    rawVideoPath,
    cardHeadline,
    cardSummary,
    useNativeIgAudio = false,
  },
  outputPath
) {
  const overlayPng = await renderTransparentReelGraphicsPng(browser, {
    cardHeadline,
    cardSummary,
  });

  try {
    const videoFilter = [
      `[0:v]scale=1080:1920:force_original_aspect_ratio=increase,crop=1080:1920,fps=30,setsar=1[bg]`,
      `[1:v]scale=1080:1920[tpl]`,
      `[bg][tpl]overlay=0:0[outv]`,
    ].join(';');

    const ffmpegArgs = [
      '-y',
      '-i', rawVideoPath,
      '-i', overlayPng,
      '-filter_complex', videoFilter,
      '-map', '[outv]',
    ];

    if (useNativeIgAudio) {
      ffmpegArgs.push('-an');
    } else {
      ffmpegArgs.push('-map', '0:a', '-c:a', 'aac', '-b:a', '128k');
    }

    ffmpegArgs.push(
      '-t', '14',
      '-c:v', 'libx264',
      '-preset', 'ultrafast',
      '-crf', '22',
      '-pix_fmt', 'yuv420p',
      '-movflags', '+faststart',
      outputPath
    );

    execFileSync('ffmpeg', ffmpegArgs, { stdio: 'inherit', timeout: 60000 });
  } finally {
    if (fs.existsSync(overlayPng)) fs.unlinkSync(overlayPng);
  }
}

async function uploadToPublicUrl(filePath) {
  const result = await cloudinary.uploader.upload(filePath, {
    folder: 'frontline-news-bot',
    format: 'jpg',
  });
  return { url: result.secure_url, publicId: result.public_id };
}

async function uploadVideoToPublicUrl(filePath) {
  const result = await cloudinary.uploader.upload(filePath, {
    folder: 'frontline-news-bot-reels',
    resource_type: 'video',
    format: 'mp4',
  });
  return { url: result.secure_url, publicId: result.public_id };
}

async function waitForMediaContainerReady(creationId, token, maxAttempts = 20) {
  for (let i = 0; i < maxAttempts; i++) {
    await sleep(5000);
    const res = await fetch(
      `https://graph.facebook.com/${GRAPH_VERSION}/${creationId}?fields=status_code,status&access_token=${encodeURIComponent(token)}`
    );
    const data = await res.json();
    if (data.status_code === 'FINISHED') return;
    if (data.status_code === 'ERROR' || data.status_code === 'EXPIRED') {
      throw new Error(`Reel processing failed: ${JSON.stringify(data)}`);
    }
  }
  throw new Error('Timed out waiting for Instagram Reel container to finish processing');
}

async function createContainerWithSmartUserTags(igUserId, token, basePayload, candidateTags = []) {
  let activeTags = [...candidateTags];

  while (true) {
    const payload = { ...basePayload, access_token: token };
    if (activeTags.length > 0) {
      payload.user_tags = activeTags;
    }

    const res = await fetch(`https://graph.facebook.com/${GRAPH_VERSION}/${igUserId}/media`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const data = await res.json();

    if (data.id) {
      if (activeTags.length > 0) {
        console.log(`Attached native Tag People (user_tags): ${activeTags.map((t) => '@' + t.username).join(', ')}`);
      }
      return data;
    }

    if (activeTags.length === 0) {
      return data;
    }

    const errMsg = JSON.stringify(data);
    console.warn(`user_tags rejected (${errMsg})`);

    const blockedMatch = activeTags.find((t) =>
      new RegExp(`\\b${t.username.replace(/\./g, '\\.')}\\b`, 'i').test(errMsg)
    );
    if (blockedMatch) {
      console.log(`Removing @${blockedMatch.username} from Tag People (account restricts tags) and retrying remaining tags...`);
      activeTags = activeTags.filter((t) => t.username !== blockedMatch.username);
      continue;
    }

    if (activeTags.length > 1) {
      console.log('Testing each handle individually for Tag People eligibility...');
      const allowedTags = [];
      for (const singleTag of activeTags) {
        const probeRes = await fetch(`https://graph.facebook.com/${GRAPH_VERSION}/${igUserId}/media`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ ...basePayload, user_tags: [singleTag], access_token: token }),
        });
        const probeData = await probeRes.json();
        if (probeData.id) {
          allowedTags.push(singleTag);
        } else {
          console.log(`Skipping Tag People for @${singleTag.username} (privacy restricted)`);
        }
      }
      activeTags = allowedTags;
      continue;
    }

    activeTags = [];
  }
}

async function publishToInstagram(imageUrl, caption, { verifiedHandles = [], locationId = null } = {}) {
  const igUserId = (process.env.IG_USER_ID || '').trim();
  const token = (process.env.IG_ACCESS_TOKEN || '').trim();

  const tagCoordinates = [
    { x: 0.35, y: 0.36 },
    { x: 0.65, y: 0.36 },
    { x: 0.35, y: 0.48 },
    { x: 0.65, y: 0.48 },
  ];
  const userTags = verifiedHandles.slice(0, 15).map((username, idx) => ({
    username,
    x: tagCoordinates[idx % tagCoordinates.length].x,
    y: tagCoordinates[idx % tagCoordinates.length].y,
  }));

  const basePayload = {
    image_url: imageUrl,
    caption,
  };
  if (locationId) basePayload.location_id = locationId;

  const createData = await createContainerWithSmartUserTags(igUserId, token, basePayload, userTags);
  if (!createData.id) {
    throw new Error(`Container creation failed: ${JSON.stringify(createData)}`);
  }

  await sleep(4000);

  const publishRes = await fetch(
    `https://graph.facebook.com/${GRAPH_VERSION}/${igUserId}/media_publish`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        creation_id: createData.id,
        access_token: token,
      }),
    }
  );
  const publishData = await publishRes.json();
  if (!publishData.id) {
    throw new Error(`Publish failed: ${JSON.stringify(publishData)}`);
  }

  return publishData.id;
}

async function publishReelToInstagram(
  videoUrl,
  caption,
  selectedAudio = null,
  locationId = null,
  verifiedHandles = []
) {
  const igUserId = (process.env.IG_USER_ID || '').trim();
  const token = (process.env.IG_ACCESS_TOKEN || '').trim();

  const reelUserTags = verifiedHandles.slice(0, 15).map((username) => ({ username }));

  const basePayload = {
    media_type: 'REELS',
    video_url: videoUrl,
    caption,
    share_to_feed: true,
  };
  if (selectedAudio?.audio_id) {
    basePayload.audio_configuration = {
      audio_id: selectedAudio.audio_id,
    };
  }
  if (locationId) {
    basePayload.location_id = locationId;
  }

  const createData = await createContainerWithSmartUserTags(igUserId, token, basePayload, reelUserTags);

  if (!createData.id && basePayload.audio_configuration) {
    throw new Error(`Instagram rejected audio_configuration (strict no-fallback rule): ${JSON.stringify(createData)}`);
  }

  if (!createData.id) {
    throw new Error(`Reel container creation failed: ${JSON.stringify(createData)}`);
  }

  await waitForMediaContainerReady(createData.id, token);

  const publishRes = await fetch(
    `https://graph.facebook.com/${GRAPH_VERSION}/${igUserId}/media_publish`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        creation_id: createData.id,
        access_token: token,
      }),
    }
  );
  const publishData = await publishRes.json();
  if (!publishData.id) {
    throw new Error(`Reel publish failed: ${JSON.stringify(publishData)}`);
  }

  return publishData.id;
}

async function checkAndPostNews() {
  const state = getState();
  const selectedPool = FEEDS_BY_NICHE[activeNiche] || NICHE_FEEDS;
  const orderedFeeds = Array.from({ length: selectedPool.length }, (_, i) =>
    selectedPool[(state.turn + i) % selectedPool.length]
  );

  const browser = await chromium.launch();
  let postedThisRun = false;
  let storiesEvaluated = 0;
  const MAX_STORIES_PER_RUN = 10;

  try {
    for (let fIdx = 0; fIdx < orderedFeeds.length; fIdx++) {
      const feedSource = orderedFeeds[fIdx];
      if (fIdx > 0) await sleep(2000);

      console.log(`[${new Date().toLocaleTimeString()}] Checking ${feedSource.niche} feed (${postMode})...`);

      let feed;
      try {
        feed = await fetchFeedWithRetry(feedSource.url);
      } catch (feedErr) {
        console.warn(`Skipping ${feedSource.niche} feed due to fetch error: ${feedErr.message}`);
        continue;
      }
      if (!feed || !Array.isArray(feed.items)) continue;

      const latestItems = feed.items.slice(0, 10);

      for (const item of latestItems) {
        if (storiesEvaluated >= MAX_STORIES_PER_RUN) {
          console.log(`Reached ${MAX_STORIES_PER_RUN} candidate checks for [${activeNiche}] Ã¢â‚¬â€ stopping early to conserve Gemini quota.`);
          break;
        }
        if (!item.link || state.links.includes(item.link)) continue;
        if (!isFreshRelevantArticle(item)) continue;

        const dedupCheck = isDuplicateStory({
          title: item.title || '',
          url: item.link || '',
          summary: item.contentSnippet || '',
          niche: feedSource.key || activeNiche,
        });
        if (dedupCheck.dup) {
          console.log(`Skipping duplicate [${feedSource.niche}] (${dedupCheck.reason}): ${item.title}`);
          continue;
        }

        storiesEvaluated++;

        try {
          console.log(`New [${feedSource.niche}] story (${postMode}): ${item.title}`);
          const copy = await generateNewsCopy(item.title, item.contentSnippet || '', feedSource.niche);

          const verifiedHandles = await resolveVerifiedHandlesViaGoogleSearch(copy.tagEntities, {
            headline: item.title || copy.cardHeadline,
            browser,
          });

          const locationId = await resolveInstagramLocationId(copy.locationQuery);
          const finalCaption = (appendMentionsToCaption(copy.caption, verifiedHandles)).includes('#frontlinetelemetry') ? (appendMentionsToCaption(copy.caption, verifiedHandles)) : `${appendMentionsToCaption(copy.caption, verifiedHandles)}\n\n#frontlinetelemetry`;
          if (verifiedHandles.length > 0) {
            console.log(`Verified IG tags/mentions: ${verifiedHandles.map((h) => '@' + h).join(', ')}`);
          } else {
            console.log('No specific IG handles required for this story.');
          }

          let mediaId = '';
          if (postMode === 'reel') {
            let isFromStaticImage = false;
            let rawVideoPath = await searchAndDownloadVideo(browser, copy.imageKeyword, copy.cardHeadline);
            if (!rawVideoPath) {
              console.log(`No title-verified video clip for "${copy.imageKeyword}" Ã¢â‚¬â€ falling back to animated photo.`);
              const fallbackImg =
                (await fetchEditorialImageFromArticle(browser, item.link, copy.cardHeadline, copy.imageKeyword)) ||
                (await searchImageViaPlaywright(browser, copy.imageKeyword, copy.cardHeadline));
              if (fallbackImg) {
                rawVideoPath = buildMotionClipFromImage(fallbackImg);
                isFromStaticImage = Boolean(rawVideoPath);
              }
            }
            if (!rawVideoPath) {
              console.log(`No usable video or verified photo for "${copy.imageKeyword}" Ã¢â‚¬â€ skipping.`);
              continue;
            }

            const hasAudioTrack = !isFromStaticImage && videoHasAudioStream(rawVideoPath);
            const needsInstagramLibraryAudio = isFromStaticImage || !hasAudioTrack;

            const isSadNews = isSadOrTragicNews({
              title: item.title || copy.cardHeadline,
              summary: item.contentSnippet || copy.cardSummary,
              isSensitiveOrTragic: copy.isSensitiveOrTragic,
              storyMood: copy.storyMood,
            });

            let selectedAudio = null;
            if (needsInstagramLibraryAudio) {
              selectedAudio = await fetchInstagramAudioForStory({
                isSadNews,
                audioSearchQueries: copy.audioSearchQueries,
              });
              if (!selectedAudio) {
                if (fs.existsSync(rawVideoPath)) fs.unlinkSync(rawVideoPath);
                const reasonLabel = isSadNews ? 'sad Instagram audio' : 'Gemini-selected Instagram audio';
                throw new Error(`No ${reasonLabel} returned from ig_audio API Ã¢â‚¬â€ skipping Reel (strictly no royalty-free or silent fallback).`);
              }
            }

            await renderNewsReel(
              browser,
              {
                rawVideoPath,
                cardHeadline: copy.cardHeadline,
                cardSummary: copy.cardSummary,
                useNativeIgAudio: needsInstagramLibraryAudio,
              },
              LOCAL_MP4
            );

            const reelLayoutOk = await verifyFinalRenderedAssetBeforeUpload(LOCAL_MP4, {
              isReel: true,
              headline: copy.cardHeadline,
              expectedSubject: copy.imageKeyword,
            });
            if (!reelLayoutOk) {
              if (fs.existsSync(rawVideoPath)) fs.unlinkSync(rawVideoPath);
              if (fs.existsSync(LOCAL_MP4)) fs.unlinkSync(LOCAL_MP4);
              continue;
            }

            const { url, publicId } = await uploadVideoToPublicUrl(LOCAL_MP4);
            try {
              mediaId = await publishReelToInstagram(
                url,
                finalCaption,
                selectedAudio,
                locationId,
                verifiedHandles
              );
            } finally {
              if (fs.existsSync(rawVideoPath)) fs.unlinkSync(rawVideoPath);
              if (fs.existsSync(LOCAL_MP4)) fs.unlinkSync(LOCAL_MP4);
              await cloudinary.uploader.destroy(publicId, { resource_type: 'video' });
            }
          } else {
            const articleImageBase64 =
              (await fetchEditorialImageFromArticle(browser, item.link, copy.cardHeadline, copy.imageKeyword)) ||
              (await searchImageViaPlaywright(browser, copy.imageKeyword, copy.cardHeadline));

            if (!articleImageBase64) {
              console.log(`No vision-verified photo for "${copy.imageKeyword}" Ã¢â‚¬â€ skipping.`);
              continue;
            }
            console.log(`Vision-verified photo attached (${copy.imageKeyword}).`);

            await renderNewsCard(browser, { ...copy, articleImageBase64 }, LOCAL_JPG);

            const postLayoutOk = await verifyFinalRenderedAssetBeforeUpload(LOCAL_JPG, {
              isReel: false,
              headline: copy.cardHeadline,
              expectedSubject: copy.imageKeyword,
            });
            if (!postLayoutOk) {
              if (fs.existsSync(LOCAL_JPG)) fs.unlinkSync(LOCAL_JPG);
              continue;
            }

            const { url, publicId } = await uploadToPublicUrl(LOCAL_JPG);
            mediaId = await publishToInstagram(url, finalCaption, { verifiedHandles, locationId });

            if (fs.existsSync(LOCAL_JPG)) fs.unlinkSync(LOCAL_JPG);
            await cloudinary.uploader.destroy(publicId);
          }

          console.log(`Published [${feedSource.niche}] ${postMode} to Instagram! Media ID: ${mediaId}`);
          state.links.push(item.link);
          state.turn = (state.turn + 1) % selectedPool.length;
          saveState(state);

          recordPublishedStory({
            title: item.title || '',
            url: item.link || '',
            summary: item.contentSnippet || '',
            niche: feedSource.key || activeNiche,
          });

          postedThisRun = true;
          break;
        } catch (err) {
          if (err instanceof InstagramAudioApiFatalError) {
            console.warn(`Stopping [${activeNiche}] (reel) immediately: Instagram Audio API unavailable (${err.message})`);
            return;
          }
          if (String(err.message || '').includes('Session has expired') || String(err.message || '').includes('"code":190')) {
            console.error('FATAL: Meta IG_ACCESS_TOKEN expired (code 190). Stopping run immediately to save Gemini quota.');
            process.exit(1);
          }
          console.error('Error processing item:', err.message);
        }
      }

      if (postedThisRun || storiesEvaluated >= MAX_STORIES_PER_RUN) break;
    }
  } finally {
    if (!postedThisRun) {
      console.log(`No new unposted articles in [${activeNiche}] (${postMode}) right now.`);
    }
    await browser.close();
  }
}

await checkAndPostNews();
if (args.includes('--loop')) {
  console.log('Waiting 1 hour for next post...');
  setInterval(checkAndPostNews, 60 * 60 * 1000);
} else {
  process.exit(0);
}









