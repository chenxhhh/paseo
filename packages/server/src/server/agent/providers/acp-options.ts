import { z } from "zod";

export const ACPProviderOptionsSchema = z
  .object({
    // Composer control: approves permission prompts without asking.
    auto_accept: z.boolean().optional(),
    supportsMcpServers: z.boolean().optional(),
    clientCapabilities: z
      .object({
        fs: z
          .object({
            readTextFile: z.boolean().optional(),
            writeTextFile: z.boolean().optional(),
          })
          .optional(),
        terminal: z.boolean().optional(),
        elicitation: z
          .object({
            form: z.record(z.string(), z.unknown()).nullable().optional(),
            url: z.record(z.string(), z.unknown()).nullable().optional(),
          })
          .nullable()
          .optional(),
      })
      .optional(),
  })
  .passthrough();
