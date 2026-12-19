import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const STATE_PATH = path.join(__dirname, "state.json");
const DOTENV_PATH = path.resolve(__dirname, "..", ".env");

function loadDotEnv(filePath) {
  const vars = {};
  if (!existsSync(filePath)) return vars;
  try {
    const raw = readFileSync(filePath, "utf8");
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
      const eq = trimmed.indexOf("=");
      if (eq === -1) continue;
      const key = trimmed.slice(0, eq).trim();
      let val = trimmed.slice(eq + 1).trim();
      if (
        (val.startsWith('"') && val.endsWith('"')) ||
        (val.startsWith("'") && val.endsWith("'"))
      ) {
        val = val.slice(1, -1);
      }
      vars[key] = val;
    }
  } catch {
    // Ignore unreadable .env
  }
  return vars;
}

function getConfig() {
  const fileEnv = loadDotEnv(DOTENV_PATH);
  const baseUrl = (
    process.env.LANGFUSE_BASE_URL ||
    fileEnv.LANGFUSE_BASE_URL ||
    "http://localhost:3100"
  ).replace(/\/+$/, "");
  const publicKey =
    process.env.LANGFUSE_PUBLIC_KEY ||
    fileEnv.LANGFUSE_PUBLIC_KEY ||
    fileEnv.LANGFUSE_INIT_PROJECT_PUBLIC_KEY ||
    "pk-lf-local-agents";
  const secretKey =
    process.env.LANGFUSE_SECRET_KEY ||
    fileEnv.LANGFUSE_SECRET_KEY ||
    fileEnv.LANGFUSE_INIT_PROJECT_SECRET_KEY ||
    "sk-lf-local-agents";
  return { baseUrl, publicKey, secretKey };
}

function loadState() {
  if (!existsSync(STATE_PATH)) return {};
  try {
    const data = JSON.parse(readFileSync(STATE_PATH, "utf8"));
    return data && typeof data === "object" ? data : {};
  } catch {
    return {};
  }
}

function saveState(state) {
  try {
    writeFileSync(STATE_PATH, JSON.stringify(state, null, 2) + "\n", "utf8");
  } catch {
    // Ignore state write failures so the hook never blocks Antigravity
  }
}

function readStdin() {
  return new Promise((resolve) => {
    let data = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk) => {
      data += chunk;
    });
    process.stdin.on("end", () => resolve(data));
    process.stdin.on("error", () => resolve(""));
  });
}

function parseTimestamp(value) {
  if (!value) return undefined;
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? undefined : d.toISOString();
}

function extractGenericTimestamps(content, fallback) {
  const createdMatch =
    typeof content === "string"
      ? content.match(/^Created At:\s*(.+)$/m)
      : null;
  const completedMatch =
    typeof content === "string"
      ? content.match(/^Completed At:\s*(.+)$/m)
      : null;
  const startTime =
    parseTimestamp(createdMatch?.[1]?.trim()) || parseTimestamp(fallback);
  const endTime = parseTimestamp(completedMatch?.[1]?.trim()) || startTime;
  return { startTime, endTime };
}

function getWorkspaceTag(payload) {
  const first =
    (Array.isArray(payload.workspacePaths) && payload.workspacePaths[0]) ||
    payload.cwd ||
    "";
  if (!first) return null;
  const base = path.basename(first.replace(/[\\/]+$/, ""));
  return base || null;
}

function buildEvents(newLines, payload) {
  const conversationId = payload.conversationId || "unknown-session";
  const nowIso = new Date().toISOString();
  const traceId = randomUUID();
  const tags = ["antigravity"];
  const wsTag = getWorkspaceTag(payload);
  if (wsTag) tags.push(wsTag);

  let traceInput = payload.lastUserInput || undefined;
  let traceOutput = undefined;
  let traceStart = undefined;
  let traceEnd = undefined;

  const observations = [];
  const pendingTools = [];

  for (const rawLine of newLines) {
    let entry;
    try {
      entry = JSON.parse(rawLine);
    } catch {
      continue;
    }

    const entryTime = parseTimestamp(entry.created_at) || nowIso;
    if (!traceStart) traceStart = entryTime;
    traceEnd = entryTime;

    if (entry.type === "USER_INPUT") {
      if (typeof entry.content === "string" && entry.content.length > 0) {
        traceInput = entry.content;
      }
      continue;
    }

    if (entry.type === "PLANNER_RESPONSE") {
      const model = entry.model || payload.modelName || "unknown";
      const outputText =
        typeof entry.content === "string" && entry.content.length > 0
          ? entry.content
          : undefined;
      if (outputText) traceOutput = outputText;

      const hasTokens =
        typeof entry.input_tokens === "number" ||
        typeof entry.cache_read_tokens === "number" ||
        typeof entry.output_tokens === "number";

      const usageDetails = hasTokens
        ? {
            input: entry.input_tokens ?? 0,
            cache_read_input_tokens: entry.cache_read_tokens ?? 0,
            output: entry.output_tokens ?? 0,
          }
        : undefined;

      const toolCalls = Array.isArray(entry.tool_calls) ? entry.tool_calls : [];
      for (const tc of toolCalls) {
        pendingTools.push({
          name: tc?.name || "unknown_tool",
          args: tc?.args ?? {},
          requestedAt: entryTime,
        });
      }

      const genBody = {
        id: randomUUID(),
        traceId,
        name: "planner_response",
        model,
        startTime: entryTime,
        endTime: entryTime,
        metadata: {
          stepIndex: entry.step_index,
          status: entry.status,
          toolCallCount: toolCalls.length,
        },
      };
      if (outputText !== undefined) genBody.output = outputText;
      if (usageDetails) genBody.usageDetails = usageDetails;

      observations.push({
        id: randomUUID(),
        type: "generation-create",
        timestamp: entryTime,
        body: genBody,
      });
      continue;
    }

    if (entry.type === "GENERIC") {
      const tool = pendingTools.shift() || {
        name: "tool_result",
        args: {},
        requestedAt: entryTime,
      };
      const argsJson =
        typeof tool.args === "string" ? tool.args : JSON.stringify(tool.args);
      const argsLength = argsJson ? argsJson.length : 0;
      const contentStr =
        typeof entry.content === "string"
          ? entry.content
          : JSON.stringify(entry.content ?? "");
      const contentLength = contentStr.length;
      const { startTime, endTime } = extractGenericTimestamps(
        entry.content,
        tool.requestedAt || entryTime
      );
      if (endTime) traceEnd = endTime;

      observations.push({
        id: randomUUID(),
        type: "span-create",
        timestamp: startTime || entryTime,
        body: {
          id: randomUUID(),
          traceId,
          name: `tool:${tool.name}`,
          startTime: startTime || entryTime,
          endTime: endTime || entryTime,
          input: tool.args,
          output:
            contentLength > 4000
              ? `${contentStr.slice(0, 4000)}\n... [truncated ${contentLength - 4000} chars]`
              : contentStr,
          metadata: {
            toolName: tool.name,
            stepIndex: entry.step_index,
            status: entry.status,
            argsLength,
            contentLength,
            estimatedInputTokens: Math.ceil(argsLength / 4),
            estimatedOutputTokens: Math.ceil(contentLength / 4),
            estimatedTokens: Math.ceil((argsLength + contentLength) / 4),
            truncatedFields: Array.isArray(entry.truncated_fields)
              ? entry.truncated_fields
              : [],
          },
        },
      });
    }
  }

  if (observations.length === 0 && !traceInput) {
    return [];
  }

  const traceEvent = {
    id: randomUUID(),
    type: "trace-create",
    timestamp: traceStart || nowIso,
    body: {
      id: traceId,
      name: wsTag ? `antigravity:${wsTag}` : "antigravity:turn",
      sessionId: conversationId,
      tags,
      timestamp: traceStart || nowIso,
      input: traceInput,
      output: traceOutput,
      metadata: {
        model: payload.modelName || undefined,
        cwd: payload.cwd || undefined,
        workspacePaths: payload.workspacePaths || undefined,
        startedAt: traceStart || nowIso,
        endedAt: traceEnd || nowIso,
      },
    },
  };

  return [traceEvent, ...observations];
}

async function main() {
  try {
    const rawInput = await readStdin();
    if (!rawInput.trim()) return;

    let payload;
    try {
      payload = JSON.parse(rawInput);
    } catch {
      return;
    }

    const conversationId = payload?.conversationId;
    const transcriptPath = payload?.transcriptPath;
    if (!conversationId || !transcriptPath || !existsSync(transcriptPath)) {
      return;
    }

    const state = loadState();
    const lastLine =
      typeof state[conversationId] === "number" ? state[conversationId] : 0;

    const rawTranscript = readFileSync(transcriptPath, "utf8");
    const allLines = rawTranscript
      .split(/\r?\n/)
      .filter((line) => line.trim().length > 0);

    if (allLines.length <= lastLine) {
      return;
    }

    const newLines = allLines.slice(lastLine);
    const batch = buildEvents(newLines, payload);

    if (batch.length === 0) {
      state[conversationId] = allLines.length;
      saveState(state);
      return;
    }

    const { baseUrl, publicKey, secretKey } = getConfig();
    const authHeader =
      "Basic " + Buffer.from(`${publicKey}:${secretKey}`).toString("base64");

    const res = await fetch(`${baseUrl}/api/public/ingestion`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: authHeader,
      },
      body: JSON.stringify({ batch }),
      signal: AbortSignal.timeout(5000),
    });

    if (res.ok) {
      state[conversationId] = allLines.length;
      saveState(state);
    }
  } catch {
    // Fail silently if Langfuse is unavailable or payload is malformed
  } finally {
    process.stdout.write("{}\n");
  }
}

await main();
