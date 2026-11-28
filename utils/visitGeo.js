const https = require("https");

const CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const LOOKUP_TIMEOUT_MS = 1500;
const cache = new Map();

const PRIVATE =
  /^(?:127\.|10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.|::1|fc|fd|fe80|localhost)/i;

function cleanIp(raw) {
  let ip = String(raw || "").trim();
  if (!ip || ip === "unknown") return "";
  // Express / proxies sometimes wrap IPv4 as ::ffff:1.2.3.4
  if (ip.startsWith("::ffff:")) ip = ip.slice(7);
  if (ip.includes(",")) ip = ip.split(",")[0].trim();
  if (!ip || PRIVATE.test(ip)) return "";
  return ip;
}

function blank(city = "", region = "", country = "") {
  return {
    city: String(city || "").trim().slice(0, 80),
    region: String(region || "").trim().slice(0, 80),
    country: String(country || "").trim().slice(0, 80)
  };
}

function fromCache(ip) {
  const hit = cache.get(ip);
  if (!hit) return null;
  if (Date.now() - hit.at > CACHE_TTL_MS) {
    cache.delete(ip);
    return null;
  }
  return hit.geo;
}

function putCache(ip, geo) {
  cache.set(ip, { at: Date.now(), geo });
  if (cache.size > 5000) {
    const first = cache.keys().next().value;
    cache.delete(first);
  }
}

function fetchIpwho(ip) {
  return new Promise((resolve) => {
    const req = https.get(
      `https://ipwho.is/${encodeURIComponent(ip)}?fields=success,city,region,country`,
      { timeout: LOOKUP_TIMEOUT_MS },
      (res) => {
        let body = "";
        res.on("data", (chunk) => {
          body += chunk;
          if (body.length > 4000) res.destroy();
        });
        res.on("end", () => {
          try {
            const data = JSON.parse(body);
            if (!data?.success) return resolve(blank());
            resolve(blank(data.city, data.region, data.country));
          } catch {
            resolve(blank());
          }
        });
      }
    );
    req.on("timeout", () => {
      req.destroy();
      resolve(blank());
    });
    req.on("error", () => resolve(blank()));
  });
}

/**
 * City / region / country for a request IP. Never returns or stores the IP.
 * Private / local addresses resolve to empty fields (UI shows "Unknown").
 */
async function lookupVisitGeo(rawIp) {
  const ip = cleanIp(rawIp);
  if (!ip) return blank();

  const cached = fromCache(ip);
  if (cached) return cached;

  const geo = await fetchIpwho(ip);
  putCache(ip, geo);
  return geo;
}

function placeLabel({ city, region, country } = {}) {
  const parts = [city, region, country].map((p) => String(p || "").trim()).filter(Boolean);
  if (!parts.length) return "Unknown";
  // Prefer "City, Country" when both exist; otherwise first available.
  if (city && country) return `${city}, ${country}`;
  return parts.join(", ");
}

module.exports = {
  lookupVisitGeo,
  placeLabel,
  cleanIp
};
