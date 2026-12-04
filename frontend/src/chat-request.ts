import type { ChatRequest } from "./generated/contracts";
import {getLocale} from './i18n.ts';

export interface ChatAttempt { fingerprint: string; request: ChatRequest & { requestId: string } }

/** Reuse admission identity after an uncertain HTTP response; changed intent is a new request. */
export function prepareChatAttempt(previous: ChatAttempt | undefined, input: Omit<ChatRequest, "requestId">): ChatAttempt {
  const fingerprint = JSON.stringify(input);
  if (previous?.fingerprint === fingerprint) return previous;
  return {fingerprint, request: {locale:getLocale(), ...structuredClone(input), requestId: crypto.randomUUID()}};
}
