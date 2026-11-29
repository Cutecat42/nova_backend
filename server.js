
import express from "express";
import cors from "cors";
import dotenv from "dotenv";
import fetch from "node-fetch";
import { HindsightClient } from "@vectorize-io/hindsight-client";
import fs from "fs";
import { routeThinking, preloadThinkRouter } from "./thinkRouter.js";
import { novaTools, executeTool } from "./tools.js";

dotenv.config();

const app = express();
app.use(cors());
app.use(express.json());

const PORT = process.env.PORT || 3001;
const OLLAMA_URL = process.env.OLLAMA_URL;
const NOVA_BACKEND_SECRET = process.env.NOVA_BACKEND_SECRET;
const CLOUDFLARE_API_URL = process.env.CLOUDFLARE_API_URL;

const HINDSIGHT_URL = process.env.HINDSIGHT_URL || "http://localhost:8888";

// ==========================================
// BACKEND AUTHENTICATION
// ==========================================

const authenticateBackend = (req, res, next) => {
  const providedSecret = req.headers["x-nova-secret"];

  if (
    !NOVA_BACKEND_SECRET ||
    providedSecret !== NOVA_BACKEND_SECRET
  ) {
    return res.status(401).json({ error: "Unauthorized" });
  }

  next();
};

// ==========================================
// CONFIGURATION CHECK
// ==========================================

const checkOllamaConfig = (req, res, next) => {
  if (!OLLAMA_URL) {
    return res.status(500).json({
      error: "OLLAMA_URL is not configured",
    });
  }

  next();
};

// ==========================================
// 1. HEALTH CHECK
// ==========================================

app.get("/api/health", (req, res) => {
  res.json({
    status: "Nova Backend is online",
  });
});

// ==========================================
// 2. OLLAMA MODEL LIST
// ==========================================

app.get(
  "/api/tags",
  authenticateBackend,
  checkOllamaConfig,
  async (req, res) => {
    try {
      const ollamaRes = await fetch(
        `${OLLAMA_URL.replace(/\/+$/, "")}/api/tags`
      );

      const responseText = await ollamaRes.text();

      res.status(ollamaRes.status);

      res.type(
        ollamaRes.headers.get("content-type") ||
        "application/json"
      );

      res.send(responseText);

    } catch (error) {
      console.error("Ollama Tags Error:", error);

      res.status(502).json({
        error: "Could not connect to Ollama",
      });
    }
  }
);

// ==========================================
// 3. OLLAMA EMBEDDINGS
// ==========================================

app.post(
  "/api/embed",
  authenticateBackend,
  checkOllamaConfig,
  async (req, res) => {
    try {
      const ollamaRes = await fetch(
        `${OLLAMA_URL.replace(/\/+$/, "")}/api/embed`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
          },
          body: JSON.stringify(req.body),
        }
      );

      const responseText = await ollamaRes.text();

      res.status(ollamaRes.status);

      res.type(
        ollamaRes.headers.get("content-type") ||
        "application/json"
      );

      res.send(responseText);

    } catch (error) {
      console.error("Ollama Embedding Error:", error);

      res.status(502).json({
        error: "Could not generate embeddings",
      });
    }
  }
);

// ==========================================
// 3.5 HINDSIGHT MEMORY PROXY
// ==========================================

const hindsightClient = new HindsightClient({ 
  baseUrl: process.env.HINDSIGHT_URL || "http://localhost:8888" 
});

app.post(
  "/api/hindsight/:action",
  authenticateBackend,
  async (req, res) => {
    const action = req.params.action;
    console.log(`\n🕵️ HINDSIGHT SDK HIT! Action requested: ${action}`);

    try {
      const userId = String(req.body.user_id || "").replace(/[^a-zA-Z0-9_-]/g, "");
      if (!userId) return res.status(400).json({ error: "user_id required" });
      const bankId = `nova-memory-${userId}`;
      console.log(`🕵️ Hindsight ${action} → bank: ${bankId}`);
      let data;

      if (action === "retain") {
        try {
          data = await hindsightClient.retain(bankId, req.body.text);
        } catch (retainErr) {
          if (retainErr.message.includes("not found")) {
            console.log("⚠️ Bank missing. Auto-creating '${bankId}'...");
            data = await hindsightClient.retain(bankId, req.body.text);
          } else {
            throw retainErr;
          }
        }
      } else if (action === "recall") {
        try {
          data = await hindsightClient.recall(bankId, req.body.query);
        } catch (recallErr) {
          if (recallErr.message.includes("not found")) {
            console.log("⚠️ Bank not found (no memory yet). Returning empty.");
            return res.status(200).json({ results: [] });
          }
          throw recallErr;
        }
      } else {
        return res.status(404).json({ error: "Unknown action" });
      }

      console.log(`✅ Hindsight SDK replied successfully!`);
      res.status(200).json(data);

    } catch (error) {
      console.error("❌ Hindsight SDK Error:", error);
      res.status(502).json({ error: error.message });
    }
  }
);

// ==========================================
// 4. CHAT
// ==========================================

const MAX_TOOL_ROUNDS = 8;

async function streamOllamaRound(payload, onChunk) {
  const ollamaRes = await fetch(
    `${OLLAMA_URL.replace(/\/+$/, "")}/api/chat`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    }
  );

  if (!ollamaRes.ok) {
    const errorText = await ollamaRes.text();
    throw new Error(`Ollama HTTP ${ollamaRes.status}: ${errorText}`);
  }

  const round = { content: "", thinking: "", toolCalls: [], final: null };
  let buffer = "";

  const handleLine = (line) => {
    if (!line.trim()) return;
    let parsed;
    try {
      parsed = JSON.parse(line);
    } catch (error) {
      console.error("Stream parsing warning:", error.message);
      return;
    }
    if (parsed.error) throw new Error(parsed.error);
    if (parsed.done) round.final = parsed;
    if (parsed.message?.content) round.content += parsed.message.content;
    if (parsed.message?.thinking) round.thinking += parsed.message.thinking;
    if (parsed.message?.tool_calls) {
      round.toolCalls.push(...parsed.message.tool_calls);
    }
  };

  for await (const chunk of ollamaRes.body) {
    const chunkStr = chunk.toString();
    onChunk(chunkStr);
    buffer += chunkStr;
    const lines = buffer.split("\n");
    buffer = lines.pop();
    lines.forEach(handleLine);
  }
  if (buffer.trim()) handleLine(buffer);

  return round;
}

app.post(
  "/api/chat",
  authenticateBackend,
  checkOllamaConfig,
  async (req, res) => {
    const requestStarted = Date.now();

    const { session_id, route_think, router_context, use_tools, ...ollamaPayload } =
      req.body;

    console.log("\n----------------------------------------");
    console.log("📨 NEW CHAT REQUEST");

    let clientDisconnected = false;
    res.on("close", () => {
      if (!res.writableEnded) {
        clientDisconnected = true;
        console.log(
          "⚠️ Client disconnected. Finishing generation in background..."
        );
      }
    });

    let headersWritten = false;
    const send = (chunkStr) => {
      if (clientDisconnected) return;
      if (!headersWritten) {
        res.writeHead(200, {
          "Content-Type": "text/plain",
          "Transfer-Encoding": "chunked",
          "Cache-Control": "no-cache",
        });
        headersWritten = true;
      }
      res.write(chunkStr);
    };

    try {
      // ---- Think router: decide think on/off for this request ----
      if (route_think) {
        const lastUser = [...(ollamaPayload.messages || [])]
          .reverse()
          .find((m) => m.role === "user");

        const typed = String(lastUser?.content || "").split(
          "\n\n[CURRENT SAVED LISTS"
        )[0];

        const decision = await routeThinking(typed, router_context || "");

        fs.appendFile(
          new URL("./router-log.jsonl", import.meta.url),
          JSON.stringify({
            t: new Date().toISOString(),
            session: session_id,
            msg: typed.slice(0, 300),
            ctx: String(router_context || "").slice(-400),
            decision,
          }) + "\n",
          (err) => {
            if (err) console.error("router-log write failed:", err.message);
          }
        );
        console.log("🧭 logged decision:", decision.source, decision.think);

        if (decision.think) {
          delete ollamaPayload.think;
        } else {
          ollamaPayload.think = false;
        }
      }

      // ---- Tool loop ----
      const payload = {
        ...ollamaPayload,
        messages: [...(ollamaPayload.messages || [])],
      };
      if (use_tools && novaTools.length > 0) payload.tools = novaTools;

      let fullReply = "";
      let lastFinal = null;

      for (let round = 0; round <= MAX_TOOL_ROUNDS; round++) {
        if (round === MAX_TOOL_ROUNDS) delete payload.tools;

        console.log(`⏳ Ollama round ${round + 1}...`);
        const r = await streamOllamaRound(payload, send);
        fullReply += r.content;
        lastFinal = r.final;

        if (!r.toolCalls.length) break;

        payload.messages.push({
          role: "assistant",
          content: r.content,
          ...(r.thinking ? { thinking: r.thinking } : {}),
          tool_calls: r.toolCalls,
        });

        for (const call of r.toolCalls) {
          const toolName = call.function?.name;
          console.log(`🔧 Tool call: ${toolName}`, call.function?.arguments);
          const result = await executeTool(call, process.env.PROJECT_ROOT);
          payload.messages.push({
            role: "tool",
            tool_name: toolName,
            content: String(result).slice(0, 100000),
          });
        }
      }

      console.log(`🏁 OLLAMA FINISHED: ${Date.now() - requestStarted} ms`);

      if (lastFinal) {
        const seconds = (ns) =>
          ns == null ? "not reported" : `${(ns / 1e9).toFixed(2)} sec`;
        console.log("📊 Last round:", {
          model: ollamaPayload.model,
          load: seconds(lastFinal.load_duration),
          promptEval: seconds(lastFinal.prompt_eval_duration),
          generation: seconds(lastFinal.eval_duration),
          promptTokens: lastFinal.prompt_eval_count,
          generatedTokens: lastFinal.eval_count,
        });
      }

      // ---- Save completed assistant message ----
      if (session_id && fullReply.trim()) {
        console.log("💾 Saving completed assistant reply...");
        try {
          if (!CLOUDFLARE_API_URL) {
            throw new Error("CLOUDFLARE_API_URL is not configured");
          }
          const saveRes = await fetch(
            `${CLOUDFLARE_API_URL.replace(/\/+$/, "")}/api/save-message`,
            {
              method: "POST",
              headers: {
                "Content-Type": "application/json",
                "x-nova-secret": NOVA_BACKEND_SECRET,
              },
              body: JSON.stringify({
                session_id,
                role: "ai",
                content: fullReply.trim(),
              }),
            }
          );
          if (!saveRes.ok) {
            const errorText = await saveRes.text();
            throw new Error(
              `Cloudflare save failed (${saveRes.status}): ${errorText}`
            );
          }
          console.log("✅ D1 Assistant Message Saved!");
        } catch (error) {
          console.error("❌ D1 Assistant Message Save Failed:", error.message);
        }
      }

      if (!clientDisconnected && !res.writableEnded) res.end();
      console.log("----------------------------------------\n");
    } catch (error) {
      console.error("❌ Backend Chat Error:", error);
      console.log(`⏱️ Failed after: ${Date.now() - requestStarted} ms`);

      if (!res.headersSent && !clientDisconnected) {
        res.status(502).json({ error: error.message });
      } else if (!clientDisconnected && !res.writableEnded) {
        res.end();
      }
    }
  }
);

// ==========================================
// START SERVER
// ==========================================

app.listen(PORT, () => {
  console.log(
    `🚀 Nova Backend running on http://localhost:${PORT}`
  );

  console.log(
    `📂 Watching Project Root: ${process.env.PROJECT_ROOT}`
  );
  preloadThinkRouter();
});
