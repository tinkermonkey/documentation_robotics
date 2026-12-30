/**
 * The `source_reference` argument of model_add and model_update: the block the read tools return,
 * written back as it is (#2630). What it means beside the flat source fields is
 * {@link settleSourceBlock}'s.
 */

import { z } from "zod";
import { strictItem } from "../strict-schema.js";

export const sourceBlockSchema = strictItem("source_reference", {
  provenance: z.enum(["extracted", "manual", "inferred", "generated"]).optional(),
  locations: z
    .array(strictItem("A source_reference.locations[] entry", { file: z.string().min(1), symbol: z.string().optional() }))
    .min(1)
    .optional(),
  repository: strictItem("source_reference.repository", { url: z.string().optional(), commit: z.string().optional() }).optional(),
})
  .optional()
  .describe(
    "The block model_show and changeset_show return, to write back with all its locations. A source* field beside it " +
      "that says otherwise is refused."
  );
