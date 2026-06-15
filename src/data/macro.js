const axios = require('axios');

const MAJOR_EVENTS = ['cpi', 'fomc', 'nfp', 'non-farm', 'interest rate', 'federal funds', 'inflation', 'gdp', 'pce'];

// ── Macro event window constants (hybrid mode) ──
// Pre-event freeze: SKIP the trade if event is imminent
// Dead zone: just after publication, violent wick — still SKIP
// Post-event trade window: direction has settled, switch to event-specific setup
const PRE_EVENT_FREEZE_MIN = 30;  // [T-30min, T0] → SKIP
const DEAD_ZONE_MIN = 5;          // [T0, T+5min] → SKIP (violent wick)
const POST_EVENT_WINDOW_MAX = 60; // [T+5min, T+60min] → TRADE with event setup

// Map from ForexFactory event title keywords → Oracle setup_type
// Lower case keys. First match wins. Start narrow (CPI only), expand later.
const SETUP_MAP = [
  { keywords: ['cpi'], setup: 'CPIUSD', countries: ['USD'] },
  // Future additions (commented out for now, will enable one by one):
  // { keywords: ['pce'], setup: 'PCEUSD', countries: ['USD'] },
  // { keywords: ['non-farm', 'nfp'], setup: 'NFPUSD', countries: ['USD'] },
  // { keywords: ['federal funds', 'fomc', 'interest rate'], setup: 'FOMCUSD', countries: ['USD'] },
  // { keywords: ['ppi'], setup: 'PPIUSD', countries: ['USD'] },
  // { keywords: ['retail sales'], setup: 'RETAILUSD', countries: ['USD'] },
  // { keywords: ['gdp'], setup: 'GDPUSD', countries: ['USD'] },
];

function mapEventToSetup(event) {
  if (!event?.title) return null;
  const title = event.title.toLowerCase();
  const country = (event.country || '').toUpperCase();
  for (const entry of SETUP_MAP) {
    if (entry.countries && !entry.countries.includes(country)) continue;
    if (entry.keywords.some(kw => title.includes(kw))) return entry.setup;
  }
  return null;
}

// Compute the macro window state relative to the closest mapped high-impact event
function computeMacroWindow(allEvents, now) {
  // Only consider events that map to an Oracle setup
  const mapped = allEvents
    .filter(e => e.impact === 'High' && mapEventToSetup(e))
    .map(e => {
      const eventDate = new Date(e.date);
      return {
        event: e,
        eventDate,
        diffMin: (eventDate - now) / 60000,  // positive = future, negative = past
        setupType: mapEventToSetup(e)
      };
    });

  if (mapped.length === 0) {
    return { state: 'NORMAL', event: null, minutesUntil: null, minutesAgo: null, setupType: null };
  }

  // Find the closest event in absolute time
  mapped.sort((a, b) => Math.abs(a.diffMin) - Math.abs(b.diffMin));
  const closest = mapped[0];
  const diff = closest.diffMin;

  // Base event snapshot (what we expose to Sonnet)
  const eventSnapshot = {
    title: closest.event.title,
    country: closest.event.country,
    date: closest.event.date,
    forecast: closest.event.forecast || null,
    previous: closest.event.previous || null,
    impact: closest.event.impact
  };

  if (diff > 0 && diff <= PRE_EVENT_FREEZE_MIN) {
    return {
      state: 'PRE_EVENT_FREEZE',
      event: eventSnapshot,
      minutesUntil: Math.round(diff),
      minutesAgo: null,
      setupType: closest.setupType
    };
  }
  if (diff <= 0 && diff >= -DEAD_ZONE_MIN) {
    return {
      state: 'DEAD_ZONE',
      event: eventSnapshot,
      minutesUntil: null,
      minutesAgo: Math.round(-diff),
      setupType: closest.setupType
    };
  }
  if (diff < -DEAD_ZONE_MIN && diff >= -POST_EVENT_WINDOW_MAX) {
    return {
      state: 'POST_EVENT_TRADE',
      event: eventSnapshot,
      minutesUntil: null,
      minutesAgo: Math.round(-diff),
      setupType: closest.setupType
    };
  }

  return { state: 'NORMAL', event: null, minutesUntil: null, minutesAgo: null, setupType: null };
}

async function getMacroData() {
  try {
    // Try nofbs.com calendar API (public, reliable)
    const { data } = await axios.get('https://nfs.faireconomy.media/ff_calendar_thisweek.json', {
      timeout: 10000
    });

    const now = new Date();
    const in24h = new Date(now.getTime() + 24 * 60 * 60 * 1000);

    // Upcoming high-impact events in next 24h (now with hours_until populated)
    const upcoming = data.filter(event => {
      const eventDate = new Date(event.date);
      return eventDate >= now && eventDate <= in24h && event.impact === 'High';
    }).map(event => {
      const eventDate = new Date(event.date);
      return {
        title: event.title,
        country: event.country,
        date: event.date,
        impact: event.impact,
        forecast: event.forecast,
        previous: event.previous,
        hours_until: parseFloat(((eventDate - now) / 3600000).toFixed(2))
      };
    });

    const macro_event_today = upcoming.some(e =>
      MAJOR_EVENTS.some(me => e.title.toLowerCase().includes(me))
    );

    // V7: News cooldown — detect high-impact events in the last 45min
    // NOTE: With hybrid mode + macro window, this is now redundant for mapped
    // setups (CPI etc.). It still triggers for non-mapped events (e.g. UK CPI,
    // OPEC) where we don't yet have a setup. Those still get a blanket skip.
    const cooldownMinutes = 45;
    const cutoff = new Date(now.getTime() - cooldownMinutes * 60000);
    const recentHighImpact = data.filter(event => {
      const eventDate = new Date(event.date);
      return eventDate >= cutoff && eventDate <= now && event.impact === 'High';
    }).map(event => ({
      title: event.title,
      date: event.date,
      minutesAgo: Math.round((now - new Date(event.date)) / 60000)
    }));

    // ── NEW: Macro window state machine ──
    const window = computeMacroWindow(data, now);

    return {
      upcoming_high_impact: upcoming,
      macro_event_today,
      events_count: upcoming.length,
      recent_high_impact: recentHighImpact,
      news_cooldown: recentHighImpact.length > 0 ? {
        active: true,
        event: recentHighImpact[0].title,
        minutesAgo: recentHighImpact[0].minutesAgo,
        remainingMinutes: cooldownMinutes - recentHighImpact[0].minutesAgo
      } : { active: false },
      window  // { state, event, minutesUntil, minutesAgo, setupType }
    };
  } catch (err) {
    return {
      upcoming_high_impact: [],
      macro_event_today: false,
      events_count: 0,
      window: { state: 'NORMAL', event: null, minutesUntil: null, minutesAgo: null, setupType: null },
      error: err.message
    };
  }
}

module.exports = { getMacroData, mapEventToSetup, computeMacroWindow };
