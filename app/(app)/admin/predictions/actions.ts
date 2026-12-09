"use server";

import { revalidatePath } from "next/cache";
import { and, eq, sql } from "drizzle-orm";
import { z } from "zod";
import { getAdminContext } from "@/lib/auth/admin";
import { db } from "@/lib/db/client";
import { adminOverrides, scoreAuditLogs } from "@/lib/db/schema/audit";
import { matches } from "@/lib/db/schema/competition";
import { participants } from "@/lib/db/schema/identity";
import { matchPredictions } from "@/lib/db/schema/predictions";
import { captureRoundHistory } from "@/lib/history/capture";
import { recomputeTournamentScores } from "@/lib/scoring/recompute";
import { captureLeaderboardSnapshot } from "@/lib/scoring/snapshots";
import { createClient } from "@/lib/supabase/server";

const scoreField = z
  .string()
  .regex(/^\d{1,2}$/)
  .transform(Number);
const inputSchema = z.object({
  tournamentId: z.uuid(),
  participantId: z.uuid(),
  matchId: z.uuid(),
  expectedPredictionId: z.union([z.literal(""), z.uuid()]),
  expectedEditedAt: z.union([z.literal(""), z.iso.datetime()]),
  predictedHome: scoreField,
  predictedAway: scoreField,
  reason: z.string().trim().min(10).max(500),
  evidenceRef: z.string().trim().min(5).max(500),
});

export type OfflinePredictionState =
  | { status: "idle" }
  | { status: "success"; points: number | null }
  | {
      status: "error";
      code:
        | "invalid_input"
        | "unauthenticated"
        | "not_admin"
        | "not_found"
        | "not_locked"
        | "stale"
        | "no_change"
        | "generic";
    };

export async function saveOfflinePrediction(
  _previous: OfflinePredictionState,
  formData: FormData,
): Promise<OfflinePredictionState> {
  const parsed = inputSchema.safeParse({
    tournamentId: formData.get("tournamentId"),
    participantId: formData.get("participantId"),
    matchId: formData.get("matchId"),
    expectedPredictionId: formData.get("expectedPredictionId"),
    expectedEditedAt: formData.get("expectedEditedAt"),
    predictedHome: formData.get("predictedHome"),
    predictedAway: formData.get("predictedAway"),
    reason: formData.get("reason"),
    evidenceRef: formData.get("evidenceRef"),
  });
  if (!parsed.success) return { status: "error", code: "invalid_input" };

  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return { status: "error", code: "unauthenticated" };
  const input = parsed.data;
  const { isAdmin } = await getAdminContext(
    supabase,
    user.id,
    input.tournamentId,
  );
  if (!isAdmin) return { status: "error", code: "not_admin" };

  let result: OfflinePredictionState;
  try {
    result = await db.transaction(
      async (tx): Promise<OfflinePredictionState> => {
        // Serialize with scoring and with another admin editing this tournament.
        await tx.execute(
          sql`select pg_advisory_xact_lock(hashtextextended(${"scoring:" + input.tournamentId},0))`,
        );
        const [matchRows, memberRows] = await Promise.all([
          tx
            .select({
              id: matches.id,
              lockTime: matches.lockTime,
              status: matches.status,
            })
            .from(matches)
            .where(
              and(
                eq(matches.id, input.matchId),
                eq(matches.tournamentId, input.tournamentId),
              ),
            )
            .limit(1),
          tx
            .select({ id: participants.id })
            .from(participants)
            .where(
              and(
                eq(participants.id, input.participantId),
                eq(participants.tournamentId, input.tournamentId),
              ),
            )
            .limit(1),
        ]);
        const match = matchRows[0];
        const member = memberRows[0];
        if (!match || !member) return { status: "error", code: "not_found" };
        if (
          match.lockTime.getTime() > Date.now() ||
          match.status === "cancelled" ||
          match.status === "postponed"
        )
          return { status: "error", code: "not_locked" };

        const [existing] = await tx
          .select()
          .from(matchPredictions)
          .where(
            and(
              eq(matchPredictions.matchId, input.matchId),
              eq(matchPredictions.participantId, input.participantId),
            ),
          )
          .limit(1);
        const previousId = existing && !existing.isDefault ? existing.id : "";
        if (
          previousId !== input.expectedPredictionId ||
          (existing && !existing.isDefault
            ? (existing.editedAt?.toISOString() ?? "")
            : "") !== input.expectedEditedAt
        )
          return { status: "error", code: "stale" };
        if (
          existing &&
          !existing.isDefault &&
          existing.predictedHome === input.predictedHome &&
          existing.predictedAway === input.predictedAway
        )
          return { status: "error", code: "no_change" };

        const score = { home: input.predictedHome, away: input.predictedAway };
        let predictionId: string;
        if (existing) {
          const [updated] = await tx
            .update(matchPredictions)
            .set({
              predictedHome: score.home,
              predictedAway: score.away,
              isDefault: false,
              pointsEarned: null,
              outcome: null,
              editedAt: new Date(),
            })
            .where(eq(matchPredictions.id, existing.id))
            .returning({ id: matchPredictions.id });
          predictionId = updated.id;
        } else {
          const [inserted] = await tx
            .insert(matchPredictions)
            .values({
              matchId: input.matchId,
              participantId: input.participantId,
              predictedHome: score.home,
              predictedAway: score.away,
            })
            .returning({ id: matchPredictions.id });
          predictionId = inserted.id;
        }

        await tx.insert(adminOverrides).values({
          tournamentId: input.tournamentId,
          reason: input.reason,
          evidenceRef: input.evidenceRef,
          enteredBy: user.id,
          reversible: true,
        });
        await tx.insert(scoreAuditLogs).values({
          tournamentId: input.tournamentId,
          entity: "match_prediction",
          entityId: predictionId,
          field: "prediction",
          previousValue:
            existing && !existing.isDefault
              ? {
                  home: existing.predictedHome,
                  away: existing.predictedAway,
                  participantId: input.participantId,
                  matchId: input.matchId,
                }
              : null,
          newValue: {
            ...score,
            participantId: input.participantId,
            matchId: input.matchId,
          },
          reason: input.reason,
          actingUserId: user.id,
        });

        await recomputeTournamentScores(input.tournamentId, tx);
        await captureLeaderboardSnapshot(input.tournamentId, tx);
        await captureRoundHistory(input.tournamentId, tx);
        const [scored] = await tx
          .select({ points: matchPredictions.pointsEarned })
          .from(matchPredictions)
          .where(eq(matchPredictions.id, predictionId))
          .limit(1);
        return { status: "success", points: scored?.points ?? null };
      },
    );
  } catch (error) {
    console.error("Offline prediction save failed", error);
    return { status: "error", code: "generic" };
  }

  if (result.status === "success") {
    for (const path of [
      "/admin/predictions",
      "/admin/audit",
      "/predictions",
      `/predictions/${input.matchId}`,
      "/leaderboard",
      "/live",
      "/history",
      "/",
    ])
      revalidatePath(path);
  }
  return result;
}
