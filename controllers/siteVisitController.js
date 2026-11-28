const SiteVisit = require("../models/SiteVisit");
const { RETENTION_DAYS } = require("../models/SiteVisit");
const { lookupVisitGeo, placeLabel } = require("../utils/visitGeo");

const DEDUPE_MS = 15 * 60 * 1000;
const RATE_WINDOW_MS = 60 * 1000;
const RATE_MAX = 40;
const recentHits = new Map();

const PAGE_NAMES = {
  "/": "Landing page",
  "/login": "Login",
  "/signup": "Sign up",
  "/drsvl": "Landing page",
  "/landing": "Landing page",
  "/about": "Landing page",
  "/patients": "Patient list",
  "/patients/new": "New patient",
  "/patients/:id": "Patient record",
  "/import": "Bulk import",
  "/billing": "Billing",
  "/admin": "Admin panel",
  "/developer": "Developer console",
  "/developer/invoices": "Developer bills"
};

function normalizePath(raw) {
  let path = String(raw || "").trim();
  if (!path.startsWith("/")) return null;
  path = path.split("?")[0].split("#")[0];
  if (!path || path.length > 200 || path.includes("..") || path.startsWith("/api")) return null;
  path = path.replace(/\/{2,}/g, "/").replace(/\/+$/, "") || "/";
  path = path.replace(/^\/patients\/(?!new(?:\/|$))[^/]+/, "/patients/:id");
  return path.slice(0, 160);
}

function labelFor(path) {
  if (!path) return "Unknown page";
  if (PAGE_NAMES[path]) return PAGE_NAMES[path];
  const patientPages = {
    edit: "Edit patient",
    "id-card": "ID card",
    prescription: "Prescription",
    "full-report/preview": "Full report"
  };
  if (path.startsWith("/patients/:id/")) {
    const rest = path.slice("/patients/:id/".length);
    if (patientPages[rest]) return patientPages[rest];
    return rest
      .split("/")
      .filter(Boolean)
      .join(" · ")
      .replace(/-/g, " ")
      .replace(/\b\w/g, (char) => char.toUpperCase());
  }
  return path;
}

function cleanVisitorId(raw) {
  const id = String(raw || "").trim();
  if (!/^[A-Za-z0-9-]{16,64}$/.test(id)) return null;
  return id;
}

function deviceFromUa(ua) {
  const value = String(ua || "");
  if (/iPad|Tablet|PlayBook/i.test(value) || (/Android/i.test(value) && !/Mobile/i.test(value))) {
    return "tablet";
  }
  if (/Mobi|Android|iPhone|iPod/i.test(value)) return "mobile";
  return "desktop";
}

function tooManyHits(ip) {
  const now = Date.now();
  const fresh = (recentHits.get(ip) || []).filter((stamp) => now - stamp < RATE_WINDOW_MS);
  if (fresh.length >= RATE_MAX) {
    recentHits.set(ip, fresh);
    return true;
  }
  fresh.push(now);
  recentHits.set(ip, fresh);
  if (recentHits.size > 5000) {
    for (const [key, stamps] of recentHits) {
      if (!stamps.some((stamp) => now - stamp < RATE_WINDOW_MS)) recentHits.delete(key);
    }
  }
  return false;
}

function istDayKey(date) {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Kolkata",
    year: "numeric",
    month: "2-digit",
    day: "2-digit"
  }).format(date);
}

function startOfIstDay(daysAgo) {
  const key = istDayKey(new Date(Date.now() - daysAgo * 24 * 60 * 60 * 1000));
  return new Date(`${key}T00:00:00+05:30`);
}

function lastNDayKeys(count) {
  const keys = [];
  for (let i = count - 1; i >= 0; i -= 1) keys.push(istDayKey(new Date(Date.now() - i * 24 * 60 * 60 * 1000)));
  return keys;
}

function formatDayLabel(iso) {
  const [year, month, day] = iso.split("-").map(Number);
  return new Date(Date.UTC(year, month - 1, day)).toLocaleDateString("en-IN", {
    day: "numeric",
    month: "short",
    timeZone: "UTC"
  });
}

function pack(row) {
  if (!row) return { people: 0, views: 0 };
  const people = Array.isArray(row.people) ? row.people.length : (row.people || 0);
  return { people, views: row.views || 0 };
}

/**
 * Public beacon. POST /api/analytics/visit
 * Stores a browser id, normalised path, and city/region/country from the IP.
 * No names, no patient ids, and the raw IP is never written to the database.
 */
async function recordVisit(req, res) {
  try {
    const ip = req.ip || "unknown";
    if (tooManyHits(ip)) return res.status(200).json({ ok: true, recorded: false });

    const visitorId = cleanVisitorId(req.body?.visitorId);
    const path = normalizePath(req.body?.path);
    if (!visitorId || !path) return res.status(200).json({ ok: true, recorded: false });

    const since = new Date(Date.now() - DEDUPE_MS);
    const duplicate = await SiteVisit.exists({ visitorId, path, createdAt: { $gte: since } });
    if (duplicate) return res.status(200).json({ ok: true, recorded: false });

    const geo = await lookupVisitGeo(ip);
    await SiteVisit.create({
      visitorId,
      path,
      device: deviceFromUa(req.get("user-agent")),
      city: geo.city,
      region: geo.region,
      country: geo.country
    });
    return res.status(201).json({ ok: true, recorded: true });
  } catch (error) {
    console.error("recordVisit error:", error.message);
    return res.status(200).json({ ok: true, recorded: false });
  }
}

/**
 * Developer visitor analysis. GET /api/developer/site-visits
 */
async function getSiteVisitAnalytics(req, res, next) {
  try {
    const todayStart = startOfIstDay(0);
    const weekStart = startOfIstDay(6);
    const monthStart = startOfIstDay(29);
    const chartStart = startOfIstDay(13);

    const [facet] = await SiteVisit.aggregate([
      {
        $facet: {
          bounds: [
            {
              $group: {
                _id: null,
                first: { $min: "$createdAt" },
                last: { $max: "$createdAt" },
                views: { $sum: 1 },
                people: { $addToSet: "$visitorId" }
              }
            }
          ],
          today: [
            { $match: { createdAt: { $gte: todayStart } } },
            { $group: { _id: null, views: { $sum: 1 }, people: { $addToSet: "$visitorId" } } }
          ],
          days7: [
            { $match: { createdAt: { $gte: weekStart } } },
            { $group: { _id: null, views: { $sum: 1 }, people: { $addToSet: "$visitorId" } } }
          ],
          days30: [
            { $match: { createdAt: { $gte: monthStart } } },
            { $group: { _id: null, views: { $sum: 1 }, people: { $addToSet: "$visitorId" } } }
          ],
          firstSeen: [
            { $group: { _id: "$visitorId", first: { $min: "$createdAt" } } }
          ],
          daily: [
            { $match: { createdAt: { $gte: chartStart } } },
            {
              $group: {
                _id: {
                  $dateToString: { format: "%Y-%m-%d", date: "$createdAt", timezone: "Asia/Kolkata" }
                },
                views: { $sum: 1 },
                people: { $addToSet: "$visitorId" }
              }
            },
            { $project: { _id: 0, day: "$_id", views: 1, people: { $size: "$people" } } },
            { $sort: { day: 1 } }
          ],
          topPages: [
            { $match: { createdAt: { $gte: monthStart } } },
            {
              $addFields: {
                pageKey: {
                  $cond: [
                    { $in: ["$path", ["/", "/drsvl", "/landing", "/about"]] },
                    "/",
                    "$path"
                  ]
                }
              }
            },
            { $group: { _id: "$pageKey", views: { $sum: 1 }, people: { $addToSet: "$visitorId" } } },
            { $project: { _id: 0, path: "$_id", views: 1, people: { $size: "$people" } } },
            { $sort: { people: -1, views: -1 } },
            { $limit: 8 }
          ],
          devices: [
            { $match: { createdAt: { $gte: monthStart } } },
            { $group: { _id: "$device", views: { $sum: 1 }, people: { $addToSet: "$visitorId" } } },
            { $project: { _id: 0, device: "$_id", views: 1, people: { $size: "$people" } } },
            { $sort: { people: -1 } }
          ],
          topCities: [
            { $match: { createdAt: { $gte: monthStart } } },
            {
              $group: {
                _id: {
                  city: { $ifNull: ["$city", ""] },
                  region: { $ifNull: ["$region", ""] },
                  country: { $ifNull: ["$country", ""] }
                },
                views: { $sum: 1 },
                people: { $addToSet: "$visitorId" },
                lastVisitAt: { $max: "$createdAt" }
              }
            },
            {
              $project: {
                _id: 0,
                city: "$_id.city",
                region: "$_id.region",
                country: "$_id.country",
                views: 1,
                people: { $size: "$people" },
                lastVisitAt: 1
              }
            },
            { $sort: { people: -1, views: -1, lastVisitAt: -1 } },
            { $limit: 12 }
          ],
          recentVisits: [
            { $sort: { createdAt: -1 } },
            { $limit: 40 },
            {
              $project: {
                _id: 0,
                path: 1,
                device: 1,
                city: 1,
                region: 1,
                country: 1,
                createdAt: 1
              }
            }
          ]
        }
      }
    ]);

    const data = facet || {};
    const bounds = data.bounds?.[0];
    const active30 = new Set(data.days30?.[0]?.people || []);
    let newPeople30 = 0;
    let returningPeople30 = 0;
    for (const row of data.firstSeen || []) {
      if (!active30.has(row._id)) continue;
      if (row.first >= monthStart) newPeople30 += 1;
      else returningPeople30 += 1;
    }

    const byDay = new Map((data.daily || []).map((row) => [row.day, row]));
    const daily = lastNDayKeys(14).map((day) => ({
      day,
      label: formatDayLabel(day),
      people: byDay.get(day)?.people || 0,
      views: byDay.get(day)?.views || 0
    }));

    return res.status(200).json({
      retentionDays: RETENTION_DAYS,
      firstVisitAt: bounds?.first || null,
      lastVisitAt: bounds?.last || null,
      today: pack(data.today?.[0]),
      days7: pack(data.days7?.[0]),
      days30: pack(data.days30?.[0]),
      all: pack(bounds),
      newPeople30,
      returningPeople30,
      daily,
      topPages: (data.topPages || []).map((row) => ({
        ...row,
        label: labelFor(row.path)
      })),
      devices: data.devices || [],
      topCities: (data.topCities || []).map((row) => ({
        city: row.city || "",
        region: row.region || "",
        country: row.country || "",
        place: placeLabel(row),
        people: row.people || 0,
        views: row.views || 0,
        lastVisitAt: row.lastVisitAt || null
      })),
      recentVisits: (data.recentVisits || []).map((row) => ({
        path: row.path,
        label: labelFor(row.path),
        device: row.device || "desktop",
        city: row.city || "",
        region: row.region || "",
        country: row.country || "",
        place: placeLabel(row),
        visitedAt: row.createdAt
      }))
    });
  } catch (error) {
    console.error("getSiteVisitAnalytics error:", error);
    next(error);
  }
}

module.exports = {
  recordVisit,
  getSiteVisitAnalytics,
  normalizePath,
  labelFor
};
