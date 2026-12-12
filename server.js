import express from "express";
import OpenAI from "openai";
import path from "node:path";
import { fileURLToPath } from "node:url";
import dotenv from "dotenv";
import session from "express-session";
import connectPgSimple from "connect-pg-simple";
import bcrypt from "bcryptjs";
import { Pool } from "pg";
import rateLimit from "express-rate-limit";

dotenv.config();

const app = express();
const port = process.env.PORT || 3000;
const isProduction = process.env.NODE_ENV === "production";
const dir = path.dirname(fileURLToPath(import.meta.url));
const SITE = "https://stratixai.onrender.com";

if (!process.env.DATABASE_URL) {
  throw new Error("DATABASE_URL manquant : configure une base PostgreSQL Render.");
}
if (!process.env.SESSION_SECRET || process.env.SESSION_SECRET.length < 32) {
  throw new Error("SESSION_SECRET manquant ou trop court (32 caractères minimum).");
}

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.PGSSL === "true" ? { rejectUnauthorized: false } : undefined
});
const client = new OpenAI({ apiKey: process.env.OPENAI_API_KEY });

app.set("trust proxy", 1);
app.use(express.json({ limit: "50kb" }));

// Seuls ces fichiers sont publics (plus de dossier entier exposé).
app.get(["/", "/merci"], (req, res) => res.sendFile(path.join(dir, "index.html")));

const PgStore = connectPgSimple(session);
app.use(session({
  store: new PgStore({ pool, tableName: "user_sessions", createTableIfMissing: true }),
  name: "stratix.sid",
  secret: process.env.SESSION_SECRET,
  resave: false,
  saveUninitialized: false,
  rolling: true,
  cookie: {
    httpOnly: true,
    secure: isProduction,
    sameSite: "lax",
    maxAge: 14 * 24 * 60 * 60 * 1000
  }
}));

const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 10,
  standardHeaders: "draft-7",
  legacyHeaders: false,
  message: { error: "Trop de tentatives. Attends 15 minutes avant de réessayer." }
});

function normalizeEmail(value) {
  return typeof value === "string" ? value.trim().toLowerCase() : "";
}
function validEmail(value) {
  return value.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value);
}
function requireAuth(req, res, next) {
  if (!req.session.userId) {
    return res.status(401).json({ error: "Connecte-toi pour continuer." });
  }
  next();
}
function isAdmin(req) {
  const a = (process.env.ADMIN_EMAIL || "").trim().toLowerCase();
  return !!a && req.session.email === a;
}
function regenerateSession(req) {
  return new Promise((resolve, reject) => {
    req.session.regenerate(err => err ? reject(err) : resolve());
  });
}
function saveSession(req) {
  return new Promise((resolve, reject) => {
    req.session.save(err => err ? reject(err) : resolve());
  });
}

async function initializeDatabase() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS stratix_users (
      id BIGSERIAL PRIMARY KEY,
      email VARCHAR(254) NOT NULL UNIQUE,
      password_hash TEXT NOT NULL,
      onboarding JSONB,
      first_analysis JSONB,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS entitlement (
      user_id TEXT PRIMARY KEY,
      is_premium BOOLEAN NOT NULL DEFAULT FALSE,
      whop_member_id TEXT,
      premium_until TIMESTAMPTZ,
      premium_checked_at TIMESTAMPTZ
    )
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS whop_settings (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      product_id TEXT,
      account_id TEXT
    )
  `);
}

/* ---------- Comptes ---------- */

app.post("/api/auth/register", authLimiter, async (req, res) => {
  try {
    const email = normalizeEmail(req.body?.email);
    const password = req.body?.password;

    if (!validEmail(email)) {
      return res.status(400).json({ error: "Entre une adresse e-mail valide." });
    }
    if (typeof password !== "string" || password.length < 8) {
      return res.status(400).json({ error: "Le mot de passe doit contenir au moins 8 caractères." });
    }
    if (Buffer.byteLength(password, "utf8") > 72) {
      return res.status(400).json({ error: "Le mot de passe est trop long (72 octets maximum)." });
    }

    const passwordHash = await bcrypt.hash(password, 12);
    let result;
    try {
      result = await pool.query(
        "INSERT INTO stratix_users (email, password_hash) VALUES ($1, $2) RETURNING id, email",
        [email, passwordHash]
      );
    } catch (err) {
      if (err.code === "23505") {
        return res.status(409).json({ error: "Cette adresse e-mail est déjà utilisée. Connecte-toi plutôt." });
      }
      throw err;
    }

    const pending = req.session.pending;
    await regenerateSession(req);
    if (pending) req.session.pending = pending;
    req.session.userId = result.rows[0].id;
    req.session.email = result.rows[0].email;
    await saveSession(req);
    res.status(201).json({ user: { id: result.rows[0].id, email: result.rows[0].email } });
  } catch (err) {
    console.error("Stratix register error:", err.message);
    res.status(500).json({ error: "Impossible de créer ton compte pour le moment." });
  }
});

app.post("/api/auth/login", authLimiter, async (req, res) => {
  try {
    const email = normalizeEmail(req.body?.email);
    const password = req.body?.password;
    if (!validEmail(email) || typeof password !== "string") {
      return res.status(400).json({ error: "Vérifie ton adresse e-mail et ton mot de passe." });
    }

    const result = await pool.query(
      "SELECT id, email, password_hash FROM stratix_users WHERE email = $1",
      [email]
    );
    const user = result.rows[0];
    if (!user || !(await bcrypt.compare(password, user.password_hash))) {
      return res.status(401).json({ error: "Adresse e-mail ou mot de passe incorrect." });
    }

    const pending = req.session.pending;
    await regenerateSession(req);
    if (pending) req.session.pending = pending;
    req.session.userId = user.id;
    req.session.email = user.email;
    await saveSession(req);
    res.json({ user: { id: user.id, email: user.email } });
  } catch (err) {
    console.error("Stratix login error:", err.message);
    res.status(500).json({ error: "Impossible de te connecter pour le moment." });
  }
});

app.get("/api/auth/me", requireAuth, (req, res) => {
  res.json({ user: { id: req.session.userId, email: req.session.email } });
});

app.post("/api/auth/logout", requireAuth, (req, res) => {
  req.session.destroy(err => {
    if (err) return res.status(500).json({ error: "Impossible de fermer la session." });
    res.clearCookie("stratix.sid", { httpOnly: true, secure: isProduction, sameSite: "lax" });
    res.json({ ok: true });
  });
});

/* ---------- Whop ---------- */

const PLANS = {
  monthly: { title: "Premium mensuel", days: 30, price: 9 },
  yearly: { title: "Premium annuel", days: 365, price: 29.99 },
  yearly_offer: { title: "Premium annuel (offre)", days: 365, price: 14.99 }
};

async function whop(route, init = {}) {
  if (!process.env.WHOP_API_KEY) throw new Error("WHOP_API_KEY manquante");
  const r = await fetch("https://api.whop.com/api/v1" + route, {
    ...init,
    headers: {
      Authorization: `Bearer ${process.env.WHOP_API_KEY}`,
      "Content-Type": "application/json"
    }
  });
  const d = await r.json().catch(() => ({}));
  if (!r.ok) {
    const e = new Error(d?.error?.message || d?.message || (typeof d?.error === "string" ? d.error : JSON.stringify(d)));
    e.whop = true;
    e.code = d?.error?.code || d?.code || r.status;
    throw e;
  }
  return d;
}

function sendErr(res, e) {
  console.error("Stratix Whop error:", e.code || "", e.message);
  if (e.whop) return res.status(502).json({ error: "Erreur Whop", code: e.code, message: e.message });
  res.status(500).json({ error: "Le paiement est momentanément indisponible." });
}

async function getWhopProduct() {
  const s = await pool.query("SELECT product_id, account_id FROM whop_settings WHERE id = 1");
  if (s.rows[0]?.product_id) return s.rows[0];
  const d = await whop("/products", { method: "POST", body: JSON.stringify({ title: "Premium", visibility: "hidden" }) });
  const row = { product_id: d.id, account_id: d.account?.id };
  await pool.query(
    `INSERT INTO whop_settings (id, product_id, account_id) VALUES (1, $1, $2)
     ON CONFLICT (id) DO UPDATE SET product_id = $1, account_id = $2`,
    [row.product_id, row.account_id]
  );
  return row;
}

async function getEntitlement(userId) {
  const r = await pool.query("SELECT * FROM entitlement WHERE user_id = $1", [String(userId)]);
  const row = r.rows[0] || null;
  const premium = !!(row && row.is_premium && row.premium_until && new Date(row.premium_until) > new Date());
  return { row, premium };
}

async function verifyPayment(userId) {
  const { account_id } = await getWhopProduct();
  const since = new Date(Date.now() - 400 * 864e5).toISOString();
  const d = await whop(`/payments?account_id=${encodeURIComponent(account_id)}&first=50&created_after=${encodeURIComponent(since)}`);
  const p = (d.data || [])
    .filter(x => String(x.metadata?.app_user_id) === String(userId) && x.paid_at && Number(x.refunded_amount?.amount || 0) === 0)
    .sort((a, b) => new Date(b.paid_at) - new Date(a.paid_at))[0];
  let until = null, member = null, premium = false;
  if (p) {
    until = new Date(new Date(p.paid_at).getTime() + (p.metadata?.plan === "monthly" ? 31 : 366) * 864e5);
    premium = until > new Date();
    member = p.member_id || p.member?.id || null;
  }
  await pool.query(
    `INSERT INTO entitlement (user_id, is_premium, whop_member_id, premium_until, premium_checked_at)
     VALUES ($1, $2, $3, $4, NOW())
     ON CONFLICT (user_id) DO UPDATE SET is_premium = $2,
       whop_member_id = COALESCE($3, entitlement.whop_member_id),
       premium_until = $4, premium_checked_at = NOW()`,
    [String(userId), premium, member, until]
  );
  return premium;
}

app.post("/api/whop/checkout", requireAuth, async (req, res) => {
  try {
    const offer = req.body?.offer;
    const plan = PLANS[offer];
    if (!plan) return res.status(400).json({ error: "Offre inconnue." });
    const { product_id } = await getWhopProduct();
    const d = await whop("/checkout_configurations", {
      method: "POST",
      body: JSON.stringify({
        variant: {
          product_id,
          title: plan.title,
          billing_type: "renewal",
          billing_period: plan.days,
          initial_price: 0,
          renewal_price: plan.price,
          currency: "eur",
          visibility: "hidden",
          override_tax_type: "inclusive"
        },
        metadata: { app_user_id: String(req.session.userId), app_user_email: req.session.email, plan: offer },
        redirect_url: SITE + "/merci"
      })
    });
    if (!d.purchase_url) return res.status(502).json({ error: "Erreur Whop", code: "no_purchase_url", message: "Whop n’a pas renvoyé de lien de paiement." });
    res.json({ purchase_url: d.purchase_url });
  } catch (e) { sendErr(res, e); }
});

app.post("/api/whop/verify", requireAuth, async (req, res) => {
  try {
    res.json({ premium: await verifyPayment(req.session.userId) });
  } catch (e) { sendErr(res, e); }
});

app.post("/api/admin/promo", requireAuth, async (req, res) => {
  if (!isAdmin(req)) return res.status(403).json({ error: "Réservé à l’administrateur." });
  try {
    const full = req.body?.kind === "test";
    const { account_id } = await getWhopProduct();
    const code = (full ? "TEST" : "UNEURO") + String(Math.floor(Math.random() * 10000)).padStart(4, "0");
    await whop("/promo_codes", {
      method: "POST",
      body: JSON.stringify({
        account_id,
        code,
        promo_type: full ? "percentage" : "flat_amount",
        amount_off: full ? 100 : 28.99,
        base_currency: "eur",
        new_users_only_users: false,
        promo_duration_months: 1,
        stock: 5,
        unlimited_stock: false
      })
    });
    res.json({ code });
  } catch (e) { sendErr(res, e); }
});

app.get("/api/account", requireAuth, async (req, res) => {
  try {
    let { row, premium } = await getEntitlement(req.session.userId);
    const stale = !row?.premium_checked_at || Date.now() - new Date(row.premium_checked_at) > 36e5;
    if (row?.whop_member_id && stale) {
      try { await verifyPayment(req.session.userId); ({ row, premium } = await getEntitlement(req.session.userId)); }
      catch (e) { console.error("Stratix refresh error:", e.message); }
    }
    res.json({
      user: { email: req.session.email },
      premium,
      premium_until: premium ? row.premium_until : null,
      member_id: row?.whop_member_id || null,
      admin: isAdmin(req)
    });
  } catch (err) {
    console.error("Stratix account error:", err.message);
    res.status(500).json({ error: "Impossible de lire ton compte pour le moment." });
  }
});

// Contenu payant : la carte complète n'est livrée qu'aux abonnés.
app.get("/api/card", requireAuth, async (req, res) => {
  try {
    const { premium } = await getEntitlement(req.session.userId);
    if (!premium) return res.status(403).json({ error: "Cette carte est réservée aux abonnés." });
    const r = await pool.query("SELECT onboarding, first_analysis FROM stratix_users WHERE id = $1", [req.session.userId]);
    if (!r.rows[0]?.first_analysis) return res.status(404).json({ error: "Aucune carte enregistrée sur ce compte." });
    res.json({ card: r.rows[0].first_analysis, onboarding: r.rows[0].onboarding || {} });
  } catch (err) {
    console.error("Stratix card error:", err.message);
    res.status(500).json({ error: "Impossible de lire ta carte pour le moment." });
  }
});

app.post("/api/account/save", requireAuth, async (req, res) => {
  try {
    const onboarding = req.body?.onboarding;
    const firstAnalysis = req.session.pending;

    if (!onboarding || typeof onboarding !== "object") {
      return res.status(400).json({ error: "Tes réponses sont incomplètes." });
    }
    if (!firstAnalysis || !Number.isInteger(firstAnalysis.score)) {
      return res.status(400).json({ error: "Refais ta première analyse avant de sauvegarder ta carte." });
    }

    await pool.query(
      `UPDATE stratix_users
       SET onboarding = $1::jsonb, first_analysis = $2::jsonb, updated_at = NOW()
       WHERE id = $3`,
      [JSON.stringify(onboarding), JSON.stringify(firstAnalysis), req.session.userId]
    );
    res.json({ ok: true });
  } catch (err) {
    console.error("Stratix save account error:", err.message);
    res.status(500).json({ error: "Impossible de sauvegarder ta carte pour le moment." });
  }
});

/* ---------- Analyse ---------- */

function validAnalysis(d) {
  const n = v => Number.isInteger(v) && v >= 0 && v <= 100;
  return d && n(d.score) && d.metrics && ["positionnement", "duels", "communication", "decisions"].every(k => n(d.metrics[k])) &&
    typeof d.verdict === "string" && d.verdict && Array.isArray(d.strengths) && d.strengths.length === 2 &&
    Array.isArray(d.weaknesses) && d.weaknesses.length === 2 && typeof d.training === "string" && d.training;
}

// Corrige les écarts de format fréquents de l'IA (notes décimales, 3 points au lieu de 2).
function normalizeAnalysis(d) {
  if (!d || typeof d !== "object") return {};
  const n = v => Number.isFinite(Number(v)) ? Math.max(0, Math.min(100, Math.round(Number(v)))) : v;
  if ("score" in d) d.score = n(d.score);
  if (d.metrics && typeof d.metrics === "object") for (const k of Object.keys(d.metrics)) d.metrics[k] = n(d.metrics[k]);
  for (const k of ["strengths", "weaknesses"]) if (Array.isArray(d[k])) d[k] = d[k].filter(x => typeof x === "string" && x.trim()).slice(0, 2);
  return d;
}

app.post("/api/analyze", async (req, res) => {
  try {
    const m = req.body?.match;
    if (!m || typeof m.story !== "string" || m.story.trim().length < 15) {
      return res.status(400).json({ error: "Ton récit est trop court pour permettre une analyse." });
    }

    const input = {
      map: m.map || "Non renseignée",
      side: m.side || "Non renseigné",
      operator: m.operator || "Non renseigné",
      result: m.outcome || "Non renseigné",
      kills: m.kills ?? "Non renseignés",
      deaths: m.deaths ?? "Non renseignées",
      assists: m.assists ?? "Non renseignées",
      description: m.story
    };

    const response = await client.responses.create({
      model: process.env.OPENAI_MODEL || "gpt-4.1-mini",
      instructions: `
Tu es Stratix, coach tactique expert de Rainbow Six Siege.
Tu analyses uniquement les informations fournies par le joueur.
Ne prétends jamais avoir vu un replay.
N'invente jamais de statistiques ou d'événements.
Si une information manque, indique simplement qu'elle est inconnue.
Même si le récit est incomplet, produis une analyse utile.
Réponds exclusivement en français.
Retourne un objet JSON valide avec cette structure :
{
  "score": 65,
  "verdict": "Verdict tactique",
  "summary": "Résumé de la performance",
  "metrics": {
    "positionnement": 65,
    "duels": 65,
    "communication": 65,
    "decisions": 65
  },
  "strengths": ["Point fort 1", "Point fort 2"],
  "weaknesses": ["Axe de progression 1", "Axe de progression 2"],
  "training": "Exercice concret pour le prochain match"
}
Les notes sont des estimations justifiées par les éléments décrits.
`,
      input: "Réponds obligatoirement au format json valide. Analyse ce match même si certaines informations sont manquantes. Voici les données du joueur : " + JSON.stringify(input),
      text: { format: { type: "json_object" } }
    });

    const data = normalizeAnalysis(JSON.parse(response.output_text || "{}"));
    if (data.error) return res.status(422).json({ error: data.error });
    if (!validAnalysis(data)) {
      console.error("Stratix: réponse IA au mauvais format:", response.output_text);
      return res.status(502).json({ error: "L’analyse n’a pas abouti. Réessaie dans un instant." });
    }

    // La version complète reste côté serveur ; seuls les abonnés la reçoivent.
    req.session.pending = data;
    const premium = req.session.userId ? (await getEntitlement(req.session.userId)).premium : false;
    if (premium) return res.json({ ...data, locked: false });
    res.json({ locked: true, score: data.score, verdict: data.verdict, weaknesses: [data.weaknesses[0]] });
  } catch (err) {
    console.error("========== STRATIX API ERROR ==========");
    console.error("Message:", err.message);
    console.error("Code:", err.code);
    console.error("Status:", err.status);
    console.error("Type:", err.type);
    console.error("========================================");
    res.status(500).json({ error: "Le moteur IA est momentanément indisponible." });
  }
});

/* ---------- Pages légales ---------- */

const legal = (title, body) => `<!doctype html><html lang="fr"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title} — Stratix</title><style>body{margin:0;background:#0B0F14;color:#F2F5F7;font:500 18px/1.5 Rajdhani,sans-serif}main{max-width:620px;margin:auto;padding:24px 16px}h1{color:#FF5A1F}h2{font-size:20px;margin-top:24px}a{color:#FF5A1F}</style></head><body><main><a href="/">← Retour</a><h1>${title}</h1>${body}</main></body></html>`;

app.get("/conditions", (req, res) => res.send(legal("Conditions d’utilisation", `
<h2>Le service</h2><p>Stratix analyse le récit d’un match de Rainbow Six Siege écrit par le joueur et produit une carte de joueur. L’analyse repose uniquement sur ce que tu racontes : c’est une estimation, pas une mesure.</p>
<h2>Abonnement</h2><p>L’accès à la carte complète est payant : 29,99 € par an ou 9 € par mois, TVA comprise. L’abonnement se renouvelle automatiquement à chaque échéance et tu peux le résilier à tout moment depuis la page « Gérer mon abonnement ». La résiliation prend effet à la fin de la période déjà payée.</p>
<h2>Paiement</h2><p>Le paiement est traité par Whop. Stratix ne conserve pas tes données bancaires.</p>
<h2>Compte</h2><p>Tu es responsable de la confidentialité de ton mot de passe.</p>`)));

app.get("/confidentialite", (req, res) => res.send(legal("Confidentialité", `
<h2>Données enregistrées</h2><p>Lorsque tu crées un compte : ton adresse e-mail, ton mot de passe (stocké sous forme chiffrée), tes réponses d’onboarding et ta première analyse.</p>
<h2>Traitement de ton récit</h2><p>Le récit de ton match est envoyé à OpenAI uniquement pour produire ton analyse.</p>
<h2>Paiement</h2><p>Les paiements sont gérés par Whop. Stratix conserve seulement l’état de ton abonnement et son échéance.</p>
<h2>Sessions</h2><p>Un cookie de session est utilisé pour te garder connecté pendant 14 jours.</p>`)));

initializeDatabase()
  .then(() => {
    app.listen(port, () => console.log(`Stratix disponible sur le port ${port}`));
  })
  .catch(err => {
    console.error("Database initialization failed:", err);
    process.exit(1);
  });
