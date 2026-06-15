// src/brain/sessionState.js
// AXE QUANTIQUE 3 — microstructure des transitions de session.
// Helper qui prend un timestamp UTC et retourne l'etat de session courant
// avec les minutes ecoulees depuis l'ouverture et les minutes restantes
// jusqu'a la prochaine transition.
//
// Sessions definies par le plan ORACLE V3 :
//   - asia   : 21h UTC -> 06h UTC (9h)  (ouvre quand US ferme)
//   - europe : 06h UTC -> 13h UTC (7h)  (ouvre Frankfurt/Londres)
//   - us     : 13h UTC -> 21h UTC (8h)  (ouvre NY)
//
// Transitions :
//   - asia_to_europe : 06h UTC
//   - europe_to_us   : 13h UTC
//   - us_to_asia     : 21h UTC

'use strict';

const SESSIONS = [
  { name: 'asia', startHour: 21, endHour: 30 },   // 21h -> 06h (lendemain) — represente comme [21, 30]
  { name: 'europe', startHour: 6, endHour: 13 },
  { name: 'us', startHour: 13, endHour: 21 }
];

const TRANSITIONS = {
  asia_to_europe: 6,
  europe_to_us: 13,
  us_to_asia: 21
};

function sessionForUtcMinutes(totalMinutes) {
  // totalMinutes = (h * 60 + m) dans la journee UTC, 0..1439
  const h = totalMinutes / 60;
  if (h >= 6 && h < 13) return 'europe';
  if (h >= 13 && h < 21) return 'us';
  return 'asia'; // 21h-06h (cross minuit)
}

function nextTransitionFor(currentSession) {
  if (currentSession === 'asia') return { name: 'asia_to_europe', hourUtc: 6 };
  if (currentSession === 'europe') return { name: 'europe_to_us', hourUtc: 13 };
  return { name: 'us_to_asia', hourUtc: 21 };
}

function openHourFor(currentSession) {
  if (currentSession === 'asia') return 21;
  if (currentSession === 'europe') return 6;
  return 13; // us
}

// Calcule l'etat de session pour un timestamp UTC donne (default = now).
// Retourne { current_session, minutes_since_open, minutes_to_next_transition,
//            next_transition_name, utc_hour }
function getSessionState(now = new Date()) {
  const utcH = now.getUTCHours();
  const utcM = now.getUTCMinutes();
  const totalMin = utcH * 60 + utcM;

  const current = sessionForUtcMinutes(totalMin);
  const next = nextTransitionFor(current);
  const openHour = openHourFor(current);

  // minutes_since_open : pour asia (cross minuit), si on est avant 06h on a deja
  // passe l'ouverture d'hier (21h), donc minutes_since_open = (h+24-21)*60 + m
  let minutesSinceOpen;
  if (current === 'asia' && utcH < 6) {
    minutesSinceOpen = (utcH + 24 - 21) * 60 + utcM;
  } else {
    minutesSinceOpen = (utcH - openHour) * 60 + utcM;
  }
  if (minutesSinceOpen < 0) minutesSinceOpen += 24 * 60;

  // minutes_to_next_transition
  let minutesToNext;
  if (next.hourUtc > utcH || (next.hourUtc === utcH && utcM === 0)) {
    minutesToNext = (next.hourUtc - utcH) * 60 - utcM;
  } else {
    // transition demain
    minutesToNext = (next.hourUtc + 24 - utcH) * 60 - utcM;
  }

  return {
    current_session: current,
    minutes_since_open: minutesSinceOpen,
    minutes_to_next_transition: minutesToNext,
    next_transition_name: next.name,
    utc_hour: utcH,
    utc_minute: utcM
  };
}

// Liste des transitions (utile pour build_session_priors)
function listTransitions() {
  return Object.entries(TRANSITIONS).map(([name, hourUtc]) => ({ name, hourUtc }));
}

module.exports = {
  getSessionState,
  sessionForUtcMinutes,
  nextTransitionFor,
  openHourFor,
  listTransitions,
  SESSIONS,
  TRANSITIONS
};
