const { Markup } = require("telegraf");
const config = require("../config");
const User = require("../models/User");
const { getContent, DEFAULT_VIP_URL } = require("../models/Content");
const { isAdmin, sendStartSequence, replyBold, isUserInChannel } = require("./helpers");
const { EMOJIS, escapeHtml } = require("./emoji");
const { START_BUTTONS } = require("./startMessage");
const { setState, clearState } = require("./state");
const { createThrottle } = require("./throttle");
const { showMetaSettings } = require('./metaAdmin');
const { safelyObserve } = require('../tracking');

const SCAN_CONCURRENCY = 3;
const SCAN_MAX_EDITS = 40;
const SCAN_BACKOFF_CAP_MS = 30 * 1000;

let activeScan = null;

function cancelBroadcastScan() {
  if (!activeScan) return false;
  activeScan.cancelled = true;
  return true;
}

const PANEL_ACTIONS = {
  "📊 Stats": "stats",
  "📈 Growth Report": "growthreport",
  "📅 Day Report": "growthreport",
  "🖇 Change Image": "image",
  "🎙 Change Voice": "voice",
  "🔗 VIP Link": "vipLink",
  "🗣 Broadcast": "broadcast",
  "⛔ Broadcast (Not in Channel)": "broadcastNonChannel",
  "👁 Preview Ad": "preview",
  "📈 Meta Tracking": "meta",
  "❌ Close": "close",
};

const panelKeyboard = () =>
  Markup.keyboard([
    ["📊 Stats"],
    ["📈 Growth Report"],
    ["🖇 Change Image", "🎙 Change Voice"],
    ["🔗 VIP Link"],
    ["🗣 Broadcast", "⛔ Broadcast (Not in Channel)"],
    ['📈 Meta Tracking'],
    ["👁 Preview Ad", "❌ Close"],
  ]).resize();

async function adminPanelText() {
  const content = await getContent();
  let txt = `<tg-emoji emoji-id="${EMOJIS.gear}">⚙️</tg-emoji> <b>Admin Panel</b>\n\n`;
  txt += `<tg-emoji emoji-id="${EMOJIS.paperclip}">🖇</tg-emoji> Image: ${content.imageFileId ? "<b>☑️ set</b>" : "<b>❌ not set</b>"}\n\n`;
  txt += `<tg-emoji emoji-id="${EMOJIS.audio}">🎙</tg-emoji> Voice: ${content.voiceFileId ? "<b>☑️ set</b>" : "<b>❌ not set</b>"}\n\n`;
  txt += `<tg-emoji emoji-id="${EMOJIS.link}">🔗</tg-emoji> VIP Link: <b>${escapeHtml(content.vipUrl || DEFAULT_VIP_URL)}</b>\n\n`;
  txt += `<tg-emoji emoji-id="${EMOJIS.chat}">💬</tg-emoji> Caption: <b>hardcoded</b>\n\n`;
  txt += `<tg-emoji emoji-id="${EMOJIS.link}">🔗</tg-emoji> Buttons: <b>${START_BUTTONS.length} (hardcoded)</b>\n\n`;
  txt += "Choose an action:";
  return txt;
}

async function sendAdminPanel(ctx) {
  clearState(ctx.chat.id);
  await replyBold(ctx, await adminPanelText(), panelKeyboard());
}

function buildBroadcastScanFilter(runStartedAt) {
  return {
    isBlocked: { $ne: true },
    $or: [
      { channelCheckedAt: null },
      { channelCheckedAt: { $lt: runStartedAt } },
    ],
  };
}

async function startNonChannelBroadcast(ctx) {
  return startBroadcastScan(ctx, {
    introText:
      `<tg-emoji emoji-id="${EMOJIS.broadcast}">🗣</tg-emoji> <b>Broadcast to non-members</b>\n\n` +
      `<tg-emoji emoji-id="${EMOJIS.warn}">⚠️</tg-emoji> <b>Step 1:</b> fresh channel check — verifying ALL users…\n` +
      `<tg-emoji emoji-id="${EMOJIS.link}">🔗</tg-emoji> Channel: <b>@${escapeHtml(config.channelUsername)}</b>\n\n` +
      `Running in the background — send /cancel to stop.`,
    onDone: async ({ notInChannel }) => {
      setState(ctx.chat.id, { action: "broadcast", target: "nonChannel" });
      await replyBold(
        ctx,
        `<tg-emoji emoji-id="${EMOJIS.check}">☑️</tg-emoji> <b>Step 2:</b> fresh check complete — <b>${notInChannel}</b> user(s) are not in the channel.\n\n` +
          `<tg-emoji emoji-id="${EMOJIS.broadcast}">🗣</tg-emoji> <b>Now send the media or text to broadcast to them.</b>\n\nUse /cancel to abort.`,
        panelKeyboard(),
      );
    },
  });
}

async function startBroadcastScan(ctx, { onDone, introText }) {
  if (activeScan)
    return replyBold(
      ctx,
      `<tg-emoji emoji-id="${EMOJIS.warn}">⚠️</tg-emoji> <b>A member check is already running.</b>`,
      panelKeyboard(),
    );

  const scan = { cancelled: false, finished: false };
  activeScan = scan;

  try {
    const runStartedAt = new Date();
    const pendingFilter = buildBroadcastScanFilter(runStartedAt);
    const [tracked, toCheck] = await Promise.all([
      User.countDocuments({ isBlocked: { $ne: true } }),
      User.countDocuments(pendingFilter),
    ]);

    if (scan.cancelled) {
      if (activeScan === scan) activeScan = null;
      return true;
    }
    if (!tracked) {
      if (activeScan === scan) activeScan = null;
      return replyBold(
        ctx,
        `<tg-emoji emoji-id="${EMOJIS.warn}">⚠️</tg-emoji> <b>No users in the database yet.</b>`,
        panelKeyboard(),
      );
    }
    if (!toCheck) {
      if (activeScan === scan) activeScan = null;
      return replyBold(
        ctx,
        `<tg-emoji emoji-id="${EMOJIS.check}">☑️</tg-emoji> <b>Nothing to check.</b>\n\n` +
          `All ${tracked} users were already checked for this broadcast.`,
        panelKeyboard(),
      );
    }

    const msg = await replyBold(
      ctx,
      introText,
      panelKeyboard(),
    ).catch(() => null);

    const messageId = msg && msg.message_id ? msg.message_id : null;

    runBroadcastScan(ctx, scan, messageId, {
      tracked,
      toCheck,
      pendingFilter,
      onDone,
    }).catch((err) => {
      console.error("[channel scan]", err);
      if (activeScan === scan) activeScan = null;
    });
    return true;
  } catch (err) {
    if (activeScan === scan) activeScan = null;
    throw err;
  }
}

async function runBroadcastScan(ctx, scan, messageId, opts) {
  const { tracked, toCheck, pendingFilter, onDone } = opts;
  const baseInterval = config.channelCheckIntervalMs;
  const maxMs = Number(config.channelScanMaxMs) || 0;
  const deadline = maxMs > 0 ? Date.now() + maxMs : Infinity;
  const batchSize = Math.max(25, Math.ceil(toCheck / SCAN_MAX_EDITS));
  const gate = createThrottle(baseInterval);

  let renderChain = Promise.resolve(true);
  const render = (text, extra) => {
    if (!messageId) return Promise.resolve(false);
    renderChain = renderChain.then(() =>
      ctx.telegram
        .editMessageText(ctx.chat.id, messageId, undefined, text, {
          ...extra,
          parse_mode: "HTML",
        })
        .then(() => true)
        .catch(() => false),
    );
    return renderChain;
  };

  let inChannel = 0;
  let notInChannel = 0;
  let checked = 0;
  const unverified = new Set();
  let rateLimited = 0;
  let penalty = 0;
  let lastId = null;
  let fatal = null;
  let timedOut = false;
  let passes = 0;

  const progressText = () =>
    `<tg-emoji emoji-id="${EMOJIS.globe}">🌐</tg-emoji> <b>Checking channel members…</b>\n\n` +
    `${checked} / ${toCheck} checked\n` +
    `<tg-emoji emoji-id="${EMOJIS.check}">☑️</tg-emoji> In channel: <b>${inChannel}</b>\n` +
    `<tg-emoji emoji-id="${EMOJIS.cross}">❌</tg-emoji> Not in channel: <b>${notInChannel}</b>` +
    (unverified.size
      ? `\n<tg-emoji emoji-id="${EMOJIS.warn}">⚠️</tg-emoji> Could not verify: <b>${unverified.size}</b>`
      : "");

  const checkUser = async (user) => {
    await gate();
    const res = await isUserInChannel(ctx.telegram, user.userId, { quiet: true });

    if (res.rateLimited) {
      rateLimited++;
      unverified.add(user.userId);
      const backoff = Math.min(SCAN_BACKOFF_CAP_MS, 1000 * 2 ** Math.min(penalty, 5));
      penalty++;
      gate.pause(res.retryAfter * 1000 + backoff);
      gate.setInterval(baseInterval + backoff);
      return;
    }
    if (res.fatal) {
      unverified.add(user.userId);
      fatal = res;
      return;
    }
    if (!res.ok) {
      unverified.add(user.userId);
      return;
    }

    penalty = 0;
    gate.setInterval(baseInterval);
    unverified.delete(user.userId);
    checked++;
    if (res.isInChannel) inChannel++;
    else notInChannel++;
    await safelyObserve(user.userId, res);
    await User.updateOne(
      { userId: user.userId },
      { $set: { inChannel: res.isInChannel, channelCheckedAt: new Date() } },
    ).catch(() => {});
  };

  try {
    for (;;) {
      if (scan.cancelled || fatal) break;
      if (Date.now() >= deadline) {
        timedOut = true;
        break;
      }

      passes++;
      lastId = null;
      const checkedBefore = checked;

      for (;;) {
        if (scan.cancelled || fatal) break;
        if (Date.now() >= deadline) {
          timedOut = true;
          break;
        }

        const query = { ...pendingFilter };
        if (lastId) query._id = { $gt: lastId };

        const batch = await User.find(query)
          .sort({ _id: 1 })
          .limit(batchSize)
          .select("userId")
          .lean();
        if (!batch.length) break;
        lastId = batch[batch.length - 1]._id;

        let i = 0;
        const workers = Array.from(
          { length: Math.min(SCAN_CONCURRENCY, batch.length) },
          async () => {
            while (i < batch.length) {
              if (scan.cancelled || fatal || Date.now() >= deadline) return;
              await checkUser(batch[i++]);
            }
          },
        );
        await Promise.all(workers);

        await render(
          passes > 1 ? `${progressText()}\n\n<i>pass ${passes}</i>` : progressText(),
        );
      }

      if (checked === checkedBefore) break;
    }
  } catch (err) {
    console.error("[channel scan]", err);
  } finally {
    scan.finished = true;
    if (activeScan === scan) activeScan = null;
  }

  const [blocked, remaining] = await Promise.all([
    User.countDocuments({ isBlocked: true }).catch(() => 0),
    User.countDocuments(pendingFilter).catch(() => 0),
  ]);

  let header;
  if (fatal) header = `<tg-emoji emoji-id="${EMOJIS.cross}">❌</tg-emoji> <b>Member check stopped</b>`;
  else if (scan.cancelled)
    header = `<tg-emoji emoji-id="${EMOJIS.warn}">⚠️</tg-emoji> <b>Member check cancelled</b>`;
  else if (!remaining)
    header = `<tg-emoji emoji-id="${EMOJIS.check}">☑️</tg-emoji> <b>Member check complete — all users checked</b>`;
  else if (timedOut)
    header = `<tg-emoji emoji-id="${EMOJIS.warn}">⚠️</tg-emoji> <b>Member check paused (time limit)</b>`;
  else
    header = `<tg-emoji emoji-id="${EMOJIS.warn}">⚠️</tg-emoji> <b>Member check stopped (Telegram rate limit)</b>`;

  let txt = `${header}\n\n`;
  txt += `<tg-emoji emoji-id="${EMOJIS.globe}">🌐</tg-emoji> Users tracked: <b>${tracked}</b>\n`;
  txt += `<tg-emoji emoji-id="${EMOJIS.link}">🔗</tg-emoji> Checked this run: <b>${checked}</b>\n`;
  txt += `<tg-emoji emoji-id="${EMOJIS.check}">☑️</tg-emoji> In channel: <b>${inChannel}</b>\n`;
  txt += `<tg-emoji emoji-id="${EMOJIS.cross}">❌</tg-emoji> Not in channel: <b>${notInChannel}</b>\n`;
  if (unverified.size)
    txt += `<tg-emoji emoji-id="${EMOJIS.warn}">⚠️</tg-emoji> Could not verify: <b>${unverified.size}</b>\n`;
  txt += `<tg-emoji emoji-id="${EMOJIS.stop}">⛔️</tg-emoji> Blocked (skipped): <b>${blocked}</b>\n`;
  txt += `<tg-emoji emoji-id="${EMOJIS.info}">ℹ️</tg-emoji> Remaining: <b>${remaining}</b>${remaining ? " — restart Broadcast (Not in Channel) to run a fresh check" : ""}\n`;
  if (rateLimited)
    txt += `<tg-emoji emoji-id="${EMOJIS.info}">ℹ️</tg-emoji> Rate limited: <b>${rateLimited}</b> request(s), throttled automatically\n`;
  if (fatal) {
    txt +=
      fatal.fatalReason === "forbidden"
        ? `\n<b>Action needed:</b> the bot cannot read members of ` +
          `<b>@${escapeHtml(config.channelUsername)}</b>. Add the bot as an administrator ` +
          `with the <b>Read channel members</b> permission, then try again.`
        : `\n<b>Action needed:</b> the bot cannot find ` +
          `<b>@${escapeHtml(config.channelUsername)}</b>. Fix CHANNEL_USERNAME ` +
          `(public channel username, without @) and try again.`;
  }

  const delivered = await render(txt, { reply_markup: panelKeyboard() });
  if (!delivered)
    await replyBold(ctx, txt, panelKeyboard()).catch(() => {});

  if (typeof onDone === "function" && !fatal && !scan.cancelled && !timedOut) {
    try {
      await onDone({ checked, inChannel, notInChannel, remaining });
    } catch (err) {
      console.error("[channel scan] onDone failed", err);
    }
  }
}

async function handleAdminText(ctx, text) {
  const action = PANEL_ACTIONS[text];
  if (!action) return false;
  if (!isAdmin(ctx.from.id)) return true;

  switch (action) {
    case 'meta':
      return showMetaSettings(ctx);
    case "stats": {
      const now = Date.now();
      const day = 24 * 60 * 60 * 1000;
      const [total, newToday, newWeek, active, blocked] = await Promise.all([
        User.countDocuments(),
        User.countDocuments({ firstSeen: { $gte: new Date(now - day) } }),
        User.countDocuments({ firstSeen: { $gte: new Date(now - 7 * day) } }),
        User.countDocuments({ lastSeen: { $gte: new Date(now - day) } }),
        User.countDocuments({ isBlocked: true }),
      ]);
      const content = await getContent();
      const txt =
        `<tg-emoji emoji-id="${EMOJIS.stats}">📊</tg-emoji> <b>Bot Stats</b>\n\n` +
        `<tg-emoji emoji-id="${EMOJIS.globe}">🌐</tg-emoji> Total users: <b>${total}</b>\n` +
        `<tg-emoji emoji-id="${EMOJIS.star}">🌟</tg-emoji> New (24h): <b>${newToday}</b>\n` +
        `<tg-emoji emoji-id="${EMOJIS.star}">🌟</tg-emoji> New (7d): <b>${newWeek}</b>\n` +
        `<tg-emoji emoji-id="${EMOJIS.green}">🟢</tg-emoji> Active (24h): <b>${active}</b>\n` +
        `<tg-emoji emoji-id="${EMOJIS.stop}">⛔️</tg-emoji> Blocked: <b>${blocked}</b>\n\n` +
        `<tg-emoji emoji-id="${EMOJIS.book}">📚</tg-emoji> <b>Content</b>\n` +
        `<tg-emoji emoji-id="${EMOJIS.paperclip}">🖇</tg-emoji> Image: ${content.imageFileId ? "<b>☑️</b>" : "<b>❌</b>"}\n` +
        `<tg-emoji emoji-id="${EMOJIS.audio}">🎙</tg-emoji> Voice: ${content.voiceFileId ? "<b>☑️</b>" : "<b>❌</b>"}\n` +
        `<tg-emoji emoji-id="${EMOJIS.link}">🔗</tg-emoji> VIP Link: <b>${escapeHtml(content.vipUrl || DEFAULT_VIP_URL)}</b>\n` +
        `<tg-emoji emoji-id="${EMOJIS.link}">🔗</tg-emoji> Buttons: <b>${START_BUTTONS.length} (hardcoded)</b>`;
      return replyBold(ctx, txt, panelKeyboard());
    }
    case "image": {
      setState(ctx.chat.id, { action: "setImage" });
      return replyBold(
        ctx,
        `<tg-emoji emoji-id="${EMOJIS.paperclip}">🖇</tg-emoji> <b>Send the new image (photo).</b>\n\nUse /cancel to abort.`,
        panelKeyboard(),
      );
    }
    case "voice": {
      setState(ctx.chat.id, { action: "setVoice" });
      return replyBold(
        ctx,
        `<tg-emoji emoji-id="${EMOJIS.audio}">🎙</tg-emoji> <b>Send the new voice message.</b>\n\nUse /cancel to abort.`,
        panelKeyboard(),
      );
    }
    case "vipLink": {
      setState(ctx.chat.id, { action: "setVipUrl" });
      return replyBold(
        ctx,
        `<tg-emoji emoji-id="${EMOJIS.link}">🔗</tg-emoji> <b>Send the new VIP link (http:// or https://).</b>\n\nUse /cancel to abort.`,
        panelKeyboard(),
      );
    }
    case "broadcast": {
      setState(ctx.chat.id, { action: "broadcast", target: "all" });
      return replyBold(
        ctx,
        `<tg-emoji emoji-id="${EMOJIS.broadcast}">🗣</tg-emoji> <b>Send the media or text to broadcast.</b>\n\n Use /cancel to abort.`,
        panelKeyboard(),
      );
    }
    case "broadcastNonChannel":
      return startNonChannelBroadcast(ctx);
    case "growthreport": {
      setState(ctx.chat.id, { action: "growthreport" });
      return replyBold(
        ctx,
        `<tg-emoji emoji-id="${EMOJIS.stats}">📈</tg-emoji> <b>Growth report</b>\n\nSend the number of days (1–90). Example: <b>7</b> → last 7 days including today.\n\nUse /cancel to abort.`,
        panelKeyboard(),
      );
    }
    case "preview":
      return sendStartSequence(ctx.telegram, ctx.from.id);
    case "close":
      return replyBold(ctx, `<tg-emoji emoji-id="${EMOJIS.cross}">❌</tg-emoji> <b>Panel closed.</b>`, {
        reply_markup: { remove_keyboard: true },
      });
  }
  return true;
}

const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;
const MAX_DAYS = 90;
const BAR_DAYS = 14;
const BAR_WIDTH = 10;

function istDayStart(daysAgo) {
  const istNow = new Date(Date.now() + IST_OFFSET_MS);
  istNow.setUTCHours(0, 0, 0, 0);
  istNow.setUTCDate(istNow.getUTCDate() - daysAgo);
  return new Date(istNow.getTime() - IST_OFFSET_MS);
}

function istDateKey(date) {
  return new Date(date.getTime() + IST_OFFSET_MS).toISOString().slice(0, 10);
}

function istYear(date) {
  return new Date(date.getTime() + IST_OFFSET_MS).getUTCFullYear();
}

function buildGrowthReport(days, rows) {
  const header =
    `<tg-emoji emoji-id="${EMOJIS.stats}">📈</tg-emoji> <b>Growth Report</b>\n` +
    `<i>Last ${days} day${days === 1 ? "" : "s"} · IST</i>\n\n`;
  if (!rows.length || rows.every((row) => row.newCount === 0))
    return `${header}No new users in this period.`;

  const useBars = days <= BAR_DAYS;
  const max = Math.max(...rows.map((row) => row.newCount));
  const countWidth = Math.max(3, String(max).length);
  const dates = rows.map((row) => `${row.label}${row.isToday ? "*" : ""}`);
  const dateWidth = Math.max(4, ...dates.map((date) => date.length));
  const lines = [
    `${"Date".padEnd(dateWidth)}  ${"New".padStart(countWidth)}${useBars ? "  Trend" : ""}`,
  ];

  rows.forEach((row, i) => {
    const bar =
      row.newCount === 0
        ? "·"
        : "█".repeat(Math.max(1, Math.round((row.newCount / max) * BAR_WIDTH)));
    lines.push(
      `${dates[i].padEnd(dateWidth)}  ${String(row.newCount).padStart(countWidth)}${useBars ? `  ${bar}` : ""}`,
    );
  });

  const total = rows.reduce((sum, row) => sum + row.newCount, 0);
  return (
    `${header}<pre>${lines.join("\n")}</pre>\n\n` +
    `* Today\n<b>New users: ${total}</b>`
  );
}

async function handleGrowthReport(ctx, days) {
  const n = Math.min(MAX_DAYS, Math.max(1, Math.floor(days)));
  const rangeStart = istDayStart(n - 1);
  const rangeEnd = istDayStart(-1);
  const includeYear = istYear(rangeStart) !== istYear(rangeEnd);
  const groups = await User.aggregate([
    { $match: { firstSeen: { $gte: rangeStart, $lt: rangeEnd } } },
    {
      $group: {
        _id: {
          $dateToString: {
            format: "%Y-%m-%d",
            date: "$firstSeen",
            timezone: "Asia/Kolkata",
          },
        },
        count: { $sum: 1 },
      },
    },
  ]);
  const counts = new Map(groups.map((group) => [group._id, group.count]));
  const rows = [];
  for (let d = 0; d < n; d++) {
    const start = istDayStart(d);
    rows.push({
      label: start.toLocaleDateString("en-GB", {
        timeZone: "Asia/Kolkata",
        day: "2-digit",
        month: "short",
        ...(includeYear ? { year: "numeric" } : {}),
      }),
      newCount: counts.get(istDateKey(start)) || 0,
      isToday: d === 0,
    });
  }
  return replyBold(ctx, buildGrowthReport(n, rows), panelKeyboard());
}

async function handleAdminCallback(ctx, data) {
  if (!isAdmin(ctx.from.id)) return ctx.answerCbQuery("⛔ Not allowed");
  await ctx.answerCbQuery().catch(() => {});
  if (data === "adm:back") {
    await ctx.deleteMessage().catch(() => {});
    return sendAdminPanel(ctx);
  }
}

module.exports = { sendAdminPanel, handleAdminText, handleAdminCallback, cancelBroadcastScan, buildGrowthReport, handleGrowthReport, buildBroadcastScanFilter, panelKeyboard };
