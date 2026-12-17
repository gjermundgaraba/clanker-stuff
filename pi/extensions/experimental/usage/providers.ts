import {
  inspectModelHistory,
  isVirtualModel,
} from "@clanker-stuff/model-history";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

export const FETCHED_PROVIDERS = [
  "anthropic",
  "openai-codex",
  "openrouter",
  "github-copilot",
  "kimi-coding",
  "radius",
  "xai",
  "zai",
  "opencode-go",
] as const;

/** Providers that report their usage through `after_provider_response` instead, since pi
 *  holds no credential for it: claude-bridge runs on Claude Code's own login. */
export const REPORTED_PROVIDERS = ["claude-bridge"] as const;

export const SUPPORTED_PROVIDERS = [
  ...FETCHED_PROVIDERS,
  ...REPORTED_PROVIDERS,
] as const;

export type FetchedProvider = (typeof FETCHED_PROVIDERS)[number];

export type ReportedProvider = (typeof REPORTED_PROVIDERS)[number];

export type SupportedProvider = (typeof SUPPORTED_PROVIDERS)[number];

export interface UsageWindow {
  label: string;
  remainingPercent: number;
  resetsAt?: string;
}

export type UsageAccounting =
  | { kind: "credit-balance"; available: number }
  | {
      kind: "radius-billing";
      available: number;
      balance: number;
      reserved: number;
      currentMonthSpend: number;
      periodEndsAt: string;
    };

export interface MonthlySpend {
  unit: "credit" | "usd";
  used: number;
  limit?: { amount: number; remainingPercent: number; reached: boolean };
  resetsAt?: string;
}

export interface UsageSnapshot {
  provider: SupportedProvider;
  planLabel?: string;
  quotaWindows: UsageWindow[];
  additionalQuotaWindows?: UsageWindow[];
  accounting?: UsageAccounting;
  monthlySpend?: MonthlySpend;
  fetchedAt: number;
}

interface UsageFetchError {
  message: string;
  kind: "unavailable" | "failure";
}

export interface UsageFetchFailure {
  ok: false;
  error: UsageFetchError;
}

export type UsageFetchResult =
  | { ok: true; snapshot: UsageSnapshot }
  | UsageFetchFailure;

export const usageFailure = (
  message: string,
  kind: UsageFetchError["kind"] = "failure"
): UsageFetchFailure => ({ error: { kind, message }, ok: false });

export const usageResult = (snapshot: UsageSnapshot): UsageFetchResult =>
  snapshot.quotaWindows.length > 0 ||
  (snapshot.additionalQuotaWindows?.length ?? 0) > 0 ||
  snapshot.monthlySpend !== undefined ||
  snapshot.accounting !== undefined
    ? { ok: true, snapshot }
    : usageFailure("no usage data in response");

const SUPPORTED_PROVIDER_IDS = new Set<string>(SUPPORTED_PROVIDERS);

const REPORTED_PROVIDER_IDS = new Set<string>(REPORTED_PROVIDERS);

export const isSupportedProvider = (
  provider: string | undefined
): provider is SupportedProvider =>
  provider !== undefined && SUPPORTED_PROVIDER_IDS.has(provider);

export const isReportedProvider = (
  provider: string | undefined
): provider is ReportedProvider =>
  provider !== undefined && REPORTED_PROVIDER_IDS.has(provider);

export const resolveQuotaProvider = (
  ctx: Pick<ExtensionContext, "model" | "sessionManager">
): string | undefined => {
  if (!ctx.model) {
    return undefined;
  }

  if (!isVirtualModel(ctx.model)) {
    return ctx.model.provider;
  }

  return inspectModelHistory(ctx.sessionManager.getBranch()).lastPhysicalAttempt
    ?.provider;
};

export const quotaUnavailableMessage = (provider: string | undefined): string =>
  provider === undefined
    ? "usage: no physical provider resolved for the current model"
    : `usage: quota reporting is unsupported for ${provider}`;

const PROVIDER_DISPLAY_NAMES = {
  anthropic: "Claude",
  "claude-bridge": "Claude Code",
  "openai-codex": "Codex",
  "github-copilot": "Copilot",
  "kimi-coding": "Kimi",
  openrouter: "OpenRouter",
  "opencode-go": "OpenCode Go",
  radius: "Radius",
  xai: "Grok",
  zai: "GLM",
} satisfies Record<SupportedProvider, string>;

export const providerDisplayName = (provider: SupportedProvider): string =>
  PROVIDER_DISPLAY_NAMES[provider];
