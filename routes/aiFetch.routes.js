import express from 'express';
import nodemailer from 'nodemailer';
import { tournamentsList } from './tournaments.routes.js';
import { connectToDatabase } from '../config/db.js';

const router = express.Router();
const OFFICIAL_LT_EMAIL = (process.env.GMAIL_USER || 'livetournaments.in@gmail.com').trim();

function createResearchMailTransporter() {
  const user = OFFICIAL_LT_EMAIL;
  const pass = (process.env.GMAIL_APP_PASSWORD || 'ngdrnjgwbjfglfga').trim().replace(/\s+/g, '');
  if (!user || !pass) return null;
  return nodemailer.createTransport({
    host: 'smtp.gmail.com',
    port: 587,
    secure: false,
    requireTLS: true,
    auth: { user, pass },
    tls: { rejectUnauthorized: false },
    connectionTimeout: 5000,
    greetingTimeout: 5000,
    socketTimeout: 8000
  });
}

async function dispatchEmailViaHttpsOrSmtp({ type, subject, text, userEmail, userName, details }) {
  // 1. Try HTTPS relay on Vercel first (works on Render where raw SMTP ports 25/465/587 are blocked)
  try {
    const relayResp = await fetch('https://lt-fe.vercel.app/api/notify-email', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ type, subject, text, userEmail, userName, details })
    });
    if (relayResp.ok) {
      const data = await relayResp.json();
      if (data?.success) {
        console.log(`[Email Relay] Dispatched "${subject}" via Vercel HTTPS relay`);
        return true;
      }
    } else {
      console.warn(`[Email Relay] Vercel HTTPS relay returned HTTP ${relayResp.status}`);
    }
  } catch (e) {
    console.warn('[Email Relay] Vercel HTTPS relay error:', e.message);
  }

  // 2. Fallback to direct SMTP (works locally)
  try {
    const transporter = createResearchMailTransporter();
    if (!transporter) return false;
    await transporter.sendMail({
      from: `"LiveTournaments.in AI Research" <${OFFICIAL_LT_EMAIL}>`,
      to: OFFICIAL_LT_EMAIL,
      subject,
      text
    });
    console.log(`[Email SMTP] Dispatched "${subject}" via direct SMTP`);
    return true;
  } catch (err) {
    console.warn('[Email SMTP] Direct SMTP error:', err.message);
    return false;
  }
}

async function sendSocialResearchEmailDigest({ query, platform, ytCount, igCount, fbCount, results, triggerType = 'Manual Search' }) {
  try {
    const topLines = (results || []).slice(0, 10).map(
      (r, i) => `${i + 1}. [${r.platform.toUpperCase()}] ${r.channelName} — ${r.title}\n   Link: ${r.url}`
    ).join('\n\n');

    const sent = await dispatchEmailViaHttpsOrSmtp({
      type: `SOCIAL_SEARCHER_${triggerType.toUpperCase()}`,
      subject: `[LT.IN Social Searcher • ${triggerType}] "${query}" (YT: ${ytCount}, IG: ${igCount}, FB: ${fbCount})`,
      userEmail: OFFICIAL_LT_EMAIL,
      userName: 'AI Social Searcher',
      text: `LiveTournaments.in Social Media Research Report (India Only)\n\nTrigger: ${triggerType}\nQuery: ${query}\nPlatform: ${platform}\nTimestamp: ${new Date().toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' })} IST\nCounts -> YouTube: ${ytCount} | Instagram: ${igCount} | Facebook: ${fbCount}\n\nTop Results:\n\n${topLines || 'No results found.'}`
    });
    if (sent) {
      console.log(`[Social Searcher] Research email dispatched to ${OFFICIAL_LT_EMAIL} (${triggerType})`);
    }
    return sent;
  } catch (err) {
    console.warn('[Social Searcher] Email dispatch warning:', err.message);
    return false;
  }
}

const WINDOW_START = new Date('2026-12-14T00:00:00+05:30');
const WINDOW_END = new Date('2027-12-30T23:59:59+05:30');

function decodeHtmlEntities(str = '') {
  return str
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .trim();
}

async function fetchOfficialMetadata(targetUrl) {
  if (!targetUrl || !targetUrl.startsWith('http')) return null;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 4000);
  try {
    const resp = await fetch(targetUrl, {
      redirect: 'follow',
      signal: controller.signal,
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36'
      }
    });
    if (!resp.ok) return null;
    const html = await resp.text();
    const ogMatch =
      html.match(/<meta[^>]+property=["']og:image["'][^>]+content=["']([^"']+)["']/i) ||
      html.match(/<meta[^>]+content=["']([^"']+)["'][^>]+property=["']og:image["']/i) ||
      html.match(/<meta[^>]+name=["']twitter:image["'][^>]+content=["']([^"']+)["']/i) ||
      html.match(/<meta[^>]+content=["']([^"']+)["'][^>]+name=["']twitter:image["']/i);
    const imgUrl = ogMatch?.[1]?.trim();
    if (
      !imgUrl ||
      !imgUrl.startsWith('http') ||
      imgUrl.includes('googleusercontent.com') ||
      imgUrl.includes('google.com') ||
      imgUrl.includes('gstatic.com') ||
      (imgUrl.includes('logo') && imgUrl.endsWith('.svg'))
    ) {
      return null;
    }

    // Verify the cover image actually loads (HTTP 200 & image/* content-type)
    const imgCtrl = new AbortController();
    const imgTimeout = setTimeout(() => imgCtrl.abort(), 3000);
    try {
      const imgResp = await fetch(imgUrl, { method: 'HEAD', redirect: 'follow', signal: imgCtrl.signal });
      const cType = imgResp.headers.get('content-type') || '';
      if (!imgResp.ok || (cType && !cType.startsWith('image/'))) return null;
    } catch (e) {
      return null;
    } finally {
      clearTimeout(imgTimeout);
    }

    const ytMatch = html.match(/https?:\/\/(?:www\.)?(?:youtube\.com\/(?:watch\?v=|@|channel\/|c\/)[^\s"'<>]+|youtu\.be\/[^\s"'<>]+)/i);
    const igMatch = html.match(/https?:\/\/(?:www\.)?instagram\.com\/[^\s"'<>]+/i);

    return {
      finalUrl: resp.url || targetUrl,
      cardImage: imgUrl,
      youtubeUrl: ytMatch?.[0] || '',
      instagramUrl: igMatch?.[0] || ''
    };
  } catch (e) {
    return null;
  } finally {
    clearTimeout(timeout);
  }
}

function getGameCardImage(game = '') {
  const lower = game.toLowerCase();
  if (lower.includes('pubg')) return '/assets/tournament_pubg_mobile_4k.jpg';
  if (lower.includes('free fire')) return '/assets/tournament_bgmi_lan_warriors_4k.jpg';
  if (lower.includes('valorant')) return '/assets/tournament_pubg_ultimate_squad_4k.jpg';
  return '/assets/tournament_bgmi_showdown_4k.jpg';
}

function detectGame(text = '', fallbackGame = 'BGMI') {
  const lower = text.toLowerCase();
  if (lower.includes('bgmi') || lower.includes('battlegrounds mobile india') || lower.includes('bmps') || lower.includes('bgis')) return 'BGMI';
  if (lower.includes('free fire') || lower.includes('ffws') || lower.includes('ffic')) return 'Free Fire MAX';
  if (lower.includes('valorant') || lower.includes('vcl south asia')) return 'Valorant';
  if (lower.includes('pubg') || lower.includes('pmgc') || lower.includes('pmwc') || lower.includes('pmgo')) return 'PUBG Mobile';
  if (lower.includes('counter-strike') || lower.includes('cs2')) return 'Counter-Strike 2';
  return fallbackGame;
}

function isPastOrFinishedTitle(title = '') {
  const lower = title.toLowerCase();
  const pastYears = ['2019', '2020', '2021', '2022', '2023', '2024', '2025'];
  if (pastYears.some((y) => lower.includes(y))) return true;

  // Exclude already-finished match recaps, results, and fall 2026 events
  const finishedKeywords = [
    'winner',
    'wins ',
    'won ',
    'concluded',
    'recap',
    'highlights',
    'results',
    'standings',
    'points table',
    '2026 fall',
    'season 5'
  ];
  return finishedKeywords.some((kw) => lower.includes(kw));
}

function isWithinUpcomingWindow(dateStr, title = '') {
  if (isPastOrFinishedTitle(title)) return false;

  // If the title explicitly mentions 2027, it is in the Dec 14, 2026 - Dec 30, 2027 window
  if (title.includes('2027')) return true;

  // Otherwise check the publication/announcement date against [2026-12-14, 2027-12-30]
  if (!dateStr) return false;
  const parsed = new Date(dateStr);
  if (Number.isNaN(parsed.getTime())) return false;
  return parsed >= WINDOW_START && parsed <= WINDOW_END;
}

async function fetchGoogleNewsIndiaUpcoming(gameFilter = 'ALL') {
  const gameQuery =
    gameFilter === 'BGMI'
      ? '(BGMI OR "Battlegrounds Mobile India")'
      : gameFilter === 'FREEFIRE'
      ? '"Free Fire"'
      : gameFilter === 'VALORANT'
      ? 'Valorant'
      : '(BGMI OR "Free Fire" OR Valorant OR "PUBG Mobile")';

  const q = encodeURIComponent(`${gameQuery} India (2027 OR upcoming OR registration OR qualifier OR schedule)`);
  const rssUrl = `https://news.google.com/rss/search?q=${q}&hl=en-IN&gl=IN&ceid=IN:en`;

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 6500);
  try {
    const response = await fetch(rssUrl, {
      signal: controller.signal,
      headers: {
        'User-Agent': 'LiveTournaments.in/1.0 (+https://livetournaments.in)'
      }
    });
    if (!response.ok) return [];
    const xml = await response.text();
    const items = [];
    const itemRegex = /<item>([\s\S]*?)<\/item>/g;
    let match;
    let idx = 0;

    while ((match = itemRegex.exec(xml)) !== null && idx < 25) {
      const block = match[1];
      const rawTitle = block.match(/<title>([\s\S]*?)<\/title>/)?.[1] || '';
      const rawLink = block.match(/<link>([\s\S]*?)<\/link>/)?.[1] || '';
      const rawPubDate = block.match(/<pubDate>([\s\S]*?)<\/pubDate>/)?.[1] || '';
      const rawSource = block.match(/<source[^>]*>([\s\S]*?)<\/source>/)?.[1] || 'Official Web Source';

      const cleanTitle = decodeHtmlEntities(rawTitle).replace(/\s+-\s+[^-]+$/, '').trim();
      const sourceName = decodeHtmlEntities(rawSource);
      const sourceUrl = decodeHtmlEntities(rawLink);

      if (!cleanTitle || !sourceUrl) continue;
      if (!isWithinUpcomingWindow(rawPubDate, cleanTitle)) continue;

      const game = detectGame(cleanTitle, gameFilter === 'ALL' ? 'BGMI' : gameFilter);

      items.push({
        id: `official_rss_${idx}_${Buffer.from(cleanTitle).toString('base64').slice(0, 10)}`,
        title: cleanTitle,
        game,
        status: 'UPCOMING',
        region: 'India',
        format: game === 'Valorant' ? '5v5 Tactical' : 'Squad Battle Royale',
        cardImage: getGameCardImage(game),
        dateWindow: 'Dec 14, 2026 – Dec 30, 2027',
        sourceName,
        sourceUrl,
        publishedAt: rawPubDate ? new Date(rawPubDate).toISOString() : new Date().toISOString(),
        officialVerified: true
      });
      idx += 1;
    }
    return items;
  } catch (err) {
    console.warn('[AI Fetch] Google News RSS fetch warning:', err.message);
    return [];
  } finally {
    clearTimeout(timeout);
  }
}

async function fetchLiquipediaIndiaUpcoming(gameFilter = 'ALL') {
  const wikis = [];
  if (gameFilter === 'ALL' || gameFilter === 'BGMI') {
    wikis.push({ wiki: 'pubgmobile', query: 'Battlegrounds Mobile India 2027', game: 'BGMI' });
  }
  if (gameFilter === 'ALL' || gameFilter === 'FREEFIRE') {
    wikis.push({ wiki: 'freefire', query: 'Free Fire India 2027', game: 'Free Fire MAX' });
  }
  if (gameFilter === 'ALL' || gameFilter === 'VALORANT') {
    wikis.push({ wiki: 'valorant', query: 'VALORANT Challengers South Asia 2027', game: 'Valorant' });
  }

  const results = [];
  await Promise.all(
    wikis.map(async ({ wiki, query, game }) => {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 5500);
      try {
        const apiUrl = `https://liquipedia.net/${wiki}/api.php?action=opensearch&search=${encodeURIComponent(query)}&limit=5&namespace=0&format=json`;
        const resp = await fetch(apiUrl, {
          signal: controller.signal,
          headers: {
            'User-Agent': 'LiveTournamentsIndiaBot/1.0 (https://livetournaments.in; contact@livetournaments.in)'
          }
        });
        if (!resp.ok) return;
        const data = await resp.json();
        const titles = Array.isArray(data?.[1]) ? data[1] : [];
        const urls = Array.isArray(data?.[3]) ? data[3] : [];
        titles.forEach((title, i) => {
          const url = urls[i];
          if (!title || !url) return;
          if (!title.includes('2027') || isPastOrFinishedTitle(title)) return;
          results.push({
            id: `liquipedia_${wiki}_${i}_${Buffer.from(title).toString('base64').slice(0, 8)}`,
            title,
            game,
            status: 'UPCOMING',
            region: 'India / South Asia',
            format: game === 'Valorant' ? '5v5 Tactical' : 'Squad Battle Royale',
            cardImage: getGameCardImage(game),
            dateWindow: 'Dec 14, 2026 – Dec 30, 2027',
            sourceName: 'Liquipedia Official',
            sourceUrl: url,
            publishedAt: new Date().toISOString(),
            officialVerified: true
          });
        });
      } catch (err) {
        console.warn(`[AI Fetch] Liquipedia (${wiki}) warning:`, err.message);
      } finally {
        clearTimeout(timeout);
      }
    })
  );

  return results;
}

// GET /api/ai-fetch/tournaments?game=ALL|BGMI|FREEFIRE|VALORANT&q=...&includePrevious=true|false
router.get('/tournaments', async (req, res) => {
  try {
    const game = String(req.query.game || 'ALL').toUpperCase();
    const customQ = String(req.query.q || '').trim();
    const includePrevious = String(req.query.includePrevious || 'true') === 'true';

    const ytQuery1 = customQ
      ? `${customQ} India tournament`
      : game === 'BGMI'
      ? 'BGMI India tournament highlights finals'
      : game === 'FREEFIRE'
      ? 'Free Fire India tournament FFWS finals'
      : game === 'VALORANT'
      ? 'Valorant Challengers South Asia India tournament'
      : 'BGMI India tournament highlights finals';

    const [newsItems, wikiItems, ytPrimary, ytFf, ytPubg] = await Promise.all([
      fetchGoogleNewsIndiaUpcoming(game),
      fetchLiquipediaIndiaUpcoming(game),
      searchYouTubeReal(ytQuery1),
      !customQ && (game === 'ALL' || game === 'FREEFIRE') ? searchYouTubeReal('Free Fire India tournament FFWS finals') : Promise.resolve([]),
      !customQ && (game === 'ALL' || game === 'PUBG') ? searchYouTubeReal('PUBG Mobile PMGC esports tournament') : Promise.resolve([])
    ]);

    const ytItems = [...ytPrimary, ...ytFf, ...ytPubg];

    const ytMapped = (ytItems || []).map((v) => ({
      id: v.id,
      title: v.title,
      game: detectGame(v.title, game === 'ALL' ? 'BGMI' : game),
      status: includePrevious && (v.title.includes('2025') || v.title.includes('2026') || v.title.toLowerCase().includes('finals')) ? 'PREVIOUS / HIGHLIGHT' : 'LIVE',
      region: 'India',
      format: 'YouTube Official / Live Stream',
      cardImage: v.thumbnail,
      dateWindow: customQ ? `Search: ${customQ}` : 'Live, Upcoming & Previous • India',
      sourceName: v.channelName || 'YouTube Official',
      sourceUrl: v.url,
      youtubeUrl: v.url,
      channelLogo: v.channelLogo || '',
      publishedAt: new Date().toISOString(),
      officialVerified: true,
      hasOfficialSiteImage: true
    }));

    const combined = [...newsItems, ...wikiItems];
    const seenTitles = new Set();
    const deduplicated = combined.filter((item) => {
      const key = item.title.toLowerCase();
      if (seenTitles.has(key)) return false;
      seenTitles.add(key);
      return true;
    });

    // Fetch & verify real official cover image + social/YouTube links from each web tournament's site;
    // exclude any item that does NOT have a proper verified cover image (never use generic placeholders).
    const enriched = await Promise.all(
      deduplicated.map(async (item) => {
        const meta = await fetchOfficialMetadata(item.sourceUrl);
        if (!meta || !meta.cardImage || meta.cardImage.includes('google.com') || meta.cardImage.includes('gstatic.com')) {
          return null;
        }
        return {
          ...item,
          sourceUrl: meta.finalUrl || item.sourceUrl,
          cardImage: meta.cardImage,
          youtubeUrl: meta.youtubeUrl || '',
          instagramUrl: meta.instagramUrl || '',
          hasOfficialSiteImage: true
        };
      })
    );
    const combinedVerified = [...ytMapped, ...enriched.filter(Boolean)];
    const seenCoverImages = new Set();
    const seenFinalTitles = new Set();
    const verifiedWithCover = combinedVerified.filter((item) => {
      if (!item.cardImage || !item.cardImage.startsWith('http')) return false;
      if (item.cardImage.includes('googleusercontent.com') || item.cardImage.includes('gstatic.com')) return false;
      const imgKey = item.cardImage.split('?')[0].toLowerCase();
      const titleKey = (item.title || '').trim().toLowerCase();
      if (seenCoverImages.has(imgKey) || seenFinalTitles.has(titleKey)) return false;
      seenCoverImages.add(imgKey);
      seenFinalTitles.add(titleKey);
      return true;
    });

    return res.status(200).json({
      success: true,
      region: 'India',
      officialOnly: true,
      dateWindow: {
        from: '2026-12-14',
        to: '2027-12-30'
      },
      fetchedAt: new Date().toISOString(),
      count: verifiedWithCover.length,
      tournaments: verifiedWithCover
    });
  } catch (error) {
    return res.status(500).json({ success: false, error: error.message });
  }
});

// POST /api/ai-fetch/publish — Upload an official fetched tournament into live tournaments list
router.post('/publish', (req, res) => {
  try {
    const item = req.body || {};
    if (!item.title) {
      return res.status(400).json({ success: false, error: 'Tournament title is required' });
    }

    const newEntry = {
      _id: item.id || 'live_' + Date.now(),
      title: item.title,
      game: item.game || 'BGMI',
      tag: item.game || 'BGMI',
      year: '2027',
      description: `Official ${item.region || 'India'} upcoming esports event sourced from ${item.sourceName || 'Official Web Source'}.`,
      image:
        (item.game || '').toLowerCase().includes('pubg')
          ? '/assets/tournament_pubg_mobile_4k.jpg'
          : '/assets/tournament_bgmi_showdown_4k.jpg',
      prizePool: item.prizePool || 'Official Prize Pool',
      status: 'upcoming',
      featured: true,
      sourceUrl: item.sourceUrl || '',
      sourceName: item.sourceName || 'Official Source'
    };

    const exists = tournamentsList.some((t) => t.title.toLowerCase() === newEntry.title.toLowerCase());
    if (!exists) {
      tournamentsList.unshift(newEntry);
    }

    return res.status(201).json({
      success: true,
      message: 'Official upcoming tournament uploaded to Live Tournaments',
      tournament: newEntry
    });
  } catch (error) {
    return res.status(500).json({ success: false, error: error.message });
  }
});

// Helper: Real YouTube search scraper (India-only: gl=IN, India keyword enforced)
async function searchYouTubeReal(query = 'BGMI India live tournament', { liveOnly = false } = {}) {
  const indiaQuery = query.toLowerCase().includes('india') ? query : `${query} India`;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 7000);
  try {
    const liveParam = liveOnly ? '&sp=EgJAAQ%253D%253D' : '';
    const url = `https://www.youtube.com/results?search_query=${encodeURIComponent(indiaQuery)}&gl=IN&hl=en${liveParam}`;
    const resp = await fetch(url, {
      signal: controller.signal,
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
        'Accept-Language': 'en-IN,en;q=0.9'
      }
    });
    if (!resp.ok) return [];
    const html = await resp.text();
    const match = html.match(/var ytInitialData = (\{[\s\S]*?\});<\/script>/);
    if (!match) return [];
    const data = JSON.parse(match[1]);

    const contents =
      data?.contents?.twoColumnSearchResultsRenderer?.primaryContents?.sectionListRenderer?.contents || [];
    const videos = [];

    for (const section of contents) {
      const items = section?.itemSectionRenderer?.contents || [];
      for (const item of items) {
        const v = item?.videoRenderer;
        if (!v || !v.videoId) continue;
        const isLiveBadge = Array.isArray(v.badges) && v.badges.some(
          (b) => b?.metadataBadgeRenderer?.style === 'BADGE_STYLE_TYPE_LIVE_NOW' || b?.metadataBadgeRenderer?.label === 'LIVE'
        );
        const isLiveOverlay = Array.isArray(v.thumbnailOverlays) && v.thumbnailOverlays.some(
          (o) => o?.thumbnailOverlayTimeStatusRenderer?.style === 'LIVE'
        );
        const isLiveNow = isLiveBadge || isLiveOverlay;
        if (liveOnly && !isLiveNow) continue;

        const title = v.title?.runs?.map((r) => r.text).join('') || 'YouTube Video';
        const channelName = v.ownerText?.runs?.[0]?.text || 'YouTube Channel';
        const channelLogo =
          v.channelThumbnailSupportedRenderers?.channelThumbnailWithLinkRenderer?.thumbnail?.thumbnails?.[0]?.url || '';
        const views = v.shortViewCountText?.simpleText || v.viewCountText?.simpleText || '';
        const publishedTime = isLiveNow ? 'LIVE NOW' : (v.publishedTimeText?.simpleText || '');
        const thumbnail = `https://i.ytimg.com/vi/${v.videoId}/hqdefault.jpg`;

        videos.push({
          id: `yt_${v.videoId}`,
          platform: 'youtube',
          videoId: v.videoId,
          isLiveNow,
          title,
          channelName,
          channelLogo,
          views,
          publishedTime,
          thumbnail,
          url: `https://www.youtube.com/watch?v=${v.videoId}`
        });
        if (videos.length >= 12) break;
      }
      if (videos.length >= 12) break;
    }
    return videos;
  } catch (err) {
    console.warn('[Social Searcher] YouTube search warning:', err.message);
    return [];
  } finally {
    clearTimeout(timeout);
  }
}

// Helper: Real Instagram search via Google News/Web RSS (India-only: site:instagram.com + India)
async function searchInstagramReal(query = 'BGMI esports India') {
  const indiaQuery = query.toLowerCase().includes('india') ? query : `${query} India`;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 6500);
  try {
    const q = encodeURIComponent(`site:instagram.com ${indiaQuery}`);
    const rssUrl = `https://news.google.com/rss/search?q=${q}&hl=en-IN&gl=IN&ceid=IN:en`;
    const resp = await fetch(rssUrl, {
      signal: controller.signal,
      headers: { 'User-Agent': 'LiveTournaments.in/1.0 (+https://livetournaments.in)' }
    });
    if (!resp.ok) return [];
    const xml = await resp.text();
    const results = [];
    const itemRegex = /<item>([\s\S]*?)<\/item>/g;
    let match;
    let idx = 0;

    while ((match = itemRegex.exec(xml)) !== null && idx < 10) {
      const block = match[1];
      const rawTitle = block.match(/<title>([\s\S]*?)<\/title>/)?.[1] || '';
      const rawLink = block.match(/<link>([\s\S]*?)<\/link>/)?.[1] || '';
      const rawPubDate = block.match(/<pubDate>([\s\S]*?)<\/pubDate>/)?.[1] || '';

      const title = decodeHtmlEntities(rawTitle).replace(/\s+-\s+[^-]+$/, '').trim();
      const url = decodeHtmlEntities(rawLink);
      if (!title || !url) continue;

      results.push({
        id: `ig_${idx}_${Buffer.from(title).toString('base64').slice(0, 8)}`,
        platform: 'instagram',
        title,
        channelName: 'Instagram',
        channelLogo: 'https://www.instagram.com/static/images/ico/favicon-192.png/68d99ba29cc8.png',
        publishedTime: rawPubDate ? new Date(rawPubDate).toLocaleDateString('en-IN') : '',
        thumbnail: '/assets/tournament_bgmi_showdown_4k.jpg',
        url
      });
      idx += 1;
    }

    const enrichedSocial = await Promise.all(
      results.map(async (item) => {
        const meta = await fetchOfficialMetadata(item.url);
        // Strict rule: if IG/FB item has no real cover image, exclude it completely
        if (!meta?.cardImage || !meta.cardImage.startsWith('http')) return null;
        return {
          ...item,
          url: meta.finalUrl || item.url,
          thumbnail: meta.cardImage
        };
      })
    );

    return enrichedSocial.filter(Boolean);
  } catch (err) {
    console.warn('[Social Searcher] Instagram search warning:', err.message);
    return [];
  } finally {
    clearTimeout(timeout);
  }
}

// Helper: Real Facebook search via Google News/Web RSS (India-only: site:facebook.com + India)
async function searchFacebookReal(query = 'BGMI live tournament India') {
  const indiaQuery = query.toLowerCase().includes('india') ? query : `${query} India`;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 6500);
  try {
    const q = encodeURIComponent(`site:facebook.com ${indiaQuery}`);
    const rssUrl = `https://news.google.com/rss/search?q=${q}&hl=en-IN&gl=IN&ceid=IN:en`;
    const resp = await fetch(rssUrl, {
      signal: controller.signal,
      headers: { 'User-Agent': 'LiveTournaments.in/1.0 (+https://livetournaments.in)' }
    });
    if (!resp.ok) return [];
    const xml = await resp.text();
    const results = [];
    const itemRegex = /<item>([\s\S]*?)<\/item>/g;
    let match;
    let idx = 0;

    while ((match = itemRegex.exec(xml)) !== null && idx < 10) {
      const block = match[1];
      const rawTitle = block.match(/<title>([\s\S]*?)<\/title>/)?.[1] || '';
      const rawLink = block.match(/<link>([\s\S]*?)<\/link>/)?.[1] || '';
      const rawPubDate = block.match(/<pubDate>([\s\S]*?)<\/pubDate>/)?.[1] || '';

      const title = decodeHtmlEntities(rawTitle).replace(/\s+-\s+[^-]+$/, '').trim();
      const url = decodeHtmlEntities(rawLink);
      if (!title || !url) continue;

      results.push({
        id: `fb_${idx}_${Buffer.from(title).toString('base64').slice(0, 8)}`,
        platform: 'facebook',
        title,
        channelName: 'Facebook Gaming / Live',
        channelLogo: 'https://static.xx.fbcdn.net/rsrc.php/yb/r/hLRJ1GG_y0J.ico',
        publishedTime: rawPubDate ? new Date(rawPubDate).toLocaleDateString('en-IN') : '',
        thumbnail: '/assets/tournament_pubg_mobile_4k.jpg',
        url
      });
      idx += 1;
    }

    const enrichedSocial = await Promise.all(
      results.map(async (item) => {
        const meta = await fetchOfficialMetadata(item.url);
        // Strict rule: if IG/FB item has no real cover image, exclude it completely
        if (!meta?.cardImage || !meta.cardImage.startsWith('http')) return null;
        return {
          ...item,
          url: meta.finalUrl || item.url,
          thumbnail: meta.cardImage
        };
      })
    );

    return enrichedSocial.filter(Boolean);
  } catch (err) {
    console.warn('[Social Searcher] Facebook search warning:', err.message);
    return [];
  } finally {
    clearTimeout(timeout);
  }
}

// Hourly Automated India Social Research Cache (runs every 1 hour)
let hourlySocialCache = {
  region: 'India Only',
  intervalMs: 60 * 60 * 1000,
  lastRunAt: null,
  nextRunAt: null,
  youtubeCount: 0,
  instagramCount: 0,
  facebookCount: 0,
  results: []
};

async function runHourlyIndiaSocialResearch() {
  const defaultQuery = 'BGMI Free Fire Chess live tournament India';
  const [bgmiLive, ffLive, chessLive, igResults, fbResults] = await Promise.all([
    searchYouTubeReal('BGMI live tournament India', { liveOnly: true }),
    searchYouTubeReal('Free Fire live tournament India', { liveOnly: true }),
    searchYouTubeReal('Chess India live tournament', { liveOnly: true }),
    searchInstagramReal('BGMI Free Fire live tournament India'),
    searchFacebookReal('BGMI Free Fire live tournament India')
  ]);
  const ytSeen = new Set();
  const ytResults = [...bgmiLive, ...ffLive, ...chessLive].filter((v) => {
    if (!v || !v.videoId || ytSeen.has(v.videoId)) return false;
    ytSeen.add(v.videoId);
    return true;
  });
  const now = Date.now();
  hourlySocialCache = {
    region: 'India Only',
    intervalMs: 60 * 60 * 1000,
    lastRunAt: new Date(now).toISOString(),
    nextRunAt: new Date(now + 60 * 60 * 1000).toISOString(),
    youtubeCount: ytResults.length,
    instagramCount: igResults.length,
    facebookCount: fbResults.length,
    results: [...ytResults, ...igResults, ...fbResults]
  };
  console.log(`[Broadcast Live AI] Hourly India live research completed: ${hourlySocialCache.results.length} active live items (ended streams removed)`);
  sendSocialResearchEmailDigest({
    query: defaultQuery,
    platform: 'all',
    ytCount: ytResults.length,
    igCount: igResults.length,
    fbCount: fbResults.length,
    results: hourlySocialCache.results,
    triggerType: 'Hourly Auto-Schedule'
  }).catch(() => {});
}

// Run initial warm-up shortly after server boot, then every 1 hour (3,600,000 ms)
setTimeout(() => { runHourlyIndiaSocialResearch().catch(() => {}); }, 2000);
setInterval(() => { runHourlyIndiaSocialResearch().catch(() => {}); }, 60 * 60 * 1000);

// GET /api/ai-fetch/social-research/latest — Returns latest hourly cached India research
router.get('/social-research/latest', async (req, res) => {
  if (!hourlySocialCache.lastRunAt) {
    await runHourlyIndiaSocialResearch();
  }
  return res.status(200).json({ success: true, ...hourlySocialCache });
});

// GET /api/ai-fetch/social-research?platform=all|youtube|instagram|facebook&query=...
router.get('/social-research', async (req, res) => {
  try {
    const platform = String(req.query.platform || 'all').toLowerCase();
    const query = String(req.query.query || 'BGMI India esports tournament').trim();

    const includeAll = platform === 'all' || platform === 'both';
    const [ytResults, igResults, fbResults] = await Promise.all([
      platform === 'youtube' || includeAll ? searchYouTubeReal(query) : Promise.resolve([]),
      platform === 'instagram' || includeAll ? searchInstagramReal(query) : Promise.resolve([]),
      platform === 'facebook' || includeAll ? searchFacebookReal(query) : Promise.resolve([])
    ]);

    const allResults = [...ytResults, ...igResults, ...fbResults];
    sendSocialResearchEmailDigest({
      query,
      platform,
      ytCount: ytResults.length,
      igCount: igResults.length,
      fbCount: fbResults.length,
      results: allResults,
      triggerType: 'Manual Search'
    }).catch(() => {});

    return res.status(200).json({
      success: true,
      region: 'India Only',
      emailDispatchedTo: OFFICIAL_LT_EMAIL,
      platform,
      query,
      fetchedAt: new Date().toISOString(),
      youtubeCount: ytResults.length,
      instagramCount: igResults.length,
      facebookCount: fbResults.length,
      results: allResults
    });
  } catch (error) {
    return res.status(500).json({ success: false, error: error.message });
  }
});

// POST /api/ai-fetch/notify-email — Immediately dispatch real email to official LiveTournaments.in address
router.post('/notify-email', async (req, res) => {
  try {
    const { type, subject, details, userEmail, userName } = req.body || {};
    const cleanType = String(type || 'PLATFORM_REQUEST').toUpperCase();
    const detailLines = details && typeof details === 'object'
      ? Object.entries(details).map(([k, v]) => `${k}: ${typeof v === 'object' ? JSON.stringify(v) : v}`).join('\n')
      : String(details || '');

    const sent = await dispatchEmailViaHttpsOrSmtp({
      type: cleanType,
      subject: subject || `[LT.IN ${cleanType}] New Request from ${userName || userEmail || 'User'}`,
      userEmail,
      userName,
      details,
      text: `LiveTournaments.in Immediate Request Alert\n\nType: ${cleanType}\nUser: ${userName || 'N/A'} (${userEmail || 'N/A'})\nTime: ${new Date().toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' })} IST\n\nDetails:\n${detailLines}`
    });

    if (!sent) {
      return res.status(500).json({ success: false, error: 'Failed to dispatch email' });
    }
    return res.status(200).json({ success: true, deliveredTo: OFFICIAL_LT_EMAIL });
  } catch (error) {
    return res.status(500).json({ success: false, error: error.message });
  }
});

// =========================================================================
// DAILY ESPORTS NEWS BLOG GENERATOR (Min 5 Daily Blogs + Daily Email Reminder)
// =========================================================================
let dailyEsportsBlogsCache = {
  lastGeneratedAt: null,
  nextRunAt: null,
  count: 0,
  blogs: []
};

async function fetchEsportsNewsArticleDetails(rawUrl) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 5500);
  try {
    const resp = await fetch(rawUrl, {
      redirect: 'follow',
      signal: controller.signal,
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
        'Accept-Language': 'en-IN,en;q=0.9'
      }
    });
    if (!resp.ok) return null;
    const html = await resp.text();
    const ogImage =
      html.match(/<meta[^>]+property=["']og:image["'][^>]+content=["']([^"']+)["']/i)?.[1] ||
      html.match(/<meta[^>]+name=["']twitter:image["'][^>]+content=["']([^"']+)["']/i)?.[1] ||
      '';
    if (!ogImage || !ogImage.startsWith('http')) return null;

    const ogDesc =
      html.match(/<meta[^>]+property=["']og:description["'][^>]+content=["']([^"']+)["']/i)?.[1] ||
      html.match(/<meta[^>]+name=["']description["'][^>]+content=["']([^"']+)["']/i)?.[1] ||
      '';

    const paragraphs = [];
    const pRegex = /<p[^>]*>([\s\S]*?)<\/p>/gi;
    let pMatch;
    while ((pMatch = pRegex.exec(html)) !== null && paragraphs.length < 4) {
      const cleanP = decodeHtmlEntities(pMatch[1].replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim());
      if (cleanP.length >= 60 && !cleanP.toLowerCase().includes('cookie')) {
        paragraphs.push(cleanP);
      }
    }

    const extraImages = [];
    const imgRegex = /<img[^>]+src=["'](https:\/\/[^"']+\.(?:jpg|jpeg|png|webp)[^"']*)["']/gi;
    let imgMatch;
    while ((imgMatch = imgRegex.exec(html)) !== null && extraImages.length < 3) {
      const imgUrl = imgMatch[1];
      if (imgUrl !== ogImage && !imgUrl.includes('logo') && !imgUrl.includes('icon')) {
        extraImages.push(imgUrl);
      }
    }

    const body = paragraphs.length > 0 ? paragraphs.join('\n\n') : decodeHtmlEntities(ogDesc).trim();
    if (!body || body.length < 50) return null;

    return {
      finalUrl: resp.url || rawUrl,
      coverImage: ogImage,
      body,
      extraImages
    };
  } catch (e) {
    return null;
  } finally {
    clearTimeout(timeout);
  }
}

async function runDailyEsportsNewsBlogs({ sendReminder = true } = {}) {
  const directFeeds = [
    { url: 'https://www.dexerto.com/esports/feed/', sourceName: 'Dexerto Esports' },
    { url: 'https://www.talkesport.com/feed/', sourceName: 'TalkEsport' },
    { url: 'https://www.chess.com/rss/news', sourceName: 'Chess.com Official' },
    { url: 'https://www.bing.com/news/search?q=esports+BGMI+Free+Fire+Chess+tournament&format=rss', sourceName: 'Microsoft Bing News' }
  ];

  const stripHtml = (html = '') =>
    decodeHtmlEntities(
      String(html)
        .replace(/<!\[CDATA\[|\]\]>/g, '')
        .replace(/<script[\s\S]*?<\/script>/gi, ' ')
        .replace(/<style[\s\S]*?<\/style>/gi, ' ')
        .replace(/<[^>]+>/g, ' ')
        .replace(/\s+/g, ' ')
        .trim()
    );

  try {
    const feedItems = [];
    await Promise.all(
      directFeeds.map(async (feed) => {
        const controller = new AbortController();
        const t = setTimeout(() => controller.abort(), 7000);
        try {
          const resp = await fetch(feed.url, {
            signal: controller.signal,
            headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36' }
          });
          if (!resp.ok) return;
          const xml = await resp.text();
          const itemRegex = /<item>([\s\S]*?)<\/item>/g;
          let match;
          let count = 0;
          while ((match = itemRegex.exec(xml)) !== null && count < 8) {
            const block = match[1];
            const rawTitle = block.match(/<title>([\s\S]*?)<\/title>/)?.[1] || '';
            const rawLink = block.match(/<link>([\s\S]*?)<\/link>/)?.[1] || '';
            const rawPubDate = block.match(/<pubDate>([\s\S]*?)<\/pubDate>/)?.[1] || '';
            const rawContent = block.match(/<content:encoded>([\s\S]*?)<\/content:encoded>/)?.[1] || '';
            const rawDesc = block.match(/<description>([\s\S]*?)<\/description>/)?.[1] || '';

            const mediaImg =
              block.match(/<media:content[^>]+url=["'](https?:\/\/[^"']+)["']/i)?.[1] ||
              block.match(/<enclosure[^>]+url=["'](https?:\/\/[^"']+)["']/i)?.[1] ||
              block.match(/<media:thumbnail[^>]+url=["'](https?:\/\/[^"']+)["']/i)?.[1] ||
              '';

            const inlineImgs = [];
            const imgRe = /<img[^>]+src=["'](https?:\/\/[^"']+)["']/gi;
            let im;
            while ((im = imgRe.exec(rawContent + ' ' + rawDesc)) !== null && inlineImgs.length < 4) {
              if (!im[1].includes('avatar') && !im[1].includes('emoji')) inlineImgs.push(im[1]);
            }

            const title = stripHtml(rawTitle);
            const url = stripHtml(rawLink);
            const body = stripHtml(rawContent || rawDesc);

            if (title && url && body.length >= 50) {
              feedItems.push({
                title,
                url,
                sourceName: feed.sourceName,
                publishedAt: rawPubDate ? new Date(rawPubDate).toISOString() : new Date().toISOString(),
                rssImage: mediaImg || inlineImgs[0] || '',
                extraImages: inlineImgs.slice(1, 4),
                rssBody: body
              });
              count += 1;
            }
          }
        } catch (e) {
          console.warn(`[Esports News] Feed warning (${feed.url}):`, e.message);
        } finally {
          clearTimeout(t);
        }
      })
    );

    const enriched = await Promise.all(
      feedItems.map(async (item, idx) => {
        let coverImage = item.rssImage;
        let body = item.rssBody;
        let extraImages = item.extraImages || [];
        let finalUrl = item.url;

        if (!coverImage || body.length < 100) {
          const details = await fetchEsportsNewsArticleDetails(item.url);
          if (details) {
            coverImage = coverImage || details.coverImage;
            body = details.body.length > body.length ? details.body : body;
            extraImages = extraImages.length > 0 ? extraImages : details.extraImages;
            finalUrl = details.finalUrl || finalUrl;
          }
        }

        if (!coverImage || !coverImage.startsWith('http') || !item.title || !body || body.length < 50) {
          return null;
        }

        return {
          id: `news_blog_${Date.now()}_${idx}`,
          title: item.title,
          category: 'Esports News',
          coverImage,
          image: coverImage,
          extraImages,
          excerpt: body.slice(0, 180) + (body.length > 180 ? '...' : ''),
          content: body,
          sourceName: item.sourceName,
          sourceUrl: finalUrl,
          author: 'LiveTournaments.in Esports News Desk',
          publishedAt: item.publishedAt,
          date: new Date(item.publishedAt).toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' }),
          verifiedChecks: {
            hasCoverImage: true,
            hasHeading: true,
            hasBody: true,
            extraImagesCount: extraImages.length
          }
        };
      })
    );

    const seenCovers = new Set();
    const verifiedBlogs = enriched.filter((b) => {
      if (!b || !b.coverImage) return false;
      const key = b.coverImage.split('?')[0].toLowerCase();
      if (seenCovers.has(key)) return false;
      seenCovers.add(key);
      return true;
    }).slice(0, 8);

    // Store newly generated blogs in MongoDB & merge with archived blogs (old + new stored)
    let allStoredBlogs = verifiedBlogs;
    try {
      const { db } = await connectToDatabase();
      const col = db.collection('esports_blogs');
      for (const blog of verifiedBlogs) {
        await col.updateOne(
          { sourceUrl: blog.sourceUrl },
          { $setOnInsert: blog },
          { upsert: true }
        );
      }
      const archived = await col.find({}).sort({ publishedAt: -1 }).limit(100).toArray();
      if (archived.length > 0) {
        const seenArchiveCovers = new Set();
        allStoredBlogs = archived.filter((b) => {
          const k = (b.coverImage || '').split('?')[0].toLowerCase();
          if (!k || seenArchiveCovers.has(k)) return false;
          seenArchiveCovers.add(k);
          return true;
        });
      }
    } catch (dbErr) {
      console.warn('[Esports News] MongoDB archive warning:', dbErr.message);
    }

    const now = Date.now();
    dailyEsportsBlogsCache = {
      lastGeneratedAt: new Date(now).toISOString(),
      nextRunAt: new Date(now + 24 * 60 * 60 * 1000).toISOString(),
      count: allStoredBlogs.length,
      blogs: allStoredBlogs
    };

    if (sendReminder && verifiedBlogs.length > 0) {
      const summaryLines = verifiedBlogs.map((b, i) => `${i + 1}. ${b.title} (${b.sourceName})\n   Link: ${b.sourceUrl}`).join('\n\n');
      dispatchEmailViaHttpsOrSmtp({
        type: 'DAILY_ESPORTS_NEWS_BLOGS',
        subject: `[LT.IN Daily Esports News] ${verifiedBlogs.length} Verified Blogs Ready`,
        userEmail: OFFICIAL_LT_EMAIL,
        userName: 'Esports News AI',
        details: { count: verifiedBlogs.length, generatedAt: dailyEsportsBlogsCache.lastGeneratedAt },
        text: `Daily Esports News Reminder (${new Date().toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' })} IST)\n\n${verifiedBlogs.length} verified esports blogs generated (each checked for Cover Image, Heading, and Message Body):\n\n${summaryLines}`
      }).catch(() => {});
    }

    return dailyEsportsBlogsCache;
  } catch (err) {
    console.warn('[Esports News] Daily blog generation warning:', err.message);
    return dailyEsportsBlogsCache;
  }
}

setTimeout(() => { runDailyEsportsNewsBlogs({ sendReminder: false }).catch(() => {}); }, 3500);
setInterval(() => { runDailyEsportsNewsBlogs({ sendReminder: true }).catch(() => {}); }, 24 * 60 * 60 * 1000);

// GET /api/ai-fetch/esports-news
router.get('/esports-news', async (req, res) => {
  if (!dailyEsportsBlogsCache.lastGeneratedAt || req.query.refresh === '1') {
    await runDailyEsportsNewsBlogs({ sendReminder: req.query.refresh === '1' });
  }
  return res.status(200).json({ success: true, ...dailyEsportsBlogsCache });
});

export default router;
