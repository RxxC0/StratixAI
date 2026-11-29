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
app.get("/", (req, res) => res.sendFile(path.join(path.dirname(fileURLToPath(import.meta.url)), "index.html")));

const PgStore = connectPgSimple(session);
app.use(session({
  store: new PgStore({
    pool,
    tableName: "user_sessions",
    createTableIfMissing: true
  }),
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
    return res.status(401).json({ error: "Connecte-toi pour sauvegarder ta carte." });
  }
  next();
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
}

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

    await regenerateSession(req);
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

    await regenerateSession(req);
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
    res.clearCookie("stratix.sid", {
      httpOnly: true,
      secure: isProduction,
      sameSite: "lax"
    });
    res.json({ ok: true });
  });
});

app.post("/api/account/save", requireAuth, async (req, res) => {
  try {
    const onboarding = req.body?.onboarding;
    const firstAnalysis = req.body?.firstAnalysis;

    if (!onboarding || typeof onboarding !== "object" ||
        !firstAnalysis || typeof firstAnalysis !== "object" ||
        !Number.isInteger(firstAnalysis.score)) {
      return res.status(400).json({ error: "Les réponses ou la première analyse sont incomplètes." });
    }

    await pool.query(
      `UPDATE stratix_users
       SET onboarding = $1::jsonb,
           first_analysis = $2::jsonb,
           updated_at = NOW()
       WHERE id = $3`,
      [JSON.stringify(onboarding), JSON.stringify(firstAnalysis), req.session.userId]
    );
    res.json({ ok: true });
  } catch (err) {
    console.error("Stratix save account error:", err.message);
    res.status(500).json({ error: "Impossible de sauvegarder ta carte pour le moment." });
  }
});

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

    const data = JSON.parse(response.output_text || "{}");
    if (data.error) return res.status(422).json({ error: data.error });
    res.json(data);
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

initializeDatabase()
  .then(() => {
    app.listen(port, () => console.log(`Stratix disponible sur le port ${port}`));
  })
  .catch(err => {
    console.error("Database initialization failed:", err);
    process.exit(1);
  });
