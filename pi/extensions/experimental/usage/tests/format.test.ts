import { describe, expect, it } from "vite-plus/test";

import {
  formatCredits,
  formatDetail,
  formatProviderError,
  formatResetDuration,
  formatUsd,
} from "../format.js";
import type { UsageSnapshot } from "../providers.js";

const now = Date.parse("2026-07-21T12:00:00.000Z");

const claudeSnapshot = (): UsageSnapshot => ({
  fetchedAt: now,
  planLabel: "plus",
  provider: "anthropic",
  quotaWindows: [
    {
      label: "5h",
      remainingPercent: 68.4,
      resetsAt: new Date(now + 2 * 3_600_000).toISOString(),
    },
    {
      label: "week",
      remainingPercent: 66.1,
      resetsAt: new Date(now + 3 * 86_400_000).toISOString(),
    },
  ],
});

describe("reset duration formatting", () => {
  it("formats compact durations", () => {
    expect(
      [
        new Date(now - 1000),
        new Date(now + 45 * 60_000),
        new Date(now + 2 * 3_600_000),
        new Date(now + 2 * 3_600_000 + 15 * 60_000),
        new Date(now + 3 * 86_400_000),
        new Date(now + 3 * 86_400_000 + 4 * 3_600_000),
      ].map((date) => formatResetDuration(date.toISOString(), now))
    ).toStrictEqual(["now", "45m", "2h", "2h 15m", "3d", "3d 4h"]);
  });
});

describe("amount formatting", () => {
  it("uses standard USD and credit formatting", () => {
    expect([
      formatUsd(12.5),
      formatUsd(-1.5),
      formatUsd(0),
      formatCredits(12.5),
    ]).toStrictEqual(["$12.50", "-$1.50", "$0.00", "12.5"]);
  });
});

describe("detail formatting", () => {
  it("includes plan and quota reset times", () => {
    const snapshot = claudeSnapshot();
    const text = formatDetail(snapshot, now);
    expect(text).toContain("Claude (plus)");
    expect(text).toContain("5h  68% left  resets in 2h");
    expect(text).toContain("week  66% left  resets in 3d");
  });

  it("preserves adapter window order and keeps supplementary buckets together", () => {
    const text = formatDetail(
      {
        provider: "openai-codex",
        fetchedAt: now,
        quotaWindows: [
          { label: "3h", remainingPercent: 75 },
          { label: "7d", remainingPercent: 40 },
        ],
        additionalQuotaWindows: [
          { label: "Spark 5h", remainingPercent: 0 },
          { label: "Spark 7d", remainingPercent: 20 },
        ],
        accounting: { kind: "credit-balance", available: 12.5 },
      },
      now
    );

    expect(text.split("\n")).toStrictEqual([
      "Codex",
      "3h  75% left  resets unknown",
      "7d  40% left  resets unknown",
      "Spark 5h  0% left  resets unknown",
      "Spark 7d  20% left  resets unknown",
      "credits  12.5",
    ]);
  });

  it.each([
    [false, "<$0.01 left of $25.00  <1% left"],
    [true, "$25.00 of $25.00 used  0% left"],
  ] as const)(
    "distinguishes a rounded monthly balance from an exhausted limit (reached=%s)",
    (reached, expected) => {
      expect(
        formatDetail(
          {
            provider: "openai-codex",
            fetchedAt: now,
            quotaWindows: [],
            monthlySpend: {
              unit: "usd",
              used: reached ? 25 : 24.999,
              limit: { amount: 25, remainingPercent: 0, reached },
              resetsAt: new Date(now + 3_600_000).toISOString(),
            },
          },
          now
        )
      ).toBe(`Codex\nmonthly spend  ${expected}  resets in 1h`);
    }
  );

  it("shows usage without an invented percentage for unlimited credits", () => {
    expect(
      formatDetail(
        {
          provider: "openai-codex",
          fetchedAt: now,
          quotaWindows: [],
          monthlySpend: { unit: "credit", used: 1500 },
        },
        now
      )
    ).toBe("Codex\nmonthly credits  1,500 used  no limit");
  });

  it("formats Radius accounting", () => {
    const text = formatDetail(
      {
        accounting: {
          available: 43.26,
          balance: 46.51,
          currentMonthSpend: 33.48,
          kind: "radius-billing",
          periodEndsAt: new Date(now + 3 * 86_400_000).toISOString(),
          reserved: 3.25,
        },
        fetchedAt: now,
        provider: "radius",
        quotaWindows: [],
      },
      now
    );

    expect(text).toBe(
      "Radius\navailable  $43.26\nbalance  $46.51\nreserved  $3.25\nmonth spend  $33.48  ends in 3d"
    );
  });

  it("strips terminal controls from provider-controlled text", () => {
    const snapshot = claudeSnapshot();
    snapshot.planLabel = "plus\nforged\tlabel\u001B]52;c;secret\u0007";
    const [firstWindow] = snapshot.quotaWindows;

    if (firstWindow === undefined) {
      throw new Error("expected usage window");
    }

    firstWindow.label = "5h\nforged\twindow\u009B";
    snapshot.additionalQuotaWindows = [
      {
        label: "Spark\n5h\u001B]52;c;secret\u0007",
        remainingPercent: 10,
      },
    ];

    const detail = formatDetail(snapshot, now);

    const error = formatProviderError(
      "anthropic",
      "bad\nforged\terror\u001B]8;;https://secret\u0007link"
    );

    expect(`${detail}\n${error}`).not.toContain("\u001B");
    expect(`${detail}\n${error}`).not.toContain("\u009B");
    expect(detail.split("\n")).toHaveLength(4);
    expect(error).not.toContain("\n");
    expect(`${detail}\n${error}`).not.toContain("\t");
  });
});
