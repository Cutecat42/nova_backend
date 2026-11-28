import path from "path";
import { fileURLToPath } from "url";
import { pipeline, env } from "@huggingface/transformers";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

env.allowRemoteModels = false;
env.allowLocalModels = true;
env.localModelPath = path.join(__dirname, "models");

const MODEL_NAME = "reasoning-router";

// ---------- Tuning knobs ----------
const THINK_THRESHOLD = 0.5;
const TACTICAL_THRESHOLD = 0.2;
const MIN_WORDS_FOR_MODEL = 3;

const TACTICAL_CUES =
  /\b(attack|flank|ambush|sneak|bluff|persuade|deceive|retreat|trap|lure|distract|surround|outnumber|strategy|tactic|plan|options?|trade-?off|risk|negotiate|escape|counter|defend|block|dodge|optimi[sz]e|efficient|worth it|afford|costs?|multiplier|per (?:second|minute|turn)|should i|best way|which one)\b/i;

const CONSTRAINT_THRESHOLD = 0.25;
const CONSTRAINT_MIN_HITS = 5; 
const CONSTRAINT_CUES =
  /\b(never|don'?t|do not|must not|forbidden|warning|signs?|keep out|no entry|asleep|sleeping|snor\w*|wak(?:e|es|ing)|disturb\w*|quiet(?:ly)?|guard\w*|traps?|locked|careful(?:ly)?|danger\w*|unless|only if)\b/gi;

const LOOKUP_CUES =
  /^\s*(what|who|where|when|describe|remind|repeat|show|tell me|list|read)\b/i;

const ACTION_CUES =
  /^\s*i\b|\b(without|another way|how (?:can|do|could) i|can i|could i|what if)\b/i;

let classifierPromise = null;

export function preloadThinkRouter() {
  if (!classifierPromise) {
    classifierPromise = pipeline("text-classification", MODEL_NAME, {
      dtype: "fp32",
    })
      .then((c) => {
        console.log("🧭 Think router loaded");
        return c;
      })
      .catch((err) => {
        console.error("🧭 Think router failed to load:", err.message);
        classifierPromise = null;
        return null;
      });
  }
  return classifierPromise;
}

async function pThink(classifier, text) {
  const out = await classifier(text.slice(0, 1500), { top_k: 2 });
  const scores = Array.isArray(out[0]) ? out[0] : out;
  const hit = scores.find((s) => /^think$/i.test(s.label));
  if (!hit) {
    throw new Error(`No "think" label in output: ${JSON.stringify(scores)}`);
  }
  return hit.score;
}

export async function routeThinking(userMessage, sceneText = "") {
  const msg = (userMessage || "").trim();
  const words = msg.split(/\s+/).filter(Boolean).length;
  const tactical = TACTICAL_CUES.test(msg);

  const sceneLong = (sceneText || "").replace(/\s+/g, " ").trim().slice(-1500);
  const sceneShort = sceneLong.slice(-300);

  const constraintHits = new Set(
    (sceneLong.match(CONSTRAINT_CUES) || []).map((w) => w.toLowerCase()),
  ).size;
  const constrained = constraintHits >= CONSTRAINT_MIN_HITS;

    const isLookup =
    !tactical && (LOOKUP_CUES.test(msg) || /\bagain\b/i.test(msg));
  const isAction = ACTION_CUES.test(msg);

  if (isLookup) {
    return {
      think: false,
      pThink: null,
      threshold: null,
      constrained,
      source: "lookup",
    };
  }

  const threshold = tactical
    ? TACTICAL_THRESHOLD
    : constrained && isAction
      ? CONSTRAINT_THRESHOLD
      : THINK_THRESHOLD;

  if (words < MIN_WORDS_FOR_MODEL && !tactical) {
    return { think: false, pThink: null, threshold, constrained, source: "short" };
  }

  const fallback = () => ({
        think: (tactical || (constrained && isAction)) && words >= 5,
    pThink: null,
    threshold,
    constrained,
    source: "heuristic",
  });

  try {
    const classifier = await preloadThinkRouter();
    if (!classifier) return fallback();

    const texts = [msg];
    if (sceneShort) texts.push(`${sceneShort}\n\n${msg}`);

    let best = 0;
    for (const t of texts) {
      best = Math.max(best, await pThink(classifier, t));
    }

    const think = best >= threshold;
    console.log("🧭 Think router:", {
      pThink: Number(best.toFixed(3)),
      threshold,
      tactical,
      constrained,
      think,
    });
    return { think, pThink: best, threshold, constrained, source: "model" };
  } catch (e) {
    console.error("🧭 Think router error:", e.message);
    return fallback();
  }
}