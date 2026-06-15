const axios = require('axios');

const CRITICAL_KEYWORDS = ['trump', 'fed', 'sec', 'etf', 'hack', 'ban', 'regulation', 'halving', 'tariff', 'war', 'sanctions', 'crash', 'liquidat', 'exploit', 'lawsuit', 'subpoena', 'default', 'recession'];

const RSS_FEEDS = [
  { name: 'CoinDesk', url: 'https://www.coindesk.com/arc/outboundfeeds/rss/' },
  { name: 'CoinTelegraph', url: 'https://cointelegraph.com/rss' },
  { name: 'Decrypt', url: 'https://decrypt.co/feed' }
];

// Simple RSS XML parser — extracts <item> elements without external dependency
function parseRSSItems(xml, sourceName) {
  const items = [];
  const itemRegex = /<item>([\s\S]*?)<\/item>/gi;
  let match;

  while ((match = itemRegex.exec(xml)) !== null && items.length < 10) {
    const block = match[1];

    const title = extractTag(block, 'title');
    const link = extractTag(block, 'link');
    const pubDate = extractTag(block, 'pubDate');
    const description = extractTag(block, 'description');

    if (title) {
      items.push({
        title: cleanCDATA(title),
        url: cleanCDATA(link || ''),
        published: pubDate || null,
        source: sourceName,
        summary: cleanCDATA(description || '').slice(0, 200)
      });
    }
  }

  return items;
}

function extractTag(xml, tag) {
  const regex = new RegExp(`<${tag}[^>]*>([\\s\\S]*?)<\\/${tag}>`, 'i');
  const match = xml.match(regex);
  return match ? match[1].trim() : null;
}

function cleanCDATA(text) {
  return text
    .replace(/<!\[CDATA\[/g, '')
    .replace(/\]\]>/g, '')
    .replace(/<[^>]+>/g, '')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#039;/g, "'")
    .trim();
}

// Filter to BTC-related articles only
function isBTCRelated(title, summary) {
  const text = `${title} ${summary}`.toLowerCase();
  const btcKeywords = ['bitcoin', 'btc', 'crypto', 'cryptocurrency', 'digital asset', 'mining', 'halving', 'satoshi', 'blockchain'];
  return btcKeywords.some(kw => text.includes(kw));
}

async function getNewsData() {
  const allNews = [];
  const errors = [];

  // Fetch all 3 feeds in parallel
  const results = await Promise.allSettled(
    RSS_FEEDS.map(async (feed) => {
      const { data } = await axios.get(feed.url, {
        timeout: 10000,
        headers: { 'User-Agent': 'Mozilla/5.0 (compatible; OracleBot/1.0)' }
      });
      return { name: feed.name, xml: data };
    })
  );

  for (const result of results) {
    if (result.status === 'fulfilled') {
      const { name, xml } = result.value;
      const items = parseRSSItems(xml, name);
      // Filter BTC-related only
      const btcItems = items.filter(item => isBTCRelated(item.title, item.summary));
      allNews.push(...btcItems);
    } else {
      errors.push(result.reason?.message || 'Unknown error');
    }
  }

  // Sort by date (newest first), take top 15
  allNews.sort((a, b) => {
    const da = a.published ? new Date(a.published).getTime() : 0;
    const db = b.published ? new Date(b.published).getTime() : 0;
    return db - da;
  });

  const news = allNews.slice(0, 15);

  // Detect high-impact keywords across all titles
  const allTitles = news.map(n => n.title.toLowerCase()).join(' ');
  const high_impact_news = CRITICAL_KEYWORDS.some(kw => allTitles.includes(kw));
  const matched_keywords = CRITICAL_KEYWORDS.filter(kw => allTitles.includes(kw));

  // Count sources that worked
  const sourcesOk = results.filter(r => r.status === 'fulfilled').length;

  return {
    news,
    high_impact_news,
    matched_keywords,
    sources_ok: sourcesOk,
    sources_total: RSS_FEEDS.length,
    errors: errors.length > 0 ? errors : undefined
  };
}

module.exports = { getNewsData };
