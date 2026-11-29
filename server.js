import express from "express";
import OpenAI from "openai";
import path from "node:path";
import { fileURLToPath } from "node:url";
import dotenv from "dotenv";
dotenv.config();
const app=express(),port=process.env.PORT||3000;
const client=new OpenAI({apiKey:process.env.OPENAI_API_KEY});
app.use(express.json({limit:"20kb"}));
app.use(express.static(path.dirname(fileURLToPath(import.meta.url))));
app.post("/api/analyze",async(req,res)=>{
 try{
  const m=req.body?.match;
  if(!m||typeof m.story!=="string"||m.story.trim().length<15) return res.status(400).json({error:"Donne-moi plus de détails sur ton match pour que je puisse t'analyser"});
  const input={map:m.map,side:m.side,operator:m.operator,result:m.outcome,kills:m.kills,deaths:m.deaths,assists:m.assists,description:m.story};
  const response=await client.responses.create({
   model:process.env.OPENAI_MODEL||"gpt-4.1-mini",
   instructions: "Tu es Stratix, coach tactique de Rainbow Six Siege. Réponds exclusivement en français et uniquement à partir des données fournies par le joueur. Ne prétends jamais avoir vu le replay ou la partie si ces informations ne sont pas fournies. Tu dois obligatoirement répondre au format JSON valide, sans texte supplémentaire autour du JSON.",
   input:"Réponds au format JSON valide. Voici les données du joueur : "+JSON.stringify(input),
   text:{format:{type:"json_object"}}
  });
  const data=JSON.parse(response.output_text||"{}");
  if(data.error)return res.status(422).json({error:data.error});
  res.json(data);
 }catch(e){console.error("Stratix API error:",e.message);res.status(500).json({error:"Le moteur IA est momentanément indisponible. Vérifie la clé API et réessaie."})}
});
app.listen(port,()=>console.log(`Stratix disponible sur http://localhost:${port}`));
