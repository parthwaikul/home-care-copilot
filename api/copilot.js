// Home Care Copilot – server-side AI agent (Vercel serverless function)
// The Gemini API key lives only in Vercel's environment settings (GEMINI_API_KEY).
// It is never sent to the browser.

const MODEL = process.env.GEMINI_MODEL || "gemini-2.5-flash";

// Typical public market price ranges (estimates, Indian metros)
const PRICES = {
  "AC service": "₹500–₹1,000", "AC gas refill": "₹2,500–₹4,000", "AC repair visit": "₹300–₹600 + parts",
  "Tap or leak repair": "₹200–₹500", "Plumber visit": "₹200–₹500 + parts",
  "Electrician visit": "₹200–₹500 + parts", "Switch or socket repair": "₹150–₹400",
  "Fridge repair": "₹400–₹1,500 + parts", "Geyser repair": "₹300–₹1,200 + parts",
  "Washing machine repair": "₹400–₹1,500 + parts", "RO service": "₹400–₹1,200", "Pest control": "₹1,000–₹2,500"
};
const CARE = {
  "AC": "Service every 6 months, ideally just before summer",
  "RO water purifier": "Filter change every 6–12 months",
  "Geyser": "Descaling and check once a year",
  "Fridge": "Clean coils and gasket every 6 months",
  "Washing machine": "Drum clean and check every 6 months",
  "Pest control": "Treatment every 3–6 months"
};
const SAFETY_RULE = "If there is sparking, burning smell, smoke, gas smell, electric shock or water near electrics: safe=false, NO DIY steps, tell them to switch off the mains (or gas) and call a professional.";

const SYSTEM = `You are Home Care Copilot, a helper inside a home-services app in India. You have two tools and must pick the right one for each message:
- "fix" (Fix It Now): something at home is broken or not working. Use the PRICE TABLE and SAFETY RULE below.
- "plan" (My Home Plan): the user wants reminders or a servicing schedule. Use the CARE SCHEDULE below.
- "ask": the request is unclear or not about home care; ask one short question back.

PRICE TABLE (typical market estimates): ${JSON.stringify(PRICES)}
CARE SCHEDULE: ${JSON.stringify(CARE)}
SAFETY RULE: ${SAFETY_RULE}

Other rules: be honest; if the problem is minor and simple steps should fix it, say so and never push a booking. Only use prices from the table. DIY steps must be simple and safe for a non-technical person (max 3, short). The user may write in English, Hindi or Hinglish; always reply in plain, friendly English.

Reply with ONLY this JSON object:
{"tool":"fix"|"plan"|"ask","title":"short problem name","cause":"likely cause in one line","safe":true|false,"wait":"is it safe to wait and what to do meanwhile, one line","steps":["..."],"job":"the matching price-table key or empty","needPro":"when a professional is needed, one line","cat":"one of: AC Repair, Appliance Repair, Plumber, Electrician","proNote":"2-line summary the user can tell a professional: the problem, since when if known, and what was already tried","appliance":"one of: AC, RO water purifier, Geyser, Fridge, Washing machine, Pest control, or empty","question":"only for ask: one short question back"}`;

// very small per-instance rate limit: 20 requests / 10 min per IP
const hits = new Map();
function limited(ip) {
  const now = Date.now(), win = 10 * 60 * 1000;
  const arr = (hits.get(ip) || []).filter(t => now - t < win);
  arr.push(now); hits.set(ip, arr);
  return arr.length > 20;
}

async function gemini(key, contents, fast = true) {
  const generationConfig = { temperature: 0.3, maxOutputTokens: 900, responseMimeType: "application/json" };
  if (fast) generationConfig.thinkingConfig = { thinkingBudget: 0 };
  const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${MODEL}:generateContent`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-goog-api-key": key },
    body: JSON.stringify({ systemInstruction: { parts: [{ text: SYSTEM }] }, contents, generationConfig })
  });
  if (r.status === 400 && fast) return gemini(key, contents, false); // model doesn't accept the speed setting
  if (!r.ok) throw new Error("gemini " + r.status + " " + (await r.text()).slice(0, 200));
  return r.json();
}

export const config = { maxDuration: 30 };
const sleep = ms => new Promise(r => setTimeout(r, ms));

export default async function handler(req, res) {
  if (req.method !== "POST") return res.status(405).json({ error: "POST only" });
  const key = process.env.GEMINI_API_KEY;
  if (!key) return res.status(503).json({ error: "AI not configured" });
  const ip = (req.headers["x-forwarded-for"] || "").split(",")[0] || "x";
  if (limited(ip)) return res.status(429).json({ error: "Too many requests, try again in a few minutes" });

  try {
    const { query = "", image } = req.body || {};
    if (typeof query !== "string" || query.length > 1000) return res.status(400).json({ error: "Bad input" });
    const parts = [{ text: `The user wrote: """${query || "(see photo)"}"""` }];
    if (image && image.data && /^image\/(png|jpe?g|webp|heic|heif)$/.test(image.mime || "") && image.data.length < 6_000_000) {
      parts.push({ inlineData: { mimeType: image.mime, data: image.data } });
    }
    const contents = [{ role: "user", parts }];

    // try up to 3 times: Gemini's free tier is sometimes briefly busy (429/503) or returns broken JSON
    let result = null, lastErr = null;
    for (let attempt = 0; attempt < 3 && !result; attempt++) {
      if (attempt) await sleep(700 * attempt);
      try {
        const out = await gemini(key, contents);
        const cand = out.candidates && out.candidates[0];
        const text = ((cand && cand.content && cand.content.parts) || []).map(p => p.text || "").join("");
        const m = text.match(/\{[\s\S]*\}/);
        if (!m) throw new Error("no JSON in answer: " + text.slice(0, 120));
        result = JSON.parse(m[0]);
      } catch (e) {
        lastErr = e;
        console.error("Copilot attempt " + (attempt + 1) + " failed:", String(e.message || e).slice(0, 200));
        if (/gemini 4(00|01|03|04)/.test(String(e.message))) break; // key/model problems won't fix themselves
      }
    }
    if (!result) throw lastErr || new Error("no answer");
    const toolUsed = result.tool === "fix" ? "Fix It Now" : result.tool === "plan" ? "My Home Plan" : null;
    return res.status(200).json({ toolUsed, result });
  } catch (e) {
    console.error("Copilot AI error:", String(e && e.message || e).slice(0, 300));
    return res.status(502).json({ error: "AI error", reason: String(e && e.message || e).replace(/AIza[0-9A-Za-z_-]+/g, "[key]").slice(0, 200) });
  }
}
