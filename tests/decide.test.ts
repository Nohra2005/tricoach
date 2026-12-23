import { describe, expect, it } from "vitest";
import { applyDecision } from "../api/lib/decide";
import { emptyDay } from "../api/lib/store";
import { DayRecord, type StoredPlan } from "../shared/schemas";

const plan = (title: string, over_limit?: string): StoredPlan => ({ sport: "run", title, total_minutes: 30, intensity: "easy", steps: [], why: "x", easier_option: "y", warnings: [], ...(over_limit ? { over_limit } : {}) });
const day = () => ({ ...emptyDay("2026-12-23"), plan: plan("first", "too much?"), plans_extra: [plan("second"), plan("third", "too much?")] });

describe("answering the over-limit question", () => {
  it("keeps a session and clears the question", () => {
    const d = day();
    expect(applyDecision(d, 3, true, "t")).toBe(true);
    expect(d.plans_extra[1].over_limit).toBeUndefined();
    expect(d.plans_extra).toHaveLength(2);
  });
  it("removes the first session and moves the others up", () => {
    const d = day();
    applyDecision(d, 1, false, "t");
    expect(d.plan.title).toBe("second");
    expect(d.plans_extra.map((p) => p.title)).toEqual(["third"]);
    expect(d.previous_plans[0].plan.title).toBe("first");
    expect(DayRecord.safeParse(d).success).toBe(true);
  });
  it("leaves no session when the only one is removed", () => {
    const d = { ...emptyDay("2026-12-23"), plan: plan("only", "too much?") };
    applyDecision(d, 1, false, "t");
    expect(d.plan).toBeNull();
  });
  it("does nothing when there is no question", () => {
    expect(applyDecision(day(), 2, false, "t")).toBe(false);
  });
});
