
import express from "express";
import OpenAI from "openai";
import path from "node:path";
import { fileURLToPath } from "node:url";
import dotenv from "dotenv";

dotenv.config();

const app = express();
const port = process.env.PORT || 3000;
const client = new OpenAI({
  apiKey: process.env.OPENAI_API_KEY
});

app.use(express.json({ limit: "20kb" }));
app.use(express.static(path.dirname(fileURLToPath(import.meta.url))));

app.post("/api/analyze", async (req, res) => {
  try {
    const m = req.body?.match;

    if (!m || typeof m.story !== "string" || m.story.trim().length < 15) {
      return res.status(400).json({
        error: "Ton récit est trop court pour permettre une analyse."
      });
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

Tu analyses les performances du joueur uniquement à partir
des informations qu'il fournit.

RÈGLES IMPORTANTES :
- Ne demande jamais au joueur de donner davantage de détails.
- Analyse toutes les informations disponibles.
- Analyse les manches décrites individuellement lorsque possible.
- Identifie les erreurs de positionnement, de duel et de décision.
- Ne prétends jamais avoir vu un replay.
- N'invente jamais de statistiques ou d'événements.
- Si une information manque, indique simplement qu'elle est inconnue.
- Même si le récit est incomplet, produis une analyse utile.
- Réponds exclusivement en français.
- Retourne obligatoirement un objet JSON valide.

STRUCTURE OBLIGATOIRE DE LA RÉPONSE :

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
  "strengths": [
    "Premier point fort",
    "Deuxième point fort"
  ],
  "weaknesses": [
    "Premier axe de progression",
    "Deuxième axe de progression"
  ],
  "training": "Exercice concret pour le prochain match"
}

Les notes sont des estimations fondées sur les éléments
réellement décrits. N'attribue pas une note élevée ou faible
sans justification.
`,

      input: "Réponds obligatoirement au format json valide. Analyse ce match même si certaines informations sont manquantes. Voici les données du joueur : " + JSON.stringify(input),

      text: {
        format: {
          type: "json_object"
        }
      }
    });

    const data = JSON.parse(response.output_text || "{}");

    if (data.error) {
      return res.status(422).json({ error: data.error });
    }

    res.json(data);

 } catch (e) {
  console.error("========== STRATIX ERROR ==========");
  console.error("Message :", e.message);
  console.error("Code :", e.code);
  console.error("Status :", e.status);
  console.error("Type :", e.type);
  console.error("Détails :", e);
  console.error("===================================");

  res.status(500).json({
    error: "Erreur OpenAI : " + (e.message || "Erreur inconnue")
  });
}
});

app.listen(port, () => {
  console.log(`Stratix disponible sur http://localhost:${port}`);
});
