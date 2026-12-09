export function eligibleDigest(digest, state, now = Date.now()) {
  const published = Date.parse(digest.published_at);
  return (
    !!digest.body?.trim() &&
    Number.isFinite(published) &&
    published >= Date.parse(state.activatedAt) &&
    published <= now &&
    now - published <= 30 * 3600000 &&
    !state.deliveries[digest.id]
  );
}

const israelParts = (value) => {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Jerusalem",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    hourCycle: "h23",
  }).formatToParts(value);
  const p = Object.fromEntries(parts.map((part) => [part.type, part.value]));
  return { day: `${p.year}-${p.month}-${p.day}`, hour: Number(p.hour) };
};

/** A broad, once-only window survives a sleeping/offline home computer. */
export function reminderWindow(now, firstLock) {
  if (!(now instanceof Date) || !(firstLock instanceof Date)) return null;
  if (
    !Number.isFinite(+now) ||
    !Number.isFinite(+firstLock) ||
    now >= firstLock
  )
    return null;
  const current = israelParts(now);
  const target = israelParts(firstLock);
  const daysUntil =
    (Date.parse(`${target.day}T00:00:00Z`) -
      Date.parse(`${current.day}T00:00:00Z`)) /
    86400000;
  if (daysUntil === 1 && current.hour >= 18) return "day-before";
  if (daysUntil === 0 && current.hour >= 9 && +firstLock - +now > 2 * 3600000)
    return "same-day";
  return null;
}

export function reminderMessage(round, window, siteUrl) {
  const kickoff = new Date(round.first_kickoff).toLocaleTimeString("he-IL", {
    timeZone: "Asia/Jerusalem",
    hour: "2-digit",
    minute: "2-digit",
  });
  const title =
    window === "day-before"
      ? `מחר מתחיל מחזור ${round.matchday} ⚽`
      : `היום משחקים — מחזור ${round.matchday} ⏰`;
  return `${title}\n\nהמשחק הראשון מתחיל ב־${kickoff}. בקבוצה עדיין חסרים ${round.missing_picks} ניחושים אצל ${round.missing_people} חברים.\n\nלמי שעוד לא מילא — זה הזמן להשלים באפליקציה. אפשר לנחש עד דקה לפני כל משחק:\n${siteUrl}/predictions`;
}

export function kickoffWindow(now, firstKickoff) {
  const remaining = +firstKickoff - +now;
  return Number.isFinite(remaining) && remaining > 60000 && remaining <= 600000;
}

export function kickoffMessage(day, siteUrl) {
  const count = Number(day.games);
  return `עוד כ־10 דקות מתחילים משחקי מחזור ${day.matchday} ⚽\n\n${count} משחקים מתוכננים להיום. הניחושים למשחק הראשון נסגרים דקה לפני השריקה. מי שכבר מילא — זה הזמן לראות מה החברים בחרו ולהתכונן לערב המשחקים.\n\n${siteUrl}/predictions`;
}

/** A fresh kickoff window avoids publishing stale picks after a computer wakes. */
export function distributionWindow(now, kickoff) {
  const elapsed = +now - +kickoff;
  return (
    Number.isFinite(elapsed) && elapsed >= 2 * 60000 && elapsed <= 15 * 60000
  );
}

export function distributionMessage(games, siteUrl) {
  if (!games.length) return "";
  const lines = ["📊 ככה החברים הימרו — אחרי תחילת המשחק", ""];
  for (const game of games) {
    const picks = game.picks.filter((pick) => Number(pick.count) > 0);
    const total = picks.reduce((sum, pick) => sum + Number(pick.count), 0);
    const outcomes = { home: 0, draw: 0, away: 0 };
    for (const pick of picks) {
      const side =
        Number(pick.home) > Number(pick.away)
          ? "home"
          : Number(pick.home) < Number(pick.away)
            ? "away"
            : "draw";
      outcomes[side] += Number(pick.count);
    }
    lines.push(`⚽ ${game.home} – ${game.away}`);
    if (!total) {
      lines.push("לא נשלחו ניחושים למשחק הזה.", "");
      continue;
    }
    const percent = (count) => Math.round((count * 100) / total);
    lines.push(
      `${total} ניחושים · ${game.home} ${percent(outcomes.home)}% · תיקו ${percent(outcomes.draw)}% · ${game.away} ${percent(outcomes.away)}%`,
    );
    const mostCommon = [...picks].sort(
      (a, b) =>
        Number(b.count) - Number(a.count) ||
        Number(a.home) - Number(b.home) ||
        Number(a.away) - Number(b.away),
    )[0];
    lines.push(
      `התוצאה הנפוצה: ${mostCommon.home}:${mostCommon.away} (${mostCommon.count})`,
      "",
    );
  }
  lines.push(`כל הניחושים והמשחקים: ${siteUrl}/predictions`);
  return lines.join("\n");
}

export function liveEventMessage(event, siteUrl, earlierScores = []) {
  if (!["goal", "score_change", "red_card"].includes(event.change?.kind))
    return "";
  const before = event.change.before?.score;
  const after = event.change.after?.score;
  const leader = (score) =>
    !score || score.home === score.away
      ? "draw"
      : score.home > score.away
        ? "home"
        : "away";
  const newLeader = leader(after);
  const comeback =
    event.change.kind === "goal" &&
    newLeader !== "draw" &&
    leader(before) !== newLeader &&
    earlierScores.some(
      (score) => leader(score) !== "draw" && leader(score) !== newLeader,
    );
  return `${comeback ? "🔥 מהפך! " : ""}${event.description}\n${siteUrl}/live`;
}

/** Persist intent before WhatsApp; uncertain attempts are never auto-retried. */
export async function deliverOnce({
  key,
  body,
  metadata = {},
  groupId,
  state,
  persist,
  send,
  now = new Date(),
}) {
  if (!key || !body?.trim() || state.deliveries[key]) return "skipped";
  state.deliveries[key] = {
    status: "sending",
    ...metadata,
    groupId,
    at: now.toISOString(),
  };
  await persist();
  try {
    const message = await send(groupId, body);
    if (!message?.id?._serialized)
      throw new Error("No message acknowledgement");
    state.deliveries[key] = {
      ...state.deliveries[key],
      status: "sent",
      messageId: message.id._serialized,
    };
    await persist();
    return "sent";
  } catch (error) {
    state.deliveries[key] = {
      ...state.deliveries[key],
      status: "uncertain",
      error:
        error instanceof Error
          ? error.message.slice(0, 160)
          : "Unknown send error",
    };
    await persist();
    return "uncertain";
  }
}
/** Persist an intent BEFORE touching WhatsApp: ambiguous/crashed sends never auto-retry. */
export async function deliverDigest({
  digest,
  groupId,
  state,
  persist,
  send,
  now = new Date(),
}) {
  if (!eligibleDigest(digest, state, +now)) return "skipped";
  return deliverOnce({
    key: digest.id,
    body: digest.body,
    metadata: { day: digest.day, kind: "digest" },
    groupId,
    state,
    persist,
    send,
    now,
  });
}
