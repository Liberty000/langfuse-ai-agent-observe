import { randomBytes } from "node:crypto";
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
  const projectId =
    process.env.LANGFUSE_PROJECT_ID ||
    fileEnv.LANGFUSE_PROJECT_ID ||
    fileEnv.LANGFUSE_INIT_PROJECT_ID ||
    "coding-agents";
  return { baseUrl, publicKey, secretKey, projectId };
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

function randomTraceId() {
  return randomBytes(16).toString("hex");
}

function randomSpanId() {
  return randomBytes(8).toString("hex");
}

function parseTimestampMs(value) {
  if (typeof value === "number" && Number.isFinite(value)) return Math.trunc(value);
  if (!value) return undefined;
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? undefined : d.getTime();
}

function toUnixNano(ms) {
  const safeMs =
    typeof ms === "number" && Number.isFinite(ms) ? Math.trunc(ms) : Date.now();
  return (BigInt(safeMs) * 1_000_000n).toString();
}

function clampEndMs(startMs, endMs) {
  if (typeof endMs !== "number" || !Number.isFinite(endMs) || endMs < startMs) {
    return startMs;
  }
  return endMs;
}

function attrStr(key, value) {
  return { key, value: { stringValue: String(value) } };
}

function attrInt(key, value) {
  return { key, value: { intValue: String(Math.trunc(value)) } };
}

function attrBool(key, value) {
  return { key, value: { boolValue: Boolean(value) } };
}

function attrStrArray(key, values) {
  return {
    key,
    value: {
      arrayValue: {
        values: values.map((v) => ({ stringValue: String(v) })),
      },
    },
  };
}

function extractGenericTimestampsMs(content, fallbackMs) {
  const createdMatch =
    typeof content === "string"
      ? content.match(/^Created At:\s*(.+)$/m)
      : null;
  const completedMatch =
    typeof content === "string"
      ? content.match(/^Completed At:\s*(.+)$/m)
      : null;
  const startMs =
    parseTimestampMs(createdMatch?.[1]?.trim()) ?? fallbackMs;
  const endMs = clampEndMs(
    startMs,
    parseTimestampMs(completedMatch?.[1]?.trim()) ?? startMs
  );
  return { startMs, endMs };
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

function normalizeModelName(rawModel) {
  const raw = typeof rawModel === "string" && rawModel.trim() ? rawModel.trim() : "unknown";
  const match = raw.match(/^(gemini-[a-z0-9.-]+?)-(low|medium|high|xhigh)$/i);
  if (match) {
    return {
      model: match[1],
      thinkingLevel: match[2].toLowerCase(),
      rawModel: raw,
    };
  }
  return {
    model: raw,
    thinkingLevel: undefined,
    rawModel: raw,
  };
}

function buildSharedTraceAttributes(traceName, conversationId, tags, payload) {
  const attrs = [
    attrStr("langfuse.trace.name", traceName),
    attrStr("langfuse.session.id", conversationId),
    attrStrArray("langfuse.trace.tags", tags),
  ];
  if (payload.modelName) {
    attrs.push(attrStr("langfuse.trace.metadata.model", payload.modelName));
  }
  if (payload.cwd) {
    attrs.push(attrStr("langfuse.trace.metadata.cwd", payload.cwd));
  }
  if (Array.isArray(payload.workspacePaths) && payload.workspacePaths.length > 0) {
    attrs.push(
      attrStr(
        "langfuse.trace.metadata.workspacePaths",
        JSON.stringify(payload.workspacePaths)
      )
    );
  }
  return attrs;
}

function buildOtlpPayload(newLines, payload) {
  const conversationId = payload.conversationId || "unknown-session";
  const nowMs = Date.now();
  const traceId = randomTraceId();
  const rootSpanId = randomSpanId();
  const tags = ["antigravity"];
  const wsTag = getWorkspaceTag(payload);
  if (wsTag) tags.push(wsTag);
  const traceName = wsTag ? `antigravity:${wsTag}` : "antigravity:turn";
  const sharedAttrs = buildSharedTraceAttributes(
    traceName,
    conversationId,
    tags,
    payload
  );

  let traceInput = payload.lastUserInput || undefined;
  let traceOutput = undefined;
  let traceStartMs = undefined;
  let traceEndMs = undefined;

  const childSpans = [];
  const pendingTools = [];

  for (const rawLine of newLines) {
    let entry;
    try {
      entry = JSON.parse(rawLine);
    } catch {
      continue;
    }

    const entryMs = parseTimestampMs(entry.created_at) ?? nowMs;
    if (traceStartMs === undefined || entryMs < traceStartMs) {
      traceStartMs = entryMs;
    }
    if (traceEndMs === undefined || entryMs > traceEndMs) {
      traceEndMs = entryMs;
    }

    if (entry.type === "USER_INPUT") {
      if (typeof entry.content === "string" && entry.content.length > 0) {
        traceInput = entry.content;
      }
      continue;
    }

    if (entry.type === "PLANNER_RESPONSE") {
      const { model, thinkingLevel, rawModel } = normalizeModelName(
        entry.model || payload.modelName || "unknown"
      );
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
            input_cache_read: entry.cache_read_tokens ?? 0,
            output: entry.output_tokens ?? 0,
          }
        : undefined;

      const toolCalls = Array.isArray(entry.tool_calls) ? entry.tool_calls : [];
      for (const tc of toolCalls) {
        pendingTools.push({
          name: tc?.name || "unknown_tool",
          args: tc?.args ?? {},
          requestedAtMs: entryMs,
        });
      }

      const attrs = [
        ...sharedAttrs,
        attrStr("langfuse.observation.type", "generation"),
        attrStr("langfuse.observation.model.name", model),
        attrStr("langfuse.observation.metadata.rawModel", rawModel),
        attrInt("langfuse.observation.metadata.toolCallCount", toolCalls.length),
      ];
      if (thinkingLevel) {
        attrs.push(
          attrStr("langfuse.observation.metadata.thinkingLevel", thinkingLevel)
        );
      }
      if (typeof entry.step_index === "number") {
        attrs.push(
          attrInt("langfuse.observation.metadata.stepIndex", entry.step_index)
        );
      }
      if (entry.status !== undefined) {
        attrs.push(attrStr("langfuse.observation.metadata.status", entry.status));
      }
      if (outputText !== undefined) {
        attrs.push(attrStr("langfuse.observation.output", outputText));
      } else if (toolCalls.length > 0) {
        attrs.push(
          attrStr(
            "langfuse.observation.output",
            JSON.stringify({ tool_calls: toolCalls })
          )
        );
      }
      if (usageDetails) {
        attrs.push(
          attrStr("langfuse.observation.usage_details", JSON.stringify(usageDetails))
        );
      }

      const startNano = toUnixNano(entryMs);
      childSpans.push({
        traceId,
        spanId: randomSpanId(),
        parentSpanId: rootSpanId,
        name: "planner_response",
        kind: 1,
        startTimeUnixNano: startNano,
        endTimeUnixNano: startNano,
        attributes: attrs,
      });
      continue;
    }

    if (entry.type === "GENERIC") {
      const tool = pendingTools.shift() || {
        name: "tool_result",
        args: {},
        requestedAtMs: entryMs,
      };
      const argsJson =
        typeof tool.args === "string" ? tool.args : JSON.stringify(tool.args ?? {});
      const argsLength = argsJson ? argsJson.length : 0;
      const contentStr =
        typeof entry.content === "string"
          ? entry.content
          : JSON.stringify(entry.content ?? "");
      const contentLength = contentStr.length;
      const truncatedOutput =
        contentLength > 4000
          ? `${contentStr.slice(0, 4000)}\n... [truncated ${contentLength - 4000} chars]`
          : contentStr;

      const { startMs, endMs } = extractGenericTimestampsMs(
        entry.content,
        tool.requestedAtMs ?? entryMs
      );
      if (traceStartMs === undefined || startMs < traceStartMs) {
        traceStartMs = startMs;
      }
      if (traceEndMs === undefined || endMs > traceEndMs) {
        traceEndMs = endMs;
      }

      const attrs = [
        ...sharedAttrs,
        attrStr("langfuse.observation.type", "tool"),
        attrStr("langfuse.observation.input", argsJson),
        attrStr("langfuse.observation.output", truncatedOutput),
        attrStr("langfuse.observation.metadata.toolName", tool.name),
        attrInt("langfuse.observation.metadata.argsLength", argsLength),
        attrInt("langfuse.observation.metadata.contentLength", contentLength),
        attrInt(
          "langfuse.observation.metadata.estimatedInputTokens",
          Math.ceil(argsLength / 4)
        ),
        attrInt(
          "langfuse.observation.metadata.estimatedOutputTokens",
          Math.ceil(contentLength / 4)
        ),
        attrInt(
          "langfuse.observation.metadata.estimatedTokens",
          Math.ceil((argsLength + contentLength) / 4)
        ),
        attrStr(
          "langfuse.observation.metadata.truncatedFields",
          JSON.stringify(
            Array.isArray(entry.truncated_fields) ? entry.truncated_fields : []
          )
        ),
      ];
      if (typeof entry.step_index === "number") {
        attrs.push(
          attrInt("langfuse.observation.metadata.stepIndex", entry.step_index)
        );
      }
      if (entry.status !== undefined) {
        attrs.push(attrStr("langfuse.observation.metadata.status", entry.status));
      }

      const isError = entry.status === "ERROR" || Boolean(entry.error);
      let spanStatus;
      if (isError) {
        const errMsg = entry.error ? String(entry.error) : "ERROR";
        attrs.push(attrStr("langfuse.observation.level", "ERROR"));
        if (entry.error) {
          attrs.push(attrStr("langfuse.observation.status_message", errMsg));
        }
        spanStatus = { code: 2, message: errMsg };
      }

      const spanObj = {
        traceId,
        spanId: randomSpanId(),
        parentSpanId: rootSpanId,
        name: `tool:${tool.name}`,
        kind: 1,
        startTimeUnixNano: toUnixNano(startMs),
        endTimeUnixNano: toUnixNano(endMs),
        attributes: attrs,
      };
      if (spanStatus) spanObj.status = spanStatus;
      childSpans.push(spanObj);
    }
  }

  if (childSpans.length === 0 && !traceInput) {
    return null;
  }

  const rootStartMs = traceStartMs ?? nowMs;
  const rootEndMs = clampEndMs(rootStartMs, traceEndMs ?? rootStartMs);

  const rootAttrs = [
    ...sharedAttrs,
    attrStr("langfuse.observation.type", "agent"),
    attrBool("langfuse.observation.metadata.isRoot", true),
  ];
  if (traceInput !== undefined) {
    rootAttrs.push(attrStr("langfuse.observation.input", traceInput));
  }
  if (traceOutput !== undefined) {
    rootAttrs.push(attrStr("langfuse.observation.output", traceOutput));
  }

  const rootSpan = {
    traceId,
    spanId: rootSpanId,
    name: traceName,
    kind: 1,
    startTimeUnixNano: toUnixNano(rootStartMs),
    endTimeUnixNano: toUnixNano(rootEndMs),
    attributes: rootAttrs,
  };

  return {
    resourceSpans: [
      {
        resource: {
          attributes: [attrStr("service.name", "antigravity")],
        },
        scopeSpans: [
          {
            scope: {
              name: "antigravity-to-langfuse",
              version: "2.0.0",
            },
            spans: [rootSpan, ...childSpans],
          },
        ],
      },
    ],
  };
}

async function sendTraces(otlpPayload, config) {
  const { baseUrl, publicKey, secretKey } = config;
  const authHeader =
    "Basic " + Buffer.from(`${publicKey}:${secretKey}`).toString("base64");

  const res = await fetch(`${baseUrl}/api/public/otel/v1/traces`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: authHeader,
      "x-langfuse-ingestion-version": "4",
    },
    body: JSON.stringify(otlpPayload),
    signal: AbortSignal.timeout(5000),
  });

  if (!res.ok) return false;

  const text = await res.text();
  if (!text.trim()) return true;
  try {
    const body = JSON.parse(text);
    const rejected = Number(body?.partialSuccess?.rejectedSpans ?? 0);
    return !Number.isFinite(rejected) || rejected <= 0;
  } catch {
    return true;
  }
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
    const otlpPayload = buildOtlpPayload(newLines, payload);

    if (!otlpPayload) {
      state[conversationId] = allLines.length;
      saveState(state);
      return;
    }

    const ok = await sendTraces(otlpPayload, getConfig());
    if (ok) {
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
