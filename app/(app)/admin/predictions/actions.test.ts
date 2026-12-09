import { beforeEach, describe, expect, it, vi } from "vitest";

const {
  selectQueue,
  inserts,
  authUser,
  adminResult,
  recompute,
  snapshot,
  history,
} = vi.hoisted(() => ({
  selectQueue: [] as unknown[][],
  inserts: [] as { table: unknown; values: unknown }[],
  authUser: { current: null as { id: string } | null },
  adminResult: { current: true as boolean },
  recompute: vi.fn(async () => undefined),
  snapshot: vi.fn(async () => undefined),
  history: vi.fn(async () => undefined),
}));

vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("@/lib/supabase/server", () => ({
  createClient: vi.fn(async () => ({
    auth: { getUser: async () => ({ data: { user: authUser.current } }) },
  })),
}));
vi.mock("@/lib/auth/admin", () => ({
  getAdminContext: vi.fn(async () => ({ isAdmin: adminResult.current })),
}));
vi.mock("@/lib/scoring/recompute", () => ({
  recomputeTournamentScores: recompute,
}));
vi.mock("@/lib/scoring/snapshots", () => ({
  captureLeaderboardSnapshot: snapshot,
}));
vi.mock("@/lib/history/capture", () => ({ captureRoundHistory: history }));
vi.mock("@/lib/db/client", () => {
  const tx = {
    execute: vi.fn(async () => undefined),
    select: vi.fn(() => ({
      from: () => ({
        where: () => ({ limit: async () => selectQueue.shift() ?? [] }),
      }),
    })),
    insert: vi.fn((table: unknown) => ({
      values: (values: unknown) => {
        inserts.push({ table, values });
        return {
          returning: async () => [{ id: "prediction-new" }],
          then: (resolve: (value: unknown) => unknown) =>
            Promise.resolve(undefined).then(resolve),
        };
      },
    })),
    update: vi.fn(() => ({
      set: () => ({
        where: () => ({ returning: async () => [{ id: "prediction-old" }] }),
      }),
    })),
  };
  return {
    db: {
      transaction: async (run: (store: unknown) => Promise<unknown>) => run(tx),
    },
  };
});

const { saveOfflinePrediction } = await import("./actions");
const { adminOverrides, scoreAuditLogs } =
  await import("@/lib/db/schema/audit");
const { matchPredictions } = await import("@/lib/db/schema/predictions");

const tournamentId = "11111111-1111-4111-8111-111111111111";
const participantId = "22222222-2222-4222-8222-222222222222";
const matchId = "33333333-3333-4333-8333-333333333333";
const adminId = "44444444-4444-4444-8444-444444444444";
const existingId = "55555555-5555-4555-8555-555555555555";

function form(overrides: Record<string, string> = {}) {
  const data = new FormData();
  for (const [key, value] of Object.entries({
    tournamentId,
    participantId,
    matchId,
    expectedPredictionId: "",
    expectedEditedAt: "",
    predictedHome: "0",
    predictedAway: "0",
    reason: "ההימור נשלח לפני נעילת המשחק",
    evidenceRef: "הודעת WhatsApp לאבישי בשעה 19:00",
    ...overrides,
  }))
    data.set(key, value);
  return data;
}

beforeEach(() => {
  selectQueue.length = 0;
  inserts.length = 0;
  authUser.current = { id: adminId };
  adminResult.current = true;
  recompute.mockClear();
  snapshot.mockClear();
  history.mockClear();
});

describe("saveOfflinePrediction", () => {
  it("rejects invalid scores and non-admins without touching predictions", async () => {
    expect(
      await saveOfflinePrediction(
        { status: "idle" },
        form({ predictedHome: "" }),
      ),
    ).toEqual({ status: "error", code: "invalid_input" });
    adminResult.current = false;
    expect(await saveOfflinePrediction({ status: "idle" }, form())).toEqual({
      status: "error",
      code: "not_admin",
    });
    expect(inserts).toHaveLength(0);
  });

  it("saves an omitted locked pick with audit rows and updates standings", async () => {
    selectQueue.push(
      [
        {
          id: matchId,
          lockTime: new Date(Date.now() - 60_000),
          status: "finished",
        },
      ],
      [{ id: participantId }],
      [],
      [{ points: 9 }],
    );
    expect(await saveOfflinePrediction({ status: "idle" }, form())).toEqual({
      status: "success",
      points: 9,
    });
    expect(inserts.map((entry) => entry.table)).toEqual([
      matchPredictions,
      adminOverrides,
      scoreAuditLogs,
    ]);
    expect(
      inserts.find((entry) => entry.table === scoreAuditLogs)?.values,
    ).toMatchObject({
      entity: "match_prediction",
      previousValue: null,
      newValue: { home: 0, away: 0 },
      actingUserId: adminId,
    });
    expect(recompute).toHaveBeenCalledWith(tournamentId, expect.anything());
    expect(snapshot).toHaveBeenCalledWith(tournamentId, expect.anything());
    expect(history).toHaveBeenCalledWith(tournamentId, expect.anything());
  });

  it("rejects a stale selection before changing a previously submitted pick", async () => {
    selectQueue.push(
      [
        {
          id: matchId,
          lockTime: new Date(Date.now() - 60_000),
          status: "finished",
        },
      ],
      [{ id: participantId }],
      [
        {
          id: existingId,
          isDefault: false,
          predictedHome: 1,
          predictedAway: 0,
        },
      ],
    );
    expect(await saveOfflinePrediction({ status: "idle" }, form())).toEqual({
      status: "error",
      code: "stale",
    });
    expect(inserts).toHaveLength(0);
  });

  it("rejects an edit made after the manager opened the form", async () => {
    selectQueue.push(
      [
        {
          id: matchId,
          lockTime: new Date(Date.now() - 60_000),
          status: "finished",
        },
      ],
      [{ id: participantId }],
      [
        {
          id: existingId,
          isDefault: false,
          predictedHome: 1,
          predictedAway: 0,
          editedAt: new Date("2026-12-09T08:00:00Z"),
        },
      ],
    );
    expect(
      await saveOfflinePrediction(
        { status: "idle" },
        form({ expectedPredictionId: existingId, predictedHome: "2" }),
      ),
    ).toEqual({ status: "error", code: "stale" });
    expect(inserts).toHaveLength(0);
  });

  it("corrects an existing pick and records its previous score", async () => {
    selectQueue.push(
      [
        {
          id: matchId,
          lockTime: new Date(Date.now() - 60_000),
          status: "finished",
        },
      ],
      [{ id: participantId }],
      [
        {
          id: existingId,
          isDefault: false,
          predictedHome: 1,
          predictedAway: 0,
        },
      ],
      [{ points: 6 }],
    );
    expect(
      await saveOfflinePrediction(
        { status: "idle" },
        form({
          expectedPredictionId: existingId,
          predictedHome: "2",
          predictedAway: "1",
        }),
      ),
    ).toEqual({ status: "success", points: 6 });
    expect(
      inserts.find((entry) => entry.table === scoreAuditLogs)?.values,
    ).toMatchObject({
      previousValue: { home: 1, away: 0 },
      newValue: { home: 2, away: 1 },
    });
  });

  it("rejects an unlocked game", async () => {
    selectQueue.push(
      [
        {
          id: matchId,
          lockTime: new Date(Date.now() + 60_000),
          status: "scheduled",
        },
      ],
      [{ id: participantId }],
    );
    expect(await saveOfflinePrediction({ status: "idle" }, form())).toEqual({
      status: "error",
      code: "not_locked",
    });
    expect(inserts).toHaveLength(0);
  });
});
