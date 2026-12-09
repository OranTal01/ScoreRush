import { and, desc, eq, lte, notInArray } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { z } from "zod";
import { AdminSubTabs } from "@/app/_components/nav/admin-sub-tabs";
import { Card, EmptyState } from "@/app/_components/ui";
import { getAdminContext } from "@/lib/auth/admin";
import { db } from "@/lib/db/client";
import { matches, teams } from "@/lib/db/schema/competition";
import { participants } from "@/lib/db/schema/identity";
import { matchPredictions } from "@/lib/db/schema/predictions";
import { formatMatchTime } from "@/lib/mock";
import { createClient } from "@/lib/supabase/server";
import { getCurrentParticipant } from "@/lib/tournaments/current";
import { OfflinePredictionForm } from "./offline-prediction-form";

export const dynamic = "force-dynamic";

export default async function AdminPredictionsPage({
  searchParams,
}: {
  searchParams: Promise<{
    tournament?: string;
    participant?: string;
    match?: string;
  }>;
}) {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return <EmptyState message="יש להתחבר כדי לצפות בעמוד זה" />;

  const query = await searchParams;
  const current = await getCurrentParticipant(supabase, user.id);
  const tournamentId = query.tournament ?? current?.tournamentId;
  if (!tournamentId || !z.uuid().safeParse(tournamentId).success)
    return <EmptyState message="לא נמצא טורניר לניהול" />;
  const { isAdmin } = await getAdminContext(supabase, user.id, tournamentId);
  if (!isAdmin)
    return <EmptyState message="עמוד זה מיועד למנהלי הטורניר בלבד" />;

  const homeTeams = alias(teams, "prediction_home_team");
  const awayTeams = alias(teams, "prediction_away_team");
  const [members, games] = await Promise.all([
    db
      .select({ id: participants.id, name: participants.displayName })
      .from(participants)
      .where(eq(participants.tournamentId, tournamentId))
      .orderBy(participants.displayName),
    db
      .select({
        id: matches.id,
        home: homeTeams.shortName,
        away: awayTeams.shortName,
        kickoff: matches.kickoff,
        status: matches.status,
      })
      .from(matches)
      .innerJoin(homeTeams, eq(matches.homeTeamId, homeTeams.id))
      .innerJoin(awayTeams, eq(matches.awayTeamId, awayTeams.id))
      .where(
        and(
          eq(matches.tournamentId, tournamentId),
          lte(matches.lockTime, new Date()),
          notInArray(matches.status, ["cancelled", "postponed"]),
        ),
      )
      .orderBy(desc(matches.kickoff))
      .limit(500),
  ]);
  const member = members.find((p) => p.id === query.participant);
  const game = games.find((m) => m.id === query.match);
  const [existing] =
    member && game
      ? await db
          .select({
            id: matchPredictions.id,
            home: matchPredictions.predictedHome,
            away: matchPredictions.predictedAway,
            points: matchPredictions.pointsEarned,
            editedAt: matchPredictions.editedAt,
            isDefault: matchPredictions.isDefault,
          })
          .from(matchPredictions)
          .where(
            and(
              eq(matchPredictions.participantId, member.id),
              eq(matchPredictions.matchId, game.id),
            ),
          )
          .limit(1)
      : [];
  const currentPick = existing && !existing.isDefault ? existing : null;

  return (
    <div className="flex flex-col gap-4 md:mx-auto md:w-full md:max-w-[720px]">
      <AdminSubTabs />
      <h1 className="text-xl font-extrabold">עדכון הימור של משתתף</h1>
      <p className="text-sm leading-6 text-[var(--text-secondary)]">
        להימור שנשלח מחוץ לאתר לפני המשחק: בחרו משתתף ומשחק, בדקו מה כבר נשמר,
        והזינו את הניחוש המקורי עם סיבה ואסמכתא. כל שינוי נרשם ביומן הפעולות.
      </p>
      <Card className="space-y-3">
        <form method="get" className="grid gap-3 sm:grid-cols-2">
          <input type="hidden" name="tournament" value={tournamentId} />
          <label className="flex flex-col gap-1 text-sm">
            משתתף
            <select
              name="participant"
              defaultValue={member?.id ?? ""}
              required
              className="min-h-11 rounded-lg border border-white/15 bg-[var(--surface-card)] px-3"
            >
              <option value="">בחרו משתתף</option>
              {members.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            </select>
          </label>
          <label className="flex flex-col gap-1 text-sm">
            משחק שננעל
            <select
              name="match"
              defaultValue={game?.id ?? ""}
              required
              className="min-h-11 rounded-lg border border-white/15 bg-[var(--surface-card)] px-3"
            >
              <option value="">בחרו משחק</option>
              {games.map((m) => (
                <option key={m.id} value={m.id}>
                  {m.home} – {m.away} ·{" "}
                  {formatMatchTime(m.kickoff.toISOString())}
                </option>
              ))}
            </select>
          </label>
          <button
            type="submit"
            className="min-h-11 rounded-lg bg-[var(--interactive)] px-4 font-bold text-[#080B14] sm:col-span-2"
          >
            הצגת ההימור
          </button>
        </form>
      </Card>
      {member && game && (
        <OfflinePredictionForm
          key={`${member.id}:${game.id}`}
          tournamentId={tournamentId}
          participantId={member.id}
          participantName={member.name}
          matchId={game.id}
          matchLabel={`${game.home} – ${game.away}`}
          existing={
            currentPick
              ? {
                  ...currentPick,
                  editedAt: currentPick.editedAt?.toISOString() ?? "",
                }
              : null
          }
        />
      )}
    </div>
  );
}
