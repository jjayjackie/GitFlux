import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";
import { CI_RUN_NAME_MAX, CI_RUN_URL_MAX, CI_RUNS_MAX, CI_SHA_BATCH_MAX } from "../limits.ts";
import { hashSchema, invalid } from "../schemas.ts";
import { cwdInput } from "./common.ts";

const ciStateSchema = z.enum(["success", "failure", "pending", "neutral"]);
export type CiState = z.infer<typeof ciStateSchema>;

const ciRunSchema = z.object({
  id: z.number().int().positive(),
  name: z.string().max(CI_RUN_NAME_MAX).nullable(),
  state: ciStateSchema,
  url: z.string().max(CI_RUN_URL_MAX),
});
export type CiRun = z.infer<typeof ciRunSchema>;

const ciStatusSchema = z.object({
  hash: hashSchema,
  state: ciStateSchema,
  runs: z.array(ciRunSchema).max(CI_RUNS_MAX),
  truncated: z.boolean(),
});
export type CiStatus = z.infer<typeof ciStatusSchema>;

export const ciStatusRpc = defineRpc({
  name: "git.ci.status",
  input: cwdInput.extend({ hashes: z.array(hashSchema).min(1, invalid("Name at least one commit")).max(CI_SHA_BATCH_MAX, invalid("Too many CI lookups at once")) }),
  output: z.object({
    statuses: z.array(ciStatusSchema).max(CI_SHA_BATCH_MAX),
    retryable: z.literal(true).optional(),
    partial: z.literal(true).optional(),
  }),
});
