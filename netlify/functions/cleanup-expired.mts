import type { Config } from "@netlify/functions";
import { runScheduledFileCleanup } from "../lib/cleanup.ts";

export default async (req: Request) => {
  const body = await req.json().catch(() => null);
  const result = await runScheduledFileCleanup(24000);
  console.log("Print-it 24h file cleanup complete:", { ...result, next_run: body?.next_run });
};

export const config: Config = {
  // Runs every hour (UTC) to delete uploaded customer files & abandoned drafts older than 24 hours.
  // Never touches user accounts (`users/`), shops (`shops/`), or login sessions (`sessions/`).
  schedule: "0 * * * *",
};
