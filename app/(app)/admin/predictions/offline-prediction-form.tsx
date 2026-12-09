"use client";

import { useActionState } from "react";
import { useFormStatus } from "react-dom";
import { Card } from "@/app/_components/ui";
import { saveOfflinePrediction, type OfflinePredictionState } from "./actions";

type ExistingPick = {
  id: string;
  home: number;
  away: number;
  points: number | null;
  editedAt: string;
};

const errors: Record<
  Extract<OfflinePredictionState, { status: "error" }>["code"],
  string
> = {
  invalid_input: "בדקו את התוצאות, הסיבה והאסמכתא.",
  unauthenticated: "יש להתחבר מחדש.",
  not_admin: "אין הרשאת מנהל בטורניר הזה.",
  not_found: "המשתתף או המשחק לא נמצאו בטורניר.",
  not_locked: "אפשר להשתמש במסך זה רק למשחק שננעל ולא בוטל או נדחה.",
  stale: "ההימור השתנה מאז שפתחתם את המסך. רעננו לפני שמירה.",
  no_change: "התוצאה הזו כבר שמורה עבור המשתתף.",
  generic: "העדכון לא נשמר. נסו שוב.",
};

function SaveButton() {
  const { pending } = useFormStatus();
  return (
    <button
      disabled={pending}
      className="min-h-12 rounded-xl bg-[var(--interactive)] px-4 font-bold text-[#080B14] disabled:opacity-60"
    >
      {pending ? "מעדכן ניקוד…" : "שמירת ההימור ועדכון הניקוד"}
    </button>
  );
}

export function OfflinePredictionForm({
  tournamentId,
  participantId,
  participantName,
  matchId,
  matchLabel,
  existing,
}: {
  tournamentId: string;
  participantId: string;
  participantName: string;
  matchId: string;
  matchLabel: string;
  existing: ExistingPick | null;
}) {
  const [state, action] = useActionState(saveOfflinePrediction, {
    status: "idle",
  } as OfflinePredictionState);
  return (
    <Card className="space-y-4">
      <div>
        <h2 className="font-bold">
          {participantName} · {matchLabel}
        </h2>
        <p className="mt-1 text-sm text-[var(--text-secondary)]">
          {existing
            ? `הימור שמור: ${existing.home}–${existing.away}${existing.points === null ? "" : ` · ${existing.points} נקודות`}`
            : "אין הימור שמור למשחק הזה."}
        </p>
      </div>
      <form action={action} className="flex flex-col gap-4">
        <input type="hidden" name="tournamentId" value={tournamentId} />
        <input type="hidden" name="participantId" value={participantId} />
        <input type="hidden" name="matchId" value={matchId} />
        <input
          type="hidden"
          name="expectedPredictionId"
          value={existing?.id ?? ""}
        />
        <input
          type="hidden"
          name="expectedEditedAt"
          value={existing?.editedAt ?? ""}
        />
        <div className="flex gap-3">
          <label className="flex flex-col gap-1 text-sm">
            שערי בית
            <input
              name="predictedHome"
              type="number"
              min="0"
              max="99"
              required
              defaultValue={existing?.home}
              className="min-h-11 w-24 rounded-lg border border-white/15 bg-[var(--surface-card)] px-3 text-center"
            />
          </label>
          <label className="flex flex-col gap-1 text-sm">
            שערי חוץ
            <input
              name="predictedAway"
              type="number"
              min="0"
              max="99"
              required
              defaultValue={existing?.away}
              className="min-h-11 w-24 rounded-lg border border-white/15 bg-[var(--surface-card)] px-3 text-center"
            />
          </label>
        </div>
        <label className="flex flex-col gap-1 text-sm">
          סיבת העדכון
          <textarea
            name="reason"
            required
            minLength={10}
            maxLength={500}
            rows={2}
            placeholder="למשל: ההימור נשלח לאבישי לפני נעילת המשחק"
            className="rounded-lg border border-white/15 bg-[var(--surface-card)] px-3 py-2"
          />
        </label>
        <label className="flex flex-col gap-1 text-sm">
          אסמכתא — היכן ומתי נשלח ההימור
          <input
            name="evidenceRef"
            required
            minLength={5}
            maxLength={500}
            placeholder="למשל: הודעת WhatsApp לאבישי, 8.12 בשעה 20:12"
            className="min-h-11 rounded-lg border border-white/15 bg-[var(--surface-card)] px-3"
          />
        </label>
        <p className="text-xs leading-5 text-[var(--text-muted)]">
          הפעולה תחליף הימור קיים אם יש כזה, תחשב נקודות מחדש ותירשם ביומן.
        </p>
        <SaveButton />
        {state.status === "error" && (
          <p role="alert" className="text-sm text-[var(--danger)]">
            {errors[state.code]}
          </p>
        )}
        {state.status === "success" && (
          <p role="status" className="text-sm text-[var(--success)]">
            ההימור נשמר והדירוג עודכן
            {state.points === null ? "." : ` · ${state.points} נקודות למשחק.`}
          </p>
        )}
      </form>
    </Card>
  );
}
