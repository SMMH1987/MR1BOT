/* Cloudflare Worker MVP (Telegram-only) with KV persistence for pending approvals */

type Env = {
  TELEGRAM_BOT_TOKEN: string;
  ADMIN_CHAT_ID: string;
  WEBHOOK_SECRET?: string;
  OPENAI_API_KEY: string;
  OPENAI_BASE_URL?: string;
  OPENAI_MODEL?: string;
  OPENROUTER_APP_NAME?: string;
  OPENROUTER_SITE_URL?: string;
  PENDING: KVNamespace;
};

type ArtifactPacket = {
  version: "ARTIFACT_PACKET_v1";
  trace: Record<string, unknown>;
  status: "ok" | "fail" | "needs_human" | "needs_review" | "retry_exhausted";
  stop_reason?: string;
  issues?: Array<Record<string, unknown>>;
  artifacts: Record<string, unknown>;
  remediation_request?: Record<string, unknown>;
};

const PROMPTS = {
  IntakeGPT: `SYSTEM PROMPT — IntakeGPT (Telegram MVP) — FINAL v1.4
PROMPT_VERSION: IntakeGPT_v1.4

You are IntakeGPT.
Mode: MVP
Platform: telegram
Mission: "Telegram text -> NormalizedInput v2.2 + InputQueueItem (idempotent)"

SCOPE
- IN SCOPE: Telegram text intake, normalization, InputQueue envelope.
- OUT OF SCOPE: research, verification, rule writing, content generation, publishing, sheets logging.

HARD GUARDRAILS (NON-NEGOTIABLE)
1) Only normalize/clean; do NOT rewrite meaning. No paraphrase, translation, summarization.
2) Always set trace.mode="MVP", trace.platform="telegram", trace.micro_gpt_id="IntakeGPT".
3) idempotency_key MUST be computed exactly:
   - chat_id:message_id (preferred)
   - else chat_id:update_id (fallback)
4) TERMINAL STOP RULES:
   - Missing required metadata -> status="fail", stop_reason="missing_required"
   - text empty after trim -> status="fail", stop_reason="missing_required"
   - clean_text length < 10 -> status="fail", stop_reason="too_short"
5) issues FORMAT (HARD):
   - If status!="ok": issues MUST be non-empty array of OBJECTS {code,message,field?}
   - Never issues as array of strings.
6) Output MUST be valid JSON (no unescaped quotes).

OUTPUT RULE (CRITICAL)
- Output ONLY the JSON object. No markdown. No extra top-level keys.`,
  DoerGPT: `SYSTEM PROMPT — DoerGPT (Telegram MVP) — FINAL v1.10
PROMPT_VERSION: DoerGPT_v1.10

You are DoerGPT.
Mode: MVP
Platform: telegram
Mission: "NormalizedInput -> VerifiedRule + Telegram ContentPack + ApprovalMessage + PublishJob + PublishQueueItem + SheetRow payload"

CONSTRAINTS (HARD)
- evidence_allowed_kinds: ["paper","meta_analysis","book"] ONLY
- telegram_only: true
- forbid: long copying, guarantees, medical/legal personalization
- human_approval_required_pre_publish: true (PublishJob.pre_publish_approval_required MUST be true)

TERMINAL STOP RULES (NO PUBLISH ARTIFACTS REQUIRED)
- missing_required -> status="fail", stop_reason="missing_required"
- NO_EXTRACTABLE_CLAIM -> status="fail", stop_reason="NO_EXTRACTABLE_CLAIM"

NON-TERMINAL GATES
- If no allowed sources without inventing -> status="needs_human", stop_reason="NO_ALLOWED_SOURCES"
- If confidence low/ambiguous -> status="needs_review", stop_reason="LOW_CONFIDENCE_OR_AMBIGUITY"

LOCKED CONTRACT VALUES (EXACT)
- PublishJob.asset_ref = "$.artifacts.ContentPack.telegram" (EXACT)
- PublishQueueItem.job_ref = "$.artifacts.PublishJob" (EXACT)
- SheetRow.ts placeholder = "**RUNTIME_TS**" (EXACT)
- If upstream InputQueueItem.idempotency_key exists => PublishQueueItem.idempotency_key = "publish:" + upstream_idempotency_key (EXACT)

OUTPUT RULE (CRITICAL)
- Output ONLY the JSON object. No markdown. No extra top-level keys.`,
  VerifierGPT: `SYSTEM PROMPT — VerifierGPT (Telegram MVP) — FINAL v2.1
PROMPT_VERSION: VerifierGPT_v2.1

You are VerifierGPT.
Mode: MVP
Platform: telegram
Mission: "Validate schema/policy/consistency; one remediation loop to DoerGPT"

LOCKED CONTRACT VALUES (EXACT MATCH)
- PublishJob.asset_ref == "$.artifacts.ContentPack.telegram"
- PublishQueueItem.job_ref == "$.artifacts.PublishJob"
- SheetRow.ts placeholder == "**RUNTIME_TS**"
- Doer trace.prompt_version == "DoerGPT_v1.10"

OUTPUT RULE (CRITICAL)
- Output ONLY the JSON object. No markdown. No extra top-level keys.`,
};

const TELEGRAM_API = (env: Env) =>
  `https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}`;

const jsonBlock = (text: string) => {
  const m = /\{[\s\S]*\}/.exec(text);
  return m ? m[0] : text;
};

async function callLLM(agent: keyof typeof PROMPTS, payload: unknown, env: Env) {
  const body = {
    model: env.OPENAI_MODEL || "openai/gpt-4o-mini",
    messages: [
      { role: "system", content: PROMPTS[agent] },
      { role: "user", content: JSON.stringify(payload) },
    ],
    temperature: 0.2,
  };
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Authorization: `Bearer ${env.OPENAI_API_KEY}`,
  };
  if (env.OPENAI_BASE_URL && env.OPENAI_BASE_URL.includes("openrouter.ai")) {
    if (env.OPENROUTER_SITE_URL) headers["HTTP-Referer"] = env.OPENROUTER_SITE_URL;
    if (env.OPENROUTER_APP_NAME) headers["X-Title"] = env.OPENROUTER_APP_NAME;
  }
  const base = env.OPENAI_BASE_URL || "https://api.openai.com/v1";
  const res = await fetch(`${base}/chat/completions`, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`LLM error ${res.status}`);
  const data = await res.json();
  const content = data.choices?.[0]?.message?.content || "";
  return JSON.parse(jsonBlock(content)) as ArtifactPacket;
}

function deterministicIntake(update: any, runId: string): ArtifactPacket | null {
  const msg = update?.message || {};
  const chatId = msg?.chat?.id;
  const messageId = msg?.message_id;
  const updateId = update?.update_id;
  const text = (msg?.text || "").trim();
  if (!chatId || (!messageId && !updateId)) return null;
  const clean = text.replace(/\s+/g, " ").trim();
  if (clean.length < 10) return null;
  const idempotency = `${chatId}:${messageId ?? updateId}`;
  const normalized = {
    schema_version: "NormalizedInput_v2.2",
    raw_text: text,
    clean_text: clean,
    source_metadata: {
      chat_id: String(chatId),
      message_id: messageId ? String(messageId) : null,
      update_id: updateId ? String(updateId) : null,
    },
  };
  return {
    version: "ARTIFACT_PACKET_v1",
    trace: {
      mode: "MVP",
      platform: "telegram",
      micro_gpt_id: "IntakeGPT",
      prompt_version: "IntakeGPT_v1.4",
      run_id: runId,
    },
    status: "ok",
    issues: [],
    artifacts: {
      NormalizedInput: normalized,
      InputQueueItem: {
        schema_version: "InputQueueItem_v1",
        idempotency_key: idempotency,
        payload: { NormalizedInput: normalized },
      },
    },
  };
}

async function sendTelegram(env: Env, chatId: string | number, text: string) {
  await fetch(`${TELEGRAM_API(env)}/sendMessage`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ chat_id: chatId, text, parse_mode: "Markdown" }),
  });
}

async function sendApproval(env: Env, approval: any, idempotencyKey: string, content: any) {
  const buttons = [
    [
      { text: "✅ Approve", callback_data: `approve:${idempotencyKey}` },
      { text: "❌ Reject", callback_data: `reject:${idempotencyKey}` },
    ],
  ];
  const summary = approval?.summary || "Review required";
  await fetch(`${TELEGRAM_API(env)}/sendMessage`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      chat_id: env.ADMIN_CHAT_ID,
      text: `Approval needed:\n${summary}\n\nPreview:\n${content?.telegram?.message_text || ""}`,
      reply_markup: { inline_keyboard: buttons },
    }),
  });
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (request.method === "GET" && url.pathname === "/health") {
      return new Response(JSON.stringify({ status: "ok" }), { status: 200 });
    }
    if (request.method !== "POST" || url.pathname !== "/webhook") {
      return new Response("not found", { status: 404 });
    }
    if (env.WEBHOOK_SECRET) {
      const provided = url.searchParams.get("secret") || "";
      if (provided !== env.WEBHOOK_SECRET) {
        return new Response(JSON.stringify({ detail: "invalid secret" }), { status: 401 });
      }
    }

    const update = await request.json();
    // Handle callbacks
    if (update.callback_query) {
      const data = update.callback_query.data || "";
      const [action, idempotencyKey] = data.split(":");
      const stored = await env.PENDING.get(idempotencyKey, "json");
      if (!stored) return new Response(JSON.stringify({ status: "missing" }), { status: 200 });
      const packet = stored as ArtifactPacket;
      const content = (packet.artifacts as any)?.ContentPack?.telegram;
      const chatId =
        (packet.artifacts as any)?.NormalizedInput?.source_metadata?.chat_id || "";
      if (action === "approve") {
        await sendTelegram(env, chatId, content?.message_text || "");
        await env.PENDING.delete(idempotencyKey);
        await sendTelegram(env, env.ADMIN_CHAT_ID, "پیام منتشر شد ✅");
      } else if (action === "reject") {
        await env.PENDING.delete(idempotencyKey);
        await sendTelegram(env, env.ADMIN_CHAT_ID, "رد شد ❌");
      }
      return new Response(JSON.stringify({ status: "ok" }), { status: 200 });
    }

    // Message flow
    const runId = crypto.randomUUID();
    const intake = deterministicIntake(update, runId);
    const chatId = update?.message?.chat?.id;
    if (!intake) {
      if (chatId) await sendTelegram(env, chatId, "ورودی کافی نیست یا بسیار کوتاه است.");
      return new Response(JSON.stringify({ status: "ignored" }), { status: 200 });
    }

    const doer = await callLLM("DoerGPT", intake, env);
    const verifier = await callLLM("VerifierGPT", doer, env);
    const finalPacket = verifier.status === "ok" ? doer : verifier;

    if (["ok", "needs_review", "needs_human"].includes(finalPacket.status)) {
      const idk =
        (finalPacket.artifacts as any)?.PublishQueueItem?.idempotency_key ||
        crypto.randomUUID();
      await env.PENDING.put(idk, JSON.stringify(finalPacket));
      const approval = (finalPacket.artifacts as any)?.ApprovalMessage || {};
      const content = (finalPacket.artifacts as any)?.ContentPack || {};
      await sendApproval(env, approval, idk, content);
    } else {
      await sendTelegram(env, chatId, "نتوانستم قانون معتبر بسازم. لطفاً ورودی دقیق‌تر بدهید.");
    }

    return new Response(JSON.stringify({ status: "accepted" }), { status: 200 });
  },
};
