import { beforeEach, describe, expect, it } from "vitest";
import {
  getCircadianPresetPoints,
  getEffectiveEnergyCurvePoints,
  hasSessionEnergyAdaptation,
  recordEnergyCompletion,
  recordEnergyEarlySkip,
  recordEnergyManualPick,
  resetAllEnergyMemoryForTest,
  resetSessionEnergyAdaptation,
} from "../lib/energyMemoryStore";
import {
  applyEnergyCurvePreset,
  evaluateEnergyCurveAtTime,
  resetEnergyCurveProfile,
  setEnergyCurveCycleDurationMinutes,
  setEnergyCurveLoopMode,
} from "../lib/smartQueueEngine";

describe("v2.7.0-dev-4.12: Adaptive Time-Based Energy Curve & Self-Learning Memory", () => {
  beforeEach(() => {
    localStorage.clear();
    resetAllEnergyMemoryForTest();
    resetEnergyCurveProfile();
  });

  it("paces Infinite Play smoothly by real listening minutes in wave and hold modes", () => {
    let profile = applyEnergyCurvePreset("build_up");
    profile = setEnergyCurveCycleDurationMinutes(60);
    profile = setEnergyCurveLoopMode("wave");

    const t0 = evaluateEnergyCurveAtTime(profile, 0);
    const t15 = evaluateEnergyCurveAtTime(profile, 15);
    const t30 = evaluateEnergyCurveAtTime(profile, 30);
    const t60 = evaluateEnergyCurveAtTime(profile, 60);

    expect(t0.progress).toBeCloseTo(0, 3);
    expect(t15.progress).toBeCloseTo(0.25, 3);
    expect(t30.progress).toBeCloseTo(0.5, 3);
    expect(t60.progress).toBeCloseTo(0, 3); // smoothly loops every 60m
    expect(t30.targetEnergy).toBeGreaterThan(t0.targetEnergy);

    const holdProfile = setEnergyCurveLoopMode("hold");
    const t90Hold = evaluateEnergyCurveAtTime(holdProfile, 90);
    expect(t90Hold.progress).toBe(1);
    expect(t90Hold.targetEnergy).toBe(holdProfile.points[3]);
  });

  it("steers session curve downward on high-energy early skips and resets cleanly", () => {
    const profile = applyEnergyCurvePreset("peak_cool");
    const before = getEffectiveEnergyCurvePoints(profile);
    expect(before.hasAdaptation).toBe(false);

    // Early skip two high-energy tracks during Peak (phase 1)
    recordEnergyEarlySkip(92, 1, 80);
    recordEnergyEarlySkip(95, 1, 80);

    const after = getEffectiveEnergyCurvePoints(profile);
    expect(after.hasAdaptation).toBe(true);
    expect(after.adaptedPoints[1]).toBeLessThan(before.basePoints[1]);

    resetSessionEnergyAdaptation();
    expect(hasSessionEnergyAdaptation()).toBe(false);
    expect(getEffectiveEnergyCurvePoints(profile).adaptedPoints).toEqual(before.basePoints);
  });

  it("learns Time-of-Day circadian energy profile from completions and manual picks", () => {
    const evening = new Date("2026-12-19T18:30:00");
    for (let i = 0; i < 6; i++) {
      recordEnergyCompletion(88, evening);
    }
    recordEnergyManualPick(90, 0, 50, evening);

    const eveningPts = getCircadianPresetPoints(evening);
    const lateNight = new Date("2026-12-19T02:00:00");
    const lateNightPts = getCircadianPresetPoints(lateNight);

    expect(eveningPts[1]).toBeGreaterThan(lateNightPts[1]);

    const adaptiveProfile = applyEnergyCurvePreset("adaptive");
    const evalEvening = evaluateEnergyCurveAtTime(adaptiveProfile, 20, { now: evening });
    expect(evalEvening.bucketLabel).toBe("Evening");
    expect(evalEvening.basePoints).toEqual(eveningPts);
  });
});
