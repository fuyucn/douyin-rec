import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { biliAccountKeyFromCookiesJson } from "@drec/bilibili-api";
import type { SubmissionAccountIdentity } from "@drec/core";
import { livePumpStatePath, readLivePumpState, type LivePumpState } from "./live-pump-state.js";
import type { LivePumpSessionOpts } from "./live-pump-session-options.js";

function accountHash(text: string): string {
  const parsed = JSON.parse(text) as { cookie_info?: { cookies?: unknown }; cookies?: unknown } | null;
  const cookies = parsed?.cookie_info?.cookies ?? parsed?.cookies;
  if (!Array.isArray(cookies) || cookies.filter(cookie => String(cookie?.name ?? "").toLowerCase() === "dedeuserid").length !== 1)
    throw new Error("submission account is missing or ambiguous; source retained");
  const key = biliAccountKeyFromCookiesJson(text);
  if (key === "bilibili:unknown") throw new Error("known submission account required; source retained");
  return createHash("sha256").update(key).digest("hex");
}

export function readLivePumpAccountIdentity(cookiesPath: string, targetId: string): SubmissionAccountIdentity {
  try {
    if (!targetId.trim()) throw new Error("target missing");
    return { targetId, accountHash: accountHash(readFileSync(cookiesPath, "utf-8")) };
  } catch {
    throw new Error("submission account identity unavailable; source retained");
  }
}

function headerAccountHash(headers: Headers): string {
  const cookies = (headers.get("cookie") ?? "").split(";").map(pair => {
    const offset = pair.indexOf("=");
    return { name: pair.slice(0, offset).trim(), value: pair.slice(offset + 1).trim() };
  });
  if (cookies.filter(cookie => cookie.name.toLowerCase() === "dedeuserid").length !== 1)
    throw new Error("submission request account is missing or ambiguous; source retained");
  return accountHash(JSON.stringify({ cookies }));
}

export function bindLivePumpAccountFetch(cookiesPath: string, expected: SubmissionAccountIdentity, fetchImpl: typeof fetch, beforeDispatch?: () => void): typeof fetch {
  const identity = { ...expected };
  return async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.hostname === "member.bilibili.com" || url.hostname === "api.bilibili.com") {
      beforeDispatch?.();
      const current = readLivePumpAccountIdentity(cookiesPath, identity.targetId);
      const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
      if (!isDeepStrictEqual(current, identity) || headerAccountHash(headers) !== identity.accountHash)
        throw new Error("submission request account changed; source retained");
    }
    return fetchImpl(input, init);
  };
}

function validIdentity(identity: SubmissionAccountIdentity | undefined): identity is SubmissionAccountIdentity {
  return !!identity && typeof identity.targetId === "string" && identity.targetId.trim().length > 0
    && typeof identity.accountHash === "string" && /^[a-f0-9]{64}$/.test(identity.accountHash);
}

export function matchesLivePumpAccountState(state: LivePumpState, expected?: SubmissionAccountIdentity): boolean {
  return isDeepStrictEqual(state.submissionAccount, expected)
    && state.parts.every(part => isDeepStrictEqual(part?.submissionAccount, expected))
    && (!state.pending || isDeepStrictEqual(state.pending.submissionAccount, expected));
}

export class LivePumpAccountBinding {
  private readonly expected: SubmissionAccountIdentity | undefined;
  private readonly required: boolean;
  private durableRequired: boolean;
  private readonly qualification: LivePumpState["deliveryQualification"];
  constructor(private readonly o: LivePumpSessionOpts, state: LivePumpState, fresh: boolean) {
    this.qualification = o.qualifiedDelivery && state.deliveryQualification ? JSON.parse(JSON.stringify(state.deliveryQualification)) : undefined;
    this.durableRequired = !fresh;
    this.required = o.requireAccountBinding === true || state.submissionAccount !== undefined
      || state.pending?.submissionAccount !== undefined || state.parts.some(part => part?.submissionAccount !== undefined);
    let selected = state.submissionAccount;
    if (fresh && o.requireAccountBinding) {
      try { selected = o.submitter?.accountIdentity?.(); } catch {}
      if (validIdentity(selected)) state.submissionAccount = { ...selected };
    }
    this.expected = validIdentity(selected) ? { ...selected } : undefined;
  }
  matches(state: LivePumpState): boolean {
    if (!isDeepStrictEqual(state.deliveryQualification, this.qualification)
      || (this.qualification && !isDeepStrictEqual(this.o.observationPolicy, this.qualification.policy))) return false;
    if (!this.required) return matchesLivePumpAccountState(state);
    return validIdentity(this.expected) && matchesLivePumpAccountState(state, this.expected)
      && this.expected.targetId === "bilibili-upos"
      && this.expected.targetId === (this.o.submitterTargetId ?? "bilibili-upos");
  }
  canWrite(state: LivePumpState): boolean {
    if (!this.matches(state)) return false;
    if (!this.required) return true;
    const path = livePumpStatePath(this.o.spoolDir, this.o.room);
    const durable = readLivePumpState(path);
    if (!durable) return !this.durableRequired && !existsSync(path);
    return this.matches(durable) && durable.room === state.room && durable.createdAt === state.createdAt;
  }
  persisted(): void {
    this.durableRequired = true;
  }
  current(state: LivePumpState): boolean {
    if (!this.canWrite(state)) return false;
    if (!this.required) return true;
    try {
      return isDeepStrictEqual(this.o.submitter?.accountIdentity?.(), this.expected)
        && isDeepStrictEqual(readLivePumpAccountIdentity(this.o.cookiesPath, this.expected!.targetId), this.expected);
    } catch { return false; }
  }
  request(): { account?: SubmissionAccountIdentity } {
    return this.expected ? { account: { ...this.expected } } : {};
  }
  fields(): { submissionAccount?: SubmissionAccountIdentity } {
    return this.expected ? { submissionAccount: { ...this.expected } } : {};
  }
  fetch(fetchImpl?: typeof fetch): typeof fetch | undefined {
    if (!this.required) return fetchImpl;
    if (this.expected) return bindLivePumpAccountFetch(this.o.cookiesPath, this.expected, fetchImpl ?? fetch);
    return async () => { throw new Error("submission account binding missing; source retained"); };
  }
}
