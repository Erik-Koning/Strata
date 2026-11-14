// Every shape that crosses the wire between a client (the Claude Code plugin, the OpenCode plugin) and the API. Both
// sides import these; nothing is typed twice. The API validates each body at its edge with them.
import { z } from "zod";

const id = z
  .string()
  .min(1)
  .max(80)
  .regex(/^[A-Za-z0-9_:.-]+$/, "letters, digits and _ : . - only");
const sessionID = z.string().min(1).max(200);

// Whose memory: an organisation, a project in it, and a person. A client names the project; the API fills the org and
// the user from the token, and refuses a request that names others the token doesn't cover.
export const Scope = z.object({
  org: z.string().min(1).max(120),
  project: z.string().min(1).max(200),
  user: z.string().min(1).max(120),
});
export type Scope = z.infer<typeof Scope>;
export const WireScope = Scope.partial({ org: true, user: true });
export type WireScope = z.infer<typeof WireScope>;

export const EVENT_KINDS = ["prompt", "assistant", "tool", "transcript", "session", "event"] as const;
export const MEMORY_KINDS = ["preference", "fact", "decision", "convention", "summary"] as const;
export const MEMORY_STATUSES = ["candidate", "active", "superseded", "archived"] as const;
// How far a memory is trusted, by where it came from: the user said it, a tool saved it, or a job inferred it.
export const TRUST_LEVELS = ["explicit", "observed", "inferred"] as const;
export type EventKind = (typeof EVENT_KINDS)[number];
export type MemoryKind = (typeof MEMORY_KINDS)[number];
export type MemoryStatus = (typeof MEMORY_STATUSES)[number];
export type TrustLevel = (typeof TRUST_LEVELS)[number];

// POST /api/memory/events
export const MemoryEvent = z.object({
  id,
  sessionID,
  scope: WireScope,
  kind: z.enum(EVENT_KINDS),
  payload: z.record(z.string(), z.unknown()),
  ts: z.union([z.string().datetime({ offset: true }), z.number().int().positive()]),
});
export type MemoryEvent = z.infer<typeof MemoryEvent>;
export const EventsRequest = z.object({ batch: z.array(MemoryEvent).min(1).max(500) });
export type EventsRequest = z.infer<typeof EventsRequest>;
export const EventsResponse = z.object({ accepted: z.number().int(), duplicates: z.number().int() });
export type EventsResponse = z.infer<typeof EventsResponse>;

export const MemoryHit = z.object({ _id: z.string(), kind: z.enum(MEMORY_KINDS), text: z.string() });
export type MemoryHit = z.infer<typeof MemoryHit>;

// POST /api/memory/recall
export const RecallRequest = z.object({
  sessionID,
  scope: WireScope,
  query: z.string().min(1).max(8000),
  k: z.number().int().min(1).max(20).default(6),
});
export type RecallRequest = z.infer<typeof RecallRequest>;
export const RecallResponse = z.object({ memories: z.array(MemoryHit) });
export type RecallResponse = z.infer<typeof RecallResponse>;

// GET /api/memory/frozen?sessionID=…&project=…[&org=…&user=…]
export const FrozenQuery = z.object({
  sessionID,
  project: z.string().min(1).max(200),
  org: z.string().min(1).max(120).optional(),
  user: z.string().min(1).max(120).optional(),
});
export type FrozenQuery = z.infer<typeof FrozenQuery>;
export const FrozenResponse = RecallResponse;
export type FrozenResponse = RecallResponse;

// POST /api/memory/compress
export const TranscriptMessage = z.object({
  role: z.enum(["user", "assistant", "system", "tool"]),
  text: z.string().max(200_000),
  id: z.string().max(200).optional(),
});
export type TranscriptMessage = z.infer<typeof TranscriptMessage>;
export const CompressRequest = z.object({
  sessionID,
  scope: WireScope,
  messages: z.array(TranscriptMessage).max(5000),
});
export type CompressRequest = z.infer<typeof CompressRequest>;
export const CompressResponse = z.object({ summary: z.string().nullable() });
export type CompressResponse = z.infer<typeof CompressResponse>;

// POST /api/memory/forget, in two steps. A dry run (by ids, or everything a query matches) says what would go, removes
// nothing, and returns `confirm`: a one-use token, bound to the person and to the ids it listed, that lapses after
// FORGET_CONFIRM_MINUTES. The real forget sends that token (and, if it likes, the same ids) and removes only those ids,
// so nothing is removed that a dry run didn't list first.
export const FORGET_CONFIRM_MINUTES = 10;
export const forgetConfirm = z.string().regex(/^fc_[a-f0-9]{32}$/);
export const ForgetRequest = z
  .object({
    scope: WireScope,
    ids: z
      .array(z.string().regex(/^[a-f0-9]{24}$/))
      .max(500)
      .optional(),
    query: z.string().min(1).max(500).optional(),
    dryRun: z.boolean().default(false),
    confirm: forgetConfirm.optional(),
  })
  .superRefine((body, ctx) => {
    if (body.dryRun) {
      if (Boolean(body.ids?.length) === Boolean(body.query))
        ctx.addIssue({ code: "custom", message: "ids or query, one of them" });
      if (body.confirm) ctx.addIssue({ code: "custom", path: ["confirm"], message: "a dry run takes no confirm" });
    } else {
      if (!body.confirm)
        ctx.addIssue({
          code: "custom",
          path: ["confirm"],
          message: "run a dry run first, and send the confirm it returns to forget what it listed",
        });
      if (body.query) ctx.addIssue({ code: "custom", path: ["query"], message: "a forget by confirm takes no query" });
    }
  });
export type ForgetRequest = z.infer<typeof ForgetRequest>;
export const ForgetResponse = z.object({
  dryRun: z.boolean(),
  ids: z.array(z.string()),
  memories: z.number().int(),
  summaries: z.number().int(),
  events: z.number().int(),
  // A dry run's: what the real forget sends, and when it lapses; null when it found nothing to forget.
  confirm: forgetConfirm.nullable().optional(),
  confirmExpiresAt: z.string().nullable().optional(),
});
export type ForgetResponse = z.infer<typeof ForgetResponse>;

// POST /api/memory/save: a memory the user asked for in so many words (the memory_save tool).
export const SaveRequest = z.object({
  sessionID: sessionID.optional(),
  scope: WireScope,
  text: z.string().min(1).max(4000),
  kind: z.enum(MEMORY_KINDS).default("fact"),
});
export type SaveRequest = z.infer<typeof SaveRequest>;
export const SaveResponse = z.object({ memory: MemoryHit });
export type SaveResponse = z.infer<typeof SaveResponse>;

// POST /api/jobs/run (service token only): one pass of the pipeline, stage by stage, in the brief's order.
export const JOB_STAGES = ["extract", "dedupe", "embed", "summarize", "score", "policy"] as const;
export type JobStage = (typeof JOB_STAGES)[number];
// What a stage did: how many documents it read, how many it changed, and why it stopped if it failed.
export const StageReport = z.object({
  processed: z.number().int(),
  changed: z.number().int(),
  ms: z.number().int(),
  error: z.string().optional(),
});
export type StageReport = z.infer<typeof StageReport>;
export const JobRunResponse = z.object({
  runId: z.string(),
  startedAt: z.string(),
  finishedAt: z.string(),
  status: z.enum(["ok", "failed"]),
  stages: z.record(z.enum(JOB_STAGES), StageReport),
});
export type JobRunResponse = z.infer<typeof JobRunResponse>;

// Every error, from every route.
export const ErrorResponse = z.object({
  error: z.object({ code: z.string(), message: z.string(), issues: z.array(z.unknown()).optional() }),
});
export type ErrorResponse = z.infer<typeof ErrorResponse>;

// What a client says it is, on every request (x-memory-client), so the app can show which clients are connected.
export const CLIENT_HEADER = "x-memory-client";
