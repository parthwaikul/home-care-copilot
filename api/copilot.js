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

const TOOLS = [{
  functionDeclarations: [
    {
      name: "fix_it_now",
      description: "Use when something at home is broken, faulty or not working and the user wants to fix it now. Returns typical public market price ranges and the safety rules.",
      parameters: { type: "OBJECT", properties: { problem: { type: "STRING" } }, required: ["problem"] }
    },
    {
      name: "my_home_plan",
      description: "Use when the user wants to plan servicing, set reminders, or know when appliances are due for maintenance (nothing is broken right now).",
      parameters: { type: "OBJECT", properties: { appliances: { type: "ARRAY", items: { type: "STRING" } } } }
    }
  ]
}];

const SYSTEM = `You are Home Care Copilot, a helper inside a home-services app in India.
Decide which tool fits the user's message and call exactly one:
- fix_it_now: something is broken or not working.
- my_home_plan: they want reminders or a servicing schedule.
If the request is unclear or not about home care, call no tool and ask one short question.

Rules: safety first (${SAFETY_RULE}). Be honest: if the problem is minor and simple steps should fix it, say so; never push a booking. Prices: only use ranges returned by the tool, described as typical market estimates. DIY steps must be simple and safe for a non-technical person (max 3, short). Plain, friendly English.

After using a tool (or deciding to ask), reply with ONLY a JSON object, no other text:
{"tool":"fix"|"plan"|"ask","title":"short problem name","cause":"likely cause in one line","safe":true|false,"wait":"is it safe to wait and what to do meanwhile, one line","steps":["..."],"job":"the matching price-table key or empty","needPro":"when a professional is needed, one line","cat":"one of: AC Repair, Appliance Repair, Plumber, Electrician","question":"only for ask: one short question back"}`;

// very small per-instance rate limit: 20 requests / 10 min per IP
const hits = new Map();
function limited(ip) {
  const now = Date.now(), win = 10 * 60 * 1000;
  const arr = (hits.get(ip) || []).filter(t => now - t < win);
  arr.push(now); hits.set(ip, arr);
  return arr.length > 20;
}

async function gemini(key, contents) {
  const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${MODEL}:generateContent`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-goog-api-key": key },
    body: JSON.stringify({
      systemInstruction: { parts: [{ text: SYSTEM }] },
      contents, tools: TOOLS,
      generationConfig: { temperature: 0.3, maxOutputTokens: 1200 }
    })
  });
  if (!r.ok) throw new Error("gemini " + r.status + " " + (await r.text()).slice(0, 200));
  return r.json();
}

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

    let toolUsed = null;
    let out = await gemini(key, contents);
    let cand = out.candidates && out.candidates[0];
    let call = cand && cand.content && (cand.content.parts || []).find(p => p.functionCall);

    if (call) {
      const name = call.functionCall.name;
      let result;
      if (name === "fix_it_now") { toolUsed = "Fix It Now"; result = { prices: PRICES, safety: SAFETY_RULE }; }
      else if (name === "my_home_plan") { toolUsed = "My Home Plan"; result = { schedule: CARE }; }
      else result = { error: "unknown tool" };
      contents.push(cand.content);
      contents.push({ role: "user", parts: [{ functionResponse: { name, response: result } }] });
      out = await gemini(key, contents);
      cand = out.candidates && out.candidates[0];
    }

    const text = ((cand && cand.content && cand.content.parts) || []).map(p => p.text || "").join("");
    const m = text.match(/\{[\s\S]*\}/);
    if (!m) return res.status(502).json({ error: "No answer", toolUsed });
    const result = JSON.parse(m[0]);
    return res.status(200).json({ toolUsed, result });
  } catch (e) {
    return res.status(502).json({ error: "AI error" });
  }
}
