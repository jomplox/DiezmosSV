import { describe, expect, it } from "vitest";
import {
  analyticsRangePresets,
  barLabelIndices,
  formatChartCents,
  niceScale,
  weeklyStats,
  changePct,
  formatChange,
  formatDayRange,
  attentionItems,
  formatMonthLabel,
  formatWeekLabel,
  monthlyChartModel,
  yoyChartModel,
  sequentialFillPct,
  filterGiftType,
  heatmapMax,
  heatmapHourRange,
  arrowKeyIndex,
  funnelStages,
  type ClientAnalytics,
  type GiftTypeFilter
} from "../../src/client/analytics";

describe("month and week labels (usted-form Spanish, El Salvador)", () => {
  it("renders a YYYY-MM key as a Spanish month + year", () => {
    expect(formatMonthLabel("2026-07")).toBe("jul 2026");
    expect(formatMonthLabel("2026-01")).toBe("ene 2026");
  });

  it("renders a Monday week key as a dd/mm label", () => {
    expect(formatWeekLabel("2026-07-06")).toBe("06/07");
  });
});

describe("analyticsRangePresets", () => {
  it("offers the required presets and computes their date bounds", () => {
    const now = new Date("2026-07-06T12:00:00.000Z");
    const presets = analyticsRangePresets(now);
    const ids = presets.map((preset) => preset.id);
    expect(ids).toEqual(["mes", "trimestre", "anio", "anio_anterior", "personalizado"]);
    const esteMes = presets.find((preset) => preset.id === "mes")!;
    expect(esteMes.from).toBe("2026-07-01");
    expect(esteMes.to).toBe("2026-07-06");
    const anioAnterior = presets.find((preset) => preset.id === "anio_anterior")!;
    expect(anioAnterior.from).toBe("2025-01-01");
    expect(anioAnterior.to).toBe("2025-12-31");
  });

  it.each([
    // now, today, month start, three months back, year start, prior year, 90 days back
    ["2027-01-01T05:59:59.999Z", "2026-12-31", "2026-12-01", "2026-10-01", "2026-01-01", "2025", "2026-10-03"],
    ["2027-01-01T06:00:00.000Z", "2027-01-01", "2027-01-01", "2026-11-01", "2027-01-01", "2026", "2026-10-04"],
    ["2028-02-29T06:00:00.000Z", "2028-02-29", "2028-02-01", "2027-12-01", "2028-01-01", "2027", "2027-12-02"],
    ["2028-03-01T05:59:59.999Z", "2028-02-29", "2028-02-01", "2027-12-01", "2028-01-01", "2027", "2027-12-02"]
  ])("uses the El Salvador local day at %s", (now, today, month, quarter, year, priorYear, ninety) => {
    expect(analyticsRangePresets(new Date(now)).map(({ from, to }) => [from, to])).toEqual([
      [month, today],
      [quarter, today],
      [year, today],
      [`${priorYear}-01-01`, `${priorYear}-12-31`],
      [ninety, today]
    ]);
  });
});

describe("monthlyChartModel", () => {
  it("maps a monthly series into normalized bar/point coordinates", () => {
    const model = monthlyChartModel([
      { key: "2026-05", totalCents: 1000, count: 1, averageCents: 1000 },
      { key: "2026-06", totalCents: 3000, count: 2, averageCents: 1500 }
    ]);
    expect(model.points).toHaveLength(2);
    // The max total anchors the vertical scale.
    expect(model.maxCents).toBe(3000);
    // Normalized height in [0,1] for the tallest bar is 1.
    const tallest = model.points.find((point) => point.key === "2026-06")!;
    expect(tallest.ratio).toBeCloseTo(1);
  });

  it("returns an empty model without throwing on no data", () => {
    const model = monthlyChartModel([]);
    expect(model.points).toEqual([]);
    expect(model.maxCents).toBe(0);
  });
});

describe("yoyChartModel", () => {
  it("overlays current vs prior year with a shared scale", () => {
    const model = yoyChartModel([
      { month: "01", currentCents: 1000, priorCents: 500 },
      { month: "02", currentCents: 2000, priorCents: 4000 }
    ]);
    expect(model.maxCents).toBe(4000);
    expect(model.current).toHaveLength(12 > 2 ? 2 : 2);
  });
});

describe("yoyChartModel prior-year availability", () => {
  it("reports no prior year while every prior month is empty", () => {
    const model = yoyChartModel([
      { month: "07", currentCents: 68700, priorCents: 0 },
      { month: "08", currentCents: 342700, priorCents: 0 }
    ]);
    expect(model.hasPrior).toBe(false);
  });

  it("reports a prior year as soon as one prior month has gifts", () => {
    const model = yoyChartModel([
      { month: "07", currentCents: 68700, priorCents: 0 },
      { month: "08", currentCents: 0, priorCents: 1200 }
    ]);
    expect(model.hasPrior).toBe(true);
  });
});

describe("sequentialFillPct", () => {
  it("scales a 0-100 share onto a fill that tops out at 60%", () => {
    expect(sequentialFillPct(0)).toBe(0);
    expect(sequentialFillPct(50)).toBe(30);
    expect(sequentialFillPct(100)).toBe(60);
  });
});

describe("filterGiftType", () => {
  const analytics = {
    giving: {
      monthly: [{ key: "2026-06", totalCents: 5000, count: 2, averageCents: 2500 }],
      giftSplit: [{ key: "2026-06", diezmoCents: 3000, ofrendaCents: 2000, otherCents: 0 }]
    }
  } as unknown as ClientAnalytics;

  it("returns the full monthly series for the Todos filter", () => {
    const series = filterGiftType(analytics, "todos");
    expect(series[0].totalCents).toBe(5000);
  });

  it("returns the diezmo slice of the split for the Diezmo filter", () => {
    const series = filterGiftType(analytics, "diezmo" as GiftTypeFilter);
    expect(series[0].totalCents).toBe(3000);
  });

  it("returns the ofrenda slice for the Ofrenda filter", () => {
    const series = filterGiftType(analytics, "ofrenda" as GiftTypeFilter);
    expect(series[0].totalCents).toBe(2000);
  });
});

describe("funnelStages", () => {
  it("labels each stage in usted-form Spanish with drop-off", () => {
    const stages = funnelStages({
      created: 100,
      datos: 80,
      paid: 60,
      completed: 50,
      datosDropPct: 20,
      paidDropPct: 25,
      completedDropPct: 16.7,
      medianMinutesToPay: 5
    });
    expect(stages.map((stage) => stage.label)).toEqual(["Creadas", "Datos adjuntos", "Pagadas", "Completadas"]);
    expect(stages[0].count).toBe(100);
    // First stage has no drop-off; later stages carry theirs.
    expect(stages[1].dropPct).toBe(20);
  });
});

describe("heatmapMax", () => {
  it("returns the peak cell count for color scaling", () => {
    expect(
      heatmapMax([
        { day: 0, hour: 9, count: 2 },
        { day: 3, hour: 18, count: 7 }
      ])
    ).toBe(7);
    expect(heatmapMax([])).toBe(0);
  });
});

describe("niceScale", () => {
  it("rounds a money peak up to round dollar gridlines", () => {
    // $59,800 peak -> gridlines every $20,000 up to $60,000 (values in cents).
    expect(niceScale(5_980_000)).toEqual({ max: 6_000_000, ticks: [0, 2_000_000, 4_000_000, 6_000_000] });
  });

  it("keeps count axes on whole numbers", () => {
    expect(niceScale(3, { integer: true })).toEqual({ max: 3, ticks: [0, 1, 2, 3] });
    expect(niceScale(1, { integer: true })).toEqual({ max: 1, ticks: [0, 1] });
  });

  it("gives an empty series a single baseline", () => {
    expect(niceScale(0)).toEqual({ max: 1, ticks: [0] });
  });
});

describe("formatChartCents", () => {
  it("labels chart values in whole dollars with thousands separators", () => {
    expect(formatChartCents(2_500_000)).toBe("$25,000");
    expect(formatChartCents(125_050)).toBe("$1,251");
  });
});

describe("barLabelIndices", () => {
  it("labels only the peak and the latest bar, even when every label would fit", () => {
    expect([...barLabelIndices([5, 9, 3], 60, () => 40)].sort()).toEqual([1, 2]);
  });

  it("labels only the peak and the latest bar when labels would collide", () => {
    expect([...barLabelIndices([9, 3, 2, 4], 12, () => 40)].sort()).toEqual([0, 3]);
  });

  it("drops the latest label when a taller neighbouring bar would cut through it", () => {
    expect([...barLabelIndices([5, 3, 9, 4], 12, () => 40)]).toEqual([2]);
  });

  it("skips zero-height bars", () => {
    expect([...barLabelIndices([0, 0], 60, () => 20)]).toEqual([]);
  });
});

describe("heatmapHourRange", () => {
  it("spans the first to the last hour that has a gift, ignoring empty cells", () => {
    expect(
      heatmapHourRange([
        { day: 0, hour: 2, count: 0 },
        { day: 6, hour: 8, count: 4 },
        { day: 2, hour: 20, count: 3 }
      ])
    ).toEqual({ from: 8, to: 20 });
  });

  it("keeps the whole day when there is nothing to trim to", () => {
    expect(heatmapHourRange([])).toEqual({ from: 0, to: 23 });
  });
});

describe("arrowKeyIndex", () => {
  it("enters the series from either end", () => {
    expect(arrowKeyIndex("ArrowRight", null, 5)).toBe(0);
    expect(arrowKeyIndex("ArrowLeft", null, 5)).toBe(4);
  });

  it("steps one position and stops at the ends", () => {
    expect(arrowKeyIndex("ArrowRight", 1, 5)).toBe(2);
    expect(arrowKeyIndex("ArrowLeft", 1, 5)).toBe(0);
    expect(arrowKeyIndex("ArrowRight", 4, 5)).toBe(4);
    expect(arrowKeyIndex("ArrowLeft", 0, 5)).toBe(0);
  });

  it("jumps to either end and leaves on Escape", () => {
    expect(arrowKeyIndex("Home", 3, 5)).toBe(0);
    expect(arrowKeyIndex("End", 1, 5)).toBe(4);
    expect(arrowKeyIndex("Escape", 2, 5)).toBeNull();
  });

  it("ignores other keys and empty series", () => {
    expect(arrowKeyIndex("a", 2, 5)).toBeUndefined();
    expect(arrowKeyIndex("ArrowRight", null, 0)).toBeUndefined();
  });
});

describe("weeklyStats", () => {
  it("summarizes the period total, weekly average and best week", () => {
    expect(
      weeklyStats([
        { key: "2026-10-05", value: 10_000 },
        { key: "2026-10-12", value: 40_000 },
        { key: "2026-10-19", value: 25_000 }
      ])
    ).toEqual({ total: 75_000, average: 25_000, peak: { key: "2026-10-12", value: 40_000 } });
  });

  it("reports no best week for an empty series", () => {
    expect(weeklyStats([])).toEqual({ total: 0, average: 0, peak: null });
  });
});

describe("changePct", () => {
  it("returns the percentage change against the comparison total", () => {
    expect(changePct(11500, 10000)).toBe(15);
    expect(changePct(7500, 10000)).toBe(-25);
    expect(changePct(10000, 10000)).toBe(0);
  });

  it("has no percentage when there is nothing to compare against", () => {
    expect(changePct(5000, 0)).toBeNull();
  });
});

describe("formatChange", () => {
  it("marks the direction with an arrow and a sign-free percentage", () => {
    expect(formatChange(15)).toBe("▲ 15 %");
    expect(formatChange(-25.44)).toBe("▼ 25.4 %");
    expect(formatChange(0)).toBe("= 0 %");
  });
});

describe("formatDayRange", () => {
  it("prints both days and the year once", () => {
    expect(formatDayRange({ from: "2026-11-01", to: "2026-11-30" })).toBe("01/11 – 30/11/2026");
  });

  it("prints both years when the range crosses a year", () => {
    expect(formatDayRange({ from: "2025-12-15", to: "2026-01-14" })).toBe("15/12/2025 – 14/01/2026");
  });
});

describe("attentionItems", () => {
  it("lists nothing when no CDE and no payment is waiting", () => {
    expect(attentionItems({ failedDocuments: 0, moreFailedDocuments: false, paymentsWithoutCde: 0 })).toEqual([]);
  });

  it("names each kind of pending item with its count", () => {
    expect(attentionItems({ failedDocuments: 3, moreFailedDocuments: false, paymentsWithoutCde: 1 })).toEqual([
      "3 CDE con fallo",
      "1 pago sin CDE"
    ]);
    expect(attentionItems({ failedDocuments: 0, moreFailedDocuments: false, paymentsWithoutCde: 2 })).toEqual(["2 pagos sin CDE"]);
  });

  it("says more than the page size when the failed CDE list has another page", () => {
    expect(attentionItems({ failedDocuments: 50, moreFailedDocuments: true, paymentsWithoutCde: 0 })).toEqual(["más de 50 CDE con fallo"]);
  });
});
