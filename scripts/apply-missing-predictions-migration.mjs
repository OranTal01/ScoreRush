import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import postgres from "postgres";

process.loadEnvFile(".env.local");
if (
  new URL(process.env.NEXT_PUBLIC_SUPABASE_URL).hostname !==
  "yxnzukupayrhzwnbqibu.supabase.co"
)
  throw new Error("Unexpected Supabase project");

const url = new URL(process.env.DATABASE_URL);
if (url.hostname.endsWith(".pooler.supabase.com")) url.port = "6543";
const db = postgres(url.toString(), {
  prepare: false,
  max: 1,
  connect_timeout: 15,
});
const source = await readFile(
  "lib/db/migrations/0016_no_missing_prediction_defaults.sql",
  "utf8",
);
const hash = createHash("sha256").update(source).digest("hex");
const createdAt = 1796803200000;

try {
  await db.begin(async (tx) => {
    await tx`set local lock_timeout='5s'`;
    await tx`lock table drizzle.__drizzle_migrations in exclusive mode`;
    const history =
      await tx`select hash,created_at from drizzle.__drizzle_migrations order by created_at`;
    if (history.at(-1)?.hash === hash) {
      const [{ remaining, submitted_zero_zero }] = await tx`
        select count(*) filter (where is_default)::int as remaining,
          count(*) filter (where not is_default and predicted_home=0 and predicted_away=0)::int as submitted_zero_zero
        from public.match_predictions`;
      console.log("Migration already applied; automatic picks remaining:", remaining);
      console.log("Participant-submitted 0-0 picks retained:", submitted_zero_zero);
      return;
    }
    if (
      history.length !== 16 ||
      Number(history.at(-1)?.created_at) !== 1793778000000
    )
      throw new Error("Unexpected migration history; nothing applied");

    const impact = await tx`
      select m.tournament_id, count(*)::int as automatic_picks,
        coalesce(sum(mp.points_earned),0)::int as awarded_points
      from public.match_predictions mp
      join public.matches m on m.id=mp.match_id
      where mp.is_default
      group by m.tournament_id
      order by m.tournament_id`;
    console.log("Existing automatic picks:", impact);
    if (!process.argv.includes("--apply")) {
      console.log("Preview only; no changes applied");
      return;
    }

    for (const statement of source.split("--> statement-breakpoint"))
      if (statement.trim()) await tx.unsafe(statement);
    await tx`insert into drizzle.__drizzle_migrations(hash,created_at) values(${hash},${createdAt})`;
    const [{ remaining }] =
      await tx`select count(*)::int as remaining from public.match_predictions where is_default`;
    if (remaining !== 0) throw new Error("Automatic picks remain; rolling back");
    console.log("Migration applied; automatic picks remaining:", remaining);
  });
} finally {
  await db.end({ timeout: 5 });
}
